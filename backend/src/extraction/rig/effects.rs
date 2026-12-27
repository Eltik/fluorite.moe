//! Particle effects: a Unity effect prefab (a Transform tree of `ParticleSystem`s with their
//! renderers and materials) written as one GLB for the Studio's particle player.
//!
//! The GLB carries no scene to draw. Its `asset.extras.effect` holds the prefab as data:
//! `nodes` (the Transform tree), `systems` (each particle system's enabled modules, as Unity
//! serialises them, with its renderer) and `materials` (shader name, keywords, floats,
//! colours and texture slots). Textures are the document's glTF textures and particle meshes
//! its glTF meshes, both named by index from the data. Everything stays in Unity's
//! left-handed space: the player mirrors the whole effect once, where it mounts it.
//!
//! A node may also carry a plain mesh (`mesh`: a MeshFilter with its MeshRenderer's
//! materials) or a skinned one (`skinned`: the same, with `skin`: the nodes that are its
//! bones and each bone's bind pose, sixteen numbers a bone, column by column), and the effect the clips its script plays over it (`anims`): one start, loop
//! and end clip per animated root, each a list of sampled tracks that move a node, show or
//! hide it, or change a property of its material. A node with an Animator and no script of
//! its own plays its controller's clip the same way: as the loop clip when the clip loops,
//! else as the start clip.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use super::anim::{self, BoundCurve};
use super::builtin;
use super::export::{ExportOptions, Exporter, ObjRef};
use super::gltf::ARRAY_BUFFER;
use super::material::{self, TextureRole};
use super::skin;
use super::store::CabSource;

const CLASS_PARTICLE_SYSTEM: i32 = 198;
const CLASS_PARTICLE_RENDERER: i32 = 199;
const CLASS_MATERIAL: i32 = 21;
const CLASS_MONO_BEHAVIOUR: i32 = 114;
const CLASS_GAME_OBJECT: i64 = 1;
const CLASS_TRANSFORM: i64 = 4;
const CLASS_MESH_RENDERER: i32 = 23;
const CLASS_MESH_FILTER: i32 = 33;
const CLASS_SKINNED_MESH_RENDERER: i32 = 137;
const CLASS_ANIMATOR: i32 = 95;
const CLASS_CONTROLLER: i32 = 91;
/// The clips an effect's script plays, in the order it plays them.
const CLIP_SLOTS: [(&str, &str); 3] = [
    ("start", "startAnimationClip"),
    ("loop", "loopAnimationClip"),
    ("end", "endAnimationClip"),
];

/// Version of the `effect` data, for the player to refuse what it does not know.
pub const FORMAT: u32 = 1;

/// Most nodes one effect may hold (the largest in the game has under 200).
const MAX_NODES: usize = 2000;

/// Renderer fields the player reads.
const RENDERER_FIELDS: &[&str] = &[
    "m_Enabled",
    "m_RenderMode",
    "m_RenderAlignment",
    "m_SortMode",
    "m_LengthScale",
    "m_VelocityScale",
    "m_CameraVelocityScale",
    "m_NormalDirection",
    "m_MinParticleSize",
    "m_MaxParticleSize",
    "m_Pivot",
    "m_Flip",
    "m_AllowRoll",
    "m_SortingFudge",
    "m_SortingOrder",
    "m_UseCustomVertexStreams",
    "m_VertexStreams",
];

/// What an export found, for the caller's summary.
#[derive(Debug, Default, Clone)]
pub struct Stats {
    pub systems: usize,
    pub materials: usize,
    pub textures: usize,
    pub meshes: usize,
}

struct Walk<'a, 'b> {
    exp: Exporter<'a>,
    nodes: Vec<Value>,
    systems: Vec<Value>,
    /// ParticleSystem object → index in `systems`, for sub-emitter references.
    system_of: HashMap<ObjRef, usize>,
    materials: Vec<Value>,
    material_of: HashMap<ObjRef, usize>,
    mesh_of: HashMap<ObjRef, Option<usize>>,
    /// The engine's own primitive, by its id there → its glTF mesh.
    builtin_of: HashMap<i64, Option<usize>>,
    /// glTF mesh → how many indices each of its submeshes has, in order.
    parts_of: HashMap<usize, Vec<usize>>,
    /// The effect's own timing, from the component on its root.
    logic: Option<Value>,
    /// Per animated node: the script's clip references, in `CLIP_SLOTS` order.
    clips: Vec<(usize, [Option<ObjRef>; 3])>,
    mesh_nodes: usize,
    /// Transform object → index in `nodes`, for a skin's bones.
    node_of: HashMap<ObjRef, usize>,
    /// Per skinned node: its bones as Transform references and their bind poses, until
    /// every node is known (see `link`).
    skins: Vec<(usize, Vec<Option<ObjRef>>, Vec<f32>)>,
    warnings: &'b mut Vec<String>,
}

/// The timing an effect's root component (`effectLogicCfg`) gives it: how long after it is
/// played it starts, how long it then lasts (zero or less: as long as it is played) and
/// whether it starts over.
fn logic(behaviour: &Value) -> Option<Value> {
    let cfg = behaviour.get("effectLogicCfg")?;
    let num = |k: &str| cfg.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    let flag = |k: &str| match cfg.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(v) => v.as_i64().unwrap_or(0) != 0,
        None => false,
    };
    Some(json!({
        "delay": num("delay").max(0.0),
        "duration": num("duration"),
        "loop": flag("isLoop"),
    }))
}

fn xyz(v: Option<&Value>, default: f64) -> [f64; 3] {
    let get = |k: &str| {
        v.and_then(|v| v.get(k))
            .and_then(Value::as_f64)
            .unwrap_or(default)
    };
    [get("x"), get("y"), get("z")]
}

fn is_pptr(v: &Value) -> bool {
    v.as_object()
        .is_some_and(|o| o.len() == 2 && o.contains_key("m_FileID") && o.contains_key("m_PathID"))
}

/// A module as the player gets it: object references dropped (the ones it needs are put
/// back as indices by the caller).
fn without_pptrs(v: &Value) -> Value {
    match v {
        Value::Object(o) => Value::Object(
            o.iter()
                .filter(|(_, v)| !is_pptr(v))
                .map(|(k, v)| (k.clone(), without_pptrs(v)))
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.iter().map(without_pptrs).collect()),
        other => other.clone(),
    }
}

/// The parts of a ParticleSystem the player needs: its scalar settings and enabled modules.
#[must_use]
pub fn pruned_system(ps: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(fields) = ps.as_object() else {
        return out;
    };
    for (key, value) in fields {
        if is_pptr(value) || key.starts_with("m_") {
            continue;
        }
        if value.get("enabled").and_then(Value::as_bool) != Some(false) {
            out.insert(key.clone(), without_pptrs(value));
        }
    }
    out
}

/// How many indices each submesh has, in the order `primitive` lays them end to end.
fn part_sizes(mesh: &crate::extraction::mesh::DecodedMesh) -> Vec<usize> {
    mesh.submeshes.iter().map(Vec::len).collect()
}

