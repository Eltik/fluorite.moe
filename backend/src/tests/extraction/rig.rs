use crate::extraction::rig::convert::{self, RowMajor};
use crate::extraction::rig::entity::{candidates, file_stem, id_of, kind_of};
use crate::extraction::rig::export::split_lod;
use crate::extraction::rig::gltf::{self, ARRAY_BUFFER, Builder};
use crate::extraction::rig::material::normal_map;
use crate::extraction::rig::skin;
use crate::extraction::rig::store::CabRecord;
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn close(a: f32, b: f32) -> bool {
    (a - b).abs() < 1e-5
}

fn apply(m: RowMajor, v: [f32; 3]) -> [f32; 3] {
    let mut out = [0.0; 3];
    for (r, o) in out.iter_mut().enumerate() {
        *o = m[r][0] * v[0] + m[r][1] * v[1] + m[r][2] * v[2] + m[r][3];
    }
    out
}

fn unit_quat(q: [f32; 4]) -> [f32; 4] {
    let len = q.iter().map(|x| x * x).sum::<f32>().sqrt();
    q.map(|x| x / len)
}

const H: f32 = std::f32::consts::FRAC_1_SQRT_2;

const SAMPLES: &[([f32; 3], [f32; 4], [f32; 3])] = &[
    (
        [0.1, 0.48, -0.05],
        [0.2998, -0.6404, -0.2999, 0.6404],
        [1.0, 1.0, 1.0],
    ),
    ([-1.5, 0.0, 2.0], [0.0, H, 0.0, H], [1.0, 2.0, 0.5]),
    ([0.0, 3.0, 0.0], [-H, 0.0, 0.0, H], [1.0, 1.0, 1.0]),
    ([0.3, -0.2, 0.9], [0.1, 0.2, 0.3, 0.9], [0.8, 0.8, 0.8]),
];

#[test]
fn quaternion_conversion_negates_y_and_z() {
    let q = convert::rotation([0.1, 0.2, 0.3, 0.9]);
    let n = unit_quat([0.1, -0.2, -0.3, 0.9]);
    for i in 0..4 {
        assert!(close(q[i], n[i]));
    }
    assert_eq!(convert::rotation([0.0; 4]), [0.0, 0.0, 0.0, 1.0]);
    assert_eq!(convert::position([1.0, 2.0, 3.0]), [-1.0, 2.0, 3.0]);
}

/// Converting a TRS component-wise must equal conjugating its matrix by the X mirror, so
/// node transforms, bind poses and mesh vertices all land in the same right-handed space.
#[test]
fn trs_conversion_matches_matrix_conjugation() {
    for &(t, q, s) in SAMPLES {
        let q = unit_quat(q);
        let unity = convert::trs(t, q, s);
        let via_matrix = convert::matrix(unity);
        let via_trs = convert::trs(convert::position(t), convert::rotation(q), s);
        for r in 0..4 {
            for c in 0..4 {
                assert!(
                    close(via_matrix[r][c], via_trs[r][c]),
                    "[{r}][{c}] {} vs {}",
                    via_matrix[r][c],
                    via_trs[r][c]
                );
            }
        }
    }
}

/// A converted matrix applied to a converted vertex gives the converted transformed vertex.
#[test]
fn matrix_conversion_commutes_with_vertex_conversion() {
    for &(t, q, s) in SAMPLES {
        let m = convert::trs(t, unit_quat(q), s);
        let v = [0.25, -0.5, 1.5];
        let expected = convert::position(apply(m, v));
        let got = apply(convert::matrix(m), convert::position(v));
        for i in 0..3 {
            assert!(close(expected[i], got[i]));
        }
    }
}

/// Skinning a vertex with converted bone world matrices and bind poses gives the converted
/// result of skinning in Unity space.
#[test]
fn skinning_is_preserved_by_conversion() {
    let (t, q, s) = SAMPLES[0];
    let bone_world = convert::mul(
        convert::trs(t, unit_quat(q), s),
        convert::trs([0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0], [1.0; 3]),
    );
    let bind = convert::trs([0.0, -1.2, 0.1], unit_quat([0.0, 0.0, 0.2, 0.98]), [1.0; 3]);
    let v = [0.1, 1.3, 0.0];
    let unity = apply(convert::mul(bone_world, bind), v);
    let gltf = apply(
        convert::mul(convert::matrix(bone_world), convert::matrix(bind)),
        convert::position(v),
    );
    let expected = convert::position(unity);
    for i in 0..3 {
        assert!(close(expected[i], gltf[i]));
    }
}

#[test]
fn column_major_layout_and_affine_bottom_row() {
    let mut m = convert::trs([1.0, 2.0, 3.0], [0.0, 0.0, 0.0, 1.0], [1.0; 3]);
    m[3] = [1e-7, -1e-7, 0.0, 1.0 + 1e-7];
    let c = convert::column_major(m);
    assert_eq!(&c[12..16], &[1.0, 2.0, 3.0, 1.0]);
    assert_eq!([c[3], c[7], c[11]], [0.0, 0.0, 0.0]);
}

#[test]
fn influence_normalization() {
    let mut j = [3, 5, 7, 9];
    let mut w = [0.5, 0.25, 0.25, 0.25];
    convert::normalize_influences(&mut j, &mut w, 0);
    assert!(close(w.iter().sum(), 1.0));
    assert!(close(w[0], 0.4));

    // Duplicate joints merge; zero-weight slots point at joint 0.
    let mut j = [4, 4, 2, 6];
    let mut w = [0.3, 0.3, 0.4, 0.0];
    convert::normalize_influences(&mut j, &mut w, 0);
    assert_eq!(j, [4, 0, 2, 0]);
    assert!(close(w[0], 0.6) && w[1] == 0.0 && close(w[2], 0.4));

    // Negative and non-finite weights are dropped; empty vertices bind to the fallback.
    let mut j = [1, 2, 3, 4];
    let mut w = [-1.0, f32::NAN, 0.0, 0.0];
    convert::normalize_influences(&mut j, &mut w, 7);
    assert_eq!((j, w), ([7, 0, 0, 0], [1.0, 0.0, 0.0, 0.0]));
}

/// Channel table `(stream, offset, format, dimension)` with only weights (12) and indices (13).
fn skin_channels(
    weight_format: usize,
    weight_dim: usize,
    index_format: usize,
    index_dim: usize,
) -> Vec<(usize, usize, usize, usize)> {
    let weight_size = if weight_format == 0 { 4 } else { 1 };
    let mut chans = vec![(0, 0, 0, 0); 14];
    chans[12] = (0, 0, weight_format, weight_dim);
    chans[13] = (0, weight_size * weight_dim, index_format, index_dim);
    chans
}

#[test]
fn skin_channels_decode_and_normalize() {
    // Two vertices: float32 x4 weights + uint8 x4 indices (stride 20).
    let mut data = Vec::new();
    for (w, j) in [
        ([0.5f32, 0.5, 0.0, 0.0], [1u8, 2, 0, 0]),
        ([0.2, 0.2, 0.2, 0.2], [0, 1, 2, 3]),
    ] {
        for x in w {
            data.extend_from_slice(&x.to_le_bytes());
        }
        data.extend_from_slice(&j);
    }
    let decoded = skin::decode_for_test(&skin_channels(0, 4, 6, 4), &data, 2).unwrap();
    assert_eq!(decoded.joints, vec![[1, 2, 0, 0], [0, 1, 2, 3]]);
    assert!(close(decoded.weights[1].iter().sum(), 1.0));
    assert!(close(decoded.weights[1][0], 0.25));
    assert_eq!(decoded.renormalized, 1);

    // UNorm8 weights with the last influence implied by the others.
    let data = [128u8, 64, 32, 0, 5, 6, 7, 8];
    let decoded = skin::decode_for_test(
        &skin_channels(2, 3, 6, 4),
        &[data[0..3].to_vec(), vec![5, 6, 7, 8]].concat(),
        1,
    );
    let decoded = decoded.unwrap();
    assert_eq!(decoded.joints[0], [5, 6, 7, 8]);
    assert!(close(decoded.weights[0].iter().sum(), 1.0));
    assert!(decoded.weights[0][3] > 0.0);
    let _ = data;
}

#[test]
fn skin_decode_rejects_short_buffers() {
    assert!(skin::decode_for_test(&skin_channels(0, 4, 6, 4), &[0u8; 10], 1).is_err());
}

#[test]
fn bind_pose_matrix_parsing() {
    let value = json!({"e00": 1.0, "e01": 2.0, "e03": 5.0, "e11": 1.0, "e22": 1.0, "e33": 1.0});
    let m = skin::matrix_value(&value);
    assert_eq!(m[0], [1.0, 2.0, 0.0, 5.0]);
    assert_eq!(m[3], [0.0, 0.0, 0.0, 1.0]);
    let c = convert::matrix(m);
    assert_eq!(c[0], [1.0, -2.0, 0.0, -5.0]);
}

