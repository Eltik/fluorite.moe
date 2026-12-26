//! Character-screen data of operators: the UI model's Animator state machine (`menu.json`),
//! default weapon mounting and deco props. The same data as warfarin's `clips/<id>/menu.json`,
//! `charinfo/weapons.json` and `deco/<id>/index.json`.
//!
//! Sources:
//! - `prefabs/uimodels/<id>_controller.controller`: the UI model's AnimatorController (class
//!   91, runtime form). States, transitions, AnyState transitions and the
//!   StateMachineBehaviours (UI VFX per state) are flattened by [`flatten_controller`].
//! - `gamedata/.../gameplayconfig/CharacterDisplayConfig.json`: per character the weapon
//!   mounts of the character screen (`weaponConfig.weaponData[].nodeUIIdle`), the weapon
//!   appear/disappear effects and the deco props (`decoItemConfig.decoItemData`: prefab and
//!   mount point).
//! - Clips of the UI controller animate the Animator parameter `WeaponHide` (weapon hidden
//!   while ≥ 0.5). Deco props run their own controller (`<deco>_controller.controller`) with
//!   the same state names, whose clips toggle `m_IsActive` of the prop's nodes.
//! - `gamedata/.../characterdata/data_<id>.json`: the character's `mountPointData`, the node
//!   each of the game's mount numbers stands for on that character. The numbers past the few
//!   every character shares mean a different node on each, so a perform's attachment or
//!   effect is hung by this table ([`Tables::mount`]).
//! - Tables: `GachaPoolCharPresetTable.perfectWeaponId` (the signature weapon, rule
//!   `signature`), else `CharacterTable.defaultWeaponId` (rule `basic`);
//!   `WeaponBasicTable` for type and rarity.
use super::anim::crc32;
use super::export::{ExportOptions, Exporter, ObjRef};
use super::performs::{self, Perform};
use super::store::{CabRecord, CabSource};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Unity's `AnimatorConditionMode`.
const COND_IF: i64 = 1;
const COND_IF_NOT: i64 = 2;
const COND_GREATER: i64 = 3;
const COND_LESS: i64 = 4;
const COND_EQUALS: i64 = 6;
const COND_NOT_EQUAL: i64 = 7;

/// Destination indices at or above this name a selector (sub-state machine entry/exit).
const SELECTOR_OFFSET: i64 = 30000;
/// `m_ClipID` of a blend tree node without a clip.
const NO_CLIP: u64 = u32::MAX as u64;

/// Unity's `typeID` of GameObject bindings and the `m_IsActive` attribute hash.
const TYPE_GAME_OBJECT: i64 = 1;
const TYPE_ANIMATOR: i64 = 95;

/// Animator parameter that hides the character-screen weapon while ≥ 0.5.
pub const WEAPON_HIDE: &str = "WeaponHide";

fn round4(x: f64) -> f64 {
    let r = (x * 1e4).round() / 1e4;
    if r == 0.0 { 0.0 } else { r }
}

/// An `OffsetPtr` wrapper (`{"data": …}`) or the value itself.
fn data(v: &Value) -> &Value {
    v.get("data").unwrap_or(v)
}

fn arr<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn num(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(Value::as_f64)
}

fn int(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(Value::as_i64)
}

fn flag(v: &Value, key: &str) -> bool {
    v.get(key)
        .is_some_and(|b| b.as_bool().unwrap_or_else(|| b.as_i64().unwrap_or(0) != 0))
}

/// One entry of a clip index (`clips/<kind>/<id>/index.json`).
#[derive(Debug, Clone, PartialEq)]
pub struct ClipInfo {
    pub file: String,
    pub duration: f64,
    pub looping: bool,
    /// The events the clip fires for interact performs, `(seconds, name)`.
    pub events: Vec<(f64, String)>,
}

/// Clip index entries by AnimationClip name (lowercase).
#[derive(Debug, Clone, Default)]
pub struct ClipIndex {
    by_name: HashMap<String, ClipInfo>,
}

impl ClipIndex {
    /// From the entries of a clip `index.json`. When two entries share a clip name the first
    /// one wins.
    #[must_use]
    pub fn from_entries(entries: &[Value]) -> Self {
        let mut by_name = HashMap::new();
        for e in entries {
            let (Some(clip), Some(file)) = (
                e.get("clip").and_then(Value::as_str),
                e.get("file").and_then(Value::as_str),
            ) else {
                continue;
            };
            by_name
                .entry(clip.to_ascii_lowercase())
                .or_insert_with(|| ClipInfo {
                    file: file.to_string(),
                    duration: num(e, "duration").unwrap_or(0.0),
                    looping: flag(e, "loop"),
                    events: arr(e, "events")
                        .iter()
                        .filter_map(|ev| {
                            Some((ev.get(0)?.as_f64()?, ev.get(1)?.as_str()?.to_string()))
                        })
                        .collect(),
                });
        }
        Self { by_name }
    }

    #[must_use]
    pub fn get(&self, clip_name: &str) -> Option<&ClipInfo> {
        self.by_name.get(&clip_name.to_ascii_lowercase())
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.by_name.is_empty()
    }

    /// Every clip name, lowercase, in no order.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.by_name.keys().map(String::as_str)
    }

    /// Every clip file, sorted.
    pub fn files(&self) -> impl Iterator<Item = &str> {
        let mut files: Vec<&str> = self.by_name.values().map(|c| c.file.as_str()).collect();
        files.sort_unstable();
        files.dedup();
        files.into_iter()
    }
}

/// The controller's string table: `m_TOS` (`{hash: name}`) or, in this Unity build,
/// `m_TOSData` (names only, hashed with CRC32 like `Animator.StringToHash`).
#[must_use]
pub fn tos_map(controller: &Value) -> HashMap<u32, String> {
    let mut out = HashMap::new();
    if let Some(m) = controller.get("m_TOS").and_then(Value::as_object) {
        for (k, v) in m {
            if let (Ok(h), Some(s)) = (k.parse::<u32>(), v.as_str()) {
                out.insert(h, s.to_string());
            }
        }
    }
    for s in arr(controller, "m_TOSData")
        .iter()
        .filter_map(Value::as_str)
    {
        out.insert(crc32(s.as_bytes()), s.to_string());
    }
    out
}

/// A flattened state, before it is serialized.
struct State {
    name: String,
    full: String,
    path_id: u32,
    clip: Option<usize>,
    looping: bool,
    transitions: Vec<Value>,
}

/// Inputs of [`flatten_controller`] that live outside the controller object.
pub struct ControllerRefs<'a> {
    /// Name of each `m_AnimationClips` entry (`None` when unresolved).
    pub clip_names: &'a [Option<String>],
    /// Length in seconds of each `m_AnimationClips` entry (`m_StopTime − m_StartTime`), when
    /// read; preferred over the clip index duration (which counts sample intervals).
    pub clip_lengths: &'a [Option<f64>],
    /// Each `m_StateMachineBehaviours` entry, deserialized (`None` when unresolved).
    pub behaviours: &'a [Option<Value>],
    pub clips: &'a ClipIndex,
}

/// Flatten a runtime AnimatorController (layer 0) into warfarin's `menu.json` shape:
///
/// ```json
/// {"format": 1, "default": "Overview.OverviewIdle",
///  "states": {"Weapon.FromEquip": {"clip": "a_actor_x_ui_overview_to_weapon.glb",
///     "length": 1.45, "loop": false,
///     "exit": {"to": "Weapon.WeaponIdle", "at": 0.87, "fade": 0.5787, "offset": 0.0},
///     "on": [{"when": {"EnableSwitch": true, "ToIndex": 20}, "to", "at" (null: no exit time),
///             "fade", "offset"}],
///     "effects": [["P_fxui_…", "Funnel_Point_001"]]}},
///  "any": [{"when": {…}, "to", "fade" | "fadeOfSource", "offset"}],
///  "params": {"ToIndex": "int", "EnableSwitch": "trigger", …}}
/// ```
///
/// State names drop the layer prefix (`Base Layer.`). `clip` is the clip index `file` of the
/// state's (first) motion, `null` when the clip was not exported; `length`/`loop` then come
/// from the state. `exit` is the first unconditional exit-time transition: `at` in seconds of
/// the source clip (`atNormalized` when the clip length is unknown), `fade` in seconds
/// (normalized durations are scaled by the source length).
/// AnyState transitions have no source length, so a normalized duration is kept as
/// `fadeOfSource`. `offset` is the start time in seconds of the destination clip
/// (`offsetNormalized` when its length is unknown). A state without a motion has length 0.
/// Condition values: `true`/`false` for `If`/`IfNot`, numbers for `Equals`,
/// `{"gt"|"lt"|"ne": x}` otherwise.
#[must_use]
pub fn flatten_controller(controller: &Value, refs: &ControllerRefs<'_>) -> Option<Value> {
    let tos = tos_map(controller);
    let ctrl = data(controller.get("m_Controller")?);
    let layer = data(arr(ctrl, "m_LayerArray").first()?);
    let sm_index = usize::try_from(int(layer, "m_StateMachineIndex").unwrap_or(0)).ok()?;
    let sm = data(arr(ctrl, "m_StateMachineArray").get(sm_index)?);
    let name_of = |h: u64| -> String {
        tos.get(&(h as u32))
            .cloned()
            .unwrap_or_else(|| format!("#{h}"))
    };
    let strip_layer = |full: &str| -> String {
        full.split_once('.')
            .map_or(full.to_string(), |(_, rest)| rest.to_string())
    };
    let mut params: BTreeMap<String, &'static str> = BTreeMap::new();
    let mut param_types: HashMap<u64, i64> = HashMap::new();
    if let Some(values) = ctrl.get("m_Values").map(data) {
        for v in arr(values, "m_ValueArray") {
            let (Some(id), Some(ty)) = (v.get("m_ID").and_then(Value::as_u64), int(v, "m_Type"))
            else {
                continue;
            };
            param_types.insert(id, ty);
            let kind = match ty {
                1 => "float",
                3 => "int",
                4 => "bool",
                9 => "trigger",
                _ => "unknown",
            };
            params.insert(name_of(id), kind);
        }
    }
    let states: Vec<State> = arr(sm, "m_StateConstantArray")
        .iter()
        .map(|s| {
            let s = data(s);
            let full_id = s.get("m_FullPathID").and_then(Value::as_u64).unwrap_or(0);
            let full = name_of(full_id);
            let clip = arr(s, "m_BlendTreeConstantArray")
                .iter()
                .flat_map(|bt| arr(data(bt), "m_NodeArray"))
                .filter_map(|n| data(n).get("m_ClipID").and_then(Value::as_u64))
                .find(|&id| id != NO_CLIP)
                .and_then(|id| usize::try_from(id).ok());
            State {
                name: strip_layer(&full),
                full,
                path_id: full_id as u32,
                clip,
                looping: flag(s, "m_Loop"),
                transitions: arr(s, "m_TransitionConstantArray")
                    .iter()
                    .map(|t| data(t).clone())
                    .collect(),
            }
        })
        .collect();
    let selectors: Vec<&Value> = arr(sm, "m_SelectorStateConstantArray")
        .iter()
        .map(data)
        .collect();
    // Destination state index of a transition, following selectors.
    let resolve = |mut dest: i64| -> Option<usize> {
        for _ in 0..16 {
            if dest < SELECTOR_OFFSET {
                return usize::try_from(dest).ok().filter(|&i| i < states.len());
            }
            let sel = selectors.get(usize::try_from(dest - SELECTOR_OFFSET).ok()?)?;
            let trs: Vec<&Value> = arr(sel, "m_TransitionConstantArray")
                .iter()
                .map(data)
                .collect();
            let pick = trs
                .iter()
                .find(|t| arr(t, "m_ConditionConstantArray").is_empty())
                .or_else(|| trs.first())?;
            dest = int(pick, "m_Destination")?;
        }
        None
    };
    let when = |t: &Value| -> Value {
        let mut m = Map::new();
        for c in arr(t, "m_ConditionConstantArray") {
            let c = data(c);
            let Some(id) = c.get("m_EventID").and_then(Value::as_u64) else {
                continue;
            };
            let thr = num(c, "m_EventThreshold").unwrap_or(0.0);
            let is_int = param_types.get(&id) == Some(&3);
            let value = |x: f64| {
                if is_int || x.fract() == 0.0 {
                    json!(x as i64)
                } else {
                    json!(round4(x))
                }
            };
            let v = match int(c, "m_ConditionMode").unwrap_or(0) {
                COND_IF => json!(true),
                COND_IF_NOT => json!(false),
                COND_EQUALS => value(thr),
                COND_GREATER => json!({"gt": value(thr)}),
                COND_LESS => json!({"lt": value(thr)}),
                COND_NOT_EQUAL => json!({"ne": value(thr)}),
                other => json!({"mode": other, "value": value(thr)}),
            };
            m.insert(name_of(id), v);
        }
        Value::Object(m)
    };
    let clip_info = |s: &State| -> Option<&ClipInfo> {
        let name = refs.clip_names.get(s.clip?)?.as_deref()?;
        refs.clips.get(name)
    };
    // A state without a motion lasts 0 s.
    let length_of = |s: &State| match s.clip {
        None => Some(0.0),
        Some(i) => refs
            .clip_lengths
            .get(i)
            .copied()
            .flatten()
            .or_else(|| clip_info(s).map(|c| c.duration)),
    };
    // Transition offsets are normalized to the destination clip: seconds when its length is
    // known.
    let offset = |m: &mut Map<String, Value>, t: &Value, to: &State| {
        let raw = num(t, "m_TransitionOffset").unwrap_or(0.0);
        match length_of(to) {
            Some(l) => m.insert("offset".into(), json!(round4(raw * l))),
            None => m.insert("offsetNormalized".into(), json!(round4(raw))),
        };
    };
    // StateMachineBehaviours (UI effects) by state full path id.
    let mut effects: HashMap<u32, Vec<Value>> = HashMap::new();
    if let Some(desc) = controller.get("m_StateMachineBehaviourVectorDescription") {
        let indices = arr(desc, "m_StateMachineBehaviourIndices");
        if let Some(ranges) = desc
            .get("m_StateMachineBehaviourRanges")
            .and_then(Value::as_object)
        {
            for (key, range) in ranges {
                let Some(state_id) = serde_json::from_str::<Value>(key)
                    .ok()
                    .and_then(|k| k.get("m_StateID").and_then(Value::as_u64))
                else {
                    continue;
                };
                let start = int(range, "m_StartIndex").unwrap_or(0);
                let count = int(range, "m_Count").unwrap_or(0);
                for i in start..start + count {
                    let Some(b) = indices
                        .get(usize::try_from(i).unwrap_or(usize::MAX))
                        .and_then(Value::as_u64)
                        .and_then(|b| refs.behaviours.get(usize::try_from(b).ok()?))
                        .and_then(Option::as_ref)
                    else {
                        continue;
                    };
                    for e in arr(b, "_effects") {
                        let name = e.get("effectName").and_then(Value::as_str).unwrap_or("");
                        let mount = e.get("mountPoint").and_then(Value::as_str).unwrap_or("");
                        effects
                            .entry(state_id as u32)
                            .or_default()
                            .push(json!([name, mount]));
                    }
                }
            }
        }
    }
    let fade = |t: &Value, source_len: Option<f64>| -> (&'static str, f64) {
        let d = num(t, "m_TransitionDuration").unwrap_or(0.0);
        if flag(t, "m_HasFixedDuration") {
            ("fade", round4(d))
        } else if let Some(len) = source_len {
            ("fade", round4(d * len))
        } else {
            ("fadeOfSource", round4(d))
        }
    };
    let mut out_states = Map::new();
    for s in &states {
        let info = clip_info(s);
        let len = length_of(s);
        let mut exit = Value::Null;
        let mut on = Vec::new();
        for t in &s.transitions {
            let Some(to) = int(t, "m_DestinationState").and_then(resolve) else {
                continue;
            };
            let has_exit = flag(t, "m_HasExitTime");
            let exit_time = num(t, "m_ExitTime").unwrap_or(0.0);
            let (fade_key, fade_value) = fade(t, len);
            let conditions = when(t);
            let unconditional = conditions.as_object().is_none_or(Map::is_empty);
            let mut m = Map::new();
            if !unconditional {
                m.insert("when".into(), conditions);
            }
            m.insert("to".into(), json!(states[to].name));
            if has_exit {
                // Seconds into the source clip; normalized when its length is unknown.
                match len {
                    Some(l) => m.insert("at".into(), json!(round4(exit_time * l))),
                    None => m.insert("atNormalized".into(), json!(round4(exit_time))),
                };
            } else {
                // Taken as soon as the conditions hold.
                m.insert("at".into(), Value::Null);
            }
            m.insert(fade_key.into(), json!(fade_value));
            offset(&mut m, t, &states[to]);
            if unconditional && has_exit && exit.is_null() {
                exit = Value::Object(m);
            } else {
                on.push(Value::Object(m));
            }
        }
        let mut st = Map::new();
        st.insert("clip".into(), json!(info.map(|c| c.file.clone())));
        st.insert("length".into(), json!(len.map(round4)));
        st.insert(
            "loop".into(),
            json!(info.map_or(s.looping && s.clip.is_some(), |c| c.looping)),
        );
        st.insert("exit".into(), exit);
        if info.is_none()
            && let Some(name) = s
                .clip
                .and_then(|i| refs.clip_names.get(i))
                .and_then(Option::as_deref)
        {
            st.insert("missingClip".into(), json!(name));
        }
        if !on.is_empty() {
            st.insert("on".into(), json!(on));
        }
        if let Some(fx) = effects.get(&s.path_id) {
            st.insert("effects".into(), json!(fx));
        }
        out_states.insert(s.name.clone(), Value::Object(st));
    }
    let any: Vec<Value> = arr(sm, "m_AnyStateTransitionConstantArray")
        .iter()
        .filter_map(|t| {
            let t = data(t);
            let to = int(t, "m_DestinationState").and_then(resolve)?;
            let (fade_key, fade_value) = fade(t, None);
            let mut m = Map::new();
            m.insert("when".into(), when(t));
            m.insert("to".into(), json!(states[to].name));
            m.insert(fade_key.into(), json!(fade_value));
            offset(&mut m, t, &states[to]);
            Some(Value::Object(m))
        })
        .collect();
    let default = int(sm, "m_DefaultState")
        .and_then(resolve)
        .map(|i| states[i].name.clone());
    let layer_name = states
        .first()
        .and_then(|s| s.full.split_once('.'))
        .map(|(l, _)| l.to_string());
    let mut out = Map::new();
    out.insert("format".into(), json!(1));
    out.insert("default".into(), json!(default));
    out.insert("states".into(), Value::Object(out_states));
    out.insert("any".into(), json!(any));
    out.insert("params".into(), json!(params));
    if let Some(l) = layer_name {
        out.insert("layer".into(), json!(l));
    }
    let moments = moments(&Value::Object(out.clone()));
    out.insert("moments".into(), moments);
    Some(Value::Object(out))
}

/// Display label of a character-screen state group or relax state (the in-game page names).
fn group_label(group: &str) -> String {
    match group {
        "Equip" => "Gear".into(),
        "Skill" => "Ability Matrix".into(),
        "Document" => "Profile".into(),
        "Relax" => "Preview".into(),
        "SP1" => "Special 1".into(),
        "SP2" => "Special 2".into(),
        "React" => "Reaction".into(),
        other => other.to_string(),
    }
}

/// The idle a state settles into: the `exit.to` chain's end (at most 8 hops).
fn settle<'a>(states: &'a Map<String, Value>, mut name: &'a str) -> &'a str {
    for _ in 0..8 {
        match states
            .get(name)
            .and_then(|s| s.pointer("/exit/to"))
            .and_then(Value::as_str)
        {
            Some(next) if next != name => name = next,
            _ => break,
        }
    }
    name
}