/// What a node's renderer draws. `parts` is how many indices each submesh of the mesh has:
/// the renderer's materials go to them one by one, and a material past the last submesh
/// draws that one again. It is written for one submesh too, so a reader can tell such a
/// mesh from a file written before the sizes were.
fn mesh_entry(
    mesh: usize,
    materials: Vec<Value>,
    enabled: bool,
    parts_of: &HashMap<usize, Vec<usize>>,
) -> Value {
    let mut entry = json!({"mesh": mesh, "materials": materials, "enabled": enabled});
    if let Some(parts) = parts_of.get(&mesh) {
        entry["parts"] = json!(parts);
    }
    entry
}

/// Adds a mesh of one primitive to the document and notes its submesh sizes under the
/// index it got, where `mesh_entry` looks for them.
fn add_mesh(
    meshes: &mut Vec<Value>,
    parts_of: &mut HashMap<usize, Vec<usize>>,
    mesh: &crate::extraction::mesh::DecodedMesh,
    attributes: Map<String, Value>,
    indices: usize,
) -> usize {
    meshes.push(json!({
        "name": mesh.name,
        "primitives": [{"attributes": attributes, "indices": indices, "mode": 4}],
    }));
    let made = meshes.len() - 1;
    parts_of.insert(made, part_sizes(mesh));
    made
}

/// A mesh's vertex attributes and the indices of all its submeshes as one primitive. None
/// for a mesh with nothing to draw.
fn primitive(
    b: &mut super::gltf::Builder,
    mesh: &crate::extraction::mesh::DecodedMesh,
) -> Option<(Map<String, Value>, usize)> {
    let indices: Vec<u32> = mesh.submeshes.iter().flatten().copied().collect();
    if mesh.positions.is_empty() || indices.is_empty() {
        return None;
    }
    let count = mesh.positions.len();
    let mut attributes = Map::new();
    attributes.insert(
        "POSITION".into(),
        json!(b.floats(&mesh.positions, "VEC3", Some(ARRAY_BUFFER), true)),
    );
    if let Some(n) = mesh.normals.as_ref().filter(|n| n.len() == count) {
        attributes.insert(
            "NORMAL".into(),
            json!(b.floats(n, "VEC3", Some(ARRAY_BUFFER), false)),
        );
    }
    for (set, uv) in mesh.uvs.iter().take(2).enumerate() {
        if uv.len() == count {
            attributes.insert(
                format!("TEXCOORD_{set}"),
                json!(b.floats(uv, "VEC2", Some(ARRAY_BUFFER), false)),
            );
        }
    }
    if let Some(c) = mesh.colors.as_ref().filter(|c| c.len() == count) {
        attributes.insert(
            "COLOR_0".into(),
            json!(b.floats(c, "VEC4", Some(ARRAY_BUFFER), false)),
        );
    }
    Some((attributes, b.indices(&indices)))
}

/// Bone influences with every one on a bone past `bones` dropped, the rest of its vertex
/// scaled back to a whole.
fn bound_influences(
    joints: &[[u16; 4]],
    weights: &[[f32; 4]],
    bones: usize,
) -> (Vec<[u16; 4]>, Vec<[f32; 4]>) {
    let mut joints = joints.to_vec();
    let mut weights = weights.to_vec();
    for (j, w) in joints.iter_mut().zip(weights.iter_mut()) {
        let mut dropped = false;
        for k in 0..4 {
            if usize::from(j[k]) >= bones {
                j[k] = 0;
                w[k] = 0.0;
                dropped = true;
            }
        }
        let sum: f32 = w.iter().sum();
        if dropped && sum > 0.0 {
            w.iter_mut().for_each(|x| *x /= sum);
        }
    }
    (joints, weights)
}

/// Unity bind poses as one list, sixteen numbers a bone, column by column.
fn flat_poses(poses: &[super::convert::RowMajor]) -> Vec<f32> {
    let mut out = Vec::with_capacity(poses.len() * 16);
    for m in poses {
        for c in 0..4 {
            for row in m {
                out.push(row[c]);
            }
        }
    }
    out
}

/// The node of each of a skin's `count` bones, and how many were not among the effect's
/// nodes: such a bone follows `own`, the skinned node itself.
fn skin_joints(
    bones: &[Option<ObjRef>],
    node_of: &HashMap<ObjRef, usize>,
    own: usize,
    count: usize,
) -> (Vec<usize>, usize) {
    let mut missing = 0;
    let joints = (0..count)
        .map(|i| {
            bones
                .get(i)
                .copied()
                .flatten()
                .and_then(|b| node_of.get(&b).copied())
                .unwrap_or_else(|| {
                    missing += 1;
                    own
                })
        })
        .collect();
    (joints, missing)
}

/// An Animator's own clip in the slots of `CLIP_SLOTS`.
fn animator_slots(clip: ObjRef, loops: bool) -> [Option<ObjRef>; 3] {
    if loops {
        [None, Some(clip), None]
    } else {
        [Some(clip), None, None]
    }
}

/// Whether an Animator is switched on. One that does not say is.
fn animator_plays(animator: &Value) -> bool {
    let on = animator.get("m_Enabled");
    on.and_then(Value::as_i64) != Some(0) && on.and_then(Value::as_bool) != Some(false)
}