/// A tiny skinned document: two joints, one triangle.
fn skinned_document(ibm_count: usize) -> (Value, Vec<u8>) {
    let mut b = Builder::default();
    let child = b.node(json!({"name": "bone1", "translation": [0.0, 1.0, 0.0]}));
    let root = b.node(json!({"name": "root", "children": [child]}));
    let positions = [[0.0f32, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]];
    let pos = b.floats(&positions, "VEC3", Some(ARRAY_BUFFER), true);
    let joints = b.joints(&[[0, 1, 0, 0], [0, 0, 0, 0], [1, 0, 0, 0]], 2);
    let weights = b.floats(
        &[
            [0.5f32, 0.5, 0.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
        ],
        "VEC4",
        Some(ARRAY_BUFFER),
        false,
    );
    let indices = b.indices(&[0, 1, 2]);
    b.materials.push(json!({"name": "m"}));
    b.meshes.push(json!({"primitives": [{"attributes": {"POSITION": pos, "JOINTS_0": joints, "WEIGHTS_0": weights}, "indices": indices, "material": 0}]}));
    let identity = convert::column_major(convert::trs([0.0; 3], [0.0, 0.0, 0.0, 1.0], [1.0; 3]));
    let ibm = b.floats(&vec![identity; ibm_count], "MAT4", None, false);
    b.skins
        .push(json!({"joints": [root, child], "inverseBindMatrices": ibm, "skeleton": root}));
    let mesh_node = b.node(json!({"name": "skinned", "mesh": 0, "skin": 0}));
    let (doc, glb) = b.finish(vec![root, mesh_node], json!({"test": true}));
    (doc, glb)
}

#[test]
fn gltf_document_is_structurally_valid() {
    let (doc, glb) = skinned_document(2);
    let (parsed, bin) = gltf::parse_glb(&glb).unwrap();
    assert_eq!(parsed, doc);
    assert_eq!(glb.len() % 4, 0);
    assert_eq!(&glb[0..4], b"glTF");
    assert_eq!(
        u32::from_le_bytes(glb[8..12].try_into().unwrap()) as usize,
        glb.len()
    );
    assert_eq!(
        doc["buffers"][0]["byteLength"].as_u64().unwrap() as usize,
        bin.len()
    );
    assert!(
        gltf::check_document(&doc, bin).is_empty(),
        "{:?}",
        gltf::check_document(&doc, bin)
    );
    // Joint indices are bytes for small skeletons, and every view is 4-byte aligned.
    let joints = &doc["accessors"][doc["meshes"][0]["primitives"][0]["attributes"]["JOINTS_0"]
        .as_u64()
        .unwrap() as usize];
    assert_eq!(joints["componentType"], 5121);
    for view in doc["bufferViews"].as_array().unwrap() {
        assert_eq!(view["byteOffset"].as_u64().unwrap() % 4, 0);
    }
    assert_eq!(doc["skins"][0]["joints"].as_array().unwrap().len(), 2);
}

#[test]
fn gltf_check_reports_broken_references() {
    let (doc, glb) = skinned_document(3);
    let (_, bin) = gltf::parse_glb(&glb).unwrap();
    let errors = gltf::check_document(&doc, bin);
    assert!(errors.iter().any(|e| e.contains("IBM count")), "{errors:?}");

    let (mut doc, glb) = skinned_document(2);
    let (_, bin) = gltf::parse_glb(&glb).unwrap();
    doc["meshes"][0]["primitives"][0]["material"] = json!(9);
    doc["nodes"][1]["children"] = json!([0, 0]);
    let errors = gltf::check_document(&doc, bin);
    assert!(
        errors.iter().any(|e| e.contains("missing material")),
        "{errors:?}"
    );
    assert!(errors.iter().any(|e| e.contains("2 parents")), "{errors:?}");
    assert!(!gltf::check_document(&doc, &bin[..8]).is_empty());
}

#[test]
fn lod_names_and_entity_ids() {
    assert_eq!(
        split_lod("S_actor_chen_body_01_lod0"),
        ("s_actor_chen_body_01".into(), Some(0))
    );
    assert_eq!(split_lod("Body_LOD2"), ("body".into(), Some(2)));
    assert_eq!(split_lod("lodge"), ("lodge".into(), None));
    let c = "assets/beyond/dynamicassets/gameplay/actors/postmodels/enemies/eny_0073_slimerg_postmodel.prefab";
    assert_eq!(
        (kind_of(c), id_of(c).as_str()),
        ("enemy", "eny_0073_slimerg")
    );
    let w = "assets/beyond/dynamicassets/gameplay/prefabs/weapons/wpn_sword_0003.prefab";
    assert_eq!(
        (kind_of(w), id_of(w).as_str()),
        ("weapon", "wpn_sword_0003")
    );
    assert_eq!(
        kind_of("assets/x/postmodels/characters/chr_0005_chen_postmodel.prefab"),
        "operator"
    );
    assert_eq!(file_stem("a/b c"), "a_b_c");
}

#[test]
fn candidates_prefer_local_prefabs_with_objects() {
    let rec =
        |cab: &str, classes: &[(i32, usize)], containers: Vec<(String, i64, i64)>| CabRecord {
            cab: cab.into(),
            chunk: "C".into(),
            sf_size: 0,
            resources: vec![],
            resource_sizes: BTreeMap::new(),
            classes: classes.iter().copied().collect::<BTreeMap<_, _>>(),
            containers,
            externals: vec![],
        };
    let path = "assets/x/postmodels/enemies/eny_0001_a_postmodel.prefab".to_string();
    let records = vec![
        rec(
            "CAB-a",
            &[(1, 3), (137, 1)],
            vec![(path.clone(), 0, 42), ("assets/x/t.tga".into(), 0, 1)],
        ),
        rec("CAB-b", &[(28, 1)], vec![(path.clone(), 0, 43)]),
        rec("CAB-c", &[(1, 1)], vec![(path.clone(), 1, 44)]),
    ];
    let found = candidates(&records, "enemies");
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].sources, vec![("CAB-a".to_string(), 42)]);
    assert_eq!(found[0].id, "eny_0001_a");
}

#[test]
fn bc5_normal_maps_get_reconstructed_z() {
    let mut img = image::RgbaImage::new(4, 4);
    for p in img.pixels_mut() {
        p.0 = [128, 128, 0, 255];
    }
    let n = normal_map(&img, "BC5").unwrap();
    assert!(n.pixels().all(|p| p.0[2] == 255));
    // A colorful albedo is not a normal map.
    for p in img.pixels_mut() {
        p.0 = [250, 20, 30, 255];
    }
    assert!(normal_map(&img, "BC7").is_none());
}

/// Checks an export made by `endfield-models clips` and then `charinfo` (with the perform
/// configs): the steps between a clip's events and what a perform brings out are only run
/// by the binary, against game data.
///
/// `RIG_FIXTURE_MODELS=<models dir> cargo test --features acl -- --ignored exported_performs`
#[test]
#[ignore = "needs an export (endfield-models clips, then charinfo) in RIG_FIXTURE_MODELS"]
fn exported_performs_follow_their_clips_events() {
    use serde_json::Value;
    let Ok(models) = std::env::var("RIG_FIXTURE_MODELS") else {
        eprintln!("RIG_FIXTURE_MODELS not set");
        return;
    };
    let models = std::path::PathBuf::from(models);
    let read = |path: std::path::PathBuf| -> Value {
        serde_json::from_slice(&std::fs::read(&path).unwrap_or_else(|e| panic!("{path:?}: {e}")))
            .unwrap()
    };
    let end = "a_actor_minghe_sprint_dash_sp_l_end.glb";

    let clips = read(models.join("clips/operator/chr_0037_minghe/index.json"));
    let entry = clips
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["file"] == end)
        .expect("the end clip is exported");
    let fired = |name: &str| {
        entry["events"]
            .as_array()
            .and_then(|events| events.iter().find(|e| e[1] == name))
            .and_then(|e| e[0].as_f64())
            .unwrap_or_else(|| panic!("the end clip fires {name}"))
    };
    let (dash_end, detach, broke) = (fired("DashEnd"), fired("HorseDetach"), fired("HorseBreak"));

    let deco = read(models.join("charinfo/deco/chr_0037_minghe/index.json"));
    let plays = |effect: &str| -> Vec<(f64, Option<f64>)> {
        deco["fx"][end]
            .as_array()
            .expect("the end clip has effects")
            .iter()
            .find(|e| e["effect"].as_str().is_some_and(|f| f.ends_with(effect)))
            .unwrap_or_else(|| panic!("{effect} is in the end clip"))["plays"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| (w[0].as_f64().unwrap(), w[1].as_f64()))
            .collect()
    };
    let near = |a: f64, b: f64| (a - b).abs() < 1e-3;
    // Began in the clip before, stopped by the end clip's event.
    let riding = plays("_l_02.glb");
    assert!(riding[0].0 < 0.0 && riding[0].1.is_some_and(|to| near(to, dash_end)));
    // Started by the end clip's event, never stopped.
    let burst = plays("_l_03.glb");
    assert!(near(burst[0].0, broke) && burst[0].1.is_none());
    let free: Vec<f64> = deco["clips"][end]
        .as_object()
        .expect("the end clip has objects")
        .values()
        .filter_map(|item| item["free"].as_f64())
        .collect();
    assert!(free.iter().any(|at| near(*at, detach)), "{free:?}");

    // Every effect that rides on an object is in a clip that the object is in.
    let mut riders = 0;
    for dir in std::fs::read_dir(models.join("charinfo/deco")).unwrap() {
        let index = dir.unwrap().path().join("index.json");
        if !index.exists() {
            continue;
        }
        let deco = read(index.clone());
        let Some(fx) = deco["fx"].as_object() else {
            continue;
        };
        for (file, effects) in fx {
            for effect in effects.as_array().unwrap() {
                let Some(on) = effect["on"].as_u64() else {
                    continue;
                };
                riders += 1;
                assert!(
                    deco["clips"][file].get(on.to_string()).is_some(),
                    "{index:?}: {file} has an effect on object {on}, which is not in it"
                );
            }
        }
    }
    assert!(riders > 0);
}

