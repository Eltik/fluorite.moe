//! AnimationClip → glTF animation.
//!
//! Endfield clips keep their curves in `m_AclCompressedBuffer` (stock ACL v2.1.0 buffers) and
//! leave Unity's dense/streamed clip arrays empty. The clip's generic bindings name the
//! curves: one position (attribute 1), rotation (2) or scale (3) binding per animated
//! Transform, keyed by the CRC32 of the Transform's path below the Animator. The bindings are
//! grouped by attribute (every position, then every rotation, then every scale), each group
//! in the clip's Transform order, which is also ACL's transform track order; see
//! [`transform_bindings`]. `m_ConstantIndexs` /
//! `m_ConstantValues` repeat values already in the ACL output (verified to ~1e-4), so they
//! are not needed.
use super::acl::{self, TRANSFORM_STRIDE};
use super::convert;
use super::gltf::Builder;
use crate::extraction::unity::value_bytes;
use serde_json::{Value, json};
use std::collections::HashMap;

const TYPE_TRANSFORM: i64 = 4;
const ATTR_POSITION: i64 = 1;
const ATTR_ROTATION: i64 = 2;
const ATTR_SCALE: i64 = 3;
/// Euler angles in degrees, in plain clips only.
const ATTR_EULER: i64 = 4;

/// Which TRS components a Transform path is animated on, in ACL track order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackBinding {
    pub path_hash: u32,
    pub position: bool,
    pub rotation: bool,
    pub scale: bool,
}

/// Group a clip's generic bindings into one entry per Transform path, in ACL track order.
///
/// The bindings come grouped by attribute (positions, rotations, scales), each group listing
/// its paths in the clip's Transform order. A path animated on rotation only therefore comes
/// after every positioned path in binding order, although its track sits between them; the
/// track order is the one order all groups agree with (a topological merge of the groups,
/// ties broken by first appearance). Taking first-seen order instead shifts every track
/// after the first rotation-only path onto the wrong node.
#[must_use]
pub fn transform_bindings(bindings: &[Value]) -> Vec<TrackBinding> {
    let mut out: Vec<TrackBinding> = Vec::new();
    let mut index: HashMap<u32, usize> = HashMap::new();
    // Per attribute group, the track indices (first-seen numbering) in binding order.
    let mut groups: [Vec<usize>; 3] = Default::default();
    for b in bindings {
        if b.get("typeID").and_then(Value::as_i64) != Some(TYPE_TRANSFORM) {
            continue;
        }
        let Some(hash) = b.get("path").and_then(Value::as_u64).map(|h| h as u32) else {
            continue;
        };
        let i = *index.entry(hash).or_insert_with(|| {
            out.push(TrackBinding {
                path_hash: hash,
                position: false,
                rotation: false,
                scale: false,
            });
            out.len() - 1
        });
        let (flag, group) = match b.get("attribute").and_then(Value::as_i64) {
            Some(ATTR_POSITION) => (&mut out[i].position, 0),
            Some(ATTR_ROTATION) => (&mut out[i].rotation, 1),
            Some(ATTR_SCALE) => (&mut out[i].scale, 2),
            _ => continue,
        };
        if !*flag {
            *flag = true;
            groups[group].push(i);
        }
    }
    match merge_orders(out.len(), &groups) {
        Some(order) => order.into_iter().map(|i| out[i].clone()).collect(),
        None => out,
    }
}

/// The order of `0..n` that keeps every list's relative order, preferring lower indices when
/// several are free; `None` when the lists contradict each other.
fn merge_orders(n: usize, lists: &[Vec<usize>]) -> Option<Vec<usize>> {
    use std::cmp::Reverse;
    use std::collections::BinaryHeap;
    let mut next: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut indegree = vec![0usize; n];
    for list in lists {
        for pair in list.windows(2) {
            next[pair[0]].push(pair[1]);
            indegree[pair[1]] += 1;
        }
    }
    let mut ready: BinaryHeap<Reverse<usize>> =
        (0..n).filter(|&i| indegree[i] == 0).map(Reverse).collect();
    let mut order = Vec::with_capacity(n);
    while let Some(Reverse(i)) = ready.pop() {
        order.push(i);
        for &j in &next[i] {
            indegree[j] -= 1;
            if indegree[j] == 0 {
                ready.push(Reverse(j));
            }
        }
    }
    (order.len() == n).then_some(order)
}

/// CRC-32 (IEEE), as Unity uses for binding path hashes.
#[must_use]
pub fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

/// Decoded transform curves of one clip, in Unity space.
pub struct DecodedClip {
    pub name: String,
    pub sample_rate: f32,
    pub num_samples: usize,
    pub tracks: Vec<TrackBinding>,
    /// `samples[(sample * tracks + track) * TRANSFORM_STRIDE + k]`.
    pub samples: Vec<f32>,
}