/// The clip pointers of an animator controller, each once: a controller lists a clip
/// once per state that plays it.
fn controller_clips(controller: &Value) -> Vec<&Value> {
    let mut out: Vec<&Value> = Vec::new();
    for p in controller
        .get("m_AnimationClips")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

impl Walk<'_, '_> {
    fn visit(&mut self, t: ObjRef, parent: Option<usize>, depth: usize) {
        if depth > 64 || self.nodes.len() >= MAX_NODES {
            let said = "effect hierarchy too large; truncated";
            if !self.warnings.iter().any(|w| w == said) {
                self.warnings.push(said.into());
            }
            return;
        }
        let Some((_, tr)) = self.exp.read(t) else {
            return;
        };
        let go_ref = self.exp.resolve(t.file, tr.get("m_GameObject"));
        let go = go_ref.and_then(|g| self.exp.read(g)).map(|(_, v)| v);
        let name = go
            .as_ref()
            .and_then(|g| g.get("m_Name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let active = go
            .as_ref()
            .and_then(|g| g.get("m_IsActive"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let r = tr.get("m_LocalRotation");
        let q = |k: &str, d: f64| {
            r.and_then(|r| r.get(k))
                .and_then(Value::as_f64)
                .unwrap_or(d)
        };
        let index = self.nodes.len();
        self.node_of.insert(t, index);
        self.nodes.push(json!({
            "name": name,
            "parent": parent,
            "active": active,
            "t": xyz(tr.get("m_LocalPosition"), 0.0),
            "r": [q("x", 0.0), q("y", 0.0), q("z", 0.0), q("w", 1.0)],
            "s": xyz(tr.get("m_LocalScale"), 1.0),
        }));
        let components: Vec<ObjRef> = go
            .as_ref()
            .and_then(|g| g.get("m_Component"))
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|c| self.exp.resolve(t.file, c.get("component")))
                    .collect()
            })
            .unwrap_or_default();
        let mut system = None;
        let mut renderer = None;
        let mut filter = None;
        let mut drawn = None;
        let mut animator = None;
        let mut skinned = None;
        let mut scripted = false;
        for c in components {
            match self.exp.class_of(c) {
                Some(CLASS_PARTICLE_SYSTEM) => system = Some(c),
                Some(CLASS_PARTICLE_RENDERER) => renderer = Some(c),
                Some(CLASS_MESH_FILTER) => filter = Some(c),
                Some(CLASS_MESH_RENDERER) => drawn = Some(c),
                Some(CLASS_ANIMATOR) => animator = Some(c),
                Some(CLASS_SKINNED_MESH_RENDERER) => skinned = Some(c),
                Some(CLASS_MONO_BEHAVIOUR) => {
                    let Some((_, b)) = self.exp.read(c) else {
                        continue;
                    };
                    if parent.is_none() && self.logic.is_none() {
                        self.logic = logic(&b);
                    }
                    if b.get(CLIP_SLOTS[0].1).is_some() {
                        let refs = CLIP_SLOTS.map(|(_, key)| self.exp.resolve(c.file, b.get(key)));
                        if refs.iter().any(Option::is_some) {
                            self.clips.push((index, refs));
                            scripted = true;
                        }
                    }
                }
                _ => {}
            }
        }
        // A script's clips play through the Animator beside it: that one is not a second
        // player.
        if !scripted
            && let Some(a) = animator
            && let Some(refs) = self.animator_clip(a, name)
        {
            self.clips.push((index, refs));
        }
        if let (Some(f), Some(d)) = (filter, drawn)
            && let Some((_, fv)) = self.exp.read(f)
            && let Some((_, dv)) = self.exp.read(d)
            && let Some(mesh) = self.mesh_at(f.file, fv.get("m_Mesh"))
        {
            let materials = self.material_list(d.file, &dv);
            self.nodes[index]["mesh"] = mesh_entry(
                mesh,
                materials,
                dv.get("m_Enabled").and_then(Value::as_bool).unwrap_or(true),
                &self.parts_of,
            );
            self.mesh_nodes += 1;
        }
        if let Some(s) = skinned
            && let Some((_, sv)) = self.exp.read(s)
            && let Some((mesh, poses)) = self
                .exp
                .resolve(s.file, sv.get("m_Mesh"))
                .and_then(|m| self.skinned_mesh(m))
        {
            let bones = sv
                .get("m_Bones")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .map(|b| self.exp.resolve(s.file, Some(b)))
                        .collect()
                })
                .unwrap_or_default();
            let materials = self.material_list(s.file, &sv);
            // Under a key of its own: a player from before skins would draw `mesh` unbound.
            self.nodes[index]["skinned"] = mesh_entry(
                mesh,
                materials,
                sv.get("m_Enabled").and_then(Value::as_bool).unwrap_or(true),
                &self.parts_of,
            );
            self.skins.push((index, bones, poses));
            self.mesh_nodes += 1;
        }
        if let Some(sref) = system
            && let Some((_, ps)) = self.exp.read(sref)
        {
            let mut doc = pruned_system(&ps);
            doc.insert("node".into(), json!(index));
            // Kept as object references until every system is known (see `link`).
            if let Some(subs) = ps
                .pointer("/SubModule/subEmitters")
                .and_then(Value::as_array)
                && doc.contains_key("SubModule")
            {
                let refs: Vec<Value> = subs
                    .iter()
                    .map(|s| {
                        let target = self.exp.resolve(sref.file, s.get("emitter"));
                        json!({
                            "file": target.map(|t| t.file),
                            "pathId": target.map(|t| t.path_id.to_string()),
                            "type": s.get("type"),
                            "properties": s.get("properties"),
                            "emitProbability": s.get("emitProbability"),
                        })
                    })
                    .collect();
                doc.insert("subEmitters".into(), Value::Array(refs));
            }
            if doc.contains_key("ShapeModule")
                && let Some(mesh) = self
                    .exp
                    .resolve(sref.file, ps.pointer("/ShapeModule/m_Mesh"))
            {
                doc.insert("shapeMesh".into(), json!(self.mesh(mesh)));
            }
            if let Some(rref) = renderer
                && let Some((_, rv)) = self.exp.read(rref)
            {
                doc.insert("renderer".into(), self.renderer(rref.file, &rv));
            }
            self.system_of.insert(sref, self.systems.len());
            self.systems.push(Value::Object(doc));
        }
        let children: Vec<ObjRef> = tr
            .get("m_Children")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|c| self.exp.resolve(t.file, Some(c)))
                    .collect()
            })
            .unwrap_or_default();
        for child in children {
            self.visit(child, Some(index), depth + 1);
        }
    }

    fn renderer(&mut self, file: usize, rv: &Value) -> Value {
        let mut out = Map::new();
        for key in RENDERER_FIELDS {
            if let Some(v) = rv.get(*key) {
                out.insert((*key).to_string(), v.clone());
            }
        }
        let materials = self.material_list(file, rv);
        out.insert("materials".into(), Value::Array(materials));
        let mut meshes = Vec::new();
        for key in ["m_Mesh", "m_Mesh1", "m_Mesh2", "m_Mesh3"] {
            if let Some(m) = self.mesh_at(file, rv.get(key)) {
                meshes.push(json!(m));
            }
        }
        out.insert("meshes".into(), Value::Array(meshes));
        Value::Object(out)
    }

    /// A renderer's materials as indices into `materials`; null where one cannot be read.
    fn material_list(&mut self, file: usize, renderer: &Value) -> Vec<Value> {
        renderer
            .get("m_Materials")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .map(|m| {
                        let mref = self.exp.resolve(file, Some(m));
                        json!(mref.and_then(|m| self.material(m)))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The clip an enabled Animator plays on its own, in the slot it plays it: the loop slot
    /// when the clip loops, else the start slot. A controller with several clips plays its
    /// first.
    fn animator_clip(&mut self, animator: ObjRef, node: &str) -> Option<[Option<ObjRef>; 3]> {
        let (_, a) = self.exp.read(animator)?;
        if !animator_plays(&a) {
            return None;
        }
        let silent = a.pointer("/m_Controller/m_PathID").and_then(Value::as_i64) == Some(0);
        let read = self
            .exp
            .resolve(animator.file, a.get("m_Controller"))
            .and_then(|c| Some((c, self.exp.read(c)?)));
        let Some((ctrl, (class, controller))) = read else {
            if !silent {
                self.warnings
                    .push(format!("animator on {node}: its controller is not stored"));
            }
            return None;
        };
        if class != CLASS_CONTROLLER {
            self.warnings.push(format!(
                "animator on {node}: a controller of class {class} is not played"
            ));
            return None;
        }
        let mut clips: Vec<ObjRef> = Vec::new();
        for p in controller_clips(&controller) {
            if let Some(c) = self.exp.resolve(ctrl.file, Some(p)) {
                clips.push(c);
            }
        }
        let first = *clips.first()?;
        if clips.len() > 1 {
            self.warnings.push(format!(
                "animator on {node}: {} clips, the first is played",
                clips.len()
            ));
        }
        let Some((_, clip)) = self.exp.read(first) else {
            self.warnings
                .push(format!("animator on {node}: its clip is not stored"));
            return None;
        };
        Some(animator_slots(first, super::clips::clip_loops(&clip)))
    }

    /// The clips each animated node's script plays, decoded into tracks on the effect's
    /// nodes.
    fn anims(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        for (root, refs) in std::mem::take(&mut self.clips) {
            let paths = node_paths(&self.nodes, root);
            let mut entry = Map::new();
            entry.insert("node".into(), json!(root));
            for ((slot, _), clip) in CLIP_SLOTS.iter().zip(refs) {
                let Some((_, clip)) = clip.and_then(|c| self.exp.read(c)) else {
                    continue;
                };
                match anim::decode_bound(&clip) {
                    Ok(bound) => {
                        let mut tracks = Vec::new();
                        let mut unbound = 0usize;
                        for curve in &bound.curves {
                            let target = paths.get(&curve.path).copied().and_then(|node| {
                                let names = self.property_names(node);
                                track(curve, node, &names)
                            });
                            match target {
                                Some(t) => tracks.push(t),
                                None => unbound += 1,
                            }
                        }
                        if switches_particles(&self.nodes, &self.systems, &tracks) {
                            self.warnings.push(format!(
                                "clip {}: switches a node with particles; the Studio plays them \
                                 from the effect's start, not from when the node comes on",
                                bound.name
                            ));
                        }
                        let switches: Vec<&str> = tracks
                            .iter()
                            .filter_map(|t| t["name"].as_str())
                            .filter(|n| SHADER_SWITCHES.contains(n))
                            .collect();
                        if !switches.is_empty() {
                            self.warnings.push(format!(
                                "clip {}: animates {}, which the Studio's shader is built \
                                 with and does not change while it plays",
                                bound.name,
                                switches.join(", ")
                            ));
                        }
                        if bound.unscaled > 0 {
                            self.warnings.push(format!(
                                "clip {}: {} curve(s) off a transform are kept as steps with \
                                 no scale of their own; read over -1 to 1",
                                bound.name, bound.unscaled
                            ));
                        }
                        if unbound > 0 {
                            self.warnings.push(format!(
                                "clip {}: {unbound} of {} curve(s) animate what is not exported",
                                bound.name,
                                bound.curves.len()
                            ));
                        }
                        entry.insert(
                            (*slot).to_string(),
                            json!({
                                "name": bound.name,
                                "rate": bound.sample_rate,
                                "samples": bound.num_samples,
                                "tracks": tracks,
                            }),
                        );
                    }
                    Err(e) => {
                        let name = clip.get("m_Name").and_then(Value::as_str).unwrap_or("");
                        self.warnings.push(format!("clip {name}: {e}"));
                    }
                }
            }
            if entry.len() > 1 {
                out.push(Value::Object(entry));
            }
        }
        out
    }

    /// The material properties a curve on `node` can name: `(name, kind)` over the
    /// materials of its mesh or of its particle system.
    fn property_names(&self, node: usize) -> Vec<(String, PropertyKind)> {
        let mut materials: Vec<usize> = Vec::new();
        let mut list = |v: Option<&Value>| {
            for m in v.and_then(Value::as_array).into_iter().flatten() {
                if let Some(i) = m.as_u64() {
                    materials.push(i as usize);
                }
            }
        };
        list(self.nodes[node].pointer("/mesh/materials"));
        list(self.nodes[node].pointer("/skinned/materials"));
        for system in &self.systems {
            if system.get("node").and_then(Value::as_u64) == Some(node as u64) {
                list(system.pointer("/renderer/materials"));
            }
        }
        let mut out = Vec::new();
        for i in materials {
            let Some(m) = self.materials.get(i) else {
                continue;
            };
            for (key, kind) in [
                ("floats", PropertyKind::Float),
                ("colors", PropertyKind::Vector),
                ("textures", PropertyKind::Tiling),
            ] {
                for name in m.get(key).and_then(Value::as_object).into_iter().flatten() {
                    out.push((name.0.clone(), kind));
                }
            }
        }
        out
    }

    fn material(&mut self, mref: ObjRef) -> Option<usize> {
        if let Some(&i) = self.material_of.get(&mref) {
            return Some(i);
        }
        let (class, m) = self.exp.read(mref)?;
        if class != CLASS_MATERIAL {
            return None;
        }
        let shader = self
            .exp
            .resolve(mref.file, m.get("m_Shader"))
            .and_then(|s| material::shader_name(&mut self.exp, s));
        let props = m.get("m_SavedProperties");
        let mut textures = Map::new();
        if let Some(envs) = props
            .and_then(|p| p.get("m_TexEnvs"))
            .and_then(Value::as_object)
        {
            for (slot, env) in envs {
                let Some(tref) = self.exp.resolve(mref.file, env.get("m_Texture")) else {
                    continue;
                };
                let name = self.exp.peek_name(tref).unwrap_or_default();
                // Colour role: sized and encoded like any picture, never reinterpreted.
                let index = material::texture_index(&mut self.exp, tref, TextureRole::BaseColor);
                let stored = self.exp.read_prefix(tref, &["m_TextureSettings"]);
                textures.insert(
                    slot.clone(),
                    texture_entry(index, &name, stored.as_ref(), env),
                );
            }
        }
        let index = self.materials.len();
        self.materials.push(json!({
            "name": m.get("m_Name"),
            "shader": shader,
            // Never null: the player indexes these.
            "keywords": m.get("m_ValidKeywords").cloned().unwrap_or_else(|| json!([])),
            "queue": m.get("m_CustomRenderQueue").and_then(Value::as_i64).unwrap_or(-1),
            "floats": props
                .and_then(|p| p.get("m_Floats"))
                .cloned()
                .unwrap_or_else(|| json!({})),
            "colors": material::color_arrays(props.and_then(|p| p.get("m_Colors"))),
            "textures": textures,
        }));
        self.material_of.insert(mref, index);
        Some(index)
    }

    /// The glTF mesh a mesh pointer in `file` leads to: a stored mesh, or one of the
    /// engine's own primitives, which no bundle carries.
    fn mesh_at(&mut self, file: usize, pointer: Option<&Value>) -> Option<usize> {
        if let Some(m) = self.exp.resolve(file, pointer) {
            return self.mesh(m);
        }
        let (path, id) = self.exp.external_target(file, pointer)?;
        if !path.eq_ignore_ascii_case(builtin::DEFAULT_RESOURCES) {
            return None;
        }
        if let Some(&cached) = self.builtin_of.get(&id) {
            return cached;
        }
        let made = match builtin::mesh(&path, id) {
            Some(mesh) => self.push_mesh(&mesh),
            None => {
                self.warnings.push(format!(
                    "built-in mesh {id} is not made; what draws it is left out"
                ));
                None
            }
        };
        self.builtin_of.insert(id, made);
        made
    }

    fn push_mesh(&mut self, mesh: &crate::extraction::mesh::DecodedMesh) -> Option<usize> {
        let (attributes, indices) = primitive(&mut self.exp.builder, mesh)?;
        Some(add_mesh(
            &mut self.exp.builder.meshes,
            &mut self.parts_of,
            mesh,
            attributes,
            indices,
        ))
    }

    /// A particle mesh as a glTF mesh, in Unity space, every submesh in one primitive.
    fn mesh(&mut self, mref: ObjRef) -> Option<usize> {
        if let Some(&cached) = self.mesh_of.get(&mref) {
            return cached;
        }
        let made = self
            .exp
            .decode(mref)
            .and_then(|(_, mesh)| self.push_mesh(&mesh));
        self.mesh_of.insert(mref, made);
        made
    }

    /// A skinned renderer's mesh with its bone weights, and its bind poses flattened column
    /// by column. None when the mesh has no weights or no bind pose.
    fn skinned_mesh(&mut self, mref: ObjRef) -> Option<(usize, Vec<f32>)> {
        let (value, mesh) = self.exp.decode(mref)?;
        let poses = skin::bind_poses(&value);
        let weights = match skin::decode_skin_weights(&value, &self.exp.src.files.resources) {
            Ok(Some(w)) if !poses.is_empty() && w.joints.len() == mesh.positions.len() => w,
            Ok(_) => {
                self.warnings.push(format!(
                    "skinned mesh {}: left out, no bind poses or no weight for every vertex",
                    mesh.name
                ));
                return None;
            }
            Err(e) => {
                self.warnings
                    .push(format!("skinned mesh {}: {e}", mesh.name));
                return None;
            }
        };
        let (joints, weights) = bound_influences(&weights.joints, &weights.weights, poses.len());
        let (mut attributes, indices) = primitive(&mut self.exp.builder, &mesh)?;
        let b = &mut self.exp.builder;
        attributes.insert("JOINTS_0".into(), json!(b.joints(&joints, poses.len())));
        attributes.insert(
            "WEIGHTS_0".into(),
            json!(b.floats(&weights, "VEC4", Some(ARRAY_BUFFER), false)),
        );
        let made = add_mesh(
            &mut self.exp.builder.meshes,
            &mut self.parts_of,
            &mesh,
            attributes,
            indices,
        );
        Some((made, flat_poses(&poses)))
    }

    /// Turn the sub-emitter object references into system indices.
    fn link(&mut self) {
        for (node, bones, poses) in std::mem::take(&mut self.skins) {
            let (joints, missing) = skin_joints(&bones, &self.node_of, node, poses.len() / 16);
            if missing > 0 {
                self.warnings.push(format!(
                    "skinned mesh on {}: {missing} bone(s) outside the effect follow its own node",
                    self.nodes[node]["name"].as_str().unwrap_or("")
                ));
            }
            self.nodes[node]["skinned"]["skin"] = json!({"joints": joints, "inverse": poses});
        }
        let lookup: HashMap<(usize, String), usize> = self
            .system_of
            .iter()
            .map(|(r, i)| ((r.file, r.path_id.to_string()), *i))
            .collect();
        for system in &mut self.systems {
            let Some(subs) = system.get_mut("subEmitters").and_then(Value::as_array_mut) else {
                continue;
            };
            for sub in subs.iter_mut() {
                let key = sub
                    .get("file")
                    .and_then(Value::as_u64)
                    .zip(sub.get("pathId").and_then(Value::as_str))
                    .map(|(f, p)| (f as usize, p.to_string()));
                let index = key.and_then(|k| lookup.get(&k).copied());
                if let Some(o) = sub.as_object_mut() {
                    o.remove("file");
                    o.remove("pathId");
                    o.insert("system".into(), json!(index));
                }
            }
        }
    }
}

/// What kind of material property a curve changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PropertyKind {
    Float,
    /// A colour or vector: one of its four components.
    Vector,
    /// A texture's tiling (components 0, 1) and offset (2, 3).
    Tiling,
}

/// The CRC32 of each node's path below `root` (names joined by `/`, the root itself the
/// empty path), which is how a clip names what it animates.
fn node_paths(nodes: &[Value], root: usize) -> HashMap<u32, usize> {
    let mut out = HashMap::new();
    for index in 0..nodes.len() {
        let mut names: Vec<&str> = Vec::new();
        let mut at = index;
        // A node's parent comes before it; the bound guards data that says otherwise.
        let mut left = nodes.len();
        while at != root {
            names.push(nodes[at].get("name").and_then(Value::as_str).unwrap_or(""));
            let Some(parent) = nodes[at].get("parent").and_then(Value::as_u64) else {
                break;
            };
            at = parent as usize;
            left -= 1;
            if at >= nodes.len() || left == 0 {
                break;
            }
        }
        if at != root {
            continue;
        }
        names.reverse();
        out.entry(anim::crc32(names.join("/").as_bytes()))
            .or_insert(index);
    }
    out
}

/// A material property binding names its property by the low 28 bits of the CRC32 of the
/// property's name (a texture's tiling: the name with `_ST`), and a vector's component in
/// the two bits above.
fn property(attribute: u32, names: &[(String, PropertyKind)]) -> Option<(&str, PropertyKind, u32)> {
    const NAME: u32 = 0x0FFF_FFFF;
    names.iter().find_map(|(name, kind)| {
        let hashed = match kind {
            PropertyKind::Tiling => anim::crc32(format!("{name}_ST").as_bytes()),
            _ => anim::crc32(name.as_bytes()),
        };
        (hashed & NAME == attribute & NAME).then_some((name.as_str(), *kind, (attribute >> 28) & 3))
    })
}

/// One curve of a clip as a track on `node`; `None` for what the player has no use for.
/// A track's values run sample by sample, or hold one sample when the curve never changes.
/// Material switches the Studio's effect shader is compiled with: a clip that animates one
/// changes nothing there.
const SHADER_SWITCHES: &[&str] = &[
    "_UseDissolve",
    "_UseBlend",
    "_UseFresnel",
    "_UseMainTexAsAlpha",
];

/// Whether a clip's `active` track sits on a particle system's node or above it. Unity
/// starts such a system over when the node comes on; the player does not.
fn switches_particles(nodes: &[Value], systems: &[Value], tracks: &[Value]) -> bool {
    let switched: Vec<u64> = tracks
        .iter()
        .filter(|t| t["prop"] == "active")
        .filter_map(|t| t["node"].as_u64())
        .collect();
    systems.iter().any(|system| {
        let mut at = system["node"].as_u64();
        for _ in 0..=nodes.len() {
            let Some(i) = at else { break };
            if switched.contains(&i) {
                return true;
            }
            at = nodes.get(i as usize).and_then(|n| n["parent"].as_u64());
        }
        false
    })
}

fn track(curve: &BoundCurve, node: usize, names: &[(String, PropertyKind)]) -> Option<Value> {
    let mut out = Map::new();
    out.insert("node".into(), json!(node));
    let renderer = [
        i64::from(CLASS_MESH_RENDERER),
        i64::from(CLASS_SKINNED_MESH_RENDERER),
        i64::from(CLASS_PARTICLE_RENDERER),
    ]
    .contains(&curve.type_id);
    if curve.type_id == CLASS_TRANSFORM {
        let prop = match curve.attribute {
            1 => "t",
            2 => "r",
            3 => "s",
            _ => return None,
        };
        out.insert("prop".into(), json!(prop));
    } else if curve.type_id == CLASS_GAME_OBJECT && curve.attribute == anim::crc32(b"m_IsActive") {
        out.insert("prop".into(), json!("active"));
    } else if renderer && curve.attribute == anim::crc32(b"m_Enabled") {
        out.insert("prop".into(), json!("enabled"));
    } else if renderer {
        let (name, kind, channel) = property(curve.attribute, names)?;
        let prop = match kind {
            PropertyKind::Float => "float",
            PropertyKind::Vector => "vector",
            PropertyKind::Tiling => "tiling",
        };
        out.insert("prop".into(), json!(prop));
        out.insert("name".into(), json!(name));
        if kind != PropertyKind::Float {
            out.insert("channel".into(), json!(channel));
        }
    } else {
        return None;
    }
    let width = curve.width.max(1);
    let still = curve
        .values
        .chunks(width)
        .all(|c| c == &curve.values[..width.min(curve.values.len())]);
    let kept = if still {
        &curve.values[..width.min(curve.values.len())]
    } else {
        &curve.values[..]
    };
    // Five decimals: a tenth of a millimetre, and JSON a third the size.
    let rounded: Vec<f64> = kept
        .iter()
        .map(|v| (f64::from(*v) * 1e5).round() / 1e5)
        .collect();
    out.insert("values".into(), json!(rounded));
    if curve.stepped && !still {
        out.insert("step".into(), json!(true));
    }
    Some(Value::Object(out))
}

/// Export the effect prefab whose root GameObject is `root`. `Ok(None)` when it holds
/// neither a particle system nor a mesh.
pub fn export(
    src: &mut CabSource,
    opts: &ExportOptions,
    root: ObjRef,
    name: &str,
    warnings: &mut Vec<String>,
) -> Result<Option<(Vec<u8>, Stats)>, String> {
    let mut walk = Walk {
        exp: Exporter::new(src, opts.clone()),
        nodes: Vec::new(),
        systems: Vec::new(),
        system_of: HashMap::new(),
        materials: Vec::new(),
        material_of: HashMap::new(),
        mesh_of: HashMap::new(),
        builtin_of: HashMap::new(),
        parts_of: HashMap::new(),
        logic: None,
        clips: Vec::new(),
        mesh_nodes: 0,
        node_of: HashMap::new(),
        skins: Vec::new(),
        warnings,
    };
    let top = walk
        .exp
        .transform_of(root)
        .ok_or("effect prefab has no transform")?;
    walk.visit(top, None, 0);
    if walk.systems.is_empty() && walk.mesh_nodes == 0 {
        return Ok(None);
    }
    walk.link();
    let anims = walk.anims();
    let stats = Stats {
        systems: walk.systems.len(),
        materials: walk.materials.len(),
        textures: walk.exp.builder.textures.len(),
        meshes: walk.exp.builder.meshes.len(),
    };
    for w in std::mem::take(&mut walk.exp.warnings) {
        walk.warnings.push(format!("effect {name}: {w}"));
    }
    let extras = json!({
        "effect": {
            "format": FORMAT,
            "name": name,
            "logic": walk.logic,
            "nodes": walk.nodes,
            "systems": walk.systems,
            "materials": walk.materials,
            "anims": anims,
        }
    });
    // glTF wants a scene: one empty node, and every mesh on a node of its own so that
    // loaders keep it.
    let mut builder = std::mem::take(&mut walk.exp.builder);
    let mut scene = vec![builder.node(json!({"name": name}))];
    for mesh in 0..builder.meshes.len() {
        scene.push(builder.node(json!({"name": format!("mesh:{mesh}"), "mesh": mesh})));
    }
    let (_, glb) = builder.finish(scene, extras);
    Ok(Some((glb, stats)))
}

/// A texture's wrap modes along U and V.
fn wrap_modes(settings: Option<&Value>) -> Option<[i64; 2]> {
    let s = settings?;
    Some([s.get("m_WrapU")?.as_i64()?, s.get("m_WrapV")?.as_i64()?])
}

/// What a material's texture slot says of its texture: where it is in the file,
/// how the game reads it, and how the slot places it.
fn texture_entry(
    index: Option<usize>,
    name: &str,
    stored: Option<&Map<String, Value>>,
    env: &Value,
) -> Value {
    json!({
        "texture": index,
        "name": name,
        // Unity's wrap modes (0 repeat, 1 clamp, 2 mirror, 3 mirror once): a
        // scrolled mask reveals or repeats by them.
        "wrap": stored.and_then(|t| wrap_modes(t.get("m_TextureSettings"))),
        // A texture stored at one size is read at that size from any
        // distance: a pattern tiled many times along a strip stays a
        // pattern there, where smaller copies would blur it to a fill.
        "mips": stored.and_then(has_mips),
        "scale": env.get("m_Scale"),
        "offset": env.get("m_Offset"),
    })
}

/// Whether a texture carries smaller copies of itself; `None` when it does not say.
fn has_mips(texture: &Map<String, Value>) -> Option<bool> {
    Some(texture.get("m_MipCount")?.as_i64()? > 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_part_mesh() -> crate::extraction::mesh::DecodedMesh {
        crate::extraction::mesh::DecodedMesh {
            name: "two".into(),
            positions: vec![[0.0; 3]; 4],
            normals: None,
            tangents: None,
            colors: None,
            uvs: Vec::new(),
            submeshes: vec![vec![0, 1, 2], vec![0, 2, 3, 1, 2, 3]],
        }
    }

    #[test]
    fn a_mesh_added_to_the_document_reaches_its_node_with_its_submesh_sizes() {
        assert_eq!(part_sizes(&two_part_mesh()), vec![3, 6]);
        let mut meshes = vec![json!({"name": "before"})];
        let mut parts_of = HashMap::new();
        let made = add_mesh(&mut meshes, &mut parts_of, &two_part_mesh(), Map::new(), 7);
        assert_eq!(made, 1);
        assert_eq!(meshes[1]["name"], json!("two"));
        assert_eq!(meshes[1]["primitives"][0]["indices"], json!(7));
        let entry = mesh_entry(made, vec![json!(1), json!(2)], true, &parts_of);
        assert_eq!(entry["parts"], json!([3, 6]));
        assert_eq!(entry["materials"], json!([1, 2]));
        assert_eq!(entry["mesh"], json!(1));
    }

    #[test]
    fn a_mesh_of_one_submesh_says_so_and_one_of_unknown_size_says_nothing() {
        let parts_of: HashMap<usize, Vec<usize>> = [(0, vec![6])].into();
        let entry = mesh_entry(0, vec![json!(1), json!(2)], false, &parts_of);
        assert_eq!(entry["parts"], json!([6]));
        assert_eq!(entry["enabled"], json!(false));
        assert!(
            mesh_entry(3, Vec::new(), true, &parts_of)
                .get("parts")
                .is_none()
        );
    }

    #[test]
    fn a_skins_bones_are_the_effects_nodes() {
        let t = |path_id: i64| ObjRef { file: 0, path_id };
        let node_of: HashMap<ObjRef, usize> = [(t(10), 3), (t(11), 5)].into();
        // A bone outside the effect, a null one and one past the list follow the mesh's node.
        let bones = [Some(t(11)), Some(t(99)), None, Some(t(10))];
        assert_eq!(
            skin_joints(&bones, &node_of, 7, 5),
            (vec![5, 7, 7, 3, 7], 3)
        );
        assert_eq!(skin_joints(&bones, &node_of, 7, 1), (vec![5], 0));
    }

    #[test]
    fn bind_poses_go_out_column_by_column() {
        let m = [
            [1.0, 2.0, 3.0, 4.0],
            [5.0, 6.0, 7.0, 8.0],
            [9.0, 10.0, 11.0, 12.0],
            [13.0, 14.0, 15.0, 16.0],
        ];
        let flat = flat_poses(&[m, m]);
        assert_eq!(flat.len(), 32);
        assert_eq!(&flat[..8], &[1.0, 5.0, 9.0, 13.0, 2.0, 6.0, 10.0, 14.0]);
        assert_eq!(flat[12..16], [4.0, 8.0, 12.0, 16.0]);
    }

    #[test]
    fn an_influence_on_a_bone_that_is_not_there_is_dropped() {
        let (joints, weights) = bound_influences(
            &[[0, 1, 9, 0], [2, 0, 0, 0]],
            &[[0.25, 0.25, 0.5, 0.0], [1.0, 0.0, 0.0, 0.0]],
            3,
        );
        assert_eq!(joints, vec![[0, 1, 0, 0], [2, 0, 0, 0]]);
        assert_eq!(weights, vec![[0.5, 0.5, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]]);
    }

    #[test]
    fn an_animators_clip_takes_the_slot_it_plays_in() {
        let clip = ObjRef {
            file: 0,
            path_id: 7,
        };
        let clip_loops = super::super::clips::clip_loops;
        assert!(!clip_loops(&json!({"m_MuscleClip": {"m_LoopTime": false}})));
        assert!(clip_loops(&json!({"m_MuscleClip": {"m_LoopTime": true}})));
        assert!(clip_loops(&json!({"m_MuscleClip": {"m_LoopTime": 1}})));
        // A clip that says nothing about looping plays once.
        assert!(!clip_loops(&json!({})));
        assert_eq!(animator_slots(clip, false), [Some(clip), None, None]);
        assert_eq!(animator_slots(clip, true), [None, Some(clip), None]);
    }

    #[test]
    fn an_animator_switched_off_plays_nothing_and_a_clip_listed_twice_is_one() {
        assert!(animator_plays(&json!({})));
        assert!(animator_plays(&json!({ "m_Enabled": 1 })));
        assert!(!animator_plays(&json!({ "m_Enabled": 0 })));
        assert!(!animator_plays(&json!({ "m_Enabled": false })));

        let a = json!({ "m_FileID": 0, "m_PathID": 7 });
        let b = json!({ "m_FileID": 2, "m_PathID": 7 });
        let controller = json!({ "m_AnimationClips": [a, b, a] });
        assert_eq!(controller_clips(&controller), vec![&a, &b]);
        assert!(controller_clips(&json!({})).is_empty());
    }

    fn curve(type_id: i64, attribute: u32, width: usize, values: &[f32]) -> BoundCurve {
        BoundCurve {
            path: 0,
            type_id,
            attribute,
            width,
            values: values.to_vec(),
            stepped: false,
        }
    }

    #[test]
    fn a_material_curve_names_its_property_by_28_bits_of_hash_and_a_component() {
        let names = vec![
            ("_TintColorAlpha".to_string(), PropertyKind::Float),
            ("_BlendTint".to_string(), PropertyKind::Vector),
            ("_BlendTex".to_string(), PropertyKind::Tiling),
        ];
        // crc32("_BlendTex_ST") = 0x2E9F910E: the low 28 bits name the property, the two
        // above them the component, scale x and y then offset x and y.
        assert_eq!(anim::crc32(b"_BlendTex_ST"), 0x2E9F_910E);
        for (channel, attribute) in [245_338_382u32, 513_773_838, 782_209_294, 1_050_644_750]
            .into_iter()
            .enumerate()
        {
            assert_eq!(
                property(attribute, &names),
                Some(("_BlendTex", PropertyKind::Tiling, channel as u32))
            );
        }
        // A float's top bit is set; the name is still the low 28 bits.
        assert_eq!(
            property(2_292_127_880, &names),
            Some(("_TintColorAlpha", PropertyKind::Float, 0))
        );
        let tint = anim::crc32(b"_BlendTint") & 0x0FFF_FFFF;
        assert_eq!(
            property(tint | 3 << 28, &names),
            Some(("_BlendTint", PropertyKind::Vector, 3))
        );
        assert_eq!(property(tint ^ 1, &names), None);
        assert_eq!(property(tint, &[]), None);
    }

    #[test]
    fn a_curves_node_is_found_by_the_hash_of_its_path_below_the_animated_node() {
        let nodes = vec![
            json!({"name": "root", "parent": null}),
            json!({"name": "all", "parent": 0}),
            json!({"name": "panel", "parent": 1}),
            json!({"name": "panel", "parent": 0}),
            json!({"name": "stray", "parent": null}),
        ];
        let below_root = node_paths(&nodes, 0);
        assert_eq!(below_root.get(&anim::crc32(b"")), Some(&0));
        assert_eq!(below_root.get(&anim::crc32(b"all")), Some(&1));
        assert_eq!(below_root.get(&anim::crc32(b"all/panel")), Some(&2));
        assert_eq!(below_root.get(&anim::crc32(b"panel")), Some(&3));
        assert_eq!(below_root.get(&anim::crc32(b"stray")), None);
        // Of two siblings with one name, a path means the first, as in Unity.
        let twins = vec![
            json!({"name": "root", "parent": null}),
            json!({"name": "panel", "parent": 0}),
            json!({"name": "panel", "parent": 0}),
        ];
        assert_eq!(node_paths(&twins, 0).get(&anim::crc32(b"panel")), Some(&1));
        // The same nodes under an animated child: paths start below it, and what is not
        // under it cannot be named.
        let below_all = node_paths(&nodes, 1);
        assert_eq!(below_all.get(&anim::crc32(b"")), Some(&1));
        assert_eq!(below_all.get(&anim::crc32(b"panel")), Some(&2));
        assert_eq!(below_all.len(), 2);
    }

    #[test]
    fn a_stepped_curve_says_so_unless_it_never_changes() {
        let mut moved = curve(CLASS_TRANSFORM, 1, 3, &[0.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
        assert!(track(&moved, 0, &[]).unwrap().get("step").is_none());
        moved.stepped = true;
        assert_eq!(track(&moved, 0, &[]).unwrap()["step"], true);
        let mut held = curve(CLASS_TRANSFORM, 1, 3, &[1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
        held.stepped = true;
        assert!(track(&held, 0, &[]).unwrap().get("step").is_none());
    }

    #[test]
    fn a_curve_becomes_a_track_the_player_can_use_or_nothing() {
        let names = vec![("_TintColorAlpha".to_string(), PropertyKind::Float)];
        let alpha = anim::crc32(b"_TintColorAlpha") | 0x8000_0000;
        // A curve that never changes holds one sample.
        let still = track(
            &curve(CLASS_TRANSFORM, 3, 3, &[2.0, 3.0, 4.0, 2.0, 3.0, 4.0]),
            5,
            &names,
        )
        .unwrap();
        assert_eq!(
            still,
            json!({"node": 5, "prop": "s", "values": [2.0, 3.0, 4.0]})
        );
        let moving = track(
            &curve(
                i64::from(CLASS_MESH_RENDERER),
                alpha,
                1,
                &[0.0, 0.123_456_7, 1.0],
            ),
            2,
            &names,
        )
        .unwrap();
        assert_eq!(
            moving,
            json!({"node": 2, "prop": "float", "name": "_TintColorAlpha", "values": [0.0, 0.12346, 1.0]})
        );
        let shown = track(
            &curve(
                CLASS_GAME_OBJECT,
                anim::crc32(b"m_IsActive"),
                1,
                &[1.0, 0.0],
            ),
            1,
            &names,
        )
        .unwrap();
        assert_eq!(shown["prop"], "active");
        let enabled = track(
            &curve(
                i64::from(CLASS_PARTICLE_RENDERER),
                anim::crc32(b"m_Enabled"),
                1,
                &[1.0, 0.0],
            ),
            1,
            &names,
        )
        .unwrap();
        assert_eq!(enabled["prop"], "enabled");
        // A property of a material the node does not draw with, a transform attribute
        // with no meaning, and a class the player does not animate.
        assert!(
            track(
                &curve(i64::from(CLASS_MESH_RENDERER), 7, 1, &[1.0]),
                1,
                &names
            )
            .is_none()
        );
        assert!(track(&curve(CLASS_TRANSFORM, 9, 3, &[0.0; 3]), 1, &names).is_none());
        assert!(track(&curve(108, alpha, 1, &[1.0]), 1, &names).is_none());
        // A skinned renderer's material is animated as a plain one's is.
        let skinned = track(
            &curve(i64::from(CLASS_SKINNED_MESH_RENDERER), alpha, 1, &[1.0]),
            1,
            &names,
        )
        .unwrap();
        assert_eq!(skinned["prop"], "float");
    }

    #[test]
    fn a_clip_that_switches_a_node_above_particles_is_told_apart() {
        let nodes = [
            json!({"parent": null}),
            json!({"parent": 0}),
            json!({"parent": 1}),
            json!({"parent": 0}),
        ];
        let systems = [json!({"node": 2})];
        let on = |node: u64, prop: &str| json!({"node": node, "prop": prop});
        assert!(switches_particles(&nodes, &systems, &[on(2, "active")]));
        assert!(switches_particles(&nodes, &systems, &[on(1, "active")]));
        assert!(!switches_particles(&nodes, &systems, &[on(3, "active")]));
        assert!(!switches_particles(
            &nodes,
            &systems,
            &[on(1, "t"), on(2, "enabled")]
        ));
        // Nodes that name each other as parents end the walk.
        let knot = [json!({"parent": 1}), json!({"parent": 0})];
        assert!(!switches_particles(
            &knot,
            &[json!({"node": 0})],
            &[on(5, "active")]
        ));
    }

    #[test]
    fn an_effects_own_timing_is_read_from_its_root_component() {
        let behaviour = json!({"effectLogicCfg": {"delay": 14.5, "duration": 4.8, "isLoop": 0}});
        assert_eq!(
            logic(&behaviour),
            Some(json!({"delay": 14.5, "duration": 4.8, "loop": false}))
        );
        let looping = json!({"effectLogicCfg": {"delay": -1.0, "duration": -1.0, "isLoop": true}});
        assert_eq!(
            logic(&looping),
            Some(json!({"delay": 0.0, "duration": -1.0, "loop": true}))
        );
        assert_eq!(logic(&json!({"objectMountPoints": {}})), None);
    }

    #[test]
    fn wrap_modes_are_read_along_both_axes_or_not_at_all() {
        let settings = json!({"m_FilterMode": 1, "m_WrapU": 1, "m_WrapV": 0, "m_WrapW": 0});
        assert_eq!(wrap_modes(Some(&settings)), Some([1, 0]));
        assert_eq!(wrap_modes(Some(&json!({"m_WrapU": 1}))), None);
        assert_eq!(wrap_modes(None), None);
    }

    #[test]
    fn a_texture_says_whether_it_has_smaller_copies_or_nothing() {
        let of = |v: Value| has_mips(v.as_object().unwrap());
        assert_eq!(of(json!({"m_MipCount": 1})), Some(false));
        assert_eq!(of(json!({"m_MipCount": 10})), Some(true));
        assert_eq!(of(json!({"m_Width": 512})), None);
    }

    #[test]
    fn a_texture_slot_carries_how_the_game_reads_its_texture() {
        let stored = json!({
            "m_MipCount": 1,
            "m_TextureSettings": {"m_WrapU": 0, "m_WrapV": 1},
        });
        let env = json!({"m_Scale": {"x": 100.0, "y": 1.2}, "m_Offset": {"x": 0.0, "y": -1.1}});
        let entry = texture_entry(Some(22), "T_fx_music_902_1_M", stored.as_object(), &env);
        assert_eq!(
            entry,
            json!({
                "texture": 22,
                "name": "T_fx_music_902_1_M",
                "wrap": [0, 1],
                "mips": false,
                "scale": {"x": 100.0, "y": 1.2},
                "offset": {"x": 0.0, "y": -1.1},
            })
        );
        let unread = texture_entry(None, "T", None, &json!({}));
        assert_eq!(unread["mips"], Value::Null);
        assert_eq!(unread["wrap"], Value::Null);
        assert_eq!(unread["texture"], Value::Null);
    }

    #[test]
    fn a_system_keeps_its_enabled_modules_and_drops_object_references() {
        let ps = json!({
            "lengthInSec": 2.0,
            "looping": false,
            "m_GameObject": {"m_FileID": 0, "m_PathID": 5},
            "moveWithCustomTransform": {"m_FileID": 0, "m_PathID": 0},
            "startDelay": {"minMaxState": 0, "scalar": 0.5},
            "InitialModule": {"enabled": true, "maxNumParticles": 10},
            "NoiseModule": {"enabled": false, "strength": {"scalar": 1.0}},
            "ShapeModule": {"enabled": true, "type": 4, "m_Mesh": {"m_FileID": 0, "m_PathID": 9},
                "m_Position": {"x": 1.0, "y": 0.0, "z": 0.0}},
        });
        let out = pruned_system(&ps);
        assert_eq!(out["lengthInSec"], json!(2.0));
        assert_eq!(out["startDelay"]["scalar"], json!(0.5));
        assert!(out.contains_key("InitialModule") && !out.contains_key("NoiseModule"));
        assert!(!out.contains_key("m_GameObject") && !out.contains_key("moveWithCustomTransform"));
        assert!(out["ShapeModule"].get("m_Mesh").is_none());
        assert_eq!(out["ShapeModule"]["m_Position"]["x"], json!(1.0));
    }
}