/// In an export, the menu's copy of a clip (`…_ui_…`) carries what a perform shows over
/// the plain one: each effect, on the perform's own object or on the menu model's prop
/// that is that object there, and each object that has no such prop. A menu state reads
/// its props by state, so the state holds the same. Before this the menu played 13 such
/// states of 7 operators with nothing.
///
/// `RIG_FIXTURE_MODELS=<models dir> cargo test --features acl -- --ignored exported_menu_clips`
#[test]
#[ignore = "needs an export (endfield-models clips, then charinfo) in RIG_FIXTURE_MODELS"]
fn exported_menu_clips_carry_their_performs() {
    use serde_json::Value;
    let Ok(models) = std::env::var("RIG_FIXTURE_MODELS") else {
        eprintln!("RIG_FIXTURE_MODELS not set");
        return;
    };
    let models = std::path::PathBuf::from(models);
    let read = |path: std::path::PathBuf| -> Option<Value> {
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    };
    let (mut states, mut riding, mut brought, mut stood, mut tinted) = (0, 0, 0, 0, 0);
    for dir in std::fs::read_dir(models.join("charinfo/deco")).unwrap() {
        let dir = dir.unwrap().path();
        let id = dir.file_name().unwrap().to_string_lossy().into_owned();
        let (Some(deco), Some(menu)) = (
            read(dir.join("index.json")),
            read(models.join(format!("clips/operator/{id}/menu.json"))),
        ) else {
            continue;
        };
        let kind = |n: &str| -> String {
            deco["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["n"].as_u64().is_some_and(|i| i.to_string() == n))
                .unwrap_or_else(|| panic!("{id}: no item {n}"))["kind"]
                .as_str()
                .unwrap()
                .to_string()
        };
        let brings = |file: &str| -> Vec<String> {
            deco["clips"][file]
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(n, _)| kind(n) == "attachment")
                .map(|(n, _)| n.clone())
                .collect()
        };
        let effects = |file: &str| deco["fx"][file].as_array().cloned().unwrap_or_default();
        let tints = |file: &str| deco["tints"][file].as_array().cloned().unwrap_or_default();
        let meshes = |n: &str| -> Vec<String> {
            let Ok(bytes) = std::fs::read(dir.join(format!("{n}.glb"))) else {
                return Vec::new();
            };
            let len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
            let doc: Value = serde_json::from_slice(&bytes[20..20 + len]).unwrap();
            let mut names: Vec<String> = doc["meshes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|mesh| Some(mesh["name"].as_str()?.to_string()))
                .collect();
            names.sort();
            names.dedup();
            names
        };
        for (state, at) in menu["states"].as_object().unwrap() {
            let Some(ui) = at["clip"].as_str().filter(|c| c.contains("_ui_")) else {
                continue;
            };
            let plain = ui.replacen("_ui_", "_", 1);
            if brings(&plain).is_empty() && effects(&plain).is_empty() {
                continue;
            }
            states += 1;
            let here = &deco["clips"][ui];
            let has = |n: &str| here.get(n).is_some();
            let own_clip = |n: &str| -> Option<String> {
                let file = here[n]["clip"].as_str()?;
                Some(file.rsplit('/').next()?.replace("_ui_", "_"))
            };
            // The model's own props that are object `n` here: of its meshes, in the clip.
            let stand_ins = |n: &str| -> Vec<String> {
                let of = meshes(n);
                here.as_object()
                    .into_iter()
                    .flatten()
                    .map(|(k, _)| k.clone())
                    .filter(|k| kind(k) == "deco" && !of.is_empty() && meshes(k) == of)
                    .collect()
            };
            // The menu reads by state: what the clip brings out is what the state does,
            // no more and no less, and no more than the plain clip brings out.
            let in_state: Vec<String> = deco["states"][state]
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(n, _)| kind(n) == "attachment")
                .map(|(n, _)| n.clone())
                .collect();
            assert_eq!(
                in_state,
                brings(ui),
                "{id} {state}: objects by state and by clip"
            );
            for n in brings(ui) {
                assert!(
                    brings(&plain).contains(&n),
                    "{id} {state}: {ui} brings out object {n}, {plain} does not"
                );
            }
            let mut stands_for: Vec<String> = Vec::new();
            for n in brings(&plain) {
                let was = &deco["clips"][plain.as_str()][&n];
                let named = |entry: &Value| -> Option<String> {
                    let file = entry["clip"].as_str()?;
                    Some(file.rsplit('/').next()?.replace("_ui_", "_"))
                };
                let own: Vec<String> = stand_ins(&n)
                    .into_iter()
                    .filter(|k| named(was).is_none() || named(&here[k]) == named(was))
                    .collect();
                assert!(
                    has(&n) || !own.is_empty(),
                    "{id} {state}: object {n} of {plain} is not in {ui}"
                );
                if has(&n) {
                    brought += 1;
                    // Beside a prop of its meshes only as another widget: each with a
                    // clip of its own, and not the same one.
                    for k in &own {
                        let (a, b) = (own_clip(&n), own_clip(k));
                        assert!(
                            a.is_some() && b.is_some() && a != b,
                            "{id} {state}: object {n} is in {ui} beside prop {k}, which is it"
                        );
                    }
                    assert_eq!(
                        deco["states"][state][&n], here[&n],
                        "{id} {state}: object {n} is not read by state"
                    );
                    // As the plain clip has it: shown over a window, by the same clip.
                    assert_eq!(named(&here[&n]), named(was), "{id} {state}: object {n}");
                    assert!(
                        here[&n]["shown"].as_array().is_some_and(|w| !w.is_empty()),
                        "{id} {state}: object {n} is never shown"
                    );
                    if let Some(file) = here[&n]["clip"].as_str() {
                        assert!(dir.join(file).is_file(), "{id} {state}: no file {file}");
                    }
                } else {
                    stood += 1;
                    // One prop for one object, and in the state as well.
                    let free = own
                        .iter()
                        .find(|k| !stands_for.contains(k))
                        .unwrap_or_else(|| panic!("{id} {state}: no prop left for object {n}"));
                    assert!(
                        deco["states"][state].get(free).is_some(),
                        "{id} {state}: prop {free}, which is object {n}, is not in the state"
                    );
                    stands_for.push(free.clone());
                }
            }
            // What rides on an object rides on it here, or on a prop that is it where
            // the object is not brought out.
            let rides = |ours: &Value, theirs: &Value, what: &str| {
                let (Some(on), Some(was)) = (ours["on"].as_u64(), theirs["on"].as_u64()) else {
                    assert_eq!(ours["on"], theirs["on"], "{id} {state}: {what} of {ui}");
                    return false;
                };
                let (on, was) = (on.to_string(), was.to_string());
                assert!(
                    has(&on) && deco["states"][state].get(&on).is_some(),
                    "{id} {state}: {what} rides on {on}, which {ui} or the state lacks"
                );
                if on == was {
                    return false;
                }
                assert!(
                    !has(&was) && stand_ins(&was).contains(&on),
                    "{id} {state}: {what} rides on {on}, not on {was} or a prop that is it"
                );
                true
            };
            let apart_from = |entry: &Value, keys: &[&str]| {
                let mut entry = entry.as_object().cloned().unwrap_or_default();
                for key in keys {
                    entry.remove(*key);
                }
                entry
            };
            let (ours, theirs) = (effects(ui), effects(&plain));
            assert_eq!(ours.len(), theirs.len(), "{id} {state}: effects of {ui}");
            for (ours, theirs) in ours.iter().zip(&theirs) {
                // When it plays is the clip's own affair: the two may differ in length.
                assert_eq!(
                    apart_from(ours, &["on", "plays"]),
                    apart_from(theirs, &["on", "plays"]),
                    "{id} {state}: an effect of {ui}"
                );
                riding += usize::from(rides(ours, theirs, "an effect"));
            }
            let (ours, theirs) = (tints(ui), tints(&plain));
            assert_eq!(ours.len(), theirs.len(), "{id} {state}: tints of {ui}");
            for (ours, theirs) in ours.iter().zip(&theirs) {
                assert_eq!(
                    apart_from(ours, &["on", "plays"]),
                    apart_from(theirs, &["on", "plays"]),
                    "{id} {state}: a tint of {ui}"
                );
                rides(ours, theirs, "a tint");
                tinted += 1;
            }
        }
    }
    assert!(
        states >= 48,
        "{states} menu states play a clip with a perform"
    );
    assert!(
        brought >= 25 && stood >= 28 && riding >= 35 && tinted >= 1,
        "{brought} brought, {stood} stood for, {riding} riding, {tinted} tinted"
    );
}