/// Decode an AnimationClip object's ACL transform tracks.
pub fn decode_clip(clip: &Value) -> Result<DecodedClip, String> {
    let name = clip
        .get("m_Name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let buffer = clip
        .pointer("/m_AclCompressedBuffer/TransformBufferData")
        .and_then(value_bytes)
        .filter(|b| !b.is_empty())
        .ok_or("clip has no ACL transform buffer (plain Mecanim clips are not supported)")?;
    let bindings = clip
        .pointer("/m_ClipBindingConstant/genericBindings")
        .and_then(Value::as_array)
        .ok_or("clip has no generic bindings")?;
    let tracks = transform_bindings(bindings);
    let (info, samples) = acl::transforms(&buffer)?;
    validate_timing(info.num_samples, info.sample_rate)?;
    if info.num_tracks as usize != tracks.len() {
        return Err(format!(
            "ACL has {} transform tracks but bindings name {} paths",
            info.num_tracks,
            tracks.len()
        ));
    }
    Ok(DecodedClip {
        name,
        sample_rate: info.sample_rate,
        num_samples: info.num_samples as usize,
        tracks,
        samples,
    })
}

/// A clip's transform tracks from whichever store it uses: ACL, or the plain Mecanim arrays
/// small prop clips keep (see [`decode_plain`]).
pub fn decode_clip_any(clip: &Value) -> Result<DecodedClip, String> {
    match decode_clip(clip) {
        Err(e) if e.contains("no ACL") => decode_plain(clip),
        other => other,
    }
}

/// Most samples a plain clip may be resampled to (ten minutes at 60 Hz).
const MAX_PLAIN_SAMPLES: usize = 36_000;

/// Keys of one streamed curve: `(time, cubic coefficients)`, highest power first.
type StreamedCurve = Vec<(f32, [f32; 4])>;

/// Curves of a Mecanim streamed clip: frames of `time, keyCount, keyCount × (curveIndex,
/// 4 cubic coefficients)`. The opening frame sits at `-FLT_MAX` and is read as time 0; the
/// closing frame at `+inf` holds no keys.
fn streamed_curves(words: &[u32], count: usize) -> Vec<StreamedCurve> {
    let mut out: Vec<StreamedCurve> = vec![Vec::new(); count];
    let mut i = 0;
    while i + 2 <= words.len() {
        let time = f32::from_bits(words[i]);
        let keys = words[i + 1] as usize;
        i += 2;
        for _ in 0..keys {
            if i + 5 > words.len() {
                return out;
            }
            let curve = words[i] as usize;
            let c = [1, 2, 3, 4].map(|k| f32::from_bits(words[i + k]));
            i += 5;
            if time.is_finite()
                && let Some(keys) = out.get_mut(curve)
            {
                keys.push((time.max(0.0), c));
            }
        }
    }
    out
}

fn streamed_value(keys: &StreamedCurve, t: f32) -> Option<f32> {
    let at = keys.partition_point(|k| k.0 <= t);
    let &(time, c) = keys.get(at.saturating_sub(1))?;
    let mut dt = (t - time).max(0.0);
    if let Some(next) = keys.get(at) {
        dt = dt.min(next.0 - time);
    }
    Some(((c[0] * dt + c[1]) * dt + c[2]) * dt + c[3])
}

/// The dense part of a plain clip: one value per curve and frame, as floats or, in this
/// game's build, as 16-bit steps over `[-factor, factor]` (`m_ACLArray`), the factor being
/// the clip's largest position, scale or float (rotations span `[-1, 1]`).
struct Dense {
    curves: usize,
    frames: usize,
    rate: f32,
    begin: f32,
    floats: Vec<f32>,
    steps: Vec<u16>,
    position: f32,
    scale: f32,
}

impl Dense {
    fn read(v: Option<&Value>) -> Self {
        let n = |k: &str| {
            v.and_then(|v| v.get(k))
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
        };
        let bytes = v
            .and_then(|v| v.get("m_ACLArray"))
            .and_then(value_bytes)
            .unwrap_or_default();
        Self {
            curves: n("m_CurveCount") as usize,
            frames: n("m_FrameCount") as usize,
            rate: n("m_SampleRate") as f32,
            begin: n("m_BeginTime") as f32,
            floats: v
                .and_then(|v| v.get("m_SampleArray"))
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_f64().map(|x| x as f32))
                        .collect()
                })
                .unwrap_or_default(),
            steps: bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| u16::from_le_bytes(*b))
                .collect(),
            position: n("m_PositionFactor") as f32,
            scale: n("m_ScaleFactor") as f32,
        }
    }

    fn complete(&self) -> bool {
        self.curves
            .checked_mul(self.frames)
            .is_some_and(|need| need == 0 || self.floats.len() >= need || self.steps.len() >= need)
    }

    fn value(&self, curve: usize, t: f32, attribute: i64) -> f32 {
        if self.frames == 0 {
            return 0.0;
        }
        let at = |frame: usize| {
            let i = frame * self.curves + curve;
            if let Some(v) = self.floats.get(i) {
                return *v;
            }
            let factor = match attribute {
                ATTR_POSITION => self.position,
                ATTR_SCALE => self.scale,
                _ => 1.0,
            };
            (f32::from(self.steps[i]) / 65535.0 * 2.0 - 1.0) * factor
        };
        let x = ((t - self.begin) * self.rate).clamp(0.0, (self.frames - 1) as f32);
        let a = x.floor() as usize;
        let b = (a + 1).min(self.frames - 1);
        let w = x - a as f32;
        at(a) * (1.0 - w) + at(b) * w
    }
}

/// The curve data of a plain Mecanim clip: its value array runs over the generic bindings in
/// order (3 curves per position, scale or Euler rotation, 4 per quaternion, 1 per other
/// binding), the streamed curves first, then the dense ones, then the constants.
struct Plain {
    name: String,
    start: f32,
    rate: f32,
    num_samples: usize,
    streamed_count: usize,
    words: Vec<u32>,
    dense: Dense,
    constant: Vec<f32>,
}