/// The character-screen "moments" a viewer offers (warfarin's Featured → MENU group), derived
/// from the flattened controller:
///
/// - pages: AnyState transitions `{EnableSwitch, FromIndex: 0, ToIndex: k}` (and the
///   overview's own `0 → 0` entry); labelled by the destination's state group (`Weapon`,
///   `Equip` → "Gear", `Skill` → "Ability Matrix", `Document` → "Profile", `Upgrade`,
///   `Relax` → "Preview");
/// - relax specials: the relax idle's conditional transitions (`SP1` → "Special 1", `SP2` →
///   "Special 2", `React` → "Reaction");
/// - team poses: AnyState transitions on `formation` (`formation: n` → "Team Pose n").
///
/// ```json
/// [{"id": "weapon", "label": "Weapon", "send": {"kind": "page", "index": 1},
///   "state": "Weapon.FromOverview", "idle": "Weapon.WeaponIdle"}]
/// ```
#[must_use]
pub fn moments(menu: &Value) -> Value {
    let empty = Map::new();
    let states = menu
        .get("states")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let any = arr(menu, "any");
    let mut out: Vec<Value> = Vec::new();
    let mut seen_pages = std::collections::BTreeSet::new();
    let mut pages: Vec<(i64, &str)> = any
        .iter()
        .filter_map(|t| {
            let w = t.get("when")?;
            let to_index = w.get("ToIndex")?.as_i64()?;
            let from = w.get("FromIndex").and_then(Value::as_i64);
            let skip = w.get("SkipIn").and_then(Value::as_bool).unwrap_or(false);
            (from == Some(0) && !skip).then_some((to_index, t.get("to")?.as_str()?))
        })
        .collect();
    pages.sort_by_key(|(i, _)| *i);
    for (index, to) in pages {
        if !seen_pages.insert(index) {
            continue;
        }
        let group = to.split('.').next().unwrap_or(to);
        let idle = settle(states, to);
        let id = if index == 0 {
            "overview".to_string()
        } else {
            group.to_ascii_lowercase()
        };
        out.push(json!({
            "id": id,
            "label": group_label(group),
            "send": {"kind": "page", "index": index},
            "state": to,
            "idle": idle,
        }));
    }
    // Relax specials hang off the relax idle.
    let mut relax: Vec<(i64, &str, &str)> = Vec::new();
    for (name, s) in states {
        for t in arr(s, "on") {
            let Some(w) = t.get("when") else { continue };
            let (Some(from), Some(to_index), Some(to)) = (
                w.get("FromIndex").and_then(Value::as_i64),
                w.get("ToIndex").and_then(Value::as_i64),
                t.get("to").and_then(Value::as_str),
            ) else {
                continue;
            };
            if name.starts_with("Relax.") && from >= 0 {
                relax.push((to_index, to, name.as_str()));
            }
        }
    }
    relax.sort_by_key(|(i, _, _)| *i);
    relax.dedup_by_key(|(i, _, _)| *i);
    for (index, to, from) in relax {
        let leaf = to.rsplit('.').next().unwrap_or(to);
        let label = group_label(leaf);
        let id = label.to_ascii_lowercase().replace(' ', "");
        out.push(json!({
            "id": id,
            "label": label,
            "send": {"kind": "relax", "index": index},
            "from": from,
            "state": to,
            "idle": settle(states, to),
        }));
    }
    let mut team: Vec<(i64, &str)> = any
        .iter()
        .filter_map(|t| {
            // Slot 0 is the overview itself.
            let slot = t
                .get("when")?
                .get("formation")?
                .as_i64()
                .filter(|&s| s > 0)?;
            Some((slot, t.get("to")?.as_str()?))
        })
        .collect();
    team.sort_by_key(|(s, _)| *s);
    team.dedup_by_key(|(s, _)| *s);
    for (slot, to) in team {
        out.push(json!({
            "id": format!("team{slot}"),
            "label": format!("Team Pose {slot}"),
            "send": {"kind": "team", "slot": slot},
            "state": to,
            "idle": settle(states, to),
        }));
    }
    json!(out)
}

/// A scalar curve: `(time, value)` keys and whether values between keys interpolate linearly
/// (ACL samples) or hold (streamed keys of an editor-stepped curve).
#[derive(Debug, Clone, PartialEq)]
pub struct Curve {
    pub keys: Vec<(f32, f32)>,
    pub linear: bool,
}

/// Non-Transform bindings of a clip with their curves: ACL `FloatBufferData` (one track per
/// non-Transform binding, in binding order) or, for small plain Mecanim clips, the streamed
/// clip (a Transform binding takes 4 curves as a rotation and 3 otherwise, any other one).
pub fn scalar_curves(clip: &Value) -> Result<Vec<(Value, Curve)>, String> {
    let bindings = clip
        .pointer("/m_ClipBindingConstant/genericBindings")
        .and_then(Value::as_array)
        .ok_or("clip has no bindings")?;
    let buffer = clip
        .pointer("/m_AclCompressedBuffer/FloatBufferData")
        .and_then(crate::extraction::unity::value_bytes)
        .filter(|b| !b.is_empty());
    if let Some(buffer) = buffer {
        let scalars: Vec<&Value> = bindings
            .iter()
            .filter(|b| int(b, "typeID") != Some(4))
            .collect();
        let (info, values) = super::acl::floats(&buffer)?;
        let tracks = info.num_tracks as usize;
        if tracks != scalars.len() {
            return Err(format!(
                "float buffer has {tracks} tracks, bindings name {}",
                scalars.len()
            ));
        }
        let samples = info.num_samples as usize;
        let rate = if info.sample_rate > 0.0 {
            info.sample_rate
        } else {
            30.0
        };
        return Ok(scalars
            .into_iter()
            .enumerate()
            .map(|(t, b)| {
                let keys = (0..samples)
                    .map(|s| (s as f32 / rate, values[s * tracks + t]))
                    .collect();
                (b.clone(), Curve { keys, linear: true })
            })
            .collect());
    }
    let words: Vec<u32> = clip
        .pointer("/m_MuscleClip/m_Clip/data/m_StreamedClip/data")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|w| w.as_u64().map(|w| w as u32))
                .collect()
        })
        .unwrap_or_default();
    let curves = streamed_keys(&words);
    let mut cursor = 0;
    Ok(bindings
        .iter()
        .filter_map(|b| {
            let i = cursor;
            let transform = int(b, "typeID") == Some(4) && int(b, "isPPtrCurve").unwrap_or(0) == 0;
            cursor += match (transform, int(b, "attribute")) {
                (false, _) => 1,
                (true, Some(2)) => 4,
                (true, _) => 3,
            };
            if transform {
                return None;
            }
            let keys = curves.get(&i)?.clone();
            Some((
                b.clone(),
                Curve {
                    keys,
                    linear: false,
                },
            ))
        })
        .collect())
}

/// Keys of a Mecanim streamed clip: frames of `time, keyCount, keyCount × (curveIndex,
/// 4 cubic coefficients)`; the value at a key is its last coefficient. Frames at
/// non-finite times (the `-FLT_MAX`/`+inf` sentinels) are skipped and negative times clamp
/// to 0.
#[must_use]
pub fn streamed_keys(words: &[u32]) -> HashMap<usize, Vec<(f32, f32)>> {
    let mut out: HashMap<usize, Vec<(f32, f32)>> = HashMap::new();
    let mut i = 0;
    while i + 2 <= words.len() {
        let time = f32::from_bits(words[i]);
        let count = words[i + 1] as usize;
        i += 2;
        for _ in 0..count {
            if i + 5 > words.len() {
                return out;
            }
            let index = words[i] as usize;
            let value = f32::from_bits(words[i + 4]);
            i += 5;
            if time.is_finite() && time > -1e30 {
                let keys = out.entry(index).or_default();
                let t = time.max(0.0);
                match keys.last_mut() {
                    Some(last) if last.0 == t => last.1 = value,
                    _ => keys.push((t, value)),
                }
            }
        }
    }
    out
}

/// Visibility steps `[[t, 0|1], …]` of a curve where `visible(value)` decides each key.
/// Linear curves place a change where the value crosses the threshold between two samples.
#[must_use]
pub fn steps(curve: &Curve, threshold: f32, visible_below: bool) -> Vec<[f64; 2]> {
    let vis = |v: f32| (v < threshold) == visible_below;
    let mut out: Vec<[f64; 2]> = Vec::new();
    let Some(&(_, first)) = curve.keys.first() else {
        return out;
    };
    out.push([0.0, f64::from(u8::from(vis(first)))]);
    for w in curve.keys.windows(2) {
        let ((t0, v0), (t1, v1)) = (w[0], w[1]);
        if vis(v0) == vis(v1) {
            continue;
        }
        let t = if curve.linear && (v1 - v0).abs() > f32::EPSILON {
            t0 + (threshold - v0) / (v1 - v0) * (t1 - t0)
        } else {
            t1
        };
        out.push([round4(f64::from(t)), f64::from(u8::from(vis(v1)))]);
    }
    out
}

/// The curve of Animator parameter `name` (bindings `typeID` 95, `customType` 0, attribute =
/// CRC32 of the name).
#[must_use]
pub fn animator_param<'a>(curves: &'a [(Value, Curve)], name: &str) -> Option<&'a Curve> {
    let hash = u64::from(crc32(name.as_bytes()));
    curves.iter().find_map(|(b, c)| {
        (int(b, "typeID") == Some(TYPE_ANIMATOR)
            && int(b, "customType") == Some(0)
            && b.get("attribute").and_then(Value::as_u64) == Some(hash))
        .then_some(c)
    })
}

/// `m_IsActive` curves by binding path hash.
#[must_use]
pub fn active_curves(curves: &[(Value, Curve)]) -> Vec<(u32, &Curve)> {
    let attr = u64::from(crc32(b"m_IsActive"));
    curves
        .iter()
        .filter(|(b, _)| {
            int(b, "typeID") == Some(TYPE_GAME_OBJECT)
                && b.get("attribute").and_then(Value::as_u64) == Some(attr)
        })
        .filter_map(|(b, c)| Some((b.get("path")?.as_u64()? as u32, c)))
        .collect()
}

/// A character's entry of `CharacterDisplayConfig` (`references.RefIds[].data` with this
/// `charId`).
#[must_use]
pub fn display_config<'a>(config: &'a Value, id: &str) -> Option<&'a Value> {
    arr(config.get("references")?, "RefIds")
        .iter()
        .filter_map(|r| r.get("data"))
        .find(|d| d.get("charId").and_then(Value::as_str) == Some(id))
}

/// The weapon a character holds by default: the signature weapon
/// (`GachaPoolCharPresetTable.perfectWeaponId`) or, for characters outside the gacha, the
/// starting one (`CharacterTable.defaultWeaponId`). `(weapon id, rule)`.
#[must_use]
pub fn default_weapon(
    id: &str,
    gacha_presets: &Value,
    characters: &Value,
) -> Option<(String, &'static str)> {
    if let Some(w) = gacha_presets
        .get(id)
        .and_then(|p| p.get("perfectWeaponId"))
        .and_then(Value::as_str)
        .filter(|w| !w.is_empty())
    {
        return Some((w.to_string(), "signature"));
    }
    characters
        .get(id)
        .and_then(|c| c.get("defaultWeaponId"))
        .and_then(Value::as_str)
        .filter(|w| !w.is_empty())
        .map(|w| (w.to_string(), "basic"))
}

/// The file an effect is written to, beside the index: its prefab name, with whatever a
/// path could not hold (a config may spell a folder) made plain.
fn fx_file_name(prefab: &str) -> String {
    let safe: String = prefab
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("fx-{}.glb", safe.trim_matches('.'))
}

/// Character-screen weapon mounts: `weaponConfig.weaponData[]` → `{node, scale}` (one copy per
/// entry; pistols and funnels carry several).
#[must_use]
pub fn weapon_mounts(display: &Value) -> Vec<Value> {
    display
        .pointer("/weaponConfig/weaponData")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|w| {
            let node = w.get("nodeUIIdle").and_then(Value::as_str)?;
            (!node.is_empty()).then(|| {
                json!({
                    "node": node,
                    "scale": round4(num(w, "weaponScale").unwrap_or(1.0)),
                })
            })
        })
        .collect()
}

/// Appear/disappear effect of the character-screen weapon: `{"effects": [names], "duration"}`.
#[must_use]
pub fn weapon_effect(display: &Value, kind: &str) -> Value {
    let cfg = display.get("weaponConfig");
    let names = cfg
        .and_then(|c| c.get(format!("weapon{kind}EffectName")))
        .cloned()
        .unwrap_or_else(|| json!([]));
    let duration = cfg
        .and_then(|c| num(c, &format!("weapon{kind}EffectDuration")))
        .map_or(0.0, round4);
    json!({"effects": names, "duration": duration})
}

/// `WeaponHide` below which the character-screen weapon counts as shown: at most 0.01 (plus
/// float slack; some clips rest at exactly 0.01). The parameter ramps between 0 and 1; the
/// weapon appears once the ramp has (almost) reached 0 and starts to dissolve as soon as it
/// leaves 0.
pub const WEAPON_SHOWN_BELOW: f32 = 0.0101;

/// Weapon visibility `[[t, 0|1]]` from `WeaponHide` changes (see [`steps`]): it shows at an
/// appear change and stays until its disappear dissolve (`disappear` seconds) has finished.
#[must_use]
pub fn weapon_track(changes: &[[f64; 2]], disappear: f64) -> Vec<[f64; 2]> {
    changes
        .iter()
        .enumerate()
        .map(|(i, &[t, v])| {
            if i > 0 && v < 0.5 {
                [round4(t + disappear), 0.0]
            } else {
                [t, v]
            }
        })
        .collect()
}

/// A photo-mode pose clip (`…_interact_camera_<nn>`), played with the weapon hidden.
#[must_use]
pub fn is_pose_clip(file: &str) -> bool {
    file.trim_end_matches(".glb")
        .rsplit_once("_interact_camera_")
        .is_some_and(|(_, n)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

/// Container prefix of the character-screen UI models, their controllers and deco props.
pub const UIMODELS_DIR: &str = super::store::UIMODELS_PREFIX;
const DECO_DIR: &str = "assets/beyond/dynamicassets/gameplay/prefabs/uimodels/decoitems/";
const PREFABS_DIR: &str = "assets/beyond/dynamicassets/gameplay/prefabs/";
const EFFECTS_DIR: &str = "assets/beyond/dynamicassets/gameplay/effects/prefabs/";

const CLASS_GAME_OBJECT: i32 = 1;
const CLASS_TRANSFORM: i32 = 4;
const CLASS_ANIMATOR: i32 = 95;
const CLASS_CONTROLLER: i32 = 91;
const CLASS_MONO_BEHAVIOUR: i32 = 114;

/// Game tables and configs the character-screen data needs (`Value::Null` when missing).
#[derive(Debug, Default)]
pub struct Tables {
    pub gacha_presets: Value,
    pub characters: Value,
    pub weapons: Value,
    pub display: Value,
    /// Interact performs that show an attachment, play an effect or wait for events.
    pub performs: Vec<Perform>,
    /// Perform configs that could not be read.
    pub performs_unreadable: usize,
    /// Each character's mount points: its id to the game's mount number to the node the
    /// number stands for on that character.
    pub mounts: HashMap<String, HashMap<i64, String>>,
    /// The render-effect assets that tint what they play on, by lower-case name.
    pub tints: HashMap<String, Vec<performs::Tint>>,
}

impl Tables {
    /// From an extraction root holding `decrypted/Table/TableCfg/*.json`,
    /// `decrypted/JsonData/Json/CharInteractPerformCfgs/*.json` and, under
    /// `gamedata/beyond/dynamicassets/gamedata/`, `gameplayconfig/CharacterDisplayConfig.json`
    /// and `characterdata/data_<id>.json`, and the render-effect assets
    /// `gamedata/beyond/dynamicassets/gameplay/effects/vfx/*.json`.
    #[must_use]
    pub fn load(data_root: &Path) -> Self {
        let read = |p: PathBuf| {
            std::fs::read(&p)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or(Value::Null)
        };
        let tables = data_root.join("decrypted/Table/TableCfg");
        let (performs, performs_unreadable) =
            performs::load_dir(&data_root.join("decrypted/JsonData/Json/CharInteractPerformCfgs"));
        let gamedata = data_root.join("gamedata/beyond/dynamicassets/gamedata");
        let mounts = std::fs::read_dir(gamedata.join("characterdata"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let id = name.strip_prefix("data_")?.strip_suffix(".json")?;
                let table = character_mounts(&read(entry.path()));
                (!table.is_empty()).then(|| (id.to_string(), table))
            })
            .collect();
        let tints =
            std::fs::read_dir(data_root.join("gamedata/beyond/dynamicassets/gameplay/effects/vfx"))
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name().into_string().ok()?;
                    let name = name.strip_suffix(".json")?.to_ascii_lowercase();
                    // Most assets dissolve or outline and carry no gradient: not worth parsing.
                    let bytes = std::fs::read(entry.path()).ok()?;
                    if !bytes.windows(12).any(|w| w == b"customCurves") {
                        return None;
                    }
                    let tints = performs::tints(&serde_json::from_slice(&bytes).ok()?);
                    (!tints.is_empty()).then_some((name, tints))
                })
                .collect();
        Self {
            performs,
            performs_unreadable,
            mounts,
            tints,
            gacha_presets: read(tables.join("GachaPoolCharPresetTable.json")),
            characters: read(tables.join("CharacterTable.json")),
            weapons: read(tables.join("WeaponBasicTable.json")),
            display: read(gamedata.join("gameplayconfig/CharacterDisplayConfig.json")),
        }
    }

    /// The node mount number `mount` stands for on character `id`, by the table of the
    /// character or, for a form of one (`chr_0037_minghe02`), of the character it is a form
    /// of. The numbers past the shared low ones mean a different node on every character.
    #[must_use]
    fn has_mounts(&self, id: &str) -> bool {
        self.mounts
            .keys()
            .any(|owner| id.starts_with(owner.as_str()))
    }

    pub fn mount(&self, id: &str, mount: i64) -> Option<&str> {
        self.mount_where(id, mount, |_| true)
    }

    /// As [`Self::mount`], passing over the names `usable` refuses: a form's table may
    /// name an anchor where the character's names a node.
    fn mount_where(&self, id: &str, mount: i64, usable: impl Fn(&str) -> bool) -> Option<&str> {
        let mut owners: Vec<(&String, &HashMap<i64, String>)> = self
            .mounts
            .iter()
            .filter(|(owner, _)| id.starts_with(owner.as_str()))
            .collect();
        // A form's own table first; what it does not name, the character's names.
        owners.sort_by_key(|(owner, _)| std::cmp::Reverse(owner.len()));
        owners
            .into_iter()
            .find_map(|(_, table)| table.get(&mount).filter(|name| usable(name)))
            .map(String::as_str)
    }
}

/// The mount points a character's data file declares: every `mountPointData` table in it
/// (`_keyData` numbers beside `_valueData` node names), the first to name a number keeping
/// it. A number with no node name is left out.
#[must_use]
pub fn character_mounts(data: &Value) -> HashMap<i64, String> {
    fn walk(value: &Value, out: &mut HashMap<i64, String>) {
        match value {
            Value::Object(map) => {
                if let Some(table) = map.get("mountPointData") {
                    for (key, name) in arr(table, "_keyData").iter().zip(arr(table, "_valueData")) {
                        if let (Some(number), Some(name)) = (key.as_i64(), name.as_str())
                            && !name.is_empty()
                        {
                            out.entry(number).or_insert_with(|| name.to_string());
                        }
                    }
                }
                map.values().for_each(|v| walk(v, out));
            }
            Value::Array(items) => items.iter().for_each(|v| walk(v, out)),
            _ => {}
        }
    }
    let mut out = HashMap::new();
    walk(data, &mut out);
    out
}

