//! Unity's built-in primitive meshes. A renderer that draws one points into the
//! engine's own resource file, which no bundle carries, so the mesh is made here to the
//! engine's measure: a quad and a cube one unit wide, a plane ten units wide, a sphere one
//! unit across.
//!
//! The quad and the plane are the engine's vertex for vertex. The cube and the sphere have
//! the engine's size, facing and texture layout (each cube face the whole texture, the
//! sphere wrapped once around and once pole to pole) but their own vertex order and count.

use crate::extraction::mesh::DecodedMesh;

/// The file built-in meshes live in, as a pointer into it names it.
pub const DEFAULT_RESOURCES: &str = "Library/unity default resources";

const CUBE: i64 = 10202;
const SPHERE: i64 = 10207;
const PLANE: i64 = 10209;
const QUAD: i64 = 10210;

const SPHERE_AROUND: u32 = 32;
const SPHERE_UP: u32 = 16;

/// The built-in mesh with this id in the engine's resource file, if it is one made here.
pub fn mesh(path: &str, id: i64) -> Option<DecodedMesh> {
    if !path.eq_ignore_ascii_case(DEFAULT_RESOURCES) {
        return None;
    }
    match id {
        QUAD => Some(quad()),
        PLANE => Some(plane()),
        CUBE => Some(cube()),
        SPHERE => Some(sphere()),
        _ => None,
    }
}

fn made(
    name: &str,
    positions: Vec<[f32; 3]>,
    normals: Vec<[f32; 3]>,
    uv: Vec<[f32; 2]>,
    indices: Vec<u32>,
) -> DecodedMesh {
    DecodedMesh {
        name: name.into(),
        positions,
        normals: Some(normals),
        tangents: None,
        colors: None,
        uvs: vec![uv],
        submeshes: vec![indices],
    }
}

fn quad() -> DecodedMesh {
    made(
        "Quad",
        vec![
            [-0.5, -0.5, 0.0],
            [0.5, -0.5, 0.0],
            [-0.5, 0.5, 0.0],
            [0.5, 0.5, 0.0],
        ],
        vec![[0.0, 0.0, -1.0]; 4],
        vec![[0.0, 0.0], [1.0, 0.0], [0.0, 1.0], [1.0, 1.0]],
        vec![0, 3, 1, 3, 0, 2],
    )
}

fn plane() -> DecodedMesh {
    let mut positions = Vec::with_capacity(121);
    let mut uv = Vec::with_capacity(121);
    for row in 0..11u32 {
        for col in 0..11u32 {
            positions.push([5.0 - col as f32, 0.0, 5.0 - row as f32]);
            uv.push([col as f32 / 10.0, row as f32 / 10.0]);
        }
    }
    let mut indices = Vec::with_capacity(600);
    for row in 0..10u32 {
        for col in 0..10u32 {
            let a = row * 11 + col;
            indices.extend([a, a + 11, a + 12, a, a + 12, a + 1]);
        }
    }
    made("Plane", positions, vec![[0.0, 1.0, 0.0]; 121], uv, indices)
}