impl Plain {
    fn read(clip: &Value) -> Result<Self, String> {
        let name = clip
            .get("m_Name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let muscle = clip.get("m_MuscleClip").ok_or("clip has no muscle clip")?;
        let data = muscle
            .pointer("/m_Clip/data")
            .ok_or("clip has no curve data")?;
        let f = |v: &Value, k: &str| v.get(k).and_then(Value::as_f64).map(|x| x as f32);
        let start = f(muscle, "m_StartTime").unwrap_or(0.0);
        let stop = f(muscle, "m_StopTime").ok_or("clip has no stop time")?;
        let rate = f(clip, "m_SampleRate")
            .filter(|r| r.is_finite() && *r > 0.0)
            .ok_or("clip has no sample rate")?;
        let length = stop - start;
        if !(length.is_finite() && length >= 0.0) {
            return Err(format!("clip has invalid length {length}"));
        }
        let frames = (length * rate).round();
        if frames >= MAX_PLAIN_SAMPLES as f32 {
            return Err(format!("clip is too long to resample ({frames} frames)"));
        }
        let dense = Dense::read(data.get("m_DenseClip"));
        if !dense.complete() {
            return Err("dense clip is shorter than its header says".into());
        }
        let floats = |pointer: &str| -> Vec<f64> {
            data.pointer(pointer)
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_f64).collect())
                .unwrap_or_default()
        };
        Ok(Self {
            name,
            start,
            rate,
            num_samples: frames as usize + 1,
            streamed_count: data
                .pointer("/m_StreamedClip/curveCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            words: data
                .pointer("/m_StreamedClip/data")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|w| w.as_u64().map(|w| w as u32))
                        .collect()
                })
                .unwrap_or_default(),
            dense,
            constant: floats("/m_ConstantClip/data")
                .into_iter()
                .map(|x| x as f32)
                .collect(),
        })
    }

    /// The streamed curves, once the bindings are known to name exactly `curves` curves.
    fn streamed(&self, curves: usize) -> Result<Vec<StreamedCurve>, String> {
        let total = self
            .streamed_count
            .checked_add(self.dense.curves)
            .and_then(|n| n.checked_add(self.constant.len()));
        if total != Some(curves) {
            return Err(format!(
                "bindings name {curves} curves, the clip holds {}",
                total.map_or("too many".to_string(), |n| n.to_string())
            ));
        }
        Ok(streamed_curves(&self.words, self.streamed_count))
    }

    /// Curve `curve` at `t`; `rest` where a streamed curve holds no key.
    fn value(
        &self,
        streamed: &[StreamedCurve],
        curve: usize,
        t: f32,
        attribute: i64,
        rest: f32,
    ) -> f32 {
        if curve < self.streamed_count {
            streamed_value(&streamed[curve], t).unwrap_or(rest)
        } else if curve < self.streamed_count + self.dense.curves {
            self.dense.value(curve - self.streamed_count, t, attribute)
        } else {
            self.constant[curve - self.streamed_count - self.dense.curves]
        }
    }
}

impl Plain {
    /// Whether no key of `curve` has a slope: constant between keys, or not streamed at
    /// all (a dense curve is sampled, a constant one never changes).
    fn flat(&self, streamed: &[StreamedCurve], curve: usize) -> bool {
        match streamed.get(curve).filter(|_| curve < self.streamed_count) {
            Some(keys) => keys.iter().all(|(_, c)| c[..3] == [0.0; 3]),
            None => curve >= self.streamed_count + self.dense.curves,
        }
    }

    /// Whether `curve` is streamed and its keys do not all hold one value.
    fn jumps(&self, streamed: &[StreamedCurve], curve: usize) -> bool {
        streamed
            .get(curve)
            .filter(|_| curve < self.streamed_count)
            .is_some_and(|keys| keys.windows(2).any(|k| k[0].1[3] != k[1].1[3]))
    }

    /// Whether `curve` is kept in the dense part as 16-bit steps, not as floats.
    fn stepped(&self, curve: usize) -> bool {
        curve >= self.streamed_count
            && curve < self.streamed_count + self.dense.curves
            && self.dense.floats.is_empty()
            && !self.dense.steps.is_empty()
    }
}

/// Unity's default Euler order (Z, then X, then Y), degrees, as a quaternion.
fn euler_quat(e: [f32; 3]) -> [f32; 4] {
    let [(sx, cx), (sy, cy), (sz, cz)] = e.map(|a| (a.to_radians() / 2.0).sin_cos());
    [
        sx * cy * cz + cx * sy * sz,
        cx * sy * cz - sx * cy * sz,
        cx * cy * sz - sx * sy * cz,
        cx * cy * cz + sx * sy * sz,
    ]
}

/// What one binding of a plain clip animates, sampled at the clip's rate.
#[derive(Debug, Clone, PartialEq)]
pub struct BoundCurve {
    /// CRC32 of the object's path below the animated root.
    pub path: u32,
    /// The Unity class the binding is on (4 Transform, 1 GameObject, 23 MeshRenderer, ...).
    pub type_id: i64,
    /// On a Transform: 1 position, 2 rotation (a quaternion, Euler curves included), 3
    /// scale. Elsewhere: the CRC32 of the property's name.
    pub attribute: u32,
    /// Values per sample: 3, 4 or 1.
    pub width: usize,
    /// `values[sample * width + k]`.
    pub values: Vec<f32>,
    /// The clip keeps it as steps: each key holds until the next, with nothing in between.
    pub stepped: bool,
}

/// Every curve of a plain Mecanim clip, by binding. Object-reference curves are left out.
pub struct BoundCurves {
    pub name: String,
    pub sample_rate: f32,
    pub num_samples: usize,
    pub curves: Vec<BoundCurve>,
    /// Curves off a transform that the clip keeps as 16-bit steps. The clip gives a scale
    /// for positions and for scales only, so these are read over `[-1, 1]`, which may not
    /// be their range.
    pub unscaled: usize,
}

