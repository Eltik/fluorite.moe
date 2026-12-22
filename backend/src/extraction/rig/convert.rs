//! Unity (left-handed, Y up) → glTF (right-handed, Y up) conversion.
//!
//! `mesh.rs` converts vertices with the reflection `S = diag(-1, 1, 1)` (negate X). Every
//! transform is conjugated by the same reflection, `M' = S·M·S`, so hierarchy, bind poses and
//! vertices stay consistent:
//! - translation `(x, y, z)` → `(-x, y, z)`
//! - rotation quaternion `(x, y, z, w)` → `(x, -y, -z, w)`
//! - scale unchanged
//! - 4×4 matrix: elements where exactly one of row/column is X change sign.

/// Unity position/translation to glTF.
#[must_use]
pub fn position(v: [f32; 3]) -> [f32; 3] {
    [-v[0], v[1], v[2]]
}

/// Unity quaternion `(x, y, z, w)` to a normalized glTF quaternion.
///
/// A degenerate (zero) quaternion becomes the identity.
#[must_use]
pub fn rotation(q: [f32; 4]) -> [f32; 4] {
    let c = [q[0], -q[1], -q[2], q[3]];
    let len = c.iter().map(|x| x * x).sum::<f32>().sqrt();
    if !len.is_finite() || len < 1e-8 {
        return [0.0, 0.0, 0.0, 1.0];
    }
    c.map(|x| x / len)
}

/// A Unity `Matrix4x4` as serialized (`e<row><col>` fields), row-major `[row][col]`.
pub type RowMajor = [[f32; 4]; 4];

/// Conjugate a row-major Unity matrix by the X reflection.
#[must_use]
pub fn matrix(m: RowMajor) -> RowMajor {
    let s = [-1.0f32, 1.0, 1.0, 1.0];
    let mut out = m;
    for (r, row) in out.iter_mut().enumerate() {
        for (c, value) in row.iter_mut().enumerate() {
            *value *= s[r] * s[c];
        }
    }
    out
}

/// Column-major flattening, as glTF stores matrices, with the bottom row forced to `0 0 0 1`
/// when it is already within rounding of it (the validator rejects non-affine IBMs).
#[must_use]
pub fn column_major(m: RowMajor) -> [f32; 16] {
    let mut m = m;
    let bottom = [0.0, 0.0, 0.0, 1.0];
    if m[3].iter().zip(bottom).all(|(a, b)| (a - b).abs() < 1e-4) {
        m[3] = bottom;
    }
    let mut out = [0.0; 16];
    for c in 0..4 {
        for r in 0..4 {
            out[c * 4 + r] = m[r][c];
        }
    }
    out
}

/// Row-major product `a·b`.
#[must_use]
pub fn mul(a: RowMajor, b: RowMajor) -> RowMajor {
    let mut out = [[0.0; 4]; 4];
    for (r, row) in out.iter_mut().enumerate() {
        for (c, value) in row.iter_mut().enumerate() {
            *value = (0..4).map(|k| a[r][k] * b[k][c]).sum();
        }
    }
    out
}

