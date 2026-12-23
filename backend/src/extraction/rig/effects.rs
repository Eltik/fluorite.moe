//! Particle effects: a Unity effect prefab (a Transform tree of `ParticleSystem`s with their
//! renderers and materials) written as one GLB for the Studio's particle player.
//!
//! The GLB carries no scene to draw. Its `asset.extras.effect` holds the prefab as data:
//! `nodes` (the Transform tree), `systems` (each particle system's enabled modules, as Unity
//! serialises them, with its renderer) and `materials` (shader name, keywords, floats,
//! colours and texture slots). Textures are the document's glTF textures and particle meshes
//! its glTF meshes, both named by index from the data. Everything stays in Unity's
//! left-handed space: the player mirrors the whole effect once, where it mounts it.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use super::export::{ExportOptions, Exporter, ObjRef};
use super::gltf::ARRAY_BUFFER;
use super::material::{self, TextureRole};
use super::store::CabSource;

const CLASS_PARTICLE_SYSTEM: i32 = 198;
const CLASS_PARTICLE_RENDERER: i32 = 199;
const CLASS_MATERIAL: i32 = 21;
const CLASS_MONO_BEHAVIOUR: i32 = 114;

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
    /// The effect's own timing, from the component on its root.
    logic: Option<Value>,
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
        for c in components {
            match self.exp.class_of(c) {
                Some(CLASS_PARTICLE_SYSTEM) => system = Some(c),
                Some(CLASS_PARTICLE_RENDERER) => renderer = Some(c),
                Some(CLASS_MONO_BEHAVIOUR) if parent.is_none() && self.logic.is_none() => {
                    self.logic = self.exp.read(c).and_then(|(_, b)| logic(&b));
                }
                _ => {}
            }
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
        let materials: Vec<Value> = rv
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
            .unwrap_or_default();
        out.insert("materials".into(), Value::Array(materials));
        let mut meshes = Vec::new();
        for key in ["m_Mesh", "m_Mesh1", "m_Mesh2", "m_Mesh3"] {
            if let Some(m) = self.exp.resolve(file, rv.get(key)) {
                meshes.push(json!(self.mesh(m)));
            }
        }
        out.insert("meshes".into(), Value::Array(meshes));
        Value::Object(out)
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
                // Unity's wrap modes (0 repeat, 1 clamp, 2 mirror, 3 mirror once): a
                // scrolled mask reveals or repeats by them.
                let wrap = self
                    .exp
                    .read_prefix(tref, &["m_TextureSettings"])
                    .and_then(|t| wrap_modes(t.get("m_TextureSettings")));
                textures.insert(
                    slot.clone(),
                    json!({
                        "texture": index,
                        "name": name,
                        "wrap": wrap,
                        "scale": env.get("m_Scale"),
                        "offset": env.get("m_Offset"),
                    }),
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

    /// A particle mesh as a glTF mesh, in Unity space, every submesh in one primitive.
    fn mesh(&mut self, mref: ObjRef) -> Option<usize> {
        if let Some(&cached) = self.mesh_of.get(&mref) {
            return cached;
        }
        let made = self.exp.decode(mref).and_then(|(_, mesh)| {
            let indices: Vec<u32> = mesh.submeshes.iter().flatten().copied().collect();
            if mesh.positions.is_empty() || indices.is_empty() {
                return None;
            }
            let count = mesh.positions.len();
            let b = &mut self.exp.builder;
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
            let indices = b.indices(&indices);
            b.meshes.push(json!({
                "name": mesh.name,
                "primitives": [{"attributes": attributes, "indices": indices, "mode": 4}],
            }));
            Some(b.meshes.len() - 1)
        });
        self.mesh_of.insert(mref, made);
        made
    }

    /// Turn the sub-emitter object references into system indices.
    fn link(&mut self) {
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

/// Export the effect prefab whose root GameObject is `root`. `Ok(None)` when it holds no
/// particle system.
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
        logic: None,
        warnings,
    };
    let top = walk
        .exp
        .transform_of(root)
        .ok_or("effect prefab has no transform")?;
    walk.visit(top, None, 0);
    if walk.systems.is_empty() {
        return Ok(None);
    }
    walk.link();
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

#[cfg(test)]
mod tests {
    use super::*;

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