/// Decode every binding of a plain Mecanim clip, transforms and properties alike.
pub fn decode_bound(clip: &Value) -> Result<BoundCurves, String> {
    let bindings = clip
        .pointer("/m_ClipBindingConstant/genericBindings")
        .and_then(Value::as_array)
        .ok_or("clip has no generic bindings")?;
    let plain = Plain::read(clip)?;
    // (binding, first curve, curves in the clip)
    let mut slots: Vec<(&Value, usize, usize)> = Vec::new();
    let mut cursor = 0usize;
    for b in bindings {
        let int = |k: &str| b.get(k).and_then(Value::as_i64);
        let width = match (int("typeID"), int("attribute")) {
            (Some(TYPE_TRANSFORM), Some(ATTR_ROTATION)) => 4,
            (Some(TYPE_TRANSFORM), Some(ATTR_POSITION | ATTR_SCALE | ATTR_EULER)) => 3,
            (Some(TYPE_TRANSFORM), other) => {
                return Err(format!("transform attribute {other:?} is not supported"));
            }
            _ => 1,
        };
        if int("isPPtrCurve").unwrap_or(0) == 0 {
            slots.push((b, cursor, width));
            cursor += width;
        } else {
            cursor += 1;
        }
    }
    let streamed = plain.streamed(cursor)?;
    let mut curves = Vec::with_capacity(slots.len());
    let mut unscaled = 0usize;
    for (b, first, width) in slots {
        let int = |k: &str| b.get(k).and_then(Value::as_i64);
        let type_id = int("typeID").unwrap_or(0);
        let raw = int("attribute").unwrap_or(0);
        let on_transform = type_id == TYPE_TRANSFORM;
        let euler = on_transform && raw == ATTR_EULER;
        let out_width = if euler { 4 } else { width };
        let components = first..first + width;
        let stepped = components.clone().all(|c| plain.flat(&streamed, c))
            && components.clone().any(|c| plain.jumps(&streamed, c));
        if !on_transform && plain.stepped(first) {
            unscaled += 1;
        }
        let mut values = Vec::with_capacity(plain.num_samples * out_width);
        for s in 0..plain.num_samples {
            let t = plain.start + s as f32 / plain.rate;
            let mut v = [0.0f32; 4];
            for (c, slot) in v.iter_mut().enumerate().take(width) {
                let rest = match (on_transform, raw) {
                    (true, ATTR_SCALE) => 1.0,
                    (true, ATTR_ROTATION) if c == 3 => 1.0,
                    _ => 0.0,
                };
                let attribute = if on_transform { raw } else { 0 };
                *slot = plain.value(&streamed, first + c, t, attribute, rest);
            }
            if euler {
                v = euler_quat([v[0], v[1], v[2]]);
            }
            if on_transform && (euler || raw == ATTR_ROTATION) {
                let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
                v = if norm > 1e-6 {
                    v.map(|x| x / norm)
                } else {
                    [0.0, 0.0, 0.0, 1.0]
                };
            }
            values.extend_from_slice(&v[..out_width]);
        }
        curves.push(BoundCurve {
            path: b.get("path").and_then(Value::as_u64).unwrap_or(0) as u32,
            type_id,
            attribute: if euler {
                ATTR_ROTATION as u32
            } else {
                raw as u32
            },
            width: out_width,
            values,
            stepped,
        });
    }
    Ok(BoundCurves {
        name: plain.name,
        sample_rate: plain.rate,
        num_samples: plain.num_samples,
        curves,
        unscaled,
    })
}

/// Decode the transform curves of a plain Mecanim clip (see [`Plain`]), resampled at the
/// clip's rate. Euler angles are composed in Unity's default order (Z, then X, then Y); a
/// binding's own order is not read.
pub fn decode_plain(clip: &Value) -> Result<DecodedClip, String> {
    let bindings = clip
        .pointer("/m_ClipBindingConstant/genericBindings")
        .and_then(Value::as_array)
        .ok_or("clip has no generic bindings")?;
    let plain = Plain::read(clip)?;
    let num_samples = plain.num_samples;

    let as_rotation: Vec<Value> = bindings
        .iter()
        .map(|b| {
            let mut b = b.clone();
            if b.get("attribute").and_then(Value::as_i64) == Some(ATTR_EULER) {
                b["attribute"] = json!(ATTR_ROTATION);
            }
            b
        })
        .collect();
    let tracks = transform_bindings(&as_rotation);
    let track_of: HashMap<u32, usize> = tracks
        .iter()
        .enumerate()
        .map(|(i, t)| (t.path_hash, i))
        .collect();
    // (track, first float in the stride, attribute, first curve, curves)
    let mut slots: Vec<(usize, usize, i64, usize, usize)> = Vec::new();
    let mut cursor = 0usize;
    for b in bindings {
        let int = |k: &str| b.get(k).and_then(Value::as_i64);
        if int("isPPtrCurve").unwrap_or(0) != 0 || int("typeID") != Some(TYPE_TRANSFORM) {
            cursor += 1;
            continue;
        }
        let attribute = int("attribute").unwrap_or(0);
        let (offset, width) = match attribute {
            ATTR_ROTATION => (0, 4),
            ATTR_EULER => (0, 3),
            ATTR_POSITION => (4, 3),
            ATTR_SCALE => (7, 3),
            other => return Err(format!("transform attribute {other} is not supported")),
        };
        let track = b
            .get("path")
            .and_then(Value::as_u64)
            .and_then(|h| track_of.get(&(h as u32)).copied())
            .ok_or("binding has no path")?;
        slots.push((track, offset, attribute, cursor, width));
        cursor += width;
    }
    // Only now is the streamed count known to be no more than the bindings name.
    let streamed = plain.streamed(cursor)?;
    let n = tracks.len();
    let rest = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0];
    let mut samples = Vec::with_capacity(num_samples * n * TRANSFORM_STRIDE);
    for _ in 0..num_samples * n {
        samples.extend_from_slice(&rest);
    }
    for s in 0..num_samples {
        let t = plain.start + s as f32 / plain.rate;
        for &(track, offset, attribute, first, width) in &slots {
            let at = (s * n + track) * TRANSFORM_STRIDE + offset;
            for c in 0..width {
                // A curve without keys leaves the rest value.
                samples[at + c] = plain.value(&streamed, first + c, t, attribute, samples[at + c]);
            }
            if attribute == ATTR_EULER {
                let q = euler_quat([samples[at], samples[at + 1], samples[at + 2]]);
                samples[at..at + 4].copy_from_slice(&q);
            }
            if attribute == ATTR_ROTATION {
                let q = &mut samples[at..at + 4];
                let norm = q.iter().map(|x| x * x).sum::<f32>().sqrt();
                if norm > 1e-6 {
                    q.iter_mut().for_each(|x| *x /= norm);
                } else {
                    q.copy_from_slice(&[0.0, 0.0, 0.0, 1.0]);
                }
            }
        }
    }
    Ok(DecodedClip {
        name: plain.name,
        sample_rate: plain.rate,
        num_samples,
        tracks,
        samples,
    })
}