/// Row-major TRS matrix (column-vector convention, `M = T·R·S`).
#[must_use]
pub fn trs(t: [f32; 3], q: [f32; 4], s: [f32; 3]) -> RowMajor {
    let [x, y, z, w] = q;
    let r = [
        [
            1.0 - 2.0 * (y * y + z * z),
            2.0 * (x * y - z * w),
            2.0 * (x * z + y * w),
        ],
        [
            2.0 * (x * y + z * w),
            1.0 - 2.0 * (x * x + z * z),
            2.0 * (y * z - x * w),
        ],
        [
            2.0 * (x * z - y * w),
            2.0 * (y * z + x * w),
            1.0 - 2.0 * (x * x + y * y),
        ],
    ];
    [
        [r[0][0] * s[0], r[0][1] * s[1], r[0][2] * s[2], t[0]],
        [r[1][0] * s[0], r[1][1] * s[1], r[1][2] * s[2], t[1]],
        [r[2][0] * s[0], r[2][1] * s[1], r[2][2] * s[2], t[2]],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

/// Normalize up to four skin weights in place so they sum to exactly 1 (within f32 rounding).
///
/// Negative or non-finite weights are zeroed and zero-weight slots get joint 0, so indices of
/// non-zero weights stay unique as glTF requires. An all-zero vertex is bound fully to
/// `fallback_joint`. Duplicate joints are merged into the first slot.
pub fn normalize_influences(joints: &mut [u16; 4], weights: &mut [f32; 4], fallback_joint: u16) {
    for w in weights.iter_mut() {
        if !w.is_finite() || *w < 0.0 {
            *w = 0.0;
        }
    }
    for i in 0..4 {
        if weights[i] == 0.0 {
            continue;
        }
        for j in (i + 1)..4 {
            if weights[j] > 0.0 && joints[j] == joints[i] {
                weights[i] += weights[j];
                weights[j] = 0.0;
            }
        }
    }
    let sum: f32 = weights.iter().sum();
    if sum <= 0.0 {
        *joints = [fallback_joint, 0, 0, 0];
        *weights = [1.0, 0.0, 0.0, 0.0];
        return;
    }
    for w in weights.iter_mut() {
        *w /= sum;
    }
    // Put the rounding error on the largest weight so the sum is as close to 1 as f32 allows.
    let largest = (0..4)
        .max_by(|&a, &b| weights[a].total_cmp(&weights[b]))
        .unwrap_or(0);
    let others: f32 = (0..4).filter(|&i| i != largest).map(|i| weights[i]).sum();
    weights[largest] = 1.0 - others;
    for i in 0..4 {
        if weights[i] == 0.0 {
            joints[i] = 0;
        }
    }
}

/// The materials a renderer really draws with: one per non-empty submesh (the last material
/// standing in for a missing slot) and, when the last submesh draws, every material beyond
/// the submesh count. `empty[i]` says whether submesh `i` has no triangles.
#[must_use]
pub fn drawn_materials<T: Copy>(materials: &[Option<T>], empty: &[bool]) -> Vec<T> {
    let mut drawn = Vec::new();
    for (i, &is_empty) in empty.iter().enumerate() {
        if is_empty {
            continue;
        }
        let slot = materials
            .get(i)
            .copied()
            .flatten()
            .or_else(|| materials.last().copied().flatten());
        drawn.extend(slot);
        if i + 1 == empty.len() {
            drawn.extend(materials.iter().skip(empty.len()).copied().flatten());
        }
    }
    drawn
}

/// Per-vertex glTF tangents derived from the UV layout, for meshes whose tangent frame is
/// packed away with the normal. `positions`, `normals` and `uvs` are already in glTF space
/// (X negated, V flipped); triangle winding does not matter.
///
/// The handedness in `w` is glTF's: `w · (N × T)` is the bitangent and points where the
/// (flipped) V coordinate decreases. Against the tangents warfarin ships for Liino the direction agrees to a median
/// of 0.5° and the sign on 87% of the brow's vertices, 92% of the face's and over 99%
/// elsewhere; the misses sit on mirrored UV seams, where the two sides cancel.
#[must_use]
pub fn tangents(
    positions: &[[f32; 3]],
    normals: &[[f32; 3]],
    uvs: &[[f32; 2]],
    triangles: &[u32],
) -> Vec<[f32; 4]> {
    let n = positions.len().min(normals.len()).min(uvs.len());
    let mut tan = vec![[0.0f32; 3]; n];
    let mut bit = vec![[0.0f32; 3]; n];
    let sub = |a: [f32; 3], b: [f32; 3]| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    for tri in triangles.as_chunks::<3>().0 {
        let [a, b, c] = tri.map(|i| i as usize);
        if a >= n || b >= n || c >= n {
            continue;
        }
        let (e1, e2) = (
            sub(positions[b], positions[a]),
            sub(positions[c], positions[a]),
        );
        let (u1, v1) = (uvs[b][0] - uvs[a][0], uvs[b][1] - uvs[a][1]);
        let (u2, v2) = (uvs[c][0] - uvs[a][0], uvs[c][1] - uvs[a][1]);
        let det = u1 * v2 - u2 * v1;
        if det.abs() < 1e-12 || !det.is_finite() {
            continue;
        }
        let r = 1.0 / det;
        for k in 0..3 {
            let t = (e1[k] * v2 - e2[k] * v1) * r;
            let s = (e2[k] * u1 - e1[k] * u2) * r;
            for v in [a, b, c] {
                tan[v][k] += t;
                bit[v][k] += s;
            }
        }
    }
    let dot = |a: [f32; 3], b: [f32; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let cross = |a: [f32; 3], b: [f32; 3]| {
        [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        ]
    };
    (0..n)
        .map(|i| {
            let nrm = normals[i];
            let d = dot(nrm, tan[i]);
            let mut t = [
                tan[i][0] - nrm[0] * d,
                tan[i][1] - nrm[1] * d,
                tan[i][2] - nrm[2] * d,
            ];
            let mut len = dot(t, t).sqrt();
            if len < 1e-9 || !len.is_finite() {
                // No usable UV gradient here: any unit vector perpendicular to the normal.
                let axis = if nrm[0].abs() < 0.9 {
                    [1.0, 0.0, 0.0]
                } else {
                    [0.0, 1.0, 0.0]
                };
                t = cross(axis, nrm);
                len = dot(t, t).sqrt();
                if len < 1e-9 || !len.is_finite() {
                    return [1.0, 0.0, 0.0, 1.0];
                }
            }
            let t = t.map(|x| x / len);
            let w = if dot(cross(nrm, t), bit[i]) < 0.0 {
                1.0
            } else {
                -1.0
            };
            [t[0], t[1], t[2], w]
        })
        .collect()
}

/// Whether a material draws its outline along the smoothed normal baked into the mesh's
/// second UV channel (`_OutlineAverageNormal` with `_EnableOutline`). On every other
/// material that channel holds unrelated data.
#[must_use]
pub fn uses_outline_normal(floats: Option<&serde_json::Value>) -> bool {
    let on = |k: &str| {
        floats
            .and_then(|f| f.get(k))
            .and_then(serde_json::Value::as_f64)
            == Some(1.0)
    };
    on("_OutlineAverageNormal") && on("_EnableOutline")
}