/// Checks that every mesh of every exported effect says how its indices split between
/// materials, and that the sizes add up to the indices it has: the player draws one
/// material only where a mesh does not say.
///
/// `RIG_FIXTURE_MODELS=<models dir> cargo test --features acl -- --ignored exported_effect_meshes`
#[test]
#[ignore = "needs an export (endfield-models charinfo) in RIG_FIXTURE_MODELS"]
fn exported_effect_meshes_say_their_submesh_sizes() {
    use serde_json::Value;
    let Ok(models) = std::env::var("RIG_FIXTURE_MODELS") else {
        eprintln!("RIG_FIXTURE_MODELS not set");
        return;
    };
    let deco = std::path::PathBuf::from(models).join("charinfo/deco");
    let mut meshes = 0;
    for dir in std::fs::read_dir(deco).unwrap() {
        let dir = dir.unwrap().path();
        if !dir.is_dir() {
            continue;
        }
        for file in std::fs::read_dir(dir).unwrap() {
            let path = file.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if !name.starts_with("fx-") || !name.ends_with(".glb") {
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            let len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
            let doc: Value = serde_json::from_slice(&bytes[20..20 + len]).unwrap();
            for node in doc["asset"]["extras"]["effect"]["nodes"]
                .as_array()
                .unwrap()
            {
                for kind in ["mesh", "skinned"] {
                    if !node[kind].is_object() {
                        continue;
                    }
                    meshes += 1;
                    let total: u64 = node[kind]["parts"]
                        .as_array()
                        .unwrap_or_else(|| panic!("{path:?}: {} has no parts", node["name"]))
                        .iter()
                        .map(|n| n.as_u64().unwrap())
                        .sum();
                    let mesh = &doc["meshes"][node[kind]["mesh"].as_u64().unwrap() as usize];
                    let indices = mesh["primitives"][0]["indices"].as_u64().unwrap() as usize;
                    assert_eq!(
                        Some(total),
                        doc["accessors"][indices]["count"].as_u64(),
                        "{path:?}: {}",
                        node["name"]
                    );
                }
            }
        }
    }
    assert!(meshes > 0);
}

/// Exports every prefab of a store directory and checks structure and skin weights.
///
/// `RIG_FIXTURE_STORE=<store dir> RIG_FIXTURE_FILTER=<substring> cargo test -- --ignored rig_fixture`
#[test]
#[ignore = "needs a scanned store (endfield-models scan) in RIG_FIXTURE_STORE"]
fn rig_fixture_exports_valid_skinned_glbs() {
    use crate::extraction::rig::store::{CabSource, read_index};
    use crate::extraction::rig::{ChunkFiles, ExportOptions, Exporter, ObjRef};
    let Ok(store) = std::env::var("RIG_FIXTURE_STORE") else {
        eprintln!("RIG_FIXTURE_STORE not set");
        return;
    };
    let filter = std::env::var("RIG_FIXTURE_FILTER").unwrap_or_else(|_| "postmodels/".into());
    let store = std::path::PathBuf::from(store);
    let records = read_index(&store).unwrap();
    let found = candidates(&records, &filter);
    assert!(!found.is_empty(), "no prefabs match {filter}");
    let mut source = CabSource::new(Some(store), ChunkFiles::default());
    let mut skinned = 0;
    for cand in found.iter().take(10) {
        let (cab, path_id) = &cand.sources[0];
        let file = source.get(cab).unwrap();
        let Ok(export) = Exporter::new(&mut source, ExportOptions::default()).export(
            ObjRef {
                file,
                path_id: *path_id,
            },
            json!({}),
        ) else {
            continue;
        };
        let (doc, bin) = gltf::parse_glb(&export.glb).unwrap();
        assert!(gltf::check_document(&doc, bin).is_empty());
        for mesh in doc["meshes"].as_array().unwrap() {
            for prim in mesh["primitives"].as_array().unwrap() {
                let Some(w) = prim["attributes"].get("WEIGHTS_0").and_then(Value::as_u64) else {
                    continue;
                };
                skinned += 1;
                let acc = &doc["accessors"][w as usize];
                let view = &doc["bufferViews"][acc["bufferView"].as_u64().unwrap() as usize];
                let off = view["byteOffset"].as_u64().unwrap() as usize;
                for v in 0..acc["count"].as_u64().unwrap() as usize {
                    let sum: f32 = (0..4)
                        .map(|k| {
                            f32::from_le_bytes(
                                bin[off + (v * 4 + k) * 4..][..4].try_into().unwrap(),
                            )
                        })
                        .sum();
                    assert!((sum - 1.0).abs() < 1e-5, "{}: weight sum {sum}", cand.id);
                }
            }
        }
    }
    eprintln!("checked {skinned} skinned primitives");
}

mod anim {
    use crate::extraction::rig::anim::{self, DecodedClip, TrackBinding};
    use crate::extraction::rig::gltf::{self, Builder};
    use serde_json::{Value, json};

    fn binding(path: u32, attribute: i64, type_id: i64) -> Value {
        json!({"path": path, "attribute": attribute, "typeID": type_id, "customType": 0, "isPPtrCurve": 0})
    }

    #[test]
    fn crc32_matches_ieee_check_value() {
        assert_eq!(anim::crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(anim::crc32(b""), 0);
    }

    /// ACL transform track `i` is the `i`-th distinct Transform path, in binding order;
    /// non-Transform bindings (Animator floats) are not tracks.
    #[test]
    fn bindings_group_into_tracks_in_first_seen_order() {
        let bindings = vec![
            binding(10, 1, 4),
            binding(20, 1, 4),
            binding(10, 2, 4),
            binding(20, 2, 4),
            binding(20, 3, 4),
            binding(99, 0, 95),
        ];
        let tracks = anim::transform_bindings(&bindings);
        assert_eq!(
            tracks,
            vec![
                TrackBinding {
                    path_hash: 10,
                    position: true,
                    rotation: true,
                    scale: false
                },
                TrackBinding {
                    path_hash: 20,
                    position: true,
                    rotation: true,
                    scale: true
                },
            ]
        );
    }

    /// Bindings come grouped by attribute; a rotation-only path listed after every position
    /// still takes its place in the Transform order the groups share (as in Laevatain's
    /// `interact_receive_gift`, whose tracks were shifted onto the wrong nodes).
    #[test]
    fn rotation_only_paths_keep_their_track_slot() {
        let bindings = vec![
            binding(10, 1, 4),
            binding(30, 1, 4),
            binding(10, 2, 4),
            binding(20, 2, 4),
            binding(30, 2, 4),
            binding(40, 2, 4),
        ];
        let order: Vec<(u32, bool)> = anim::transform_bindings(&bindings)
            .iter()
            .map(|t| (t.path_hash, t.position))
            .collect();
        assert_eq!(
            order,
            vec![(10, true), (20, false), (30, true), (40, false)]
        );
    }

    /// Contradicting groups (no shared order) fall back to first-seen order.
    #[test]
    fn contradicting_binding_groups_fall_back_to_first_seen() {
        let bindings = vec![
            binding(10, 1, 4),
            binding(20, 1, 4),
            binding(20, 2, 4),
            binding(10, 2, 4),
        ];
        let order: Vec<u32> = anim::transform_bindings(&bindings)
            .iter()
            .map(|t| t.path_hash)
            .collect();
        assert_eq!(order, vec![10, 20]);
    }

    #[test]
    fn quaternion_keys_stay_in_one_hemisphere() {
        let mut keys = [
            [0.0, 0.0, 0.1, 0.995],
            [0.0, 0.0, -0.2, -0.98],
            [0.0, 0.0, 0.3, 0.954],
        ];
        anim::make_continuous(&mut keys);
        assert!(keys[1][3] > 0.0 && keys[2][3] > 0.0);
        assert!(anim::is_constant(&[[1.0f32, 2.0], [1.0, 2.0 + 1e-7]], 1e-6));
        assert!(!anim::is_constant(&[[1.0f32, 2.0], [1.0, 2.1]], 1e-6));
    }

    /// Node paths below the animator root hash like Unity binding paths ("" is the root).
    #[test]
    fn node_paths_hash_like_unity() {
        let nodes = vec![
            json!({"name": "root", "children": [1]}),
            json!({"name": "Bip001", "children": [2]}),
            json!({"name": "Bip001 Pelvis"}),
        ];
        let map = anim::node_path_hashes(&nodes, 0);
        assert_eq!(map[&anim::crc32(b"")], 0);
        assert_eq!(map[&anim::crc32(b"Bip001")], 1);
        assert_eq!(map[&anim::crc32(b"Bip001/Bip001 Pelvis")], 2);
    }

    /// Channels are converted to glTF space, constant curves collapse to one key, and the
    /// document stays structurally valid.
    #[test]
    fn decoded_clip_becomes_valid_gltf_animation() {
        let tracks = vec![
            TrackBinding {
                path_hash: anim::crc32(b"a"),
                position: true,
                rotation: true,
                scale: false,
            },
            TrackBinding {
                path_hash: anim::crc32(b"missing"),
                position: true,
                rotation: false,
                scale: false,
            },
        ];
        let samples_per_track = |s: usize, moving: bool| {
            let angle = if moving { s as f32 * 0.1 } else { 0.0 };
            // rotation xyzw (about Y), translation xyz, scale xyz
            vec![
                0.0,
                (angle / 2.0).sin(),
                0.0,
                (angle / 2.0).cos(),
                1.0,
                2.0,
                3.0,
                1.0,
                1.0,
                1.0,
            ]
        };
        let mut samples = Vec::new();
        for s in 0..3 {
            samples.extend(samples_per_track(s, true));
            samples.extend(samples_per_track(s, false));
        }
        let clip = DecodedClip {
            name: "test".into(),
            sample_rate: 30.0,
            num_samples: 3,
            tracks,
            samples,
        };
        let mut b = Builder::default();
        b.nodes.push(json!({"name": "root", "children": [1]}));
        b.nodes.push(json!({"name": "a"}));
        let nodes = anim::node_path_hashes(&b.nodes, 0);
        let mut animations = Vec::new();
        let stats = anim::add_animation(&mut b, &mut animations, &clip, &nodes);
        assert_eq!(
            (stats.matched_tracks, stats.unmatched_tracks, stats.channels),
            (1, 1, 2)
        );
        assert!((stats.duration - 2.0 / 30.0).abs() < 1e-6);
        b.animations = animations;
        let (doc, glb) = b.finish(vec![0], json!({}));
        let (_, bin) = gltf::parse_glb(&glb).unwrap();
        assert!(gltf::check_document(&doc, bin).is_empty());
        let anim = &doc["animations"][0];
        let accessor = |i: &Value| doc["accessors"][i.as_u64().unwrap() as usize].clone();
        let rotation = anim["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["target"]["path"] == "rotation")
            .unwrap();
        let translation = anim["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["target"]["path"] == "translation")
            .unwrap();
        let sampler = |c: &Value| anim["samplers"][c["sampler"].as_u64().unwrap() as usize].clone();
        assert_eq!(accessor(&sampler(rotation)["output"])["count"], 3);
        // Constant translation keeps a single key; X is mirrored.
        let t_out = accessor(&sampler(translation)["output"]);
        assert_eq!(t_out["count"], 1);
        let view = &doc["bufferViews"][t_out["bufferView"].as_u64().unwrap() as usize];
        let off = view["byteOffset"].as_u64().unwrap() as usize;
        let x = f32::from_le_bytes(bin[off..off + 4].try_into().unwrap());
        assert_eq!(x, -1.0);
    }

    #[cfg(feature = "acl")]
    #[test]
    fn acl_rejects_garbage_buffers() {
        use crate::extraction::rig::acl;
        assert!(acl::transforms(&[0u8; 64]).is_err());
        assert!(acl::info(&[]).is_err());
    }

    /// Decodes a real clip's `TransformBufferData` (dumped to a file) with the vendored ACL.
    /// `RIG_ACL_FIXTURE=<file> cargo test --features acl -- --ignored acl_fixture`
    #[cfg(feature = "acl")]
    #[test]
    #[ignore = "needs RIG_ACL_FIXTURE pointing at a dumped TransformBufferData"]
    fn acl_fixture_decodes_unit_quaternions() {
        use crate::extraction::rig::acl;
        let Ok(path) = std::env::var("RIG_ACL_FIXTURE") else {
            return;
        };
        let data = std::fs::read(path).unwrap();
        let (info, out) = acl::transforms(&data).unwrap();
        assert_eq!(info.track_type, 12);
        assert_eq!(
            out.len(),
            info.num_tracks as usize * info.num_samples as usize * acl::TRANSFORM_STRIDE
        );
        for q in out.as_chunks::<{ acl::TRANSFORM_STRIDE }>().0 {
            let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
            assert!((len - 1.0).abs() < 1e-3, "non-unit quaternion {len}");
        }
    }
}

mod review_fixes {
    use super::skinned_document;
    use crate::extraction::rig::acl;
    use crate::extraction::rig::anim::{self, DecodedClip, TrackBinding};
    use crate::extraction::rig::entity::{claim_output, kind_of, merge_index};
    use crate::extraction::rig::gltf::{self, Builder};
    use crate::extraction::rig::store::{self, CabRecord, FileLock};
    use serde_json::json;
    use std::collections::{BTreeMap, HashMap};

    /// NPC variants of operators are their own kind and never claim the operator's file.
    #[test]
    fn npc_postmodels_are_not_operators() {
        let npc = "assets/beyond/dynamicassets/gameplay/actors/postmodels/npc/chr_0023_antal_postmodel.prefab";
        let op = "assets/beyond/dynamicassets/gameplay/actors/postmodels/characters/chr_0023_antal_postmodel.prefab";
        assert_eq!(kind_of(npc), "npc");
        assert_eq!(kind_of(op), "operator");
    }

    #[test]
    fn output_paths_are_unique_per_run() {
        let mut claimed = HashMap::new();
        let a = claim_output(&mut claimed, "operator", "chr_0023_antal", "a/x.prefab");
        let again = claim_output(&mut claimed, "operator", "chr_0023_antal", "a/x.prefab");
        let b = claim_output(&mut claimed, "operator", "chr_0023_antal", "b/x.prefab");
        assert_eq!(a, "operator/chr_0023_antal.glb");
        assert_eq!(again, a);
        assert_ne!(b, a);
        assert!(b.starts_with("operator/chr_0023_antal__") && b.ends_with(".glb"));
    }

    /// Fresh entries replace old ones for the same container or the same file, and no two
    /// merged entries share a GLB.
    #[test]
    fn merged_index_never_shares_a_file() {
        let old = json!({"entries": [
            {"kind": "operator", "id": "chr_0023_antal", "container": "npc/antal", "glb": "operator/chr_0023_antal.glb"},
            {"kind": "enemy", "id": "eny_1", "container": "e1", "glb": "enemy/eny_1.glb"},
            {"kind": "enemy", "id": "eny_1b", "container": "e1b", "glb": "enemy/eny_1.glb"},
            {"kind": "weapon", "id": "wpn_1", "container": "w1", "glb": "weapon/wpn_1.glb"},
        ]});
        let fresh = vec![
            json!({"kind": "operator", "id": "chr_0023_antal", "container": "characters/antal", "glb": "operator/chr_0023_antal.glb"}),
            json!({"kind": "weapon", "id": "wpn_1", "container": "w1", "glb": "weapon/wpn_1.glb"}),
        ];
        let merged = merge_index(Some(&old), fresh, &|_, _| false);
        let glbs: Vec<&str> = merged.iter().filter_map(|e| e["glb"].as_str()).collect();
        let mut unique = glbs.clone();
        unique.dedup();
        assert_eq!(glbs.len(), 3, "{merged:?}");
        assert_eq!(unique.len(), glbs.len());
        let antal = merged.iter().find(|e| e["id"] == "chr_0023_antal").unwrap();
        assert_eq!(antal["container"], "characters/antal");
    }

    /// Failures of prefabs a run covered but no longer exports are dropped; others are kept.
    #[test]
    fn merged_index_drops_covered_old_failures() {
        let old = json!({"entries": [
            {"kind": "operator", "id": "shell", "container": "postmodels/characters/memoryshells/shell", "error": "no renderable meshes"},
            {"kind": "operator", "id": "kept", "container": "postmodels/characters/kept", "glb": "operator/kept.glb"},
            {"kind": "enemy", "id": "boss", "container": "postmodels/enemies/boss", "error": "no renderable meshes"},
        ]});
        let covered = |c: &str, _: &str| c.contains("postmodels/characters");
        let merged = merge_index(Some(&old), vec![], &covered);
        let ids: Vec<&str> = merged.iter().filter_map(|e| e["id"].as_str()).collect();
        assert_eq!(ids, ["boss", "kept"]);
    }

    #[test]
    fn temp_paths_are_unique_and_hidden() {
        let path = std::path::Path::new("/store/res/CAB-x.resS");
        let a = store::temp_path(path);
        let b = store::temp_path(path);
        let c = store::temp_path(std::path::Path::new("/store/res/CAB-x.resource"));
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.parent(), path.parent());
        assert!(
            a.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with(".CAB-x.resS.")
        );
    }

    #[test]
    fn file_lock_is_exclusive_and_released() {
        let dir = std::env::temp_dir().join(format!("fluorite-rig-lock-{}", std::process::id()));
        let path = dir.join("x.lock");
        let lock = FileLock::try_acquire(&path).unwrap().expect("free lock");
        assert!(FileLock::try_acquire(&path).unwrap().is_none());
        drop(lock);
        assert!(FileLock::try_acquire(&path).unwrap().is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn rec(
        cab: &str,
        chunk: &str,
        classes: &[i32],
        container: &str,
        resources: &[&str],
    ) -> CabRecord {
        CabRecord {
            cab: cab.into(),
            chunk: chunk.into(),
            sf_size: 0,
            resources: resources.iter().map(|r| r.to_string()).collect(),
            resource_sizes: BTreeMap::new(),
            classes: classes.iter().map(|c| (*c, 1)).collect(),
            containers: vec![(container.into(), 0, 1)],
            externals: vec![],
        }
    }

    /// A CAB listed by a stale (irrelevant-looking) record and a newer relevant one is kept.
    #[test]
    fn prune_keeps_files_any_record_needs() {
        let entity = "assets/beyond/arts/entity/actor/girl/chen/models/a.fbx";
        let scene = "assets/beyond/arts/environment/x.mat";
        let records = vec![
            rec("CAB-shared", "OLD", &[114], scene, &["CAB-shared.resS"]),
            rec("CAB-shared", "NEW", &[43], entity, &["CAB-shared.resS"]),
            rec("CAB-scene", "NEW", &[43], scene, &["CAB-scene.resS"]),
        ];
        let (sf, res) = store::prune_plan(&records);
        assert!(!sf.contains("CAB-shared") && !res.contains("CAB-shared.resS"));
        assert!(sf.contains("CAB-scene") && res.contains("CAB-scene.resS"));
    }

    #[test]
    fn acl_output_size_is_checked() {
        assert_eq!(
            acl::output_len(373, 151, acl::TRANSFORM_STRIDE),
            Ok(563_230)
        );
        assert!(acl::output_len(u32::MAX, u32::MAX, acl::TRANSFORM_STRIDE).is_err());
        assert!(acl::output_len(1 << 16, 1 << 11, 1).is_err());
    }

    #[test]
    fn clips_without_usable_timing_are_rejected_without_panicking() {
        assert!(anim::validate_timing(0, 60.0).is_err());
        assert!(anim::validate_timing(10, 0.0).is_err());
        assert!(anim::validate_timing(10, f32::NAN).is_err());
        assert!(anim::validate_timing(1, 0.0).is_ok());
        assert!(anim::validate_timing(151, 60.0).is_ok());
        let tracks = vec![TrackBinding {
            path_hash: 0,
            position: true,
            rotation: true,
            scale: false,
        }];
        for (num_samples, rate, samples) in [
            (0, 60.0, vec![]),
            (3, 60.0, vec![0.0; 10]),
            (2, 0.0, vec![0.0; 20]),
        ] {
            let clip = DecodedClip {
                name: "bad".into(),
                sample_rate: rate,
                num_samples,
                tracks: tracks.clone(),
                samples,
            };
            let mut b = Builder::default();
            b.nodes.push(json!({"name": "root"}));
            let nodes = anim::node_path_hashes(&b.nodes, 0);
            let mut animations = Vec::new();
            let stats = anim::add_animation(&mut b, &mut animations, &clip, &nodes);
            assert_eq!(stats.channels, 0);
            assert!(animations.is_empty());
        }
    }

    #[test]
    fn repeated_joints_are_rejected() {
        let (mut doc, glb) = skinned_document(2);
        let (_, bin) = gltf::parse_glb(&glb).unwrap();
        let root = doc["skins"][0]["joints"][0].clone();
        doc["skins"][0]["joints"] = json!([root, root]);
        let errors = gltf::check_document(&doc, bin);
        assert!(
            errors.iter().any(|e| e.contains("more than once")),
            "{errors:?}"
        );
    }

    #[test]
    fn joint_indices_beyond_the_skin_are_rejected() {
        let (mut doc, glb) = skinned_document(1);
        let (_, bin) = gltf::parse_glb(&glb).unwrap();
        // The mesh uses joint index 1; a one-joint skin can't serve it.
        let root = doc["skins"][0]["joints"][0].clone();
        doc["skins"][0]["joints"] = json!([root]);
        let errors = gltf::check_document(&doc, bin);
        assert!(
            errors.iter().any(|e| e.contains("JOINTS_0 index 1 >= 1")),
            "{errors:?}"
        );
    }
}

mod avatar_models {
    use crate::extraction::rig::avatar::Skeleton;
    use crate::extraction::rig::entity::{avatar_candidates, avatar_model_id};
    use crate::extraction::rig::store::CabRecord;
    use serde_json::json;
    use std::collections::BTreeMap;

    #[test]
    fn avatar_model_ids_follow_npc_data_keys() {
        let path =
            "assets/beyond/arts/entity/npc/major/girl/qinjc/models/sk_npc_major_qinjc_01.fbx";
        assert_eq!(avatar_model_id(path), "spl_qinjc");
        assert_eq!(
            avatar_model_id("a/models/sk_npc_major_andrewhq_01.fbx"),
            "spl_andrewhq"
        );
        assert_eq!(avatar_model_id("a/models/sk_thing.fbx"), "thing");
    }

    #[test]
    fn avatar_candidates_need_avatar_meshes_and_no_game_objects() {
        let path =
            "assets/beyond/arts/entity/npc/major/girl/qinjc/models/sk_npc_major_qinjc_01.fbx";
        let rec = |cab: &str, classes: &[i32]| CabRecord {
            cab: cab.into(),
            chunk: "C".into(),
            sf_size: 0,
            resources: vec![],
            resource_sizes: BTreeMap::new(),
            classes: classes.iter().map(|c| (*c, 1)).collect(),
            containers: vec![(path.into(), 0, 1), (path.into(), 0, 2)],
            externals: vec![],
        };
        let found = avatar_candidates(
            &[rec("CAB-a", &[43, 90, 142]), rec("CAB-b", &[1, 4, 43, 90])],
            "npc/major",
        );
        assert_eq!(found.len(), 1);
        assert!(found[0].avatar);
        assert_eq!(found[0].kind, "npc");
        assert_eq!(found[0].id, "spl_qinjc");
        assert_eq!(
            found[0].sources,
            vec![("CAB-a".to_string(), 1), ("CAB-a".to_string(), 2)]
        );
    }

    fn pose(t: f64) -> serde_json::Value {
        json!({"t": {"x": 0.0, "y": t, "z": 0.0}, "q": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}, "s": {"x": 1.0, "y": 1.0, "z": 1.0}})
    }

    #[test]
    fn skeleton_reads_ids_parents_poses_and_tos_names() {
        let avatar = json!({
            "m_Avatar": {
                "m_AvatarSkeleton": {"data": {"m_ID": [0, 11, 22], "m_Node": [
                    {"m_ParentId": -1}, {"m_ParentId": 0}, {"m_ParentId": 1}
                ]}},
                "m_AvatarSkeletonPose": {"data": {"m_X": [pose(0.0), pose(1.0), pose(0.5)]}}
            },
            "m_TOS": {"0": "", "11": "Root", "22": "Root/Bip001"}
        });
        let s = Skeleton::from_avatar(&avatar).unwrap();
        assert_eq!(s.len(), 3);
        assert_eq!((s.parent(0), s.parent(2)), (None, Some(1)));
        assert_eq!(s.name(2), "Bip001");
        assert_eq!(s.local[1].0, [0.0, 1.0, 0.0]);
        // Children listed before their parents are rejected.
        let mut bad = avatar.clone();
        bad["m_Avatar"]["m_AvatarSkeleton"]["data"]["m_Node"][1]["m_ParentId"] = json!(2);
        assert!(Skeleton::from_avatar(&bad).is_err());
    }
}

#[test]
fn clips_for_other_skeletons_are_detected() {
    use crate::extraction::rig::anim::{self, DecodedClip, TrackBinding};
    let track = |h| TrackBinding {
        path_hash: h,
        position: false,
        rotation: true,
        scale: false,
    };
    let clip = DecodedClip {
        name: "x".into(),
        sample_rate: 30.0,
        num_samples: 1,
        tracks: vec![track(1), track(2), track(3), track(4)],
        samples: vec![],
    };
    let nodes: std::collections::HashMap<u32, usize> = [(1, 0)].into_iter().collect();
    assert!((anim::matched_fraction(&clip, &nodes) - 0.25).abs() < 1e-6);
}

mod npr {
    use crate::extraction::rig::convert::{drawn_materials, tangents, uses_outline_normal};
    use crate::extraction::rig::export::is_shadow_proxy;
    use crate::extraction::rig::lights::{euler_to_quat, normalize_tint, volume};
    use crate::extraction::rig::material::{
        NPR_DATA_SLOTS, TextureRole, color_arrays, is_npr_shader, is_srgb_slot, npr_alpha_mode,
    };
    use crate::extraction::rig::store::is_rig_relevant;
    use serde_json::json;
    use std::collections::BTreeMap;

    /// Warfarin's alpha rules: alpha test → MASK, SrcAlpha blending → BLEND, else OPAQUE
    /// (render queue 2450 hair stays opaque; premultiplied cloth is blended by the client).
    #[test]
    fn npr_alpha_modes_follow_alpha_test_and_blend_factors() {
        let hair = json!({"_EnableAlphaTest": 0.0, "_AlphaClip": 0.0, "_SurfaceType": 0.0});
        assert_eq!(npr_alpha_mode(&hair), ("OPAQUE", None));
        let cloth = json!({"_EnableAlphaTest": 1.0, "_AlphaClipThreshold": 0.177});
        assert_eq!(npr_alpha_mode(&cloth), ("MASK", Some(0.177)));
        let hair_pass = json!({"_SurfaceType": 1.0, "_SrcBlend": 5.0, "_DstBlend": 10.0});
        assert_eq!(npr_alpha_mode(&hair_pass), ("BLEND", None));
        let premultiplied = json!({"_SurfaceType": 1.0, "_SrcBlend": 1.0, "_DstBlend": 10.0});
        assert_eq!(npr_alpha_mode(&premultiplied), ("OPAQUE", None));
    }

    #[test]
    fn npr_data_slots_are_linear_and_lossless() {
        assert!(is_npr_shader("HGRP/CharacterNPR_Hair"));
        assert!(!is_npr_shader("HGRP/Effect/VFXBaseV2"));
        for slot in [
            "_DiffRampMap",
            "_MetallicGlossMap",
            "_SDFLightmap",
            "_ShadowLutTex",
        ] {
            assert!(NPR_DATA_SLOTS.contains(&slot));
            assert!(!is_srgb_slot(slot), "{slot}");
        }
        assert!(is_srgb_slot("_BaseMap") && is_srgb_slot("_FurDyeMap"));
        assert!(TextureRole::Ramp.is_data() && TextureRole::Data.is_data());
        assert!(!TextureRole::BaseColor.is_data());
    }

    #[test]
    fn face_hair_and_eye_slots_are_embedded() {
        for slot in ["_EmotionMap", "_LineMap", "_SplitNormalMap", "_MatcapTex"] {
            assert!(NPR_DATA_SLOTS.contains(&slot), "{slot}");
        }
        assert!(is_srgb_slot("_EmotionMap") && is_srgb_slot("_MatcapTex"));
        assert!(!is_srgb_slot("_LineMap") && !is_srgb_slot("_SplitNormalMap"));
    }

    #[test]
    fn only_materials_that_draw_are_considered() {
        // Submesh 1 is empty, so its material never draws; the last submesh also draws
        // with the materials beyond the submesh count.
        let materials = [Some(10), Some(11), Some(12), Some(13)];
        assert_eq!(
            drawn_materials(&materials, &[false, true, false]),
            [10, 12, 13]
        );
        // A missing slot falls back to the last material.
        assert_eq!(drawn_materials(&[Some(1)], &[false, false]), [1, 1]);
        assert_eq!(drawn_materials(&[None, Some(2)], &[false, false]), [2, 2]);
        // An empty last submesh draws nothing extra.
        assert_eq!(drawn_materials(&materials, &[false, true]), [10]);
        assert!(drawn_materials::<u8>(&[], &[false]).is_empty());
    }

    #[test]
    fn stocking_stroke_and_clear_coat_masks_are_embedded_as_data() {
        for slot in ["_SilkStockingsMask", "_StrokeMap", "_ClearCoatMask"] {
            assert!(NPR_DATA_SLOTS.contains(&slot), "{slot}");
            assert!(!is_srgb_slot(slot), "{slot}");
        }
    }

    /// A quad in the XY plane facing +Z with u along +X and v along +Y: the tangent is +X,
    /// and the bitangent `w · (N × T)` has to point along -Y (where v falls), so w is -1.
    #[test]
    fn tangents_follow_the_uv_layout() {
        let positions = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ];
        let normals = [[0.0, 0.0, 1.0]; 4];
        let uvs = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        let triangles = [0, 1, 2, 0, 2, 3];
        for t in tangents(&positions, &normals, &uvs, &triangles) {
            assert!((t[0] - 1.0).abs() < 1e-6 && t[1].abs() < 1e-6 && t[2].abs() < 1e-6);
            assert_eq!(t[3], -1.0);
        }
        // Mirrored UVs (u along -X) flip both the tangent and its handedness.
        let mirrored = [[1.0, 0.0], [0.0, 0.0], [0.0, 1.0], [1.0, 1.0]];
        for t in tangents(&positions, &normals, &mirrored, &triangles) {
            assert!((t[0] + 1.0).abs() < 1e-6);
            assert_eq!(t[3], 1.0);
        }
        // Reversed winding changes nothing.
        let reversed = [0, 2, 1, 0, 3, 2];
        assert_eq!(
            tangents(&positions, &normals, &uvs, &reversed),
            tangents(&positions, &normals, &uvs, &triangles)
        );
    }

    #[test]
    fn tangents_survive_degenerate_input() {
        let positions = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]];
        let normals = [[0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 0.0, 0.0]];
        // Every vertex shares one UV, and one triangle indexes past the vertices.
        let uvs = [[0.5, 0.5]; 3];
        let out = tangents(&positions, &normals, &uvs, &[0, 1, 2, 0, 1, 9]);
        assert_eq!(out.len(), 3);
        for (t, n) in out.iter().zip(normals) {
            let len = (t[0] * t[0] + t[1] * t[1] + t[2] * t[2]).sqrt();
            assert!((len - 1.0).abs() < 1e-5, "{t:?}");
            assert!((t[0] * n[0] + t[1] * n[1] + t[2] * n[2]).abs() < 1e-5);
            assert!(t[3] == 1.0 || t[3] == -1.0);
        }
    }

    /// Liino: body, face, hair and cloth_02/06 carry the outline normal; cloth_05 smooths
    /// but draws no outline, cloth_03 outlines along the plain normal, and iris has neither.
    #[test]
    fn outline_normals_need_smoothing_and_an_outline() {
        let on = json!({"_OutlineAverageNormal": 1.0, "_EnableOutline": 1.0});
        assert!(uses_outline_normal(Some(&on)));
        let no_outline = json!({"_OutlineAverageNormal": 1.0, "_EnableOutline": 0.0});
        assert!(!uses_outline_normal(Some(&no_outline)));
        let plain = json!({"_OutlineAverageNormal": 0.0, "_EnableOutline": 1.0});
        assert!(!uses_outline_normal(Some(&plain)));
        assert!(!uses_outline_normal(Some(&json!({"_BumpScale": 1.0}))));
        assert!(!uses_outline_normal(None));
    }

    #[test]
    fn colors_become_arrays() {
        let c = color_arrays(Some(
            &json!({"_BaseColor": {"r": 1.0, "g": 0.5, "b": 0.25, "a": 1.0}}),
        ));
        assert_eq!(c, json!({"_BaseColor": [1.0, 0.5, 0.25, 1.0]}));
    }

    #[test]
    fn shadow_proxies_are_recognized() {
        assert!(is_shadow_proxy("S_actor_pelica_body_01_shadowProxyDesktop"));
        assert!(!is_shadow_proxy("S_actor_pelica_body_01_lod0"));
    }

    /// Pelica's tint: (.5792, .6791, 1) / .7896 = (.7336, .86, 1.2664), as warfarin ships it.
    #[test]
    fn shadow_tints_are_normalized_by_mid_range() {
        let t = normalize_tint([0.579_245_3, 0.679_093, 1.0]);
        for (a, b) in t.iter().zip([0.7336, 0.86, 1.2664]) {
            assert!((a - b).abs() < 1e-3, "{t:?}");
        }
    }

    #[test]
    fn volume_falls_back_to_defaults_without_override() {
        let own = json!({
            "charMainLightMultiplier": {"m_Value": 1.0, "overrideState": 1},
            "charEnvLightMultiplier": {"m_Value": 0.3, "overrideState": 0},
            "charIgnoreMainLightShadow": {"m_Value": 1, "overrideState": 1},
            "charCameraFollowMainLightBias": {"m_Value": {"x": 32.0, "y": 12.0}, "overrideState": 1},
        });
        let defaults = json!({
            "charMainLightMultiplier": {"m_Value": 0.9, "overrideState": 1},
            "charEnvLightMultiplier": {"m_Value": 0.8, "overrideState": 1},
        });
        let v = volume(&own, Some(&defaults));
        assert_eq!(v["multiplier"], 1.0);
        assert_eq!(v["envMul"], 0.8);
        assert_eq!(v["yawBias"], 12.0);
        assert_eq!(v["mainLightShadow"], false);
    }

    /// Unity applies Z, then X, then Y.
    #[test]
    fn euler_angles_compose_like_unity() {
        let q = euler_to_quat([90.0, 90.0, 0.0]);
        // Ry(90) * Rx(90) = (0.5, 0.5, -0.5, 0.5)
        for (a, b) in q.iter().zip([0.5, 0.5, -0.5, 0.5]) {
            assert!((a - b).abs() < 1e-9, "{q:?}");
        }
    }

    #[test]
    fn charinfo_light_rigs_are_stored() {
        let classes: BTreeMap<i32, usize> = [(1, 55), (4, 55), (108, 48), (114, 72)].into();
        let lights = vec![(
            "assets/beyond/dynamicassets/gameplay/prefabs/charinfo/additionallights/light_chr_0004_pelica.prefab".to_string(),
            0,
            1,
        )];
        assert!(is_rig_relevant(&classes, &lights));
        let other = vec![(
            "assets/beyond/dynamicassets/gameplay/prefabs/misc/x.prefab".to_string(),
            0,
            1,
        )];
        assert!(!is_rig_relevant(&classes, &other));
    }

    #[test]
    fn uimodel_deco_props_are_stored() {
        // A MeshRenderer-only prop: no asset class keeps it.
        let classes: BTreeMap<i32, usize> = [(1, 10), (4, 10), (23, 4), (33, 4), (95, 1)].into();
        let deco = vec![(
            "assets/beyond/dynamicassets/gameplay/prefabs/uimodels/decoitems/chr_0005_chen_deco_1.prefab".to_string(),
            0,
            1,
        )];
        assert!(is_rig_relevant(&classes, &deco));
    }
}

/// The texture library's fallback to the bucket, against the mock S3 service.
mod texture_bucket {
    use crate::core::s3::S3Settings;
    use crate::extraction::rig::material::{TextureBucket, TextureLibrary};
    use crate::tests::core::s3::{env, mock_endpoint};
    use std::path::{Path, PathBuf};

    /// A textures root of its own, removed when the test ends.
    struct Root(PathBuf);

    impl Root {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "fluorite-texture-bucket-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Root {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn settings(endpoint: &str, roots: &str) -> S3Settings {
        S3Settings::from_env(env(&[
            ("S3_ENDPOINT", endpoint),
            ("S3_BUCKET", "assets"),
            ("S3_ACCESS_KEY_ID", "AKID"),
            ("S3_SECRET_ACCESS_KEY", "secret"),
            ("S3_PREFIX", "fluorite"),
            ("S3_ROOTS", roots),
        ]))
        .unwrap()
        .unwrap()
    }

    /// The `GET`s the mock service received.
    fn gets(log: &crate::tests::core::s3::Log) -> usize {
        log.lock()
            .unwrap()
            .iter()
            .filter(|(method, _)| method == "GET")
            .count()
    }

    // The reads block on the bucket's own runtime while the mock service runs on the
    // test's, so the test needs a runtime with more than one thread.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_png_not_on_disk_is_read_from_the_bucket_into_memory() {
        let (endpoint, store, log) = mock_endpoint().await;
        store.lock().unwrap().insert(
            "fluorite/textures/chr/face.png".to_string(),
            b"PNG-FACE".to_vec(),
        );
        let root = Root::new("fetch");
        let mut library = TextureLibrary::load(&root.0);
        library.bucket = TextureBucket::new(settings(&endpoint, "textures")).unwrap();

        assert_eq!(
            library.read(Path::new("chr/face.png")).as_deref(),
            Some(&b"PNG-FACE"[..])
        );
        assert!(
            !root.0.join("chr/face.png").exists(),
            "the fetched PNG is not written under the textures root"
        );
        assert_eq!(gets(&log), 1);
    }

    // An export reads its textures from inside a task of the binary's runtime, whose
    // cooperative budget runs out after about 128 polls: the reads must keep working
    // well past that instead of spinning on a wait that never yields.
    // The reads run in a runtime on a thread of their own: a read that spins never
    // yields, so it would keep any runtime it runs on from shutting down, and the test
    // could not fail.
    #[tokio::test(flavor = "multi_thread")]
    async fn many_reads_inside_a_runtime_task_do_not_spin() {
        let (endpoint, store, log) = mock_endpoint().await;
        const READS: usize = 400;
        for i in 0..READS {
            store
                .lock()
                .unwrap()
                .insert(format!("fluorite/textures/chr/{i}.png"), vec![1, 2, 3]);
        }
        let root = Root::new("budget");
        let mut library = TextureLibrary::load(&root.0);
        library.bucket = TextureBucket::new(settings(&endpoint, "textures")).unwrap();

        let (done, finished) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let read = runtime.block_on(async {
                (0..READS)
                    .filter(|i| library.read(Path::new(&format!("chr/{i}.png"))).is_some())
                    .count()
            });
            let _ = done.send(read);
        });
        let read = tokio::task::spawn_blocking(move || {
            finished.recv_timeout(std::time::Duration::from_secs(60))
        })
        .await
        .unwrap()
        .expect("the reads spin instead of finishing");
        assert_eq!(read, READS);
        assert_eq!(gets(&log), READS);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_png_on_disk_does_not_reach_the_bucket() {
        let (endpoint, _store, log) = mock_endpoint().await;
        let root = Root::new("disk");
        std::fs::create_dir_all(root.0.join("chr")).unwrap();
        std::fs::write(root.0.join("chr/face.png"), b"LOCAL").unwrap();
        let mut library = TextureLibrary::load(&root.0);
        library.bucket = TextureBucket::new(settings(&endpoint, "textures")).unwrap();

        assert_eq!(
            library.read(Path::new("chr/face.png")).as_deref(),
            Some(&b"LOCAL"[..])
        );
        assert_eq!(gets(&log), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_png_missing_everywhere_is_asked_for_once() {
        let (endpoint, _store, log) = mock_endpoint().await;
        let root = Root::new("missing");
        let mut library = TextureLibrary::load(&root.0);
        library.bucket = TextureBucket::new(settings(&endpoint, "textures")).unwrap();

        assert!(library.read(Path::new("chr/nope.png")).is_none());
        assert!(library.read(Path::new("chr/nope.png")).is_none());
        assert_eq!(gets(&log), 1, "a missing object is not asked for again");
    }

    #[test]
    fn a_bucket_without_the_textures_root_is_not_read() {
        let bucket = TextureBucket::new(settings("http://127.0.0.1:9", "meshes,models")).unwrap();
        assert!(bucket.is_none());
    }

    #[test]
    fn without_a_bucket_a_missing_png_is_missing() {
        let root = Root::new("local");
        let library = TextureLibrary::load(&root.0);
        assert!(library.read(Path::new("chr/face.png")).is_none());
    }
}

#[test]
fn candidates_skip_prefabs_without_renderers() {
    let rec = |cab: &str, classes: &[i32], path: &str| CabRecord {
        cab: cab.into(),
        chunk: "C".into(),
        sf_size: 0,
        resources: vec![],
        resource_sizes: BTreeMap::new(),
        classes: classes.iter().map(|c| (*c, 1)).collect(),
        containers: vec![(path.into(), 0, 1)],
        externals: vec![],
    };
    let shell =
        "assets/x/postmodels/characters/memoryshells/chr_0005_chen_postmodel_memory_shell.prefab";
    let model = "assets/x/postmodels/characters/chr_0005_chen_postmodel.prefab";
    let prop = "assets/x/postmodels/enemies/eny_0225_chess01_postmodel.prefab";
    let records = vec![
        // A skeleton-only rig: GameObjects, Transforms, an Animator and colliders.
        rec("CAB-a", &[1, 4, 95, 114, 136], shell),
        rec("CAB-b", &[1, 4, 95, 137], model),
        rec("CAB-c", &[1, 4, 23, 33], prop),
    ];
    let ids: Vec<_> = candidates(&records, "postmodels")
        .into_iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(ids, ["chr_0005_chen", "eny_0225_chess01"]);
}

/// Stores of chunks scanned before mesh streams of gameplay props were kept.
mod store_rules {
    use crate::extraction::rig::store::{
        CabRecord, STORE_RULES, gained_file, gained_resources, is_current, is_rig_relevant,
        keeps_resources, needs_rescan,
    };
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    fn rec(container: &str, classes: &[i32], resources: &[&str]) -> CabRecord {
        CabRecord {
            cab: "CAB-x".into(),
            chunk: "C".into(),
            sf_size: 0,
            resources: resources.iter().map(|r| r.to_string()).collect(),
            resource_sizes: BTreeMap::new(),
            classes: classes.iter().map(|c| (*c, 1)).collect(),
            containers: vec![(container.into(), 0, 1)],
            externals: vec![],
        }
    }

    const PROP: &str = "assets/beyond/arts/gameplay/interactive/map02/iprop/iprop_map02_chess+1_001/models/s_iprop_map02_chess+1_001_01_lod0.fbx";
    const ENTITY: &str = "assets/beyond/arts/entity/actor/girl/chen/models/a.fbx";
    const SCENE: &str = "assets/beyond/arts/environment/sceneassets/map02/prop/a.fbx";

    #[test]
    fn gameplay_prop_meshes_keep_their_streams() {
        let mesh: BTreeMap<i32, usize> = [(43, 1), (142, 1)].into();
        let containers = |p: &str| vec![(p.to_string(), 0, 1)];
        assert!(keeps_resources(&mesh, &containers(PROP)));
        assert!(keeps_resources(&mesh, &containers(ENTITY)));
        assert!(!keeps_resources(&mesh, &containers(SCENE)));
        assert!(gained_resources(&rec(PROP, &[43, 142], &[]), 0));
        assert!(!gained_resources(&rec(ENTITY, &[43, 142], &[]), 0));
        assert!(!gained_resources(&rec(PROP, &[21, 142], &[]), 0));
    }

    const EFFECT: &str =
        "assets/beyond/dynamicassets/gameplay/effects/prefabs/p_fxui_liino_relax_sp_01.prefab";
    const SHAPE: &str = "assets/beyond/arts/effects/commonassets/arts/s_mesh/s_fx_sashui_02.fbx";
    const DIALOG: &str = "assets/beyond/arts/effects/dialog/s_fx_dialog_01.fbx";

    #[test]
    fn effect_meshes_keep_their_streams_and_a_texture_bundle_does_not() {
        let mesh: BTreeMap<i32, usize> = [(43, 1), (142, 1)].into();
        let texture: BTreeMap<i32, usize> = [(28, 1), (142, 1)].into();
        let containers = |p: &str| vec![(p.to_string(), 0, 1)];
        assert!(keeps_resources(&mesh, &containers(EFFECT)));
        assert!(keeps_resources(&mesh, &containers(SHAPE)));
        assert!(!keeps_resources(&mesh, &containers(DIALOG)));
        assert!(!keeps_resources(&texture, &containers(SHAPE)));
    }

    #[test]
    fn a_chunk_is_scanned_again_only_for_what_rules_after_its_own_began_keeping() {
        // Scanned under rules 1: effect meshes are new, gameplay props are not.
        assert!(gained_resources(&rec(EFFECT, &[43, 142], &[]), 1));
        assert!(gained_resources(&rec(SHAPE, &[43, 142], &[]), 1));
        assert!(!gained_resources(&rec(PROP, &[43, 142], &[]), 1));
        assert!(!gained_resources(
            &rec(EFFECT, &[43, 142], &[]),
            STORE_RULES
        ));
        // A character's bundle kept its streams from the first rules on, whatever else
        // it holds.
        let mut both = rec(EFFECT, &[43, 142], &[]);
        both.containers.push((ENTITY.into(), 0, 0));
        assert!(!gained_resources(&both, 1));
        let prop = Store::new("prop-at-1", &[rec(PROP, &[43, 142], &[])]);
        std::fs::write(prop.0.join("index/C.rules"), "1\n").unwrap();
        assert!(is_current(&prop.0, "C"));
        let effect = Store::new("effect-at-1", &[rec(EFFECT, &[43, 142], &[])]);
        std::fs::write(effect.0.join("index/C.rules"), "1\n").unwrap();
        assert!(needs_rescan(&effect.0, "C"));
        std::fs::write(effect.0.join("index/C.rules"), format!("{STORE_RULES}\n")).unwrap();
        assert!(is_current(&effect.0, "C"));
    }

    #[test]
    fn effect_prefabs_of_particle_systems_alone_are_kept_from_rules_3() {
        const PREFAB: &str =
            "assets/beyond/dynamicassets/gameplay/effects/prefabs/p_fxui_liino_relax_sp_01.prefab";
        const VFX_ASSET: &str =
            "assets/beyond/dynamicassets/gameplay/effects/vfx/p_fxui_liino_relax_sp_01.asset";
        let particles = rec(PREFAB, &[1, 4, 114, 142, 198, 199], &[]);
        assert!(is_rig_relevant(&particles.classes, &particles.containers));
        let data = rec(VFX_ASSET, &[1, 4, 114, 142], &[]);
        assert!(!is_rig_relevant(&data.classes, &data.containers));
        assert!(gained_file(&particles, 2));
        assert!(!gained_file(&particles, STORE_RULES));
        // One that holds a material was kept from the first rules on.
        assert!(!gained_file(
            &rec(PREFAB, &[1, 4, 21, 142, 198, 199], &[]),
            2
        ));

        let store = Store::new("prefab-at-2", &[particles]);
        std::fs::write(store.0.join("index/C.rules"), "2\n").unwrap();
        assert!(needs_rescan(&store.0, "C"));
        std::fs::write(store.0.join("index/C.rules"), format!("{STORE_RULES}\n")).unwrap();
        assert!(is_current(&store.0, "C"));
    }

    /// A store directory of its own, removed when the test ends.
    struct Store(PathBuf);

    impl Store {
        fn new(name: &str, records: &[CabRecord]) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "fluorite-store-rules-{name}-{}",
                std::process::id()
            ));
            std::fs::create_dir_all(dir.join("index")).unwrap();
            let body: Vec<String> = records
                .iter()
                .map(|r| serde_json::to_string(r).unwrap())
                .collect();
            std::fs::write(dir.join("index/C.jsonl"), body.join("\n")).unwrap();
            Self(dir)
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn chunks_missing_prop_streams_are_scanned_again_once() {
        let store = Store::new("stale", &[rec(PROP, &[43, 142], &[])]);
        assert!(needs_rescan(&store.0, "C"));
        assert!(!is_current(&store.0, "C"));
        // A scan under the current rules records them, even when the bundle had no stream.
        std::fs::write(store.0.join("index/C.rules"), format!("{STORE_RULES}\n")).unwrap();
        assert!(is_current(&store.0, "C"));
    }

    #[test]
    fn chunks_without_gained_streams_are_current() {
        let stored = Store::new("stored", &[rec(PROP, &[43, 142], &["CAB-x.resS"])]);
        assert!(is_current(&stored.0, "C"));
        let entity = Store::new("entity", &[rec(ENTITY, &[43, 142], &[])]);
        assert!(is_current(&entity.0, "C"));
        let missing = Store::new("missing", &[]);
        assert!(!is_current(&missing.0, "D"));
    }
}