/// Reject clips that cannot become a glTF animation: no samples, or several samples without a
/// finite positive rate (key times would be NaN or infinite).
pub fn validate_timing(num_samples: u32, sample_rate: f32) -> Result<(), String> {
    if num_samples == 0 {
        return Err("clip has no samples".into());
    }
    if num_samples > 1 && !(sample_rate.is_finite() && sample_rate > 0.0) {
        return Err(format!("clip has invalid sample rate {sample_rate}"));
    }
    Ok(())
}

/// Share of a clip's tracks whose path hash names a node (1.0 for a clip with no tracks).
#[must_use]
pub fn matched_fraction(clip: &DecodedClip, nodes: &HashMap<u32, usize>) -> f32 {
    if clip.tracks.is_empty() {
        return 1.0;
    }
    let matched = clip
        .tracks
        .iter()
        .filter(|t| nodes.contains_key(&t.path_hash))
        .count();
    matched as f32 / clip.tracks.len() as f32
}

/// Flip quaternions so consecutive keys stay in the same hemisphere (glTF slerps the short
/// way only if neighbours agree in sign).
pub fn make_continuous(keys: &mut [[f32; 4]]) {
    for i in 1..keys.len() {
        let dot: f32 = (0..4).map(|k| keys[i][k] * keys[i - 1][k]).sum();
        if dot < 0.0 {
            keys[i] = keys[i].map(|x| -x);
        }
    }
}

/// True when every key equals the first within `eps`.
#[must_use]
pub fn is_constant<const N: usize>(keys: &[[f32; N]], eps: f32) -> bool {
    keys.iter()
        .all(|k| k.iter().zip(&keys[0]).all(|(a, b)| (a - b).abs() <= eps))
}

/// Counts reported for one embedded animation.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct AnimStats {
    pub name: String,
    pub duration: f32,
    pub channels: usize,
    pub matched_tracks: usize,
    pub unmatched_tracks: usize,
}

/// Append a decoded clip to the document as a glTF animation targeting `nodes` (path hash →
/// node index). Channels whose keys never change are reduced to a single key.
pub fn add_animation(
    builder: &mut Builder,
    animations: &mut Vec<Value>,
    clip: &DecodedClip,
    nodes: &HashMap<u32, usize>,
) -> AnimStats {
    let n = clip.tracks.len();
    let count = clip.num_samples;
    let mut stats = AnimStats {
        name: clip.name.clone(),
        ..AnimStats::default()
    };
    // Defensive: `decode_clip` already rejects these, but a malformed clip must never panic.
    let needed = count
        .checked_mul(n)
        .and_then(|x| x.checked_mul(TRANSFORM_STRIDE));
    if count == 0
        || needed.is_none_or(|need| clip.samples.len() < need)
        || validate_timing(count as u32, clip.sample_rate).is_err()
    {
        stats.unmatched_tracks = n;
        return stats;
    }
    let times: Vec<[f32; 1]> = (0..count)
        .map(|s| {
            [if s == 0 {
                0.0
            } else {
                s as f32 / clip.sample_rate
            }]
        })
        .collect();
    stats.duration = times.last().map_or(0.0, |t| t[0]);
    let full_input = builder.floats(&times, "SCALAR", None, true);
    let single_input = builder.floats(&[[0.0f32]], "SCALAR", None, true);
    let mut samplers = Vec::new();
    let mut channels = Vec::new();
    let value = |s: usize, t: usize, k: usize| clip.samples[(s * n + t) * TRANSFORM_STRIDE + k];
    for (t, track) in clip.tracks.iter().enumerate() {
        let Some(&node) = nodes.get(&track.path_hash) else {
            stats.unmatched_tracks += 1;
            continue;
        };
        stats.matched_tracks += 1;
        let mut push = |path: &str, output: usize, constant: bool| {
            samplers.push(json!({"input": if constant { single_input } else { full_input }, "output": output, "interpolation": "LINEAR"}));
            channels.push(
                json!({"sampler": samplers.len() - 1, "target": {"node": node, "path": path}}),
            );
        };
        if track.rotation {
            let mut keys: Vec<[f32; 4]> = (0..count)
                .map(|s| {
                    convert::rotation([
                        value(s, t, 0),
                        value(s, t, 1),
                        value(s, t, 2),
                        value(s, t, 3),
                    ])
                })
                .collect();
            make_continuous(&mut keys);
            let constant = is_constant(&keys, 1e-6);
            let out = builder.floats(
                if constant { &keys[..1] } else { &keys },
                "VEC4",
                None,
                false,
            );
            push("rotation", out, constant);
        }
        if track.position {
            let keys: Vec<[f32; 3]> = (0..count)
                .map(|s| convert::position([value(s, t, 4), value(s, t, 5), value(s, t, 6)]))
                .collect();
            let constant = is_constant(&keys, 1e-6);
            let out = builder.floats(
                if constant { &keys[..1] } else { &keys },
                "VEC3",
                None,
                false,
            );
            push("translation", out, constant);
        }
        if track.scale {
            let keys: Vec<[f32; 3]> = (0..count)
                .map(|s| [value(s, t, 7), value(s, t, 8), value(s, t, 9)])
                .collect();
            let constant = is_constant(&keys, 1e-6);
            let out = builder.floats(
                if constant { &keys[..1] } else { &keys },
                "VEC3",
                None,
                false,
            );
            push("scale", out, constant);
        }
    }
    stats.channels = channels.len();
    if !channels.is_empty() {
        animations.push(json!({"name": clip.name, "samplers": samplers, "channels": channels}));
    }
    stats
}