/// Stored UI-model containers and the prefabs performs bring out or play as effects
/// (lowercase path → `(cab, path_id)`).
#[must_use]
pub fn uimodel_containers(
    records: &[CabRecord],
    stored: &dyn Fn(&str) -> bool,
) -> HashMap<String, (String, i64)> {
    let mut out = HashMap::new();
    for rec in records {
        for (path, file_id, path_id) in &rec.containers {
            let lower = path.to_ascii_lowercase();
            let held = lower.strip_prefix(PREFABS_DIR).is_some_and(|rest| {
                performs::FOLDERS.iter().any(|(_, folder)| {
                    rest.strip_prefix(folder)
                        .is_some_and(|r| r.starts_with('/'))
                })
            });
            let kept = lower.starts_with(UIMODELS_DIR) || lower.starts_with(EFFECTS_DIR) || held;
            if *file_id == 0 && kept && stored(&rec.cab) {
                out.entry(lower)
                    .or_insert_with(|| (rec.cab.clone(), *path_id));
            }
        }
    }
    out
}

/// The UI-model id of an exported operator: its own id, else the longest id it starts with
/// (`chr_0003_endminfunmasked` → `chr_0003_endminf`).
#[must_use]
pub fn uimodel_id(containers: &HashMap<String, (String, i64)>, id: &str) -> Option<String> {
    let key = |i: &str| format!("{UIMODELS_DIR}{i}_controller.controller");
    if containers.contains_key(&key(id)) {
        return Some(id.to_string());
    }
    containers
        .keys()
        .filter_map(|k| {
            k.strip_prefix(UIMODELS_DIR)?
                .strip_suffix("_controller.controller")
        })
        .filter(|base| !base.contains('/') && base.len() > "chr_0000".len() && id.starts_with(base))
        .max_by_key(|base| base.len())
        .map(str::to_string)
}

/// States in the order they speak for a clip several of them play (the overview's idle is
/// also the document page's, where props behave differently): the state the menu opens on,
/// then the rest of its page, then the others by name.
pub fn speaking_order<'a>(
    states: impl Iterator<Item = &'a String>,
    opening: &str,
) -> Vec<&'a String> {
    let page = opening
        .split_once('.')
        .map_or(String::new(), |(group, _)| format!("{group}."));
    let mut order: Vec<&String> = states.collect();
    order.sort_by_key(|state| {
        (
            state.as_str() != opening,
            page.is_empty() || !state.starts_with(&page),
            *state,
        )
    });
    order
}

/// A controller read from the store: its flattened form plus, per state, the clip object.
struct LoadedController {
    menu: Value,
    /// State name → clip object.
    state_clips: BTreeMap<String, ObjRef>,
    /// Every clip object the controller references, deserialized.
    clip_values: HashMap<ObjRef, Value>,
}

fn load_controller(
    ex: &mut Exporter<'_>,
    at: ObjRef,
    clips: &ClipIndex,
) -> Option<LoadedController> {
    let (class, ac) = ex.read(at)?;
    if class != CLASS_CONTROLLER {
        return None;
    }
    let clip_refs: Vec<Option<ObjRef>> = arr(&ac, "m_AnimationClips")
        .iter()
        .map(|p| ex.resolve(at.file, Some(p)))
        .collect();
    let mut clip_values: HashMap<ObjRef, Value> = HashMap::new();
    for r in clip_refs.iter().flatten() {
        if !clip_values.contains_key(r)
            && let Some((_, v)) = ex.read(*r)
        {
            clip_values.insert(*r, v);
        }
    }
    let clip_names: Vec<Option<String>> = clip_refs
        .iter()
        .map(|r| {
            let v = clip_values.get(&(*r)?)?;
            v.get("m_Name").and_then(Value::as_str).map(str::to_string)
        })
        .collect();
    let clip_lengths: Vec<Option<f64>> = clip_refs
        .iter()
        .map(|r| clip_length(clip_values.get(&(*r)?)?))
        .collect();
    let behaviours: Vec<Option<Value>> = arr(&ac, "m_StateMachineBehaviours")
        .iter()
        .map(|p| {
            let r = ex.resolve(at.file, Some(p))?;
            ex.read(r).map(|(_, v)| v)
        })
        .collect();
    let menu = flatten_controller(
        &ac,
        &ControllerRefs {
            clip_names: &clip_names,
            clip_lengths: &clip_lengths,
            behaviours: &behaviours,
            clips,
        },
    )?;
    // Clip object per state, by the same walk `flatten_controller` does.
    let tos = tos_map(&ac);
    let ctrl = data(ac.get("m_Controller")?);
    let layer = data(arr(ctrl, "m_LayerArray").first()?);
    let sm = data(
        arr(ctrl, "m_StateMachineArray")
            .get(usize::try_from(int(layer, "m_StateMachineIndex").unwrap_or(0)).ok()?)?,
    );
    let mut state_clips = BTreeMap::new();
    for s in arr(sm, "m_StateConstantArray") {
        let s = data(s);
        let Some(full) = s
            .get("m_FullPathID")
            .and_then(Value::as_u64)
            .and_then(|h| tos.get(&(h as u32)))
        else {
            continue;
        };
        let name = full.split_once('.').map_or(full.as_str(), |(_, r)| r);
        let clip = arr(s, "m_BlendTreeConstantArray")
            .iter()
            .flat_map(|bt| arr(data(bt), "m_NodeArray"))
            .filter_map(|n| data(n).get("m_ClipID").and_then(Value::as_u64))
            .find(|&id| id != NO_CLIP)
            .and_then(|id| clip_refs.get(usize::try_from(id).ok()?).copied().flatten());
        if let Some(clip) = clip {
            state_clips.insert(name.to_string(), clip);
        }
    }
    Some(LoadedController {
        menu,
        state_clips,
        clip_values,
    })
}

/// `m_MuscleClip.m_StopTime − m_StartTime` of an AnimationClip, in seconds.
#[must_use]
pub fn clip_length(clip: &Value) -> Option<f64> {
    let m = clip.get("m_MuscleClip")?;
    let stop = num(m, "m_StopTime")?;
    let start = num(m, "m_StartTime").unwrap_or(0.0);
    (stop >= start && stop.is_finite()).then_some(stop - start)
}

/// Scalar curves of a clip the controller references.
fn clip_curves(ctrl: &LoadedController, clip: ObjRef) -> Result<Vec<(Value, Curve)>, String> {
    scalar_curves(ctrl.clip_values.get(&clip).ok_or("clip not readable")?)
}

/// The mount points an object declares: the game's mount number to the name of the node it
/// stands for. Attachments carry them as an `objectMountPoints` table on a script of
/// theirs; characters do not (their numbers are resolved in the game's code).
fn mount_points(src: &CabSource, file: usize) -> HashMap<i64, String> {
    let sf = &src.files.files[file].sf;
    let read = |class: i32| {
        sf.objects
            .iter()
            .filter(move |o| o.class_id == class)
            .filter_map(|o| Some((o.path_id, sf.read_object(o).ok()?)))
    };
    let tables: Vec<Value> = read(CLASS_MONO_BEHAVIOUR)
        .filter_map(|(_, b)| b.get("objectMountPoints").cloned())
        .collect();
    if tables.is_empty() {
        return HashMap::new();
    }
    let gos: HashMap<i64, Value> = read(CLASS_GAME_OBJECT).collect();
    let transforms: HashMap<i64, Value> = read(CLASS_TRANSFORM).collect();
    mount_table(&tables, |transform| {
        let go = transforms
            .get(&transform)?
            .pointer("/m_GameObject/m_PathID")?
            .as_i64()?;
        Some(gos.get(&go)?.get("m_Name")?.as_str()?.to_string())
    })
}

/// The character node a mount number stands for: by the character's own table, else by the
/// numbers every character shares, and for a character with no table those matched against
/// Warfarin. A table also names anchors that are no node of the
/// model (`HeadBar`, `Lock`): with `nodes` known, such a name is no answer.
fn character_mount<'a>(
    tables: &'a Tables,
    id: &str,
    mount: i64,
    nodes: &HashSet<String>,
) -> Option<&'a str> {
    if mount == 0 {
        return Some("");
    }
    tables
        .mount_where(id, mount, |name| nodes.is_empty() || nodes.contains(name))
        .or_else(|| {
            if tables.has_mounts(id) {
                performs::mount_node(mount)
            } else {
                performs::matched_mount_node(mount)
            }
        })
}

/// Reads `objectMountPoints` tables (`_keyData` numbers beside `_valueData` Transform
/// pointers of the same file) into number -> node name; the first table to name a number
/// keeps it.
fn mount_table(tables: &[Value], name_of: impl Fn(i64) -> Option<String>) -> HashMap<i64, String> {
    let mut out = HashMap::new();
    for table in tables {
        let keys = arr(table, "_keyData");
        let values = arr(table, "_valueData");
        for (key, value) in keys.iter().zip(values) {
            let (Some(number), Some(0), Some(id)) = (
                key.as_i64(),
                value.get("m_FileID").and_then(Value::as_i64),
                value.get("m_PathID").and_then(Value::as_i64),
            ) else {
                continue;
            };
            if let Some(name) = name_of(id).filter(|n| !n.is_empty()) {
                out.entry(number).or_insert(name);
            }
        }
    }
    out
}