fn cube() -> DecodedMesh {
    // Per face: its normal, then the two axes its texture runs along.
    const FACES: [([f32; 3], [f32; 3], [f32; 3]); 6] = [
        ([0.0, 0.0, 1.0], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        ([0.0, 0.0, -1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        ([0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]),
        ([0.0, -1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, -1.0]),
        ([1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
        ([-1.0, 0.0, 0.0], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]),
    ];
    let mut positions = Vec::with_capacity(24);
    let mut normals = Vec::with_capacity(24);
    let mut uv = Vec::with_capacity(24);
    let mut indices = Vec::with_capacity(36);
    for (n, u, v) in FACES {
        let base = positions.len() as u32;
        for (s, t) in [(0.0f32, 0.0f32), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)] {
            positions.push(std::array::from_fn(|k| {
                0.5 * n[k] + (s - 0.5) * u[k] + (t - 0.5) * v[k]
            }));
            normals.push(n);
            uv.push([s, t]);
        }
        indices.extend(facing(&positions, &normals, [base, base + 3, base + 1]));
        indices.extend(facing(&positions, &normals, [base + 3, base, base + 2]));
    }
    made("Cube", positions, normals, uv, indices)
}

fn sphere() -> DecodedMesh {
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut uv = Vec::new();
    for up in 0..=SPHERE_UP {
        let v = up as f32 / SPHERE_UP as f32;
        let polar = (v - 0.5) * std::f32::consts::PI;
        for around in 0..=SPHERE_AROUND {
            let u = around as f32 / SPHERE_AROUND as f32;
            let turn = u * std::f32::consts::TAU;
            let n = [
                polar.cos() * turn.cos(),
                polar.sin(),
                polar.cos() * turn.sin(),
            ];
            positions.push(n.map(|x| 0.5 * x));
            normals.push(n);
            uv.push([u, v]);
        }
    }
    let mut indices = Vec::new();
    let ring = SPHERE_AROUND + 1;
    for up in 0..SPHERE_UP {
        for around in 0..SPHERE_AROUND {
            let a = up * ring + around;
            // At a pole one edge of the cell has no length: that triangle is left out.
            if up > 0 {
                indices.extend(facing(&positions, &normals, [a, a + 1, a + ring + 1]));
            }
            if up + 1 < SPHERE_UP {
                indices.extend(facing(&positions, &normals, [a, a + ring + 1, a + ring]));
            }
        }
    }
    made("Sphere", positions, normals, uv, indices)
}

/// The triangle wound as the engine's are: its edges' cross product points out along its
/// corners' normals.
fn facing(positions: &[[f32; 3]], normals: &[[f32; 3]], t: [u32; 3]) -> [u32; 3] {
    if winds_out(positions, normals, t) {
        t
    } else {
        [t[0], t[2], t[1]]
    }
}

fn winds_out(positions: &[[f32; 3]], normals: &[[f32; 3]], t: [u32; 3]) -> bool {
    let [a, b, c] = t.map(|i| positions[i as usize]);
    let e1: [f32; 3] = std::array::from_fn(|k| b[k] - a[k]);
    let e2: [f32; 3] = std::array::from_fn(|k| c[k] - a[k]);
    let cross = [
        e1[1] * e2[2] - e1[2] * e2[1],
        e1[2] * e2[0] - e1[0] * e2[2],
        e1[0] * e2[1] - e1[1] * e2[0],
    ];
    let n: [f32; 3] = std::array::from_fn(|k| t.iter().map(|&i| normals[i as usize][k]).sum());
    cross.iter().zip(n).map(|(x, y)| x * y).sum::<f32>() > 0.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extent(m: &DecodedMesh) -> ([f32; 3], [f32; 3]) {
        let mut lo = [f32::MAX; 3];
        let mut hi = [f32::MIN; 3];
        for p in &m.positions {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
            }
        }
        (lo, hi)
    }

    #[test]
    fn only_the_engines_resource_file_holds_them() {
        assert!(mesh(DEFAULT_RESOURCES, QUAD).is_some());
        assert!(mesh("library/unity default resources", SPHERE).is_some());
        assert!(mesh("Resources/unity_builtin_extra", QUAD).is_none());
        // A capsule is not made here.
        assert!(mesh(DEFAULT_RESOURCES, 10208).is_none());
    }

    #[test]
    fn each_has_the_engines_size() {
        let quad = mesh(DEFAULT_RESOURCES, QUAD).unwrap();
        assert_eq!(extent(&quad), ([-0.5, -0.5, 0.0], [0.5, 0.5, 0.0]));
        let plane = mesh(DEFAULT_RESOURCES, PLANE).unwrap();
        assert_eq!(extent(&plane), ([-5.0, 0.0, -5.0], [5.0, 0.0, 5.0]));
        assert_eq!(plane.positions.len(), 121);
        assert_eq!(plane.submeshes[0].len(), 600);
        let cube = mesh(DEFAULT_RESOURCES, CUBE).unwrap();
        assert_eq!(extent(&cube), ([-0.5; 3], [0.5; 3]));
        assert_eq!(cube.submeshes[0].len(), 36);
        let sphere = mesh(DEFAULT_RESOURCES, SPHERE).unwrap();
        for p in &sphere.positions {
            let r = p.iter().map(|x| x * x).sum::<f32>().sqrt();
            assert!((r - 0.5).abs() < 1e-5, "{p:?}");
        }
    }

    #[test]
    fn every_triangle_faces_out_and_has_an_area() {
        for id in [QUAD, PLANE, CUBE, SPHERE] {
            let m = mesh(DEFAULT_RESOURCES, id).unwrap();
            let normals = m.normals.as_ref().unwrap();
            assert_eq!(normals.len(), m.positions.len());
            assert_eq!(m.uvs[0].len(), m.positions.len());
            for t in m.submeshes[0].chunks(3) {
                let t = [t[0], t[1], t[2]];
                assert!(winds_out(&m.positions, normals, t), "{} {t:?}", m.name);
            }
        }
    }

    #[test]
    fn the_quads_texture_runs_right_and_up() {
        let quad = mesh(DEFAULT_RESOURCES, QUAD).unwrap();
        for (p, uv) in quad.positions.iter().zip(&quad.uvs[0]) {
            assert_eq!([p[0] + 0.5, p[1] + 0.5], *uv);
        }
    }
}