/// Map path hashes to nodes: the path of each node below `root`, joined with `/` (the root
/// itself is the empty path), hashed like Unity's `TransformBinding` paths.
#[must_use]
pub fn node_path_hashes(nodes: &[Value], root: usize) -> HashMap<u32, usize> {
    let mut out = HashMap::new();
    let mut stack = vec![(root, String::new())];
    while let Some((node, path)) = stack.pop() {
        out.insert(crc32(path.as_bytes()), node);
        for c in nodes[node]
            .get("children")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(c) = c.as_u64().map(|c| c as usize) else {
                continue;
            };
            let name = nodes[c].get("name").and_then(Value::as_str).unwrap_or("");
            let child = if path.is_empty() {
                name.to_string()
            } else {
                format!("{path}/{name}")
            };
            stack.push((c, child));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain_clip(bindings: Value, data: Value, stop: f32) -> Value {
        json!({
            "m_Name": "plain", "m_SampleRate": 2.0,
            "m_ClipBindingConstant": {"genericBindings": bindings},
            "m_MuscleClip": {"m_StartTime": 0.0, "m_StopTime": stop, "m_Clip": {"data": data}},
            "m_AclCompressedBuffer": {"TransformBufferData": []},
        })
    }

    fn binding(attribute: i64, path: u32) -> Value {
        json!({"typeID": 4, "attribute": attribute, "path": path, "isPPtrCurve": 0})
    }

    #[test]
    fn a_plain_clip_reads_streamed_then_dense_then_constant_curves() {
        let w = |x: f32| x.to_bits();
        // One streamed position on path 7: x = 1 + 2t over [0, 1], y and z constant.
        let mut words = vec![w(f32::MIN), 3];
        for (i, v) in [1.0, 5.0, 6.0].into_iter().enumerate() {
            words.extend([i as u32, w(0.0), w(0.0), w(0.0), w(v)]);
        }
        words.extend([w(0.0), 1, 0, w(0.0), w(0.0), w(2.0), w(1.0)]);
        words.extend([w(f32::INFINITY), 0]);
        // One dense rotation on path 7, three frames of 16-bit steps: identity, then a
        // half turn about x, then about y.
        let (mid, top) = (32768u16, 65535u16);
        let frames: [[u16; 4]; 3] = [
            [mid, mid, mid, top],
            [top, mid, mid, mid],
            [mid, top, mid, mid],
        ];
        let steps: Vec<u8> = frames
            .iter()
            .flatten()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        let clip = plain_clip(
            json!([
                binding(1, 7),
                binding(2, 7),
                json!({"typeID": 1, "attribute": 99, "path": 7, "isPPtrCurve": 0}),
                binding(3, 9),
            ]),
            json!({
                "m_StreamedClip": {"curveCount": 3, "data": words},
                "m_DenseClip": {"m_CurveCount": 4, "m_FrameCount": 3, "m_SampleRate": 2.0,
                    "m_BeginTime": 0.0, "m_SampleArray": [], "m_ACLArray": steps,
                    "m_PositionFactor": 3.0, "m_ScaleFactor": 1.0},
                "m_ConstantClip": {"data": [1.0, 2.0, 2.0, 2.0]},
            }),
            1.0,
        );
        // By binding: the streamed position, the dense rotation, the constant float of a
        // GameObject and the constant scale, each with its own width.
        let bound = decode_bound(&clip).unwrap();
        assert_eq!(bound.unscaled, 0);
        let shape: Vec<(u32, i64, u32, usize)> = bound
            .curves
            .iter()
            .map(|c| (c.path, c.type_id, c.attribute, c.width))
            .collect();
        assert_eq!(
            shape,
            [(7, 4, 1, 3), (7, 4, 2, 4), (7, 1, 99, 1), (9, 4, 3, 3)]
        );
        let xs: Vec<f32> = bound.curves[0].values.iter().step_by(3).copied().collect();
        assert!(
            xs.iter()
                .zip([1.0, 2.0, 3.0])
                .all(|(a, b)| (a - b).abs() < 1e-5),
            "{xs:?}"
        );
        assert_eq!(bound.curves[2].values, [1.0; 3]);
        assert_eq!(bound.curves[3].values, [2.0; 9]);
        let d = decode_clip_any(&clip).unwrap();
        assert_eq!((d.num_samples, d.tracks.len()), (3, 2));
        let at =
            |s: usize, t: usize| &d.samples[(s * 2 + t) * TRANSFORM_STRIDE..][..TRANSFORM_STRIDE];
        let seven = d.tracks.iter().position(|t| t.path_hash == 7).unwrap();
        let nine = 1 - seven;
        assert_eq!(&at(0, seven)[4..7], &[1.0, 5.0, 6.0]);
        assert_eq!(&at(1, seven)[4..7], &[2.0, 5.0, 6.0]);
        assert_eq!(&at(2, seven)[4..7], &[3.0, 5.0, 6.0]);
        for (s, axis) in [(0, 3), (1, 0), (2, 1)] {
            let q = &at(s, seven)[0..4];
            for (k, v) in q.iter().enumerate() {
                let want = if k == axis { 1.0 } else { 0.0 };
                assert!((v - want).abs() < 1e-3, "sample {s}: {q:?}");
            }
        }
        assert_eq!(&at(2, nine)[7..10], &[2.0, 2.0, 2.0]);
        assert!(d.tracks[seven].position && d.tracks[seven].rotation && !d.tracks[seven].scale);
    }

    #[test]
    fn a_dense_position_is_scaled_by_its_factor_and_a_streamed_key_is_a_cubic() {
        let w = |x: f32| x.to_bits();
        // Scale on path 7, streamed: x = t³ + 2t² + 3t + 4, y and z without keys.
        let mut words = vec![w(0.0), 1, 0, w(1.0), w(2.0), w(3.0), w(4.0)];
        words.extend([w(f32::INFINITY), 0]);
        // Position on path 7, dense, two frames: (-3, 0, 3) then (3, 0, -3) with factor 3.
        let frames: [[u16; 3]; 2] = [[0, 32768, 65535], [65535, 32768, 0]];
        let steps: Vec<u8> = frames
            .iter()
            .flatten()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        let clip = plain_clip(
            json!([binding(3, 7), binding(1, 7)]),
            json!({
                "m_StreamedClip": {"curveCount": 3, "data": words},
                "m_DenseClip": {"m_CurveCount": 3, "m_FrameCount": 2, "m_SampleRate": 1.0,
                    "m_BeginTime": 0.0, "m_SampleArray": [], "m_ACLArray": steps,
                    "m_PositionFactor": 3.0, "m_ScaleFactor": 1.0},
                "m_ConstantClip": {"data": []},
            }),
            1.0,
        );
        let d = decode_plain(&clip).unwrap();
        let at = |s: usize| &d.samples[s * TRANSFORM_STRIDE..][..TRANSFORM_STRIDE];
        let near = |a: f32, b: f32| (a - b).abs() < 1e-3;
        assert!(near(at(0)[4], -3.0) && near(at(0)[6], 3.0), "{:?}", at(0));
        assert!(near(at(1)[4], 0.0) && near(at(1)[5], 0.0), "{:?}", at(1));
        assert!(near(at(2)[4], 3.0) && near(at(2)[6], -3.0), "{:?}", at(2));
        assert!(near(at(1)[7], 0.125 + 0.5 + 1.5 + 4.0), "{:?}", at(1));
        assert!(near(at(2)[7], 10.0));
        assert_eq!(&at(2)[8..10], &[1.0, 1.0]);
    }

    #[test]
    fn a_property_kept_as_steps_is_counted_because_the_clip_gives_it_no_scale() {
        // A material float and a position, both dense: only the position has a factor.
        let frames: [[u16; 4]; 2] = [[0, 0, 32768, 65535], [65535, 65535, 32768, 0]];
        let steps: Vec<u8> = frames
            .iter()
            .flatten()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        let dense = |floats: Value, steps: Value| {
            plain_clip(
                json!([
                    json!({"typeID": 23, "attribute": 2_292_127_880u32, "path": 11, "isPPtrCurve": 0}),
                    binding(1, 7),
                ]),
                json!({
                    "m_StreamedClip": {"curveCount": 0, "data": []},
                    "m_DenseClip": {"m_CurveCount": 4, "m_FrameCount": 2, "m_SampleRate": 1.0,
                        "m_BeginTime": 0.0, "m_SampleArray": floats, "m_ACLArray": steps,
                        "m_PositionFactor": 3.0, "m_ScaleFactor": 1.0},
                    "m_ConstantClip": {"data": []},
                }),
                1.0,
            )
        };
        let stepped = decode_bound(&dense(json!([]), json!(steps))).unwrap();
        assert_eq!(stepped.unscaled, 1);
        let ends = |c: &BoundCurve| [c.values[0], *c.values.last().unwrap()];
        assert_eq!(ends(&stepped.curves[0]), [-1.0, 1.0]);
        // As floats there is nothing to scale.
        let floats = decode_bound(&dense(
            json!([0.0, 0.0, 0.0, 0.0, 4.0, 1.0, 1.0, 1.0]),
            json!([]),
        ))
        .unwrap();
        assert_eq!(floats.unscaled, 0);
        assert_eq!(ends(&floats.curves[0]), [0.0, 4.0]);
    }

    #[test]
    fn a_streamed_curve_without_slopes_is_stepped_and_one_without_keys_rests() {
        let w = |x: f32| x.to_bits();
        // Curve 0: a float held at 0, then at 0.25 from 0.5 s. Curve 1: the same float
        // easing (a slope). Curves 2-4: a scale with no keys; 5-8: a rotation with none.
        let mut words = vec![w(0.0), 2, 0, 0, 0, 0, w(0.0), 1, 0, 0, w(0.5), w(0.0)];
        words.extend([w(0.5), 2, 0, 0, 0, 0, w(0.25), 1, 0, 0, w(0.5), w(0.25)]);
        words.extend([w(f32::INFINITY), 0]);
        let float = |path: u32| json!({"typeID": 23, "attribute": 2_292_127_880u32, "path": path, "isPPtrCurve": 0});
        let clip = plain_clip(
            json!([float(1), float(2), binding(3, 7), binding(2, 7)]),
            json!({
                "m_StreamedClip": {"curveCount": 9, "data": words},
                "m_DenseClip": {"m_CurveCount": 0, "m_FrameCount": 0, "m_SampleRate": 1.0,
                    "m_BeginTime": 0.0, "m_SampleArray": [], "m_ACLArray": []},
                "m_ConstantClip": {"data": []},
            }),
            1.0,
        );
        let bound = decode_bound(&clip).unwrap();
        let stepped: Vec<bool> = bound.curves.iter().map(|c| c.stepped).collect();
        assert_eq!(stepped, [true, false, false, false]);
        assert_eq!(bound.curves[0].values[0], 0.0);
        assert_eq!(*bound.curves[0].values.last().unwrap(), 0.25);
        // What has no key rests: a scale at one, a rotation at the identity.
        assert!(bound.curves[2].values.iter().all(|v| *v == 1.0));
        assert!(
            bound.curves[3]
                .values
                .chunks(4)
                .all(|q| q == [0.0, 0.0, 0.0, 1.0])
        );
    }

    #[test]
    fn every_binding_of_a_plain_clip_is_read_with_its_class_and_attribute() {
        // A scale, an object reference (a curve of its own, left out) and a material
        // float, all constant.
        let clip = plain_clip(
            json!([
                binding(3, 9),
                json!({"typeID": 23, "attribute": 5, "path": 9, "isPPtrCurve": 1}),
                json!({"typeID": 23, "attribute": 2_292_127_880u32, "path": 11, "isPPtrCurve": 0}),
            ]),
            json!({
                "m_StreamedClip": {"curveCount": 0, "data": []},
                "m_DenseClip": {"m_CurveCount": 0, "m_FrameCount": 0, "m_SampleRate": 2.0,
                    "m_BeginTime": 0.0, "m_SampleArray": [], "m_ACLArray": [],
                    "m_PositionFactor": 1.0, "m_ScaleFactor": 1.0},
                "m_ConstantClip": {"data": [2.0, 3.0, 4.0, 77.0, 0.5]},
            }),
            1.0,
        );
        let d = decode_bound(&clip).unwrap();
        assert_eq!(
            (d.name.as_str(), d.sample_rate, d.num_samples),
            ("plain", 2.0, 3)
        );
        assert_eq!(d.curves.len(), 2);
        let scale = &d.curves[0];
        assert_eq!(
            (scale.path, scale.type_id, scale.attribute, scale.width),
            (9, 4, 3, 3)
        );
        assert_eq!(scale.values, [2.0, 3.0, 4.0].repeat(3));
        let float = &d.curves[1];
        assert_eq!(
            (float.path, float.type_id, float.attribute, float.width),
            (11, 23, 2_292_127_880, 1)
        );
        assert_eq!(float.values, [0.5; 3]);
    }

    #[test]
    fn a_plain_clip_with_absurd_counts_is_refused() {
        let quat = || json!([binding(2, 7)]);
        let huge_streamed = plain_clip(
            quat(),
            json!({"m_StreamedClip": {"curveCount": 1u64 << 44, "data": []}}),
            1.0,
        );
        assert!(decode_plain(&huge_streamed).is_err());
        let huge_dense = plain_clip(
            quat(),
            json!({"m_DenseClip": {"m_CurveCount": 4, "m_FrameCount": 1u64 << 62}}),
            1.0,
        );
        assert!(decode_plain(&huge_dense).is_err());
        let endless = plain_clip(
            quat(),
            json!({"m_ConstantClip": {"data": [0, 0, 0, 1]}}),
            3e38,
        );
        assert!(decode_plain(&endless).is_err_and(|e| e.contains("too long")));
    }

    #[test]
    fn a_plain_clip_whose_curves_do_not_add_up_is_refused() {
        let clip = plain_clip(
            json!([binding(1, 7)]),
            json!({"m_StreamedClip": {"curveCount": 0, "data": []},
                "m_DenseClip": {"m_CurveCount": 0, "m_FrameCount": 0},
                "m_ConstantClip": {"data": [1.0, 2.0]}}),
            1.0,
        );
        assert!(decode_plain(&clip).is_err_and(|e| e.contains("curves")));
        let unknown = plain_clip(
            json!([binding(9, 7)]),
            json!({"m_ConstantClip": {"data": [0.0, 0.0, 0.0]}}),
            1.0,
        );
        assert!(decode_plain(&unknown).is_err_and(|e| e.contains("not supported")));
    }

    #[test]
    fn a_plain_clip_turns_euler_degrees_into_a_rotation() {
        let clip = plain_clip(
            json!([binding(4, 7)]),
            json!({"m_ConstantClip": {"data": [30.0, 40.0, 50.0]}}),
            0.0,
        );
        let d = decode_plain(&clip).unwrap();
        assert!(d.tracks[0].rotation && !d.tracks[0].position);
        let want = [0.36004, 0.19663, 0.30337, 0.86004];
        for (got, want) in d.samples[0..4].iter().zip(want) {
            assert!((got - want).abs() < 1e-4, "{:?}", &d.samples[0..4]);
        }
    }
}