/// Path (below the root) of every Transform of a prefab, by CRC32 of the path.
fn node_paths(src: &CabSource, file: usize, root_go: i64) -> HashMap<u32, String> {
    let sf = &src.files.files[file].sf;
    let read = |class: i32| -> HashMap<i64, Value> {
        sf.objects
            .iter()
            .filter(|o| o.class_id == class)
            .filter_map(|o| Some((o.path_id, sf.read_object(o).ok()?)))
            .collect()
    };
    let gos = read(CLASS_GAME_OBJECT);
    let transforms = read(CLASS_TRANSFORM);
    let go_of = |t: &Value| t.pointer("/m_GameObject/m_PathID").and_then(Value::as_i64);
    let name_of = |t: &Value| {
        go_of(t)
            .and_then(|g| gos.get(&g))
            .and_then(|g| g.get("m_Name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let mut out = HashMap::new();
    let Some((root, _)) = transforms.iter().find(|(_, t)| go_of(t) == Some(root_go)) else {
        return out;
    };
    let mut stack = vec![(*root, String::new())];
    while let Some((id, path)) = stack.pop() {
        if out.len() > 4096 {
            break;
        }
        for child in arr(&transforms[&id], "m_Children") {
            let Some(cid) = child.get("m_PathID").and_then(Value::as_i64) else {
                continue;
            };
            let Some(t) = transforms.get(&cid) else {
                continue;
            };
            let name = name_of(t);
            let p = if path.is_empty() {
                name
            } else {
                format!("{path}/{name}")
            };
            out.insert(crc32(p.as_bytes()), p.clone());
            stack.push((cid, p));
        }
    }
    out
}

/// A prop GLB: file name (`<n>.glb`) and bytes.
pub type PropGlb = (String, Vec<u8>);

/// What a prop's own Animator plays while the character plays its menu clips. A prop
/// with no mount point (a companion beside the character) is placed by these clips alone.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct PropClips {
    /// The prop's number in the index.
    pub n: usize,
    /// The prop's GLB, beside the index.
    pub glb: String,
    /// `(container, cab, path_id)` of each distinct clip, as [`super::clips::EntityJob`] takes them.
    pub sources: Vec<(String, String, i64)>,
    /// Character clip file → name of the prop's clip in the state that speaks for the file.
    pub by_menu_clip: BTreeMap<String, String>,
    /// State of the character's controller → name of the prop's clip in it.
    pub by_state: BTreeMap<String, String>,
}

/// Name the written file of each prop clip in a deco index: `clips.<character clip>.<n>`
/// and `states.<state>.<n>` gain `"clip"` (a path beside the index) and `"loop"`. `written`
/// maps a prop clip's name to its file below `dir` and whether it loops; clips that were not
/// written are left out.
pub fn attach_prop_clips(
    index: &mut Value,
    prop: &PropClips,
    dir: &str,
    written: &HashMap<String, (String, bool)>,
) {
    for (key, names) in [("clips", &prop.by_menu_clip), ("states", &prop.by_state)] {
        let Some(map) = index.get_mut(key).and_then(Value::as_object_mut) else {
            continue;
        };
        for (at, name) in names {
            let Some((file, looping)) = written.get(name) else {
                continue;
            };
            let item = map
                .entry(at.clone())
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .map(|per_item| {
                    per_item
                        .entry(prop.n.to_string())
                        .or_insert_with(|| json!({"visible": {}}))
                });
            if let Some(item) = item.and_then(Value::as_object_mut) {
                item.insert("clip".into(), json!(format!("{dir}/{file}")));
                item.insert("loop".into(), json!(looping));
            }
        }
    }
}

/// Everything written for one operator.
#[derive(Debug, Default)]
pub struct CharacterData {
    /// `clips/<kind>/<id>/menu.json`.
    pub menu: Option<Value>,
    /// `charinfo/weapons/<id>.json`.
    pub weapon: Option<Value>,
    /// `charinfo/deco/<id>/index.json` and its prop GLBs.
    pub deco: Option<(Value, Vec<PropGlb>)>,
    /// The props' own clips, for the caller to write (see [`attach_prop_clips`]).
    pub prop_clips: Vec<PropClips>,
    pub warnings: Vec<String>,
}

/// Inputs shared by every character of a run.
pub struct Context<'a> {
    pub records: &'a [CabRecord],
    pub containers: &'a HashMap<String, (String, i64)>,
    pub tables: &'a Tables,
    /// Export settings for deco prop GLBs.
    pub opts: &'a ExportOptions,
    /// Models root, to link existing weapon GLBs.
    pub models: &'a Path,
}

/// Character-screen data of operator `id` (see the module docs), reading the store through
/// `src`. `clips` is the operator's clip index; states and visibility tracks name its files.
/// `nodes` are the node names of the operator's exported GLB (empty: unknown, mounts are not
/// checked).
pub fn character(
    src: &mut CabSource,
    ctx: &Context<'_>,
    id: &str,
    clips: &ClipIndex,
    nodes: &HashSet<String>,
) -> CharacterData {
    let mut out = CharacterData::default();
    let Some(base) = uimodel_id(ctx.containers, id) else {
        out.warnings.push("no UI controller".into());
        return out;
    };
    let controller = ctx
        .containers
        .get(&format!("{UIMODELS_DIR}{base}_controller.controller"))
        .cloned();
    let mut loaded = None;
    if let Some((cab, path_id)) = controller
        && let Some(file) = src.get(&cab)
    {
        let mut ex = Exporter::new(src, ExportOptions::default());
        loaded = load_controller(&mut ex, ObjRef { file, path_id }, clips);
    }
    let Some(loaded) = loaded else {
        out.warnings
            .push(format!("UI controller of {base} not readable"));
        return out;
    };
    // One file per distinct clip, first state in speaking order wins.
    let opening = loaded
        .menu
        .get("default")
        .and_then(Value::as_str)
        .unwrap_or("");
    let order = speaking_order(loaded.state_clips.keys(), opening);
    let mut clip_files: BTreeMap<String, (ObjRef, String)> = BTreeMap::new();
    let mut state_files: BTreeMap<String, String> = BTreeMap::new();
    for state in order {
        let clip = loaded.state_clips[state];
        if let Some(file) = loaded
            .menu
            .pointer(&format!(
                "/states/{}/clip",
                state.replace('~', "~0").replace('/', "~1")
            ))
            .and_then(Value::as_str)
        {
            clip_files
                .entry(file.to_string())
                .or_insert((clip, state.clone()));
            state_files.insert(state.clone(), file.to_string());
        }
    }
    let mut menu = loaded.menu.clone();
    if let Some(m) = menu.as_object_mut() {
        m.insert("id".into(), json!(id));
        m.insert(
            "controller".into(),
            json!(format!("{UIMODELS_DIR}{base}_controller.controller")),
        );
    }
    let display = display_config(&ctx.tables.display, &base);
    // Weapon visibility per menu clip.
    let mut weapon_clips = Map::new();
    let mut wipe_clips = Map::new();
    let disappear = display
        .and_then(|d| d.pointer("/weaponConfig/weaponDisappearEffectDuration"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    for (file, (clip, state)) in &clip_files {
        let curves = match clip_curves(&loaded, *clip) {
            Ok(c) => c,
            Err(e) => {
                out.warnings.push(format!("{file}: {e}"));
                continue;
            }
        };
        let Some(hide) = animator_param(&curves, WEAPON_HIDE) else {
            // Not animated: the parameter keeps the page's value, shown on the weapon page.
            if state.starts_with("Weapon.") {
                weapon_clips.insert(file.clone(), json!([[0.0, 1.0]]));
            }
            continue;
        };
        let changes = steps(hide, WEAPON_SHOWN_BELOW, true);
        if changes.iter().any(|[_, v]| *v > 0.5) {
            let wipe: Vec<[f64; 2]> = changes.iter().skip(1).copied().collect();
            if !wipe.is_empty() {
                wipe_clips.insert(file.clone(), json!(wipe));
            }
            weapon_clips.insert(file.clone(), json!(weapon_track(&changes, disappear)));
        }
    }
    // The team screen shows the weapon although its clips keep `WeaponHide` at 1.
    for m in arr(&menu, "moments") {
        if m.pointer("/send/kind").and_then(Value::as_str) != Some("team") {
            continue;
        }
        let Some(file) = m
            .get("state")
            .and_then(Value::as_str)
            .and_then(|st| menu.get("states")?.get(st)?.get("clip")?.as_str())
        else {
            continue;
        };
        weapon_clips
            .entry(file.to_string())
            .or_insert_with(|| json!([[0.0, 1.0]]));
    }
    let hide_weapon: Vec<&str> = clips.files().filter(|f| is_pose_clip(f)).collect();
    if let Some((weapon, rule)) =
        default_weapon(&base, &ctx.tables.gacha_presets, &ctx.tables.characters)
    {
        let row = ctx.tables.weapons.get(&weapon);
        // Mounts on nodes the exported model lacks (props of other parts) are listed apart.
        let (mounts, unresolved): (Vec<Value>, Vec<Value>) = display
            .map(weapon_mounts)
            .unwrap_or_default()
            .into_iter()
            .partition(|m| {
                nodes.is_empty()
                    || m.get("node")
                        .and_then(Value::as_str)
                        .is_some_and(|n| nodes.contains(n))
            });
        let glb = format!("weapon/{weapon}.glb");
        out.weapon = Some(json!({
            "format": 1,
            "id": id,
            "weapon": weapon,
            "rule": rule,
            "type": row.and_then(|r| r.get("weaponType")).cloned().unwrap_or(Value::Null),
            "rarity": row.and_then(|r| r.get("rarity")).cloned().unwrap_or(Value::Null),
            "glb": ctx.models.join(&glb).is_file().then_some(glb),
            "mounts": mounts,
            "unresolvedMounts": unresolved,
            "clips": weapon_clips,
            "hideWeapon": hide_weapon,
            "wipe": {
                "clips": wipe_clips,
                "appear": display.map_or(Value::Null, |d| weapon_effect(d, "Appear")),
                "disappear": display.map_or(Value::Null, |d| weapon_effect(d, "Disappear")),
            },
        }));
    } else {
        out.warnings.push(format!("no default weapon for {base}"));
    }
    // Deco props.
    let deco_items: Vec<(String, String)> = display
        .and_then(|d| d.pointer("/decoItemConfig/decoItemData"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|d| {
            Some((
                d.get("prefabPath")?.as_str()?.to_string(),
                d.get("mountPoint")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            ))
        })
        .collect();
    let mut props = if deco_items.is_empty() {
        Props {
            index: json!({"format": 1, "id": id, "items": [], "clips": {}, "states": {}}),
            ..Props::default()
        }
    } else {
        let (index, glbs, clips) = deco(
            src,
            ctx,
            id,
            &deco_items,
            &MenuClips {
                speakers: &clip_files,
                states: &state_files,
            },
            clips,
            &mut out.warnings,
        );
        Props { index, glbs, clips }
    };
    attachments(
        src,
        ctx,
        id,
        clips,
        nodes,
        &state_files,
        &mut props,
        &mut out.warnings,
    );
    let plays_effects = props
        .index
        .get("fx")
        .and_then(Value::as_object)
        .is_some_and(|fx| !fx.is_empty());
    if !arr(&props.index, "items").is_empty() || plays_effects {
        out.deco = Some((props.index, props.glbs));
        out.prop_clips = props.clips;
    }
    out.menu = Some(menu);
    out
}

/// A prop index being put together, with what has to be written beside it.
#[derive(Default)]
struct Props {
    index: Value,
    glbs: Vec<PropGlb>,
    clips: Vec<PropClips>,
}

/// One attachment of a character: a prefab on a mount, once however many performs show it.
struct AttachedProp {
    n: usize,
    container: String,
    ctrl: Option<LoadedController>,
    paths: HashMap<u32, String>,
    /// Its declared mount points: number to node name.
    mounts: HashMap<i64, String>,
    /// The names of its meshes: what tells it from another prop.
    meshes: BTreeSet<String>,
    own: PropClips,
}

/// The names of the meshes in a GLB.
fn glb_mesh_names(glb: &[u8]) -> BTreeSet<String> {
    glb_names(glb, "meshes")
}

/// The names in one list of a GLB's document (`meshes`, `nodes`).
fn glb_names(glb: &[u8], list: &str) -> BTreeSet<String> {
    let json = glb
        .get(12..16)
        .and_then(|len| len.try_into().ok())
        .map(|len| u32::from_le_bytes(len) as usize)
        .and_then(|len| glb.get(20..20 + len))
        .and_then(|json| serde_json::from_slice::<Value>(json).ok());
    json.iter()
        .flat_map(|doc| arr(doc, list))
        .filter_map(|named| named.get("name")?.as_str())
        .map(str::to_string)
        .collect()
}

/// The props the menu model carries by itself, as a perform's are matched against them:
/// the model holds each widget a perform brings out, and in the clips its own animator
/// plays the widget in, that one is the perform's.
#[derive(Default)]
struct OwnProps {
    /// The mesh names of each, by its number.
    meshes: HashMap<usize, BTreeSet<String>>,
    /// Clip file → the props that do something in it, each with its own clip's name there.
    in_clip: HashMap<String, Vec<(usize, Option<String>)>>,
    /// The node names of each, by its number.
    nodes: HashMap<usize, BTreeSet<String>>,
    /// Clip file → the props that do something in some of the menu states that play it
    /// and not in others: none of them stands for a perform's object, since what rides
    /// on an object is written by clip and would ride on a prop one state hides.
    uneven: HashMap<String, Vec<usize>>,
}

impl OwnProps {
    fn of(props: &Props, menu_states: &BTreeMap<String, String>) -> Self {
        let number = |name: &str| name.strip_suffix(".glb")?.parse::<usize>().ok();
        let named = |list: &'static str| -> HashMap<usize, BTreeSet<String>> {
            props
                .glbs
                .iter()
                .filter_map(|(name, glb)| Some((number(name)?, glb_names(glb, list))))
                .collect()
        };
        let (meshes, nodes) = (named("meshes"), named("nodes"));
        let mut in_clip: HashMap<String, Vec<(usize, Option<String>)>> = HashMap::new();
        let mut uneven: HashMap<String, Vec<usize>> = HashMap::new();
        let numbers = |per_item: Option<&Value>| -> BTreeSet<usize> {
            per_item
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(Map::keys)
                .filter_map(|n| n.parse::<usize>().ok())
                .collect()
        };
        // The menu reads a prop by state, a clip on its own by clip: a prop is in a clip
        // when it is in both, in every state that plays the clip.
        let mut files: BTreeSet<&String> = menu_states.values().collect();
        let by_clip = props.index.get("clips").and_then(Value::as_object);
        files.extend(by_clip.into_iter().flat_map(Map::keys));
        for file in files {
            let mut views = vec![numbers(by_clip.and_then(|table| table.get(file)))];
            for (state, _) in menu_states.iter().filter(|(_, played)| *played == file) {
                let per_item = props.index.get("states").and_then(|table| table.get(state));
                views.push(numbers(per_item));
            }
            let some: BTreeSet<usize> = views.iter().flatten().copied().collect();
            let (every, part): (Vec<usize>, Vec<usize>) = some
                .into_iter()
                .partition(|n| views.iter().all(|view| view.contains(n)));
            let here = every
                .into_iter()
                .map(|n| {
                    let own = props.clips.iter().find(|c| c.n == n);
                    (n, own.and_then(|c| c.by_menu_clip.get(file).cloned()))
                })
                .collect();
            in_clip.insert(file.clone(), here);
            if !part.is_empty() {
                uneven.insert(file.clone(), part);
            }
        }
        Self {
            meshes,
            in_clip,
            nodes,
            uneven,
        }
    }

    /// The one that is a perform's object in a clip: of the same meshes, doing something
    /// there, and not `taken` by another object. An object with a clip of its own is the
    /// one that plays that clip (`ui_` or not) and no other: two widgets can share their
    /// meshes. One without is the lowest numbered.
    fn stand_in(
        &self,
        file: &str,
        meshes: &BTreeSet<String>,
        own_clip: Option<&str>,
        taken: &HashSet<usize>,
    ) -> Option<usize> {
        if meshes.is_empty() {
            return None;
        }
        let plain = |name: &str| name.to_ascii_lowercase().replace("_ui_", "_");
        let alike: Vec<&(usize, Option<String>)> = self
            .in_clip
            .get(file)?
            .iter()
            .filter(|(n, _)| !taken.contains(n) && self.meshes.get(n) == Some(meshes))
            .collect();
        let Some(own_clip) = own_clip else {
            return alike.first().map(|(n, _)| *n);
        };
        alike
            .iter()
            .find(|(_, clip)| clip.as_deref().is_some_and(|c| plain(c) == plain(own_clip)))
            .map(|(n, _)| *n)
    }
}

/// A prop's GLB, its mesh count and what its export said.
struct MadeProp {
    glb: Vec<u8>,
    meshes: usize,
    warnings: Vec<String>,
}

/// Exports a prop prefab as a GLB: `Ok(None)` when it draws nothing.
fn prop_glb(
    src: &mut CabSource,
    ctx: &Context<'_>,
    root: ObjRef,
    extras: Value,
) -> Result<Option<MadeProp>, String> {
    let exported = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        Exporter::new(src, ctx.opts.clone()).export(root, extras)
    }))
    .unwrap_or_else(|_| Err("exporter panicked".into()));
    match exported {
        Ok(r) if r.stats.meshes > 0 => Ok(Some(MadeProp {
            glb: r.glb,
            meshes: r.stats.meshes,
            warnings: r.warnings,
        })),
        Ok(_) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// The controller of the Animator on a prop prefab.
fn prop_controller(
    src: &mut CabSource,
    file: usize,
    clips: &ClipIndex,
) -> Option<LoadedController> {
    let animator = {
        let sf = &src.files.files[file].sf;
        sf.objects
            .iter()
            .filter(|o| o.class_id == CLASS_ANIMATOR)
            .find_map(|o| sf.read_object(o).ok())
    };
    let mut ex = Exporter::new(src, ExportOptions::default());
    animator
        .as_ref()
        .and_then(|a| ex.resolve(file, a.get("m_Controller")))
        .and_then(|r| load_controller(&mut ex, r, clips))
}

use performs::FRAME;

/// The latest time a perform sets, counting the actions that wait for an event its own
/// clips fire (see [`perform_clips`], which this is for).
fn perform_last(clips: &ClipIndex, name: &str, suffixes: &[String], perform: &Perform) -> f64 {
    let last = perform.last_time();
    if perform.awaits.is_empty() {
        return last;
    }
    let own = perform_clips(clips, name, suffixes.to_vec(), 0.0, &[]);
    let events = events_over(clips, name, &own);
    perform
        .timed(&|event| events.get(event).copied())
        .map_or(last, |timed| timed.last_time())
}

/// The clips of a perform as [`perform_clips`] gives them: `(suffix, file, seconds the
/// perform has run when the clip starts)`.
type PerformFiles = Vec<(String, String, f64)>;

/// The clips a perform runs over, with the name they are the character's under: its own
/// first, then the character screen's copies of them, `A_actor_<name>_ui_<suffix>`, which
/// the screen plays in their place. Each is read by itself, its own length and events (see
/// [`perform_clips`]); a name with no clip of the perform is left out.
fn perform_runs(
    clips: &ClipIndex,
    name: &str,
    kind: &str,
    perform: &Perform,
) -> Vec<(String, PerformFiles)> {
    let suffixes = performs::clip_suffixes(kind, perform.anim.as_deref());
    [name.to_string(), format!("{name}_ui")]
        .into_iter()
        .filter_map(|name| {
            let last = perform_last(clips, &name, &suffixes, perform);
            let files = perform_clips(clips, &name, suffixes.clone(), last, &perform.awaits);
            (!files.is_empty()).then_some((name, files))
        })
        .collect()
}

/// Makes object `n`, which an earlier perform of `file` brought out, the model's own prop
/// `own` there: its entry and its clip in the file go, and what rode on it rides on the prop.
/// Whether there was such an entry.
fn becomes_own_prop(
    per_clip: &mut BTreeMap<String, Map<String, Value>>,
    by_menu_clip: &mut BTreeMap<String, String>,
    riding: [&mut BTreeMap<String, Vec<Value>>; 2],
    file: &str,
    n: usize,
    own: usize,
) -> bool {
    let brought = per_clip
        .get_mut(file)
        .and_then(|per_item| per_item.remove(&n.to_string()));
    if brought.is_none() {
        return false;
    }
    by_menu_clip.remove(file);
    for list in riding {
        for entry in list.get_mut(file).into_iter().flatten() {
            if entry["on"] == json!(n) {
                entry["on"] = json!(own);
            }
        }
    }
    true
}

/// What an effect or a tint rides on in a clip: the model's own prop that is the perform's
/// object there, else the object.
fn rides_on(stand_ins: &HashMap<(usize, String), usize>, object: usize, file: &str) -> usize {
    stand_ins
        .get(&(object, file.to_string()))
        .copied()
        .unwrap_or(object)
}

/// What a perform brings out, by the menu states that play its clips: in the menu a prop
/// is read by state, not by clip.
fn by_menu_state(
    per_clip: &BTreeMap<String, Map<String, Value>>,
    menu_states: &BTreeMap<String, String>,
) -> BTreeMap<String, Map<String, Value>> {
    menu_states
        .iter()
        .filter_map(|(state, file)| Some((state.clone(), per_clip.get(file)?.clone())))
        .collect()
}

/// When each event a perform's clips fire falls, in seconds from the perform's start: the
/// first time, for one fired more than once. `files` are those of [`perform_clips`].
fn events_over(
    clips: &ClipIndex,
    name: &str,
    files: &[(String, String, f64)],
) -> HashMap<String, f64> {
    let mut events = HashMap::new();
    for (suffix, _, already) in files {
        let end = if *already > 0.0 { "_end" } else { "" };
        let Some(clip) = clips.get(&format!("A_actor_{name}_{suffix}{end}")) else {
            continue;
        };
        for (at, event) in &clip.events {
            let at = round4(already + at);
            events
                .entry(event.clone())
                .and_modify(|first: &mut f64| *first = first.min(at))
                .or_insert(at);
        }
    }
    events
}

/// The clips of a perform an object is in, `(file, seconds the perform has run when the
/// clip starts)`: not the other side's of a perform played on both, no clip it is never
/// out in, and only those of `side` (a clip suffix) when one is given.
fn object_clips<'a>(
    files: &'a [(String, String, f64)],
    side: Option<&str>,
    state: Option<&str>,
    shown: &[[f64; 2]],
) -> Vec<(&'a str, f64)> {
    let sides = files
        .iter()
        .map(|f| f.0.as_str())
        .collect::<HashSet<_>>()
        .len();
    files
        .iter()
        .filter(|(suffix, _, _)| side.is_none_or(|side| side == suffix))
        .filter(|(suffix, _, _)| !(sides > 1 && performs::other_side(state, suffix)))
        .filter(|(_, _, already)| performs::out_after(shown, *already))
        .map(|(_, file, already)| (file.as_str(), *already))
        .collect()
}

/// The state a trigger sends an animator to: where a transition that waits on it leads,
/// from any state first, then from the state the animator starts in, then from another.
fn triggered(menu: &Value, trigger: &str) -> Option<String> {
    let waits = |t: &&Value| {
        t.get("when").and_then(Value::as_object).is_some_and(|w| {
            w.iter()
                .any(|(k, v)| k.eq_ignore_ascii_case(trigger) && v == true)
        })
    };
    let to = |t: &Value| t.get("to").and_then(Value::as_str).map(str::to_string);
    if let Some(t) = arr(menu, "any").iter().find(waits) {
        return to(t);
    }
    let states = menu.get("states").and_then(Value::as_object)?;
    let from = |state: &Value| arr(state, "on").iter().find(waits).and_then(to);
    menu.get("default")
        .and_then(Value::as_str)
        .and_then(|d| states.get(d))
        .and_then(from)
        .or_else(|| states.values().find_map(from))
}

/// The state an object's animator is in as a clip starts `already` seconds into the
/// perform that sent it to `sent`, and when it came into it: in a clip that follows, the
/// animator has gone on by itself.
fn object_state(
    menu: Option<&Value>,
    sent: Option<(&str, f64)>,
    already: f64,
) -> (Option<String>, f64) {
    match (sent, menu) {
        (Some((state, at)), Some(menu)) if already > 0.0 => {
            let (state, at) = state_at(menu, state, at, already);
            (Some(state), at)
        }
        (Some((state, at)), _) => (Some(state.to_string()), at),
        (None, _) => (None, 0.0),
    }
}

/// When an object is left behind by the character: only one that hangs on the
/// character's root is, in the Studio.
fn left_behind(mount: i64, free: Option<f64>) -> Option<f64> {
    free.filter(|_| mount == 0)
}

/// Whether what an effect rides on is in a clip: the character always is, an object of
/// the perform (by its index there) when this perform put it in that clip (`clips_of`).
/// An effect on an object that is not there would be built and never drawn.
fn rides_in(clips_of: &HashMap<usize, HashSet<String>>, file: &str, on: Option<usize>) -> bool {
    on.is_none_or(|object| {
        clips_of
            .get(&object)
            .is_some_and(|files| files.contains(file))
    })
}

/// An effect's `"plays"` in a clip that starts `already` seconds into its perform; none
/// when it does not play there.
fn effect_plays(plays: &[(f64, f64)], already: f64) -> Option<Value> {
    let plays = if already > 0.0 {
        performs::plays_after(plays, already)
    } else {
        plays.to_vec()
    };
    (!plays.is_empty()).then(|| {
        plays
            .iter()
            .map(|(from, to)| json!([from, to.is_finite().then_some(*to)]))
            .collect()
    })
}

/// Passes on what a prop's export said, under the prop's name. Its textures without
/// pixels are one line: such a prop is drawn untextured, and a tree that lacks one of
/// its textures as a rule lacks them all.
fn relay_export(warnings: &mut Vec<String>, who: &str, said: &[String]) {
    let mut bare: Vec<&str> = Vec::new();
    for w in said {
        let name = w
            .strip_prefix("texture ")
            .and_then(|rest| rest.split_once(": no pixels"))
            .map(|(name, _)| name);
        match name {
            Some(name) => bare.push(name),
            None => warn_once(warnings, format!("{who}: {w}")),
        }
    }
    if !bare.is_empty() {
        warn_once(
            warnings,
            format!(
                "{who}: {} texture(s) have no pixels (not in texture tree, no bundle data) \
                 and are left out: {}",
                bare.len(),
                bare.join(", ")
            ),
        );
    }
}

fn warn_once(warnings: &mut Vec<String>, warning: String) {
    if !warnings.contains(&warning) {
        warnings.push(warning);
    }
}

/// An attachment's entry for a clip that starts `already` seconds into its perform: the
/// tracks counted from the clip's start, `"at"` (when its own clip starts) and `"free"`
/// (when it lets go) likewise. One that let go before the clip is taken as letting go as
/// it starts: how far the character had left it behind by then is not known here.
fn carried(
    shown: &[[f64; 2]],
    visible: &Map<String, Value>,
    at: f64,
    free: Option<f64>,
    already: f64,
) -> Map<String, Value> {
    let mut entry = Map::new();
    if already > 0.0 {
        let visible: Map<String, Value> = visible
            .iter()
            .filter_map(|(node, track)| {
                let track: Vec<[f64; 2]> = serde_json::from_value(track.clone()).ok()?;
                Some((node.clone(), json!(performs::track_after(&track, already))))
            })
            .collect();
        entry.insert("visible".into(), Value::Object(visible));
        entry.insert("shown".into(), json!(performs::track_after(shown, already)));
    } else {
        entry.insert("visible".into(), Value::Object(visible.clone()));
        entry.insert("shown".into(), json!(shown));
    }
    let at = round4(at - already);
    if at != 0.0 {
        entry.insert("at".into(), json!(at));
    }
    if let Some(free) = free {
        entry.insert("free".into(), json!(round4(free - already).max(0.0)));
    }
    entry
}

/// The state an animator sent to `state` at `at` seconds is in `by` seconds on, and when
/// it came into it: it leaves a state at its exit time, no trigger being pulled here. An
/// exit within a frame after `by` counts: the character's clip and the object's are
/// measured apart and end together. States that go round without end leave it where it
/// was sent.
fn state_at(menu: &Value, state: &str, at: f64, by: f64) -> (String, f64) {
    const STEPS: usize = 256;
    let states = menu.get("states").and_then(Value::as_object);
    let (mut now, mut since) = (state.to_string(), at);
    for step in 0..=STEPS {
        if step == STEPS {
            return (state.to_string(), at);
        }
        let exit = states
            .and_then(|s| s.iter().find(|(k, _)| k.eq_ignore_ascii_case(&now)))
            .and_then(|(_, v)| v.get("exit"));
        let (Some(after), Some(to)) = (
            exit.and_then(|e| e.get("at")).and_then(Value::as_f64),
            exit.and_then(|e| e.get("to")).and_then(Value::as_str),
        ) else {
            break;
        };
        if after < 0.0 || since + after > by + FRAME {
            break;
        }
        since += after;
        now = to.to_string();
    }
    (now, since)
}

/// The clips a perform plays over, `(suffix, file, seconds the perform has run when the
/// clip starts)`: each clip named and, when the perform sets a time past that clip's end
/// (`last`, see [`performs::Perform::last_time`]) or waits for an event the next one fires
/// (`awaits`), the clip that ends it (`<clip>_end`), over which what the perform still has
/// out stays out. A clip that loops has no end to count from.
fn perform_clips(
    clips: &ClipIndex,
    name: &str,
    suffixes: Vec<String>,
    last: f64,
    awaits: &[String],
) -> Vec<(String, String, f64)> {
    let mut files = Vec::new();
    for suffix in suffixes {
        let Some(clip) = clips.get(&format!("A_actor_{name}_{suffix}")) else {
            continue;
        };
        files.push((suffix.clone(), clip.file.clone(), 0.0));
        if clip.duration > 0.0
            && !clip.looping
            && let Some(end) = clips.get(&format!("A_actor_{name}_{suffix}_end"))
            && (last > clip.duration + FRAME
                || end.events.iter().any(|(_, event)| {
                    // One the clip itself has fired by then is not waited for any more.
                    awaits.contains(event) && !clip.events.iter().any(|(_, own)| own == event)
                }))
        {
            files.push((suffix, end.file.clone(), clip.duration));
        }
    }
    files
}

/// Attachments: the temporary objects of the character's interact performs (see
/// [`performs`]), added to a prop index as items of kind `"attachment"`. Each shows only in
/// the clips its performs play over: `clips.<file>.<n>` holds `"shown"` (a step track of the
/// whole prop) and, when its own clip does not start with the character's, `"at"` (seconds
/// into the character's clip; below zero when it began in the clip before, see
/// [`perform_clips`]) and, when it lets go of its mount there, `"free"` (seconds).
///
/// The performs' particle effects go in beside them: `fx.<file>` lists what plays over a
/// clip, `{"effect": "fx-<name>.glb", "plays": [[from, to|null]], "on": <n>|null, "mount":
/// <node>, "turns": bool, "offset": {"pos", "rot"}}` (a `from` below zero: it began in the
/// clip before; a `to` at or below zero as well: it stopped there, and what it let out may
/// still be in the air), each effect written once (see
/// [`super::effects`]). A render effect that tints a prop goes in `tints.<file>`: `{"on":
/// <n>, "plays", "property": "_TintColor", "alpha": [[seconds, alpha]], "fixed": bool}`,
/// the alpha that property takes over the seconds of each play (see [`performs::tints`]).
///
/// A perform runs over the menu's copy of its clip (`A_actor_<name>_ui_<suffix>`) as well.
/// There the model's own prop of the same meshes is the perform's object wherever its own
/// animator plays it: the object is not added, and what rides on it rides on that prop.
/// What a perform brings out in the clip of a menu state is under `states.<state>` too.
#[allow(clippy::too_many_arguments)]
fn attachments(
    src: &mut CabSource,
    ctx: &Context<'_>,
    id: &str,
    clips: &ClipIndex,
    nodes: &HashSet<String>,
    menu_states: &BTreeMap<String, String>,
    props: &mut Props,
    warnings: &mut Vec<String>,
) {
    let Some(name) = performs::actor_name(clips.names(), id) else {
        return;
    };
    let name = name.as_str();
    let own_props = OwnProps::of(props, menu_states);
    let mut stand_ins: HashMap<(usize, String), usize> = HashMap::new();
    let mut by_prefab: BTreeMap<String, AttachedProp> = BTreeMap::new();
    let mut next = arr(&props.index, "items").len() + 1;
    let mut items: Vec<Value> = Vec::new();
    let mut per_clip: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    let mut fx_files: HashMap<String, Option<String>> = HashMap::new();
    let mut fx_clips: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut fx_missing: HashSet<String> = HashSet::new();
    let mut tint_clips: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut render_unplayed: BTreeSet<String> = BTreeSet::new();
    for perform in &ctx.tables.performs {
        let Some(kind) = performs::kind_for(&perform.name, name) else {
            continue;
        };
        let runs = perform_runs(clips, name, &kind, perform);
        if runs.is_empty() && perform.brings_out() {
            warnings.push(format!(
                "perform {}: no clip of the character",
                perform.name
            ));
        }
        for (name, files) in runs {
            let name = name.as_str();
            // A perform that waits for animation events is read again for each side it plays
            // on, with the times that side's clips fire them at.
            let all = files;
            let mut sides: Vec<Option<&str>> = vec![None];
            if !perform.awaits.is_empty() {
                sides = Vec::new();
                for (suffix, _, _) in &all {
                    if !sides.contains(&Some(suffix.as_str())) {
                        sides.push(Some(suffix.as_str()));
                    }
                }
            }
            for side in sides {
                let files: Vec<(String, String, f64)> = all
                    .iter()
                    .filter(|f| side.is_none_or(|side| side == f.0))
                    .cloned()
                    .collect();
                // Read with its events, it may bring out nothing: then nothing shows, not
                // what was guessed without them.
                let timed = match side {
                    Some(_) => {
                        let events = events_over(clips, name, &files);
                        match perform.timed(&|event| events.get(event).copied()) {
                            Some(timed) => Some(timed),
                            None => continue,
                        }
                    }
                    None => None,
                };
                let perform = timed.as_ref().unwrap_or(perform);
                let mut copies: HashMap<String, usize> = HashMap::new();
                let mut item_of: HashMap<usize, usize> = HashMap::new();
                let mut clips_of: HashMap<usize, HashSet<String>> = HashMap::new();
                let mut taken: HashMap<String, HashSet<usize>> = HashMap::new();
                for att in &perform.attachments {
                    let prefab = att.prefab.to_ascii_lowercase();
                    let key = format!("{}/{prefab}@{}", att.folder, att.mount);
                    // A perform may bring out one prefab several times, each with its own clip.
                    let copy = copies.entry(key.clone()).or_default();
                    let key = format!("{key}#{copy}");
                    *copy += 1;
                    if !by_prefab.contains_key(&key) {
                        let n = next;
                        next += 1;
                        let container = format!("{PREFABS_DIR}{}/{prefab}.prefab", att.folder);
                        let mount = character_mount(ctx.tables, id, att.mount, nodes);
                        let mut item = Map::new();
                        item.insert("n".into(), json!(n));
                        item.insert("prefab".into(), json!(att.prefab));
                        item.insert("mount".into(), json!(mount.unwrap_or("")));
                        item.insert("kind".into(), json!("attachment"));
                        item.insert("file".into(), Value::Null);
                        match mount {
                            None => {
                                item.insert("mountPoint".into(), json!(att.mount));
                                warnings.push(format!(
                                    "attachment {}: mount point {} is not known, left out",
                                    att.prefab, att.mount
                                ));
                            }
                            Some(node)
                                if !node.is_empty()
                                    && !nodes.is_empty()
                                    && !nodes.contains(node) =>
                            {
                                warnings.push(format!(
                                    "attachment {}: the model has no node {node}",
                                    att.prefab
                                ));
                            }
                            Some(_) => {}
                        }
                        let mut prop = AttachedProp {
                            n,
                            container: container.clone(),
                            ctrl: None,
                            paths: HashMap::new(),
                            mounts: HashMap::new(),
                            meshes: BTreeSet::new(),
                            own: PropClips {
                                n,
                                ..PropClips::default()
                            },
                        };
                        let stored = mount.and(ctx.containers.get(&container).cloned());
                        match stored.and_then(|(cab, root_go)| Some((src.get(&cab)?, cab, root_go)))
                        {
                            None if mount.is_none() => {}
                            None => warnings.push(format!("attachment {} not stored", att.prefab)),
                            Some((file, cab, root_go)) => {
                                let extras = json!({
                                    "source": {"container": container, "cab": cab, "pathId": root_go.to_string()},
                                    "entity": {"id": att.prefab, "kind": "attachment", "owner": id},
                                });
                                let root = ObjRef {
                                    file,
                                    path_id: root_go,
                                };
                                match prop_glb(src, ctx, root, extras) {
                                    Ok(Some(made)) => {
                                        let glb_name = format!("{n}.glb");
                                        item.insert("file".into(), json!(glb_name));
                                        item.insert("meshes".into(), json!(made.meshes));
                                        prop.own.glb.clone_from(&glb_name);
                                        prop.meshes = glb_mesh_names(&made.glb);
                                        props.glbs.push((glb_name, made.glb));
                                        relay_export(
                                            warnings,
                                            &format!("attachment {}", att.prefab),
                                            &made.warnings,
                                        );
                                    }
                                    Ok(None) => {}
                                    Err(e) => {
                                        warnings.push(format!("attachment {}: {e}", att.prefab))
                                    }
                                }
                                let file = src.get(&cab).unwrap_or(file);
                                prop.paths = node_paths(src, file, root_go);
                                prop.mounts = mount_points(src, file);
                                prop.ctrl = prop_controller(src, file, clips);
                            }
                        }
                        items.push(Value::Object(item));
                        by_prefab.insert(key.clone(), prop);
                    }
                    let Some(prop) = by_prefab.get_mut(&key) else {
                        continue;
                    };
                    if prop.own.glb.is_empty() {
                        continue;
                    }
                    item_of.insert(att.index, prop.n);
                    let sent = att.state.as_ref().map(|(s, at)| (s.as_str(), *at));
                    // A perform names a state of the object's animator, or a trigger it pulls.
                    let pulled = sent.zip(prop.ctrl.as_ref()).and_then(|((name, _), ctrl)| {
                        let is_state = ctrl
                            .state_clips
                            .iter()
                            .any(|(k, _)| k.eq_ignore_ascii_case(name));
                        (!is_state).then(|| triggered(&ctrl.menu, name)).flatten()
                    });
                    let sent = sent.map(|(name, at)| (pulled.as_deref().unwrap_or(name), at));
                    for (file, already) in object_clips(&all, side, sent.map(|s| s.0), &att.shown) {
                        let file = file.to_string();
                        let (state, at) =
                            object_state(prop.ctrl.as_ref().map(|c| &c.menu), sent, already);
                        let state = state.as_deref();
                        let own_clip = state.zip(prop.ctrl.as_ref()).and_then(|(state, ctrl)| {
                            ctrl.state_clips
                                .iter()
                                .find(|(k, _)| k.eq_ignore_ascii_case(state))
                                .map(|(_, clip)| *clip)
                        });
                        if state.is_some() && own_clip.is_none() {
                            warn_once(
                                warnings,
                                format!(
                                    "attachment {}: no state {} in its controller",
                                    att.prefab,
                                    state.unwrap_or_default()
                                ),
                            );
                        }
                        let mut visible = Map::new();
                        let mut moves = None;
                        let mut source = None;
                        if let (Some(clip), Some(ctrl)) = (own_clip, prop.ctrl.as_ref()) {
                            match ctrl
                                .clip_values
                                .get(&clip)
                                .map(super::anim::decode_clip_any)
                            {
                                Some(Ok(_)) => {
                                    moves = ctrl.clip_values[&clip]
                                        .get("m_Name")
                                        .and_then(Value::as_str)
                                        .map(str::to_string);
                                }
                                Some(Err(e)) => warn_once(
                                    warnings,
                                    format!(
                                        "attachment {}: clip of state {} not readable: {e}",
                                        att.prefab,
                                        state.unwrap_or_default()
                                    ),
                                ),
                                None => {}
                            }
                            if let Ok(curves) = clip_curves(ctrl, clip) {
                                for (hash, curve) in active_curves(&curves) {
                                    let node = prop
                                        .paths
                                        .get(&hash)
                                        .cloned()
                                        .unwrap_or_else(|| format!("#{hash}"));
                                    let track: Vec<[f64; 2]> = steps(curve, 0.5, false)
                                        .into_iter()
                                        .map(|[t, v]| [if t > 0.0 { t + at } else { t }, v])
                                        .collect();
                                    visible.insert(node, json!(track));
                                }
                            }
                            if moves.is_some() {
                                source = Some((
                                    prop.container.clone(),
                                    src.files.files[clip.file].cab.clone(),
                                    clip.path_id,
                                ));
                            }
                        }
                        // One object is the same prop of the model's in every perform of
                        // a clip; within a perform no two objects are.
                        let key = (prop.n, file.clone());
                        let own = stand_ins.get(&key).copied().or_else(|| {
                            let taken = taken.entry(file.clone()).or_default();
                            taken.extend(
                                stand_ins
                                    .iter()
                                    .filter(|((n, at), _)| *n != prop.n && *at == file)
                                    .map(|(_, own)| *own),
                            );
                            own_props.stand_in(&file, &prop.meshes, moves.as_deref(), taken)
                        });
                        if let Some(own) = own {
                            taken.entry(file.clone()).or_default().insert(own);
                            stand_ins.insert(key, own);
                            // An earlier perform of the clip may have brought it out: it
                            // is that prop there too, with what rides on it.
                            if becomes_own_prop(
                                &mut per_clip,
                                &mut prop.own.by_menu_clip,
                                [&mut fx_clips, &mut tint_clips],
                                &file,
                                prop.n,
                                own,
                            ) {
                                warn_once(
                                    warnings,
                                    format!(
                                        "attachment {}: two performs of {file} bring it out, one as the model's own prop {own}: it is that prop in both",
                                        att.prefab
                                    ),
                                );
                            }
                            clips_of.entry(att.index).or_default().insert(file);
                            continue;
                        }
                        let alike = own_props.uneven.get(&file).is_some_and(|part| {
                            part.iter()
                                .any(|n| own_props.meshes.get(n) == Some(&prop.meshes))
                        });
                        if alike && !prop.meshes.is_empty() {
                            warn_once(
                                warnings,
                                format!(
                                    "attachment {}: the model's own prop of its meshes is in some of the menu states that play {file} and not in others, both are shown where it is",
                                    att.prefab
                                ),
                            );
                        }
                        if let Some(source) = source
                            && !prop.own.sources.contains(&source)
                        {
                            prop.own.sources.push(source);
                        }
                        let free = left_behind(att.mount, att.free);
                        let entry = carried(&att.shown, &visible, at, free, already);
                        per_clip
                            .entry(file.clone())
                            .or_default()
                            .insert(prop.n.to_string(), Value::Object(entry));
                        clips_of.entry(att.index).or_default().insert(file.clone());
                        if let Some(name) = &moves {
                            prop.own.by_menu_clip.insert(file.clone(), name.clone());
                        }
                    }
                }
                for effect in &perform.effects {
                    let on = match effect.on {
                        None => None,
                        Some(object) => match item_of.get(&object) {
                            Some(n) => Some(*n),
                            // What it rides on was not exported, so there is nowhere to put it.
                            None => continue,
                        },
                    };
                    let lower = effect.prefab.to_ascii_lowercase();
                    if effect.render {
                        // Only what tints a prop is carried: the rest (dissolves, outlines, and
                        // anything on the character's own materials) is not played.
                        let (Some(n), Some(tints)) = (on, ctx.tables.tints.get(&lower)) else {
                            render_unplayed.insert(lower);
                            continue;
                        };
                        for (_, clip_file, already) in &files {
                            if !rides_in(&clips_of, clip_file, effect.on) {
                                continue;
                            }
                            let Some(plays) = effect_plays(&effect.plays, *already) else {
                                continue;
                            };
                            let list = tint_clips.entry(clip_file.clone()).or_default();
                            let n = rides_on(&stand_ins, n, clip_file);
                            for tint in tints {
                                let entry = json!({
                                    "on": n,
                                    "plays": plays,
                                    "property": tint.property,
                                    "alpha": tint.alpha,
                                    "fixed": tint.fixed,
                                });
                                if !list.contains(&entry) {
                                    list.push(entry);
                                }
                            }
                        }
                        continue;
                    }
                    // By the file's name: two spellings that come to one name are one file.
                    let file = fx_files.entry(fx_file_name(&lower)).or_insert_with(|| {
                        let (cab, root_go) = ctx
                            .containers
                            .get(&format!("{EFFECTS_DIR}{lower}.prefab"))
                            .cloned()?;
                        let file = src.get(&cab)?;
                        let root = ObjRef {
                            file,
                            path_id: root_go,
                        };
                        let exported =
                            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                super::effects::export(
                                    src,
                                    ctx.opts,
                                    root,
                                    &effect.prefab,
                                    warnings,
                                )
                            }))
                            .unwrap_or_else(|_| Err("exporter panicked".into()));
                        match exported {
                            Ok(Some((glb, _))) => {
                                let name = fx_file_name(&lower);
                                props.glbs.push((name.clone(), glb));
                                Some(name)
                            }
                            Ok(None) => None,
                            Err(e) => {
                                warnings.push(format!("effect {}: {e}", effect.prefab));
                                None
                            }
                        }
                    });
                    let Some(file) = file.clone() else {
                        fx_missing.insert(lower.clone());
                        continue;
                    };
                    // On an object the number names one of its own nodes: by the mount points the
                    // object declares, else by the node an effect made for one is named after.
                    let own_nodes = on.and_then(|n| by_prefab.values().find(|p| p.n == n));
                    let named = match own_nodes {
                        Some(prop) => {
                            performs::named_mount(&lower, prop.paths.values().map(String::as_str))
                        }
                        None => performs::named_mount(&lower, nodes.iter().map(String::as_str)),
                    };
                    let declared = own_nodes.and_then(|p| p.mounts.get(&effect.mount).cloned());
                    let mount = if on.is_some() {
                        declared
                            .or(named)
                            .or_else(|| (effect.mount == 0).then(String::new))
                    } else if effect.mount == 0 {
                        Some(String::new())
                    } else {
                        character_mount(ctx.tables, id, effect.mount, nodes)
                            .map(str::to_string)
                            .or(named)
                    };
                    let mut entry = Map::new();
                    entry.insert("effect".into(), json!(file));
                    entry.insert("on".into(), json!(on));
                    if mount.is_none() {
                        entry.insert("mountPoint".into(), json!(effect.mount));
                    }
                    entry.insert("mount".into(), json!(mount.unwrap_or_default()));
                    entry.insert("turns".into(), json!(effect.turns));
                    if let Some((pos, rot)) = effect.offset {
                        entry.insert("offset".into(), json!({"pos": pos, "rot": rot}));
                    }
                    for (_, clip_file, already) in &files {
                        if !rides_in(&clips_of, clip_file, effect.on) {
                            continue;
                        }
                        let Some(plays) = effect_plays(&effect.plays, *already) else {
                            continue;
                        };
                        let mut entry = entry.clone();
                        if let Some(object) = on {
                            let own = rides_on(&stand_ins, object, clip_file);
                            entry.insert("on".into(), json!(own));
                            let hangs = entry.get("mount").and_then(Value::as_str);
                            if let Some(node) = hangs.filter(|node| !node.is_empty())
                                && own != object
                                && own_props
                                    .nodes
                                    .get(&own)
                                    .is_some_and(|n| !n.is_empty() && !n.contains(node))
                            {
                                warn_once(
                                    warnings,
                                    format!(
                                        "effect {}: the model's prop {own} has no node {node}",
                                        effect.prefab
                                    ),
                                );
                            }
                        }
                        entry.insert("plays".into(), plays);
                        let entry = Value::Object(entry);
                        // Two performs of one clip (a dash and its left-hand twin) list the same effect.
                        let list: &mut Vec<Value> = fx_clips.entry(clip_file.clone()).or_default();
                        if !list.contains(&entry) {
                            list.push(entry);
                        }
                    }
                }
            }
        }
    }
    if !fx_missing.is_empty() {
        let mut names: Vec<&str> = fx_missing.iter().map(String::as_str).collect();
        names.sort_unstable();
        warnings.push(format!(
            "{} effect(s) of its performs are not stored or hold nothing to draw: {}",
            fx_missing.len(),
            names.join(", ")
        ));
    }
    if !render_unplayed.is_empty() {
        warnings.push(format!(
            "{} render effect(s) of its performs are not played: {}",
            render_unplayed.len(),
            render_unplayed
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if !fx_clips.is_empty()
        && let Some(index) = props.index.as_object_mut()
    {
        index.insert("fx".into(), json!(fx_clips));
    }
    if !tint_clips.is_empty()
        && let Some(index) = props.index.as_object_mut()
    {
        index.insert("tints".into(), json!(tint_clips));
    }
    if let Some(list) = props.index.get_mut("items").and_then(Value::as_array_mut) {
        list.extend(items);
    }
    for (state, per_item) in by_menu_state(&per_clip, menu_states) {
        if let Some(table) = props.index.get_mut("states").and_then(Value::as_object_mut)
            && let Some(at) = table
                .entry(state.clone())
                .or_insert_with(|| json!({}))
                .as_object_mut()
        {
            at.extend(per_item);
        }
        for prop in by_prefab.values_mut() {
            let name = menu_states
                .get(&state)
                .and_then(|file| prop.own.by_menu_clip.get(file).cloned());
            if let Some(name) = name {
                prop.own.by_state.insert(state.clone(), name);
            }
        }
    }
    if let Some(table) = props.index.get_mut("clips").and_then(Value::as_object_mut) {
        for (file, per_item) in per_clip {
            let at = table.entry(file).or_insert_with(|| json!({}));
            if let Some(at) = at.as_object_mut() {
                at.extend(per_item);
            }
        }
    }
    props.clips.extend(
        by_prefab
            .into_values()
            .map(|p| p.own)
            .filter(|own| !own.glb.is_empty() && !own.sources.is_empty()),
    );
}

/// The character's menu clips, as the props are matched against them.
struct MenuClips<'a> {
    /// Clip file → its clip and the state that speaks for it.
    speakers: &'a BTreeMap<String, (ObjRef, String)>,
    /// State → clip file.
    states: &'a BTreeMap<String, String>,
}

/// Deco props: `{"format": 1, "id", "items": [{"n", "prefab", "file", "mount", "kind": "deco"}],
/// "clips": {clipFile: {"<n>": {"visible": {"<node path>": [[t, 0|1]]}, "clip", "loop"}}},
/// "states": {state: {"<n>": …}}}` (`clip` and `loop` are added by [`attach_prop_clips`] once
/// the prop's clips are written). `states` is what a prop does in each state of the
/// character's controller; `clips` is the same by character clip, for a clip played outside
/// the menu, taken from the state that speaks for the clip.
fn deco(
    src: &mut CabSource,
    ctx: &Context<'_>,
    id: &str,
    items: &[(String, String)],
    menu: &MenuClips<'_>,
    clips: &ClipIndex,
    warnings: &mut Vec<String>,
) -> (Value, Vec<PropGlb>, Vec<PropClips>) {
    let mut per_state: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    let mut out_items = Vec::new();
    let mut glbs = Vec::new();
    let mut prop_clips = Vec::new();
    let mut per_clip: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for (i, (prefab, mount)) in items.iter().enumerate() {
        let n = i + 1;
        let container = format!("{DECO_DIR}{}.prefab", prefab.to_ascii_lowercase());
        let mut glb_name = None;
        let mut item = Map::new();
        item.insert("n".into(), json!(n));
        item.insert("prefab".into(), json!(prefab));
        item.insert("mount".into(), json!(mount));
        item.insert("kind".into(), json!("deco"));
        let Some((cab, root_go)) = ctx.containers.get(&container).cloned() else {
            warnings.push(format!("deco {prefab} not stored"));
            item.insert("file".into(), Value::Null);
            out_items.push(Value::Object(item));
            continue;
        };
        let Some(file) = src.get(&cab) else {
            item.insert("file".into(), Value::Null);
            out_items.push(Value::Object(item));
            continue;
        };
        let root = ObjRef {
            file,
            path_id: root_go,
        };
        // The prop as its own GLB.
        let extras = json!({
            "source": {"container": container, "cab": cab, "pathId": root_go.to_string()},
            "entity": {"id": prefab, "kind": "deco", "owner": id, "mount": mount},
        });
        let exported = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Exporter::new(src, ctx.opts.clone()).export(root, extras)
        }))
        .unwrap_or_else(|_| Err("exporter panicked".into()));
        match exported {
            Ok(r) if r.stats.meshes > 0 => {
                let name = format!("{n}.glb");
                item.insert("file".into(), json!(name));
                item.insert("meshes".into(), json!(r.stats.meshes));
                glb_name = Some(name.clone());
                glbs.push((name, r.glb));
                relay_export(warnings, &format!("deco {prefab}"), &r.warnings);
            }
            Ok(_) => {
                item.insert("file".into(), Value::Null);
            }
            Err(e) => {
                warnings.push(format!("deco {prefab}: {e}"));
                item.insert("file".into(), Value::Null);
            }
        }
        // Its controller: the Animator on the prop root.
        let file = src.get(&cab).unwrap_or(file);
        let paths = node_paths(src, file, root_go);
        let animator = {
            let sf = &src.files.files[file].sf;
            sf.objects
                .iter()
                .filter(|o| o.class_id == CLASS_ANIMATOR)
                .find_map(|o| sf.read_object(o).ok())
        };
        let mut ex = Exporter::new(src, ExportOptions::default());
        let deco_ctrl = animator
            .as_ref()
            .and_then(|a| ex.resolve(file, a.get("m_Controller")))
            .and_then(|r| load_controller(&mut ex, r, clips));
        let Some(deco_ctrl) = deco_ctrl else {
            out_items.push(Value::Object(item));
            continue;
        };
        let mut own = PropClips {
            n,
            glb: glb_name.unwrap_or_default(),
            ..PropClips::default()
        };
        // What the prop's Animator does in each state of the character's.
        let mut unreadable: HashSet<ObjRef> = HashSet::new();
        for state in menu.states.keys() {
            let Some(deco_clip) = deco_ctrl.state_clips.get(state) else {
                continue;
            };
            // Only clips that move the prop: the plain ones switch it on or off.
            let moves = deco_ctrl
                .clip_values
                .get(deco_clip)
                .filter(|value| super::anim::decode_clip(value).is_ok())
                .and_then(|value| value.get("m_Name").and_then(Value::as_str));
            if let Some(name) = moves {
                own.by_state.insert(state.clone(), name.to_string());
                let source = (
                    container.clone(),
                    src.files.files[deco_clip.file].cab.clone(),
                    deco_clip.path_id,
                );
                if !own.sources.contains(&source) {
                    own.sources.push(source);
                }
            }
            let mut visible = Map::new();
            match clip_curves(&deco_ctrl, *deco_clip) {
                Ok(curves) => {
                    for (hash, curve) in active_curves(&curves) {
                        let node = paths
                            .get(&hash)
                            .cloned()
                            .unwrap_or_else(|| format!("#{hash}"));
                        visible.insert(node, json!(steps(curve, 0.5, false)));
                    }
                }
                Err(e) => {
                    if unreadable.insert(*deco_clip) {
                        warnings.push(format!("deco {prefab} {state}: {e}"));
                    }
                }
            }
            if visible.is_empty() && moves.is_none() {
                continue;
            }
            per_state
                .entry(state.clone())
                .or_default()
                .insert(n.to_string(), json!({"visible": visible}));
        }
        for (clip_file, (_, state)) in menu.speakers {
            let Some(entry) = per_state.get(state).and_then(|s| s.get(&n.to_string())) else {
                continue;
            };
            per_clip
                .entry(clip_file.clone())
                .or_default()
                .insert(n.to_string(), entry.clone());
            if let Some(name) = own.by_state.get(state) {
                own.by_menu_clip.insert(clip_file.clone(), name.clone());
            }
        }
        if !own.glb.is_empty() && !own.sources.is_empty() {
            prop_clips.push(own);
        }
        out_items.push(Value::Object(item));
    }
    let index = json!({
        "format": 1,
        "id": id,
        "items": out_items,
        "clips": per_clip,
        "states": per_state,
    });
    (index, glbs, prop_clips)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_props_textures_without_pixels_are_one_line_under_its_name() {
        let said = [
            "texture T_a_D: no pixels (not in texture tree, no bundle data)".to_string(),
            "1 unresolved references (e.g. CAB-1)".to_string(),
            "texture T_a_N: no pixels (not in texture tree, no bundle data)".to_string(),
        ];
        let mut warnings = Vec::new();
        relay_export(&mut warnings, "deco box", &said);
        // The same prop of a second state says nothing new.
        relay_export(&mut warnings, "deco box", &said);
        assert_eq!(
            warnings,
            [
                "deco box: 1 unresolved references (e.g. CAB-1)",
                "deco box: 2 texture(s) have no pixels (not in texture tree, no bundle data) \
                 and are left out: T_a_D, T_a_N",
            ]
        );
        relay_export(&mut warnings, "deco bare", &[]);
        assert_eq!(warnings.len(), 2);
    }

    #[test]
    fn an_attachments_entry_counts_from_the_start_of_the_clip_it_is_for() {
        let shown = [[0.0, 1.0], [4.633, 0.0]];
        let visible: Map<String, Value> = json!({"Saddle": [[0.0, 1.0], [3.5, 0.0]]})
            .as_object()
            .unwrap()
            .clone();
        // The perform's own clip: as given, nothing said that is not so.
        assert_eq!(
            Value::Object(carried(&shown, &visible, 0.0, None, 0.0)),
            json!({"shown": shown, "visible": visible})
        );
        assert_eq!(
            Value::Object(carried(&shown, &visible, 1.5, Some(3.333), 0.0)),
            json!({"shown": shown, "visible": visible, "at": 1.5, "free": 3.333})
        );
        // The clip after it, 3.1 s on.
        assert_eq!(
            Value::Object(carried(&shown, &visible, 3.1, Some(3.333), 3.1)),
            json!({"shown": [[0.0, 1.0], [1.533, 0.0]],
                   "visible": {"Saddle": [[0.0, 1.0], [0.4, 0.0]]}, "free": 0.233})
        );
        // Its own clip began before this one; it let go before it too.
        assert_eq!(
            Value::Object(carried(&shown, &Map::new(), 0.0, Some(1.0), 3.1)),
            json!({"shown": [[0.0, 1.0], [1.533, 0.0]], "visible": {}, "at": -3.1, "free": 0.0})
        );
    }

    #[test]
    fn an_animator_left_alone_moves_on_at_each_exit_time() {
        let menu = json!({"states": {
            "SpDash_L": {"exit": {"at": 3.1, "to": "SpDash_L_end"}},
            "SpDash_L_end": {"exit": null},
            "A": {"exit": {"at": 1.0, "to": "B"}},
            "B": {"exit": {"at": 1.0, "to": "A"}},
            "Still": {"exit": {"at": 0.0, "to": "Still"}},
            "In": {"exit": {"at": 0.0, "to": "SpDash_L_end"}},
        }});
        let at = |state: &str, at: f64, by: f64| state_at(&menu, state, at, by);
        assert_eq!(at("spdash_l", 0.0, 3.1), ("SpDash_L_end".to_string(), 3.1));
        assert_eq!(at("SpDash_L", 0.0, 3.0), ("SpDash_L".to_string(), 0.0));
        // Sent late, it leaves late.
        assert_eq!(at("SpDash_L", 0.5, 3.1), ("SpDash_L".to_string(), 0.5));
        assert_eq!(at("SpDash_L", 0.5, 9.0), ("SpDash_L_end".to_string(), 3.6));
        assert_eq!(at("A", 0.0, 2.5), ("A".to_string(), 2.0));
        // An exit a frame late is still the hand-over: the two clips are measured apart.
        assert_eq!(
            at("SpDash_L", 0.0, 3.0667),
            ("SpDash_L_end".to_string(), 3.1)
        );
        // States that go round without end leave it where it was sent.
        assert_eq!(at("A", 0.0, 1e9), ("A".to_string(), 0.0));
        assert_eq!(at("Still", 0.0, 5.0), ("Still".to_string(), 0.0));
        // A state that exits at once is left at once.
        assert_eq!(at("In", 0.5, 3.1), ("SpDash_L_end".to_string(), 0.5));
        assert_eq!(at("Unknown", 1.0, 5.0), ("Unknown".to_string(), 1.0));
    }

    #[test]
    fn an_object_is_in_the_clips_of_its_side_that_it_is_out_in() {
        let file = |suffix: &str, file: &str, already: f64| {
            (suffix.to_string(), file.to_string(), already)
        };
        let shown = [[0.0, 1.0], [4.633, 0.0]];
        let one = [
            file("sprint_dash_sp_l", "l.glb", 0.0),
            file("sprint_dash_sp_l", "l_end.glb", 3.1),
        ];
        assert_eq!(
            object_clips(&one, None, Some("SpDash_L"), &shown),
            [("l.glb", 0.0), ("l_end.glb", 3.1)]
        );
        // A perform of one side keeps its object whatever its state is named for.
        assert_eq!(
            object_clips(&one, None, Some("DashR"), &shown),
            [("l.glb", 0.0), ("l_end.glb", 3.1)]
        );
        let both = [
            file("sprint_dash_sp_l", "l.glb", 0.0),
            file("sprint_dash_sp_l", "l_end.glb", 3.1),
            file("sprint_dash_sp_r", "r.glb", 0.0),
        ];
        assert_eq!(
            object_clips(&both, None, Some("DashR"), &shown),
            [("r.glb", 0.0)]
        );
        assert_eq!(object_clips(&both, None, None, &shown).len(), 3);
        // Read for one side, it is in that side's clips alone, and still not the other's.
        assert_eq!(
            object_clips(&both, Some("sprint_dash_sp_l"), None, &shown),
            [("l.glb", 0.0), ("l_end.glb", 3.1)]
        );
        assert!(object_clips(&both, Some("sprint_dash_sp_l"), Some("DashR"), &shown).is_empty());
        // Hidden before the clip that follows, it is not in it.
        assert_eq!(
            object_clips(&one, None, None, &[[0.0, 1.0], [2.0, 0.0]]),
            [("l.glb", 0.0)]
        );
    }

    #[test]
    fn an_event_falls_when_the_clip_that_fires_it_has_it() {
        let clips = ClipIndex::from_entries(&[
            json!({"clip": "A_actor_x_sprint_dash_sp_l", "file": "l.glb", "duration": 3.1,
                   "events": [[0.5, "Mount"], [2.0, "Twice"]]}),
            json!({"clip": "A_actor_x_sprint_dash_sp_l_end", "file": "l_end.glb", "duration": 1.7,
                   "events": [[0.01, "DashEnd"], [0.22, "HorseDetach"], [0.3, "Twice"]]}),
        ]);
        let file =
            |file: &str, already: f64| ("sprint_dash_sp_l".to_string(), file.to_string(), already);
        let both = events_over(&clips, "x", &[file("l.glb", 0.0), file("l_end.glb", 3.1)]);
        assert_eq!(both.get("Mount"), Some(&0.5));
        assert_eq!(both.get("DashEnd"), Some(&3.11));
        assert_eq!(both.get("HorseDetach"), Some(&3.32));
        // Fired twice, it falls the first time.
        assert_eq!(both.get("Twice"), Some(&2.0));
        // A clip the perform does not go on into fires nothing for it.
        let one = events_over(&clips, "x", &[file("l.glb", 0.0)]);
        assert_eq!(one.get("DashEnd"), None);
        assert_eq!(one.len(), 2);
    }

    #[test]
    fn a_perform_outlasts_its_clip_by_what_an_event_starts_too() {
        let clips = ClipIndex::from_entries(&[
            json!({"clip": "A_actor_x_sprint_dash_sp_l", "file": "l.glb", "duration": 3.1,
                   "events": [[2.0, "Go"]]}),
            json!({"clip": "A_actor_x_sprint_dash_sp_l_end", "file": "l_end.glb", "duration": 1.7}),
        ]);
        let config =
            |play: Value| json!({"effects": [{"effectPath": "P_a"}], "endActions": [play]});
        let suffixes = ["sprint_dash_sp_l".to_string()];
        let by_event = performs::parse(
            "X_SpdashL",
            &config(json!({"$type": "EffectPlayActData", "actorIndex": 0,
                "attachedActorType": 1, "delay": 0.0, "duration": 3.0, "show": true,
                "useEvent": true, "eventId": "Go"})),
        )
        .unwrap();
        assert_eq!(by_event.last_time(), 0.0);
        let last = perform_last(&clips, "x", &suffixes, &by_event);
        assert_eq!(last, 5.0);
        let files = perform_clips(&clips, "x", suffixes.to_vec(), last, &by_event.awaits);
        assert_eq!(files.len(), 2);
        // One that waits for nothing is as it reads.
        let by_delay = performs::parse(
            "X_SpdashL",
            &config(json!({"$type": "EffectPlayActData", "actorIndex": 0,
                "attachedActorType": 1, "delay": 1.0, "duration": 1.5, "show": true})),
        )
        .unwrap();
        assert_eq!(perform_last(&clips, "x", &suffixes, &by_delay), 2.5);
        // The delay beside an event that is known does not count.
        let early = performs::parse(
            "X_SpdashL",
            &config(json!({"$type": "EffectPlayActData", "actorIndex": 0,
                "attachedActorType": 1, "delay": 3.5, "duration": 1.0, "show": true,
                "useEvent": true, "eventId": "Go"})),
        )
        .unwrap();
        assert_eq!(early.last_time(), 4.5);
        assert_eq!(perform_last(&clips, "x", &suffixes, &early), 3.0);
        // An event the clip itself fires is not what its end clip is entered for.
        let twice = ClipIndex::from_entries(&[
            json!({"clip": "A_actor_x_sprint_dash_sp_l", "file": "l.glb", "duration": 3.1,
                   "events": [[2.0, "Go"]]}),
            json!({"clip": "A_actor_x_sprint_dash_sp_l_end", "file": "l_end.glb", "duration": 1.7,
                   "events": [[0.2, "Go"], [0.3, "Stop"]]}),
        ]);
        let pairs = |awaits: &[&str]| {
            let awaits: Vec<String> = awaits.iter().map(ToString::to_string).collect();
            perform_clips(&twice, "x", suffixes.to_vec(), 0.0, &awaits).len()
        };
        assert_eq!(pairs(&["Go"]), 1);
        assert_eq!(pairs(&["Stop"]), 2);
    }

    #[test]
    fn the_clip_index_carries_its_events_to_the_perform_reader() {
        let entry = super::super::clips::ClipEntry {
            file: "l_end.glb".into(),
            name: "sprint dash sp l end".into(),
            clip: "A_actor_x_sprint_dash_sp_l_end".into(),
            source: "3c",
            duration: 1.7333,
            samples: 53,
            fps: 30.0,
            looping: false,
            humanoid: true,
            tracks: 1,
            matched: 1,
            size: 1,
            root_motion: false,
            root_node: None,
            root_start: None,
            root_end: None,
            events: vec![(0.01, "DashEnd".into()), (0.22, "HorseDetach".into())],
        };
        let written: Value = serde_json::from_slice(&serde_json::to_vec(&entry).unwrap()).unwrap();
        assert_eq!(
            written["events"],
            json!([[0.01, "DashEnd"], [0.22, "HorseDetach"]])
        );
        let clips = ClipIndex::from_entries(&[written]);
        let read = clips.get("A_actor_x_sprint_dash_sp_l_end").unwrap();
        let events: Vec<(f64, &str)> = read
            .events
            .iter()
            .map(|(at, e)| (round4(*at), e.as_str()))
            .collect();
        assert_eq!(events, [(0.01, "DashEnd"), (0.22, "HorseDetach")]);
    }

    #[test]
    fn an_objects_animator_has_gone_on_by_the_clip_that_follows() {
        let menu = json!({"states": {
            "SpDash_L": {"length": 3.1, "exit": {"at": 3.1, "to": "SpDash_L_end"}},
            "SpDash_L_end": {"length": 1.7},
        }});
        let sent = Some(("SpDash_L", 0.0));
        assert_eq!(
            object_state(Some(&menu), sent, 0.0),
            (Some("SpDash_L".to_string()), 0.0)
        );
        assert_eq!(
            object_state(Some(&menu), sent, 3.1),
            (Some("SpDash_L_end".to_string()), 3.1)
        );
        // Without an animator to ask, it is where it was sent.
        assert_eq!(
            object_state(None, sent, 3.1),
            (Some("SpDash_L".to_string()), 0.0)
        );
        assert_eq!(object_state(Some(&menu), None, 3.1), (None, 0.0));
    }

    #[test]
    fn a_trigger_leads_to_the_state_its_transition_goes_to() {
        let menu = json!({
            "default": "Idle",
            "any": [{"when": {"tReact": true}, "to": "React"},
                    {"when": {"page": 2}, "to": "Page"}],
            "states": {
                "Idle": {"on": [{"when": {"tSpidle01": true}, "to": "Spidle01"},
                                {"when": {"tBoth": true}, "to": "FromIdle"}]},
                "Other": {"on": [{"when": {"tBoth": true}, "to": "FromOther"},
                                 {"when": {"tOnly": true}, "to": "Only"},
                                 {"when": {"tOff": false}, "to": "Off"}]},
            },
        });
        assert_eq!(triggered(&menu, "tReact").as_deref(), Some("React"));
        // Named as the perform spells it, whatever the case.
        assert_eq!(triggered(&menu, "tspidle01").as_deref(), Some("Spidle01"));
        // The state the animator starts in comes before the others.
        assert_eq!(triggered(&menu, "tBoth").as_deref(), Some("FromIdle"));
        assert_eq!(triggered(&menu, "tOnly").as_deref(), Some("Only"));
        // A transition that waits for it to be off, or on a number, is not pulled by it.
        assert_eq!(triggered(&menu, "tOff"), None);
        assert_eq!(triggered(&menu, "page"), None);
        assert_eq!(triggered(&menu, "tNone"), None);
    }

    #[test]
    fn an_effect_is_in_the_clips_that_what_it_rides_on_is_in() {
        let mut clips_of: HashMap<usize, HashSet<String>> = HashMap::new();
        clips_of.entry(0).or_default().insert("l.glb".into());
        assert!(rides_in(&clips_of, "l.glb", Some(0)));
        assert!(!rides_in(&clips_of, "l_end.glb", Some(0)));
        // Another object of the perform, not in any clip.
        assert!(!rides_in(&clips_of, "l.glb", Some(1)));
        // The character is in every clip of its own.
        assert!(rides_in(&clips_of, "l_end.glb", None));
    }

    #[test]
    fn only_an_object_on_the_root_is_left_behind() {
        assert_eq!(left_behind(0, Some(3.333)), Some(3.333));
        assert_eq!(left_behind(62, Some(3.333)), None);
        assert_eq!(left_behind(0, None), None);
    }

    #[test]
    fn an_effect_plays_in_a_following_clip_from_before_its_start() {
        let plays = [(0.0, f64::INFINITY), (1.0, 2.0), (3.5833, 4.0)];
        assert_eq!(
            effect_plays(&plays, 0.0),
            Some(json!([[0.0, null], [1.0, 2.0], [3.5833, 4.0]]))
        );
        assert_eq!(
            effect_plays(&plays, 3.1),
            Some(json!([[-3.1, null], [-2.1, -1.1], [0.4833, 0.9]]))
        );
        assert_eq!(effect_plays(&[(1.0, 2.0)], 30.0), None);
        assert_eq!(effect_plays(&[], 0.0), None);
    }

    fn glb_of(meshes: &[&str]) -> Vec<u8> {
        let names: Vec<Value> = meshes.iter().map(|name| json!({"name": name})).collect();
        let doc = serde_json::to_vec(&json!({"meshes": names})).unwrap();
        let mut glb = b"glTF".to_vec();
        glb.extend(2u32.to_le_bytes());
        glb.extend(0u32.to_le_bytes());
        glb.extend(u32::try_from(doc.len()).unwrap().to_le_bytes());
        glb.extend(b"JSON");
        glb.extend(doc);
        glb
    }

    #[test]
    fn a_perform_runs_over_the_menus_copy_of_its_clip_too() {
        let perform = performs::parse(
            "X_Spidle",
            &json!({"effects": [{"effectPath": "P_a"}], "endActions": [
                {"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                 "delay": 1.0, "duration": 1.5, "show": true}]}),
        )
        .unwrap();
        let files = |clips: &[Value]| -> Vec<(String, Vec<String>)> {
            perform_runs(&ClipIndex::from_entries(clips), "x", "Spidle", &perform)
                .into_iter()
                .map(|(name, files)| (name, files.into_iter().map(|f| f.1).collect()))
                .collect()
        };
        let plain = json!({"clip": "A_actor_x_relax_sp_01", "file": "relax.glb", "duration": 9.0});
        let ui = json!({"clip": "A_actor_x_ui_relax_sp_01", "file": "ui.glb", "duration": 9.0});
        assert_eq!(
            files(&[plain.clone(), ui.clone()]),
            [
                ("x".to_string(), vec!["relax.glb".to_string()]),
                ("x_ui".to_string(), vec!["ui.glb".to_string()]),
            ]
        );
        assert_eq!(
            files(std::slice::from_ref(&plain)),
            [("x".to_string(), vec!["relax.glb".to_string()])]
        );
        // Each by its own length: a perform that outlasts the menu's shorter copy goes
        // on over the clip that ends that copy, and not over the plain one's.
        let short = json!({"clip": "A_actor_x_ui_relax_sp_01", "file": "ui.glb", "duration": 2.0});
        let ends =
            |name: &str| json!({"clip": name, "file": format!("{name}.glb"), "duration": 1.0});
        let runs = perform_runs(
            &ClipIndex::from_entries(&[
                plain.clone(),
                short,
                ends("A_actor_x_relax_sp_01_end"),
                ends("A_actor_x_ui_relax_sp_01_end"),
            ]),
            "x",
            "Spidle",
            &perform,
        );
        assert_eq!(runs[0].1.len(), 1);
        assert_eq!(
            runs[1].1,
            [
                ("relax_sp_01".to_string(), "ui.glb".to_string(), 0.0),
                (
                    "relax_sp_01".to_string(),
                    "A_actor_x_ui_relax_sp_01_end.glb".to_string(),
                    2.0
                ),
            ]
        );
        // The menu's copy alone is still a clip of the character.
        assert_eq!(
            files(&[ui]),
            [("x_ui".to_string(), vec!["ui.glb".to_string()])]
        );
        assert!(files(&[]).is_empty());
    }

    #[test]
    fn an_object_found_late_to_be_the_models_prop_is_that_prop_in_the_clip() {
        let entry = |on: usize, effect: &str| json!({"effect": effect, "on": on});
        let mut per_clip = BTreeMap::from([
            (
                "ui.glb".to_string(),
                Map::from_iter([
                    ("7".to_string(), json!({"shown": [[0.0, 2.0]]})),
                    ("8".to_string(), json!({"shown": [[0.0, 2.0]]})),
                ]),
            ),
            (
                "plain.glb".to_string(),
                Map::from_iter([("7".to_string(), json!({"shown": [[0.0, 2.0]]}))]),
            ),
        ]);
        let mut by_menu_clip = BTreeMap::from([
            ("ui.glb".to_string(), "a".to_string()),
            ("plain.glb".to_string(), "a".to_string()),
        ]);
        let mut fx = BTreeMap::from([
            ("ui.glb".to_string(), vec![entry(7, "x"), entry(8, "y")]),
            ("plain.glb".to_string(), vec![entry(7, "x")]),
        ]);
        let mut tints = BTreeMap::from([("ui.glb".to_string(), vec![entry(7, "t")])]);

        assert!(becomes_own_prop(
            &mut per_clip,
            &mut by_menu_clip,
            [&mut fx, &mut tints],
            "ui.glb",
            7,
            2
        ));
        // Gone from the clip, with its own clip there; the other object stays.
        assert_eq!(per_clip["ui.glb"].keys().collect::<Vec<_>>(), ["8"]);
        assert_eq!(by_menu_clip.keys().collect::<Vec<_>>(), ["plain.glb"]);
        // What rode on it rides on the prop; what rode on another object does not.
        assert_eq!(fx["ui.glb"], [entry(2, "x"), entry(8, "y")]);
        assert_eq!(tints["ui.glb"], [entry(2, "t")]);
        // The other clip is another matter.
        assert!(per_clip["plain.glb"].contains_key("7"));
        assert_eq!(fx["plain.glb"], [entry(7, "x")]);

        // Nothing brought out, nothing to do.
        assert!(!becomes_own_prop(
            &mut per_clip,
            &mut by_menu_clip,
            [&mut fx, &mut tints],
            "ui.glb",
            7,
            2
        ));
        assert!(!becomes_own_prop(
            &mut per_clip,
            &mut by_menu_clip,
            [&mut fx, &mut tints],
            "none.glb",
            8,
            2
        ));
        assert_eq!(fx["ui.glb"], [entry(2, "x"), entry(8, "y")]);
    }

    #[test]
    fn what_rides_on_an_object_rides_on_the_prop_that_is_it_in_a_clip() {
        let stand_ins = HashMap::from([((4, "ui.glb".to_string()), 2)]);
        assert_eq!(rides_on(&stand_ins, 4, "ui.glb"), 2);
        assert_eq!(rides_on(&stand_ins, 4, "relax.glb"), 4);
        assert_eq!(rides_on(&stand_ins, 5, "ui.glb"), 5);
    }

    #[test]
    fn a_menu_state_holds_what_a_perform_brings_out_in_its_clip() {
        let entry = |n: &str| Map::from_iter([(n.to_string(), json!({"shown": [[0.0, 1.0]]}))]);
        let per_clip = BTreeMap::from([
            ("ui.glb".to_string(), entry("4")),
            ("relax.glb".to_string(), entry("5")),
        ]);
        let states = BTreeMap::from([
            ("Relax.SP1".to_string(), "ui.glb".to_string()),
            ("Relax.SP1b".to_string(), "ui.glb".to_string()),
            ("Relax.Idle".to_string(), "idle.glb".to_string()),
        ]);
        let by_state = by_menu_state(&per_clip, &states);
        assert_eq!(
            by_state.keys().collect::<Vec<_>>(),
            ["Relax.SP1", "Relax.SP1b"]
        );
        assert_eq!(by_state["Relax.SP1"], entry("4"));
        assert_eq!(by_state["Relax.SP1b"], entry("4"));
    }

    #[test]
    fn a_glbs_mesh_names_are_read_and_a_broken_one_has_none() {
        let names = glb_mesh_names(&glb_of(&["M_b", "M_a", "M_a"]));
        assert_eq!(names.into_iter().collect::<Vec<_>>(), ["M_a", "M_b"]);
        assert!(glb_mesh_names(b"glTF").is_empty());
        assert!(glb_mesh_names(&glb_of(&[])).is_empty());
        let both =
            serde_json::to_vec(&json!({"meshes": [{"name": "M"}], "nodes": [{"name": "N"}, {}]}))
                .unwrap();
        let mut glb = vec![0; 12];
        glb.extend(u32::try_from(both.len()).unwrap().to_le_bytes());
        glb.extend(b"JSON");
        glb.extend(both);
        let list = |name: &str| glb_names(&glb, name).into_iter().collect::<Vec<_>>();
        assert_eq!(list("nodes"), ["N"]);
        assert_eq!(list("meshes"), ["M"]);
    }

    #[test]
    fn the_menu_models_own_prop_stands_in_for_a_performs_where_it_plays() {
        let own_clip = |n: usize, file: &str, name: &str| PropClips {
            n,
            by_menu_clip: BTreeMap::from([(file.to_string(), name.to_string())]),
            ..PropClips::default()
        };
        let ui = "a_actor_x_ui_relax_sp_01.glb";
        let props = Props {
            index: json!({"clips": {
                ui: {"1": {"visible": {}}, "2": {"visible": {}}, "3": {"visible": {}}},
                "a_actor_x_ui_relax_sp_02.glb": {"4": {"visible": {}}},
            }}),
            glbs: vec![
                ("1.glb".into(), glb_of(&["M_jelly"])),
                ("2.glb".into(), glb_of(&["M_jelly"])),
                ("3.glb".into(), glb_of(&["M_can"])),
                ("4.glb".into(), glb_of(&["M_cat"])),
                ("fx-a.glb".into(), glb_of(&["M_cat"])),
            ],
            clips: vec![
                own_clip(2, ui, "A_widget_x_ui_relax_sp_01"),
                own_clip(3, ui, "A_can_other"),
            ],
        };
        let own = OwnProps::of(&props, &BTreeMap::new());
        let meshes = |names: &[&str]| names.iter().map(ToString::to_string).collect();
        let none = HashSet::new();
        let jelly: BTreeSet<String> = meshes(&["M_jelly"]);
        // Of two alike, the one whose own clip is the object's, `ui_` or not.
        assert_eq!(
            own.stand_in(ui, &jelly, Some("a_widget_x_relax_sp_01"), &none),
            Some(2)
        );
        // An object with a clip of its own is no prop that plays another: two widgets can
        // share their meshes, and the one listed first would take the other's place.
        assert_eq!(own.stand_in(ui, &jelly, Some("a_summon"), &none), None);
        // One without a clip is the lowest numbered, and not one another object has.
        assert_eq!(own.stand_in(ui, &jelly, None, &none), Some(1));
        assert_eq!(own.stand_in(ui, &jelly, None, &HashSet::from([1])), Some(2));
        assert_eq!(own.stand_in(ui, &jelly, None, &HashSet::from([1, 2])), None);
        assert_eq!(own.stand_in(ui, &meshes(&["M_can"]), None, &none), Some(3));
        // Not one that does nothing in the clip, one of other meshes, or one with none.
        assert_eq!(own.stand_in(ui, &meshes(&["M_cat"]), None, &none), None);
        assert_eq!(
            own.stand_in("a_actor_x_relax_sp_01.glb", &jelly, None, &none),
            None
        );
        assert_eq!(own.stand_in(ui, &BTreeSet::new(), None, &none), None);
        // One another object has is not taken though its clip is the object's.
        assert_eq!(
            own.stand_in(
                ui,
                &jelly,
                Some("a_widget_x_relax_sp_01"),
                &HashSet::from([2])
            ),
            None
        );
        // Its clip by its whole name, not by how the name begins.
        assert_eq!(
            own.stand_in(ui, &jelly, Some("a_widget_x_relax_sp_0"), &none),
            None
        );
        assert_eq!(
            own.stand_in(ui, &jelly, Some("A_widget_x_ui_relax_sp_01"), &none),
            Some(2)
        );
    }

    #[test]
    fn a_prop_stands_in_only_where_every_menu_state_of_the_clip_has_it() {
        let ui = "a_actor_x_ui_relax_sp_01.glb";
        let props = |states: Value| Props {
            index: json!({"clips": {ui: {"1": {"visible": {}}}}, "states": states}),
            glbs: vec![
                ("1.glb".into(), glb_of(&["M_jelly"])),
                ("2.glb".into(), glb_of(&["M_jelly"])),
            ],
            clips: Vec::new(),
        };
        let menu = BTreeMap::from([
            ("Relax.SP1".to_string(), ui.to_string()),
            ("Relax.Again".to_string(), ui.to_string()),
        ]);
        let jelly: BTreeSet<String> = ["M_jelly".to_string()].into();
        let stands = |states: Value| {
            let own = OwnProps::of(&props(states), &menu);
            (
                own.stand_in(ui, &jelly, None, &HashSet::new()),
                own.uneven.get(ui).cloned().unwrap_or_default(),
            )
        };
        let entry = json!({"visible": {}});
        assert_eq!(
            stands(json!({"Relax.SP1": {"1": entry}, "Relax.Again": {"1": entry}})),
            (Some(1), vec![])
        );
        // In the clip and one state but not the other: it stands for nothing.
        assert_eq!(stands(json!({"Relax.SP1": {"1": entry}})), (None, vec![1]));
        // In a state alone, where the clip on its own does not have it: the same.
        assert_eq!(
            stands(json!({"Relax.SP1": {"1": entry, "2": entry}, "Relax.Again": {"1": entry}})),
            (Some(1), vec![2])
        );
        // A clip no state plays is read by clip alone.
        let own = OwnProps::of(&props(json!({})), &BTreeMap::new());
        assert_eq!(own.stand_in(ui, &jelly, None, &HashSet::new()), Some(1));
    }

    #[test]
    fn a_perform_goes_on_over_the_clip_that_ends_its_own() {
        let clips = ClipIndex::from_entries(&[
            json!({"clip": "A_actor_x_sprint_dash_sp_l", "file": "l.glb", "duration": 3.1}),
            json!({"clip": "A_actor_x_sprint_dash_sp_l_end", "file": "l_end.glb", "duration": 1.7,
                   "events": [[0.01, "DashEnd"]]}),
            json!({"clip": "A_actor_x_relax_sp_01", "file": "relax.glb", "duration": 9.0}),
            json!({"clip": "A_actor_x_still", "file": "still.glb"}),
            json!({"clip": "A_actor_x_round", "file": "round.glb", "duration": 2.0, "loop": true}),
            json!({"clip": "A_actor_x_round_end", "file": "round_end.glb", "duration": 1.0}),
            json!({"clip": "A_actor_x_still_end", "file": "still_end.glb", "duration": 1.0}),
        ]);
        let over = |suffixes: &[&str], last: f64| {
            let suffixes = suffixes.iter().map(ToString::to_string).collect();
            perform_clips(&clips, "x", suffixes, last, &[])
        };
        let of = |suffixes: &[&str]| over(suffixes, 4.633);
        assert_eq!(
            of(&["sprint_dash_sp_l", "sprint_dash_sp_r", "relax_sp_01"]),
            [
                ("sprint_dash_sp_l".to_string(), "l.glb".to_string(), 0.0),
                ("sprint_dash_sp_l".to_string(), "l_end.glb".to_string(), 3.1),
                ("relax_sp_01".to_string(), "relax.glb".to_string(), 0.0),
            ]
        );
        // The menu's copy of a clip is found by the menu's name for the character, and
        // read by itself: its own length, and no clip that ends the plain one.
        let twice = ClipIndex::from_entries(&[
            json!({"clip": "A_actor_x_relax_sp_01", "file": "relax.glb", "duration": 9.0}),
            json!({"clip": "A_actor_x_relax_sp_01_end", "file": "end.glb", "duration": 1.0}),
            json!({"clip": "A_actor_x_ui_relax_sp_01", "file": "ui.glb", "duration": 9.0}),
        ]);
        let sp = |name: &str| perform_clips(&twice, name, vec!["relax_sp_01".into()], 12.0, &[]);
        assert_eq!(sp("x").len(), 2);
        assert_eq!(
            sp("x_ui"),
            [("relax_sp_01".to_string(), "ui.glb".to_string(), 0.0)]
        );
        // A hide written to three places at a clip's end of four is not past it.
        assert_eq!(over(&["sprint_dash_sp_l"], 3.1004).len(), 1);
        assert_eq!(over(&["sprint_dash_sp_l"], 3.2).len(), 2);
        // One that waits for an event the next clip fires goes on into it.
        let waits = |awaits: &[&str]| {
            let awaits: Vec<String> = awaits.iter().map(ToString::to_string).collect();
            perform_clips(
                &clips,
                "x",
                vec!["sprint_dash_sp_l".to_string()],
                0.0,
                &awaits,
            )
            .len()
        };
        assert_eq!(waits(&["DashEnd"]), 2);
        assert_eq!(waits(&["Other"]), 1);
        // A perform that sets no time past its clip is not known to outlast it.
        assert_eq!(over(&["sprint_dash_sp_l"], 3.1).len(), 1);
        assert_eq!(over(&["sprint_dash_sp_l"], 0.0).len(), 1);
        // A clip that loops has no end to count from.
        assert_eq!(over(&["round"], 99.0).len(), 1);
        // A clip of no known length cannot say when the one after it starts.
        assert_eq!(
            of(&["still"]),
            [("still".to_string(), "still.glb".to_string(), 0.0)]
        );
    }
    #[test]
    fn an_effect_file_is_named_without_folders() {
        assert_eq!(fx_file_name("P_Fx_A"), "fx-p_fx_a.glb");
        assert_eq!(fx_file_name("../Skill/P fx"), "fx-_skill_p_fx.glb");
        assert!(!fx_file_name("a/b\\c").contains(['/', '\\']));
    }

    #[test]
    fn mount_points_are_read_from_an_objects_own_table() {
        let ptr = |file: i64, id: i64| json!({"m_FileID": file, "m_PathID": id});
        let tables = [
            json!({"_keyData": [0, 160, 151, 7, 9],
                   "_valueData": [ptr(0, 1), ptr(0, 2), ptr(0, 3), ptr(1, 4), ptr(0, 99)]}),
            json!({"_keyData": [151, 200], "_valueData": [ptr(0, 2), ptr(0, 5)]}),
            json!({"_keyData": [3]}),
        ];
        let names: HashMap<i64, &str> =
            [(1, "root"), (2, "tip_jnt"), (3, "brush_jnt"), (5, "")].into();
        let got = mount_table(&tables, |id| names.get(&id).map(|n| (*n).to_string()));
        // Another file's transform, an unknown one and a nameless one are left out.
        let want: HashMap<i64, String> = [(0, "root"), (160, "tip_jnt"), (151, "brush_jnt")]
            .into_iter()
            .map(|(k, v)| (k, v.to_string()))
            .collect();
        assert_eq!(got, want);
    }

    #[test]
    fn a_characters_mount_points_come_from_its_data_file() {
        let data = json!({"references": {"RefIds": [
            {"data": {"extraMountPointBundles": []}},
            {"data": {"mountPointData": {
                "_keyData": [51, 6, 152, 62],
                "_valueData": ["Bip001_Head", "", "slot_L_vfx", "wep_L"]}}},
            {"data": {"nested": [{"mountPointData": {
                "_keyData": [152, 200, 7],
                "_valueData": ["other", "Bip001_L_Hand"]}}]}},
        ]}});
        let got = character_mounts(&data);
        // A nameless number is left out, the first table keeps 152, a key with no value is
        // dropped.
        let want: HashMap<i64, String> = [
            (51, "Bip001_Head"),
            (152, "slot_L_vfx"),
            (62, "wep_L"),
            (200, "Bip001_L_Hand"),
        ]
        .into_iter()
        .map(|(k, v)| (k, v.to_string()))
        .collect();
        assert_eq!(got, want);
        assert!(character_mounts(&json!({"mountPointData": 3})).is_empty());
    }

    #[test]
    fn a_mount_number_means_the_node_its_character_gives_it() {
        let table = |pairs: &[(i64, &str)]| -> HashMap<i64, String> {
            pairs.iter().map(|(k, v)| (*k, (*v).to_string())).collect()
        };
        let tables = Tables {
            mounts: [
                (
                    "chr_0037_minghe".to_string(),
                    table(&[(152, "slot_M_vfx"), (200, "Bip001_L_Hand")]),
                ),
                (
                    "chr_0040_sweetpie".to_string(),
                    table(&[(152, "wpn_L_slot_01")]),
                ),
                (
                    "chr_0030_zhuangfy".to_string(),
                    table(&[(152, "base"), (153, "base_only")]),
                ),
                ("chr_0030_zhuangfy_ult".to_string(), table(&[(152, "ult")])),
            ]
            .into(),
            ..Tables::default()
        };
        let any = HashSet::new();
        let at = |id: &str, n: i64| character_mount(&tables, id, n, &any);
        assert_eq!(at("chr_0037_minghe", 152), Some("slot_M_vfx"));
        assert_eq!(at("chr_0040_sweetpie", 152), Some("wpn_L_slot_01"));
        // A form reads its own table, and the character's for what its own does not name.
        assert_eq!(at("chr_0037_minghe02", 200), Some("Bip001_L_Hand"));
        assert_eq!(at("chr_0030_zhuangfy_ult", 152), Some("ult"));
        assert_eq!(at("chr_0030_zhuangfy_ult", 153), Some("base_only"));
        assert_eq!(at("chr_0030_zhuangfy", 152), Some("base"));
        // The weapon hands resolve with or without a table.
        assert_eq!(at("chr_0099_nobody", 62), Some("wep_L"));
        assert_eq!(at("chr_0037_minghe", 62), Some("wep_L"));
        assert_eq!(at("chr_0099_nobody", 200), None);
        // A number read off one character serves only a character with no table.
        assert_eq!(at("chr_0099_nobody", 152), Some("wpn_L_slot_01"));
        assert_eq!(at("chr_0037_minghe", 153), None);
        assert_eq!(at("chr_0037_minghe", 0), Some(""));
        // A name that is no node of the model is no answer: the table also lists anchors.
        let nodes: HashSet<String> = ["Bip001_L_Hand".to_string()].into();
        assert_eq!(
            character_mount(&tables, "chr_0037_minghe", 200, &nodes),
            Some("Bip001_L_Hand")
        );
        assert_eq!(
            character_mount(&tables, "chr_0037_minghe", 152, &nodes),
            None
        );
        // A form whose table names an anchor takes the character's node.
        let nodes: HashSet<String> = ["base".to_string()].into();
        assert_eq!(
            character_mount(&tables, "chr_0030_zhuangfy_ult", 152, &nodes),
            Some("base")
        );
        // A form with no table of its own still has one: the character's.
        assert_eq!(at("chr_0037_minghe02", 153), None);
    }

    fn pptr_list(n: usize) -> Vec<Option<String>> {
        (0..n)
            .map(|i| Some(format!("A_actor_x_clip_{i}")))
            .collect()
    }

    fn controller() -> Value {
        let tos = [
            "Base Layer.Overview.OverviewIdle",
            "Base Layer.Weapon.WeaponIdle",
            "Base Layer.Weapon.FromOverview",
            "Base Layer.Relax.RelaxIdle",
            "Base Layer.Relax.SP1",
            "ToIndex",
            "FromIndex",
            "EnableSwitch",
            "formation",
            "Base Layer.Formation.Slot2",
        ];
        let h = |s: &str| u64::from(crc32(s.as_bytes()));
        let state = |name: &str, clip: u64, transitions: Value| {
            json!({"data": {
                "m_FullPathID": h(name), "m_Loop": false,
                "m_BlendTreeConstantArray": [{"data": {"m_NodeArray": [{"data": {"m_ClipID": clip}}]}}],
                "m_TransitionConstantArray": transitions,
            }})
        };
        let cond = |name: &str, mode: i64, thr: f64| json!({"data": {"m_ConditionMode": mode, "m_EventID": h(name), "m_EventThreshold": thr}});
        json!({
            "m_TOSData": tos,
            "m_Controller": {
                "m_LayerArray": [{"data": {"m_StateMachineIndex": 0}}],
                "m_Values": {"data": {"m_ValueArray": [
                    {"m_ID": h("ToIndex"), "m_Type": 3},
                    {"m_ID": h("FromIndex"), "m_Type": 3},
                    {"m_ID": h("EnableSwitch"), "m_Type": 9},
                    {"m_ID": h("formation"), "m_Type": 3},
                ]}},
                "m_StateMachineArray": [{"data": {
                    "m_DefaultState": 30000,
                    "m_SelectorStateConstantArray": [{"data": {"m_TransitionConstantArray": [
                        {"data": {"m_ConditionConstantArray": [], "m_Destination": 0}}]}}],
                    "m_StateConstantArray": [
                        state("Base Layer.Overview.OverviewIdle", 0, json!([])),
                        state("Base Layer.Weapon.WeaponIdle", 1, json!([])),
                        state("Base Layer.Weapon.FromOverview", 2, json!([{"data": {
                            "m_DestinationState": 1, "m_ConditionConstantArray": [],
                            "m_HasExitTime": true, "m_ExitTime": 0.5,
                            "m_HasFixedDuration": false, "m_TransitionDuration": 0.25,
                            "m_TransitionOffset": 0.0}}])),
                        state("Base Layer.Relax.RelaxIdle", 3, json!([{"data": {
                            "m_DestinationState": 4,
                            "m_ConditionConstantArray": [cond("EnableSwitch", 1, 0.0),
                                cond("FromIndex", 6, 6.0), cond("ToIndex", 6, 20.0)],
                            "m_HasExitTime": true, "m_ExitTime": 0.9,
                            "m_HasFixedDuration": true, "m_TransitionDuration": 0.2,
                            "m_TransitionOffset": 0.0}}])),
                        state("Base Layer.Relax.SP1", 4, json!([])),
                        state("Base Layer.Formation.Slot2", 0, json!([])),
                    ],
                    "m_AnyStateTransitionConstantArray": [
                        {"data": {"m_DestinationState": 2,
                            "m_ConditionConstantArray": [cond("FromIndex", 6, 0.0),
                                cond("ToIndex", 6, 1.0), cond("EnableSwitch", 1, 0.0)],
                            "m_HasFixedDuration": false, "m_TransitionDuration": 0.1,
                            "m_TransitionOffset": 0.0}},
                        {"data": {"m_DestinationState": 0,
                            "m_ConditionConstantArray": [cond("FromIndex", 6, 0.0),
                                cond("ToIndex", 6, 0.0), cond("EnableSwitch", 1, 0.0)],
                            "m_HasFixedDuration": true, "m_TransitionDuration": 0.0,
                            "m_TransitionOffset": 0.0}},
                        {"data": {"m_DestinationState": 5,
                            "m_ConditionConstantArray": [cond("formation", 6, 1.0)],
                            "m_HasFixedDuration": true, "m_TransitionDuration": 0.0,
                            "m_TransitionOffset": 0.0}},
                    ],
                }}],
            },
            "m_StateMachineBehaviourVectorDescription": {
                "m_StateMachineBehaviourIndices": [0],
                "m_StateMachineBehaviourRanges": {
                    format!("{{\"m_LayerIndex\":0,\"m_StateID\":{}}}", h("Base Layer.Weapon.FromOverview")):
                        {"m_StartIndex": 0, "m_Count": 1}
                },
            },
        })
    }

    #[test]
    fn flattens_states_transitions_and_moments() {
        let names = pptr_list(5);
        let entries: Vec<Value> = (0..5)
            .map(|i| {
                json!({"clip": format!("A_actor_x_clip_{i}"), "file": format!("a_actor_x_clip_{i}.glb"),
                       "duration": 2.0, "loop": i < 2})
            })
            .collect();
        let clips = ClipIndex::from_entries(&entries);
        let behaviours = vec![Some(json!({"_effects": [
            {"effectName": "P_fx_start", "mountPoint": "wep_R"}]}))];
        let menu = flatten_controller(
            &controller(),
            &ControllerRefs {
                clip_names: &names,
                clip_lengths: &[],
                behaviours: &behaviours,
                clips: &clips,
            },
        )
        .unwrap();
        assert_eq!(menu["default"], "Overview.OverviewIdle");
        let from = &menu["states"]["Weapon.FromOverview"];
        assert_eq!(from["clip"], "a_actor_x_clip_2.glb");
        assert_eq!(from["length"], 2.0);
        assert_eq!(from["loop"], false);
        assert_eq!(
            from["exit"],
            json!({"to": "Weapon.WeaponIdle", "at": 1.0, "fade": 0.5, "offset": 0.0})
        );
        assert_eq!(from["effects"], json!([["P_fx_start", "wep_R"]]));
        assert_eq!(menu["states"]["Overview.OverviewIdle"]["loop"], true);
        let relax = &menu["states"]["Relax.RelaxIdle"];
        assert_eq!(relax["exit"], Value::Null);
        assert_eq!(
            relax["on"][0],
            json!({"when": {"EnableSwitch": true, "FromIndex": 6, "ToIndex": 20},
                   "to": "Relax.SP1", "at": 1.8, "fade": 0.2, "offset": 0.0})
        );
        assert_eq!(
            menu["any"][0],
            json!({"when": {"FromIndex": 0, "ToIndex": 1, "EnableSwitch": true},
                   "to": "Weapon.FromOverview", "fadeOfSource": 0.1, "offset": 0.0})
        );
        assert_eq!(menu["params"]["EnableSwitch"], "trigger");
        let ids: Vec<&str> = menu["moments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["overview", "weapon", "special1", "team1"]);
        assert_eq!(menu["moments"][1]["idle"], "Weapon.WeaponIdle");
        assert_eq!(menu["moments"][2]["label"], "Special 1");
        assert_eq!(menu["moments"][3]["label"], "Team Pose 1");
    }

    #[test]
    fn missing_clips_keep_the_state() {
        let names = vec![None, None, Some("A_unknown".to_string()), None, None];
        let menu = flatten_controller(
            &controller(),
            &ControllerRefs {
                clip_names: &names,
                clip_lengths: &[],
                behaviours: &[],
                clips: &ClipIndex::default(),
            },
        )
        .unwrap();
        let from = &menu["states"]["Weapon.FromOverview"];
        assert_eq!(from["clip"], Value::Null);
        assert_eq!(from["missingClip"], "A_unknown");
        // Without a length the exit time and fade stay normalized.
        assert_eq!(from["exit"]["atNormalized"], 0.5);
        assert_eq!(from["exit"]["fadeOfSource"], 0.25);
    }

    #[test]
    fn streamed_keys_read_constant_frames() {
        let one = 1.0f32.to_bits();
        let words = [
            0xff7f_ffff,
            1,
            0,
            0,
            0,
            0,
            one,
            0,
            1,
            0,
            0,
            0,
            0,
            0,
            0.5f32.to_bits(),
            1,
            0,
            0,
            0,
            0,
            one,
            f32::INFINITY.to_bits(),
            0,
        ];
        let keys = streamed_keys(&words);
        assert_eq!(keys[&0], vec![(0.0, 0.0), (0.5, 1.0)]);
    }

    #[test]
    fn the_opening_state_speaks_first_for_a_shared_clip() {
        let states: Vec<String> = [
            "Document.DocumentIdle",
            "Equip.EquipIdle",
            "Overview.FromBreak",
            "Overview.OverviewIdle",
            "Weapon.WeaponIdle",
        ]
        .map(String::from)
        .to_vec();
        assert_eq!(
            speaking_order(states.iter(), "Overview.OverviewIdle"),
            [
                "Overview.OverviewIdle",
                "Overview.FromBreak",
                "Document.DocumentIdle",
                "Equip.EquipIdle",
                "Weapon.WeaponIdle"
            ]
        );
        // No opening state: by name.
        assert_eq!(
            speaking_order(states.iter(), "")[0],
            "Document.DocumentIdle"
        );
    }

    #[test]
    fn prop_clips_are_named_in_the_index() {
        let mut index = json!({"format": 1, "id": "chr_0025_ardelia", "items": [], "clips": {
            "loop.glb": {"1": {"visible": {"Mesh_all": [[0.0, 1.0]]}}},
        }, "states": {}});
        let prop = PropClips {
            n: 1,
            glb: "1.glb".into(),
            sources: vec![],
            by_menu_clip: BTreeMap::from([
                ("loop.glb".to_string(), "A_sheep_loop".to_string()),
                ("start.glb".to_string(), "A_sheep_start".to_string()),
                ("skill.glb".to_string(), "A_sheep_unwritten".to_string()),
            ]),
            // The document page plays the overview's clip while the prop plays another.
            by_state: BTreeMap::from([
                (
                    "Overview.OverviewIdle".to_string(),
                    "A_sheep_loop".to_string(),
                ),
                (
                    "Document.DocumentIdle".to_string(),
                    "A_sheep_start".to_string(),
                ),
            ]),
        };
        let written = HashMap::from([
            (
                "A_sheep_loop".to_string(),
                ("a_sheep_loop.glb".to_string(), true),
            ),
            (
                "A_sheep_start".to_string(),
                ("a_sheep_start.glb".to_string(), false),
            ),
        ]);
        attach_prop_clips(&mut index, &prop, "clips/1", &written);
        // An existing entry keeps its visibility tracks.
        assert_eq!(
            index["clips"]["loop.glb"]["1"],
            json!({"visible": {"Mesh_all": [[0.0, 1.0]]}, "clip": "clips/1/a_sheep_loop.glb", "loop": true})
        );
        assert_eq!(
            index["clips"]["start.glb"]["1"],
            json!({"visible": {}, "clip": "clips/1/a_sheep_start.glb", "loop": false})
        );
        // A clip that was not written names nothing.
        assert!(index["clips"].get("skill.glb").is_none());
        assert_eq!(
            index["states"]["Overview.OverviewIdle"]["1"]["clip"],
            json!("clips/1/a_sheep_loop.glb")
        );
        assert_eq!(
            index["states"]["Document.DocumentIdle"]["1"],
            json!({"visible": {}, "clip": "clips/1/a_sheep_start.glb", "loop": false})
        );
    }

    #[test]
    fn steps_interpolate_linear_crossings() {
        let curve = Curve {
            keys: vec![(0.0, 1.0), (0.5, 1.0), (0.75, 0.0), (1.0, 0.0)],
            linear: true,
        };
        // WeaponHide: visible below 0.5.
        assert_eq!(steps(&curve, 0.5, true), vec![[0.0, 0.0], [0.625, 1.0]]);
        let held = Curve {
            linear: false,
            ..curve
        };
        assert_eq!(steps(&held, 0.5, true), vec![[0.0, 0.0], [0.75, 1.0]]);
        assert_eq!(
            weapon_track(&[[0.0, 0.0], [0.375, 1.0], [1.0, 0.0]], 0.5),
            vec![[0.0, 0.0], [0.375, 1.0], [1.5, 0.0]]
        );
        assert!(is_pose_clip("a_actor_chen_interact_camera_01.glb"));
        assert!(!is_pose_clip("a_actor_chen_interact_receive_gift.glb"));
    }

    #[test]
    fn default_weapon_prefers_the_signature() {
        let gacha = json!({"chr_0005_chen": {"perfectWeaponId": "wpn_sword_0015"}});
        let chars = json!({"chr_0005_chen": {"defaultWeaponId": "wpn_sword_0003"},
                           "chr_0003_endminf": {"defaultWeaponId": "wpn_sword_0003"}});
        assert_eq!(
            default_weapon("chr_0005_chen", &gacha, &chars),
            Some(("wpn_sword_0015".into(), "signature"))
        );
        assert_eq!(
            default_weapon("chr_0003_endminf", &gacha, &chars),
            Some(("wpn_sword_0003".into(), "basic"))
        );
        assert_eq!(default_weapon("chr_9999_x", &gacha, &chars), None);
    }

    #[test]
    fn weapon_mounts_from_display_config() {
        let display = json!({"weaponConfig": {"weaponData": [
            {"nodeUIIdle": "Funnel_Point_001", "weaponScale": 1.0},
            {"nodeUIIdle": "", "weaponScale": 1.0},
            {"nodeUIIdle": "Funnel_Point_002", "weaponScale": 0.8}],
            "weaponDisappearEffectName": ["P_out"], "weaponDisappearEffectDuration": 0.5}});
        assert_eq!(
            weapon_mounts(&display),
            vec![
                json!({"node": "Funnel_Point_001", "scale": 1.0}),
                json!({"node": "Funnel_Point_002", "scale": 0.8})
            ]
        );
        assert_eq!(
            weapon_effect(&display, "Disappear"),
            json!({"effects": ["P_out"], "duration": 0.5})
        );
    }
}
