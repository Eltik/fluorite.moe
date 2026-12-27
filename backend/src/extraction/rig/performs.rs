//! Interact performs (`JsonData/Json/CharInteractPerformCfgs/CharIntPerform_*.json`): what
//! the game spawns beside a character while it plays one of its clips. Only the temporary
//! objects under `Attachment/` (a brush, a teapot, Jsspsi's ink creatures) and `Weapons/`
//! (a weapon held for a pose) are read here: when each one shows, which state of its own
//! animator it plays and where it hangs.
//!
//! No table names the clip a perform belongs to; the game starts performs from code. The
//! clip is found from the perform's own character animation (`CharAnimActionData.animName`)
//! or, without one, from its file name (see [`clip_suffixes`]).

use serde_json::Value;
use std::path::Path;

const PREFIX: &str = "CharIntPerform_";
/// Folders of `tmpObjectPath` that are read, with their folder below `gameplay/prefabs/`.
pub const FOLDERS: [(&str, &str); 2] = [("Attachment/", "attachment"), ("Weapons/", "weapons")];
const PHASES: [&str; 4] = [
    "preStartActions",
    "startActions",
    "loopActions",
    "endActions",
];

/// One temporary object of a perform.
#[derive(Debug, Clone, PartialEq)]
pub struct Attachment {
    /// Prefab name, as the config spells it.
    pub prefab: String,
    /// Its folder below `gameplay/prefabs/`.
    pub folder: &'static str,
    /// Step track `[seconds, 0|1]` of the whole object over the clip.
    pub shown: Vec<[f64; 2]>,
    /// State of the object's own animator it is sent to, and when.
    pub state: Option<(String, f64)>,
    /// The game's mount point number; 0 is the character root.
    pub mount: i64,
    /// Its place among the perform's temporary objects, which effects refer to.
    pub index: usize,
    /// When it lets go of its mount (`detachAttach`) and stays where it is while the
    /// character moves on, in seconds.
    pub free: Option<f64>,
}

/// One particle effect of a perform (`effects[i].effectPath`, an effect prefab's name).
#[derive(Debug, Clone, PartialEq)]
pub struct Effect {
    pub prefab: String,
    /// When it plays, `(from, to)` in seconds; `to` is infinite when nothing stops it.
    pub plays: Vec<(f64, f64)>,
    /// The temporary object it rides on (see [`Attachment::index`]); `None` is the character.
    pub on: Option<usize>,
    pub mount: i64,
    /// Whether it turns with what it rides on.
    pub turns: bool,
    /// Offset from the mount: position and Euler degrees, when either is set.
    pub offset: Option<([f64; 3], [f64; 3])>,
    /// Whether it is a render effect (`isVFX`): no prefab of particles, but an asset that
    /// moves material properties of what it plays on (see [`tints`]).
    pub render: bool,
}

/// What a render effect does to one colour property of the materials it plays on: the
/// alpha its gradient gives over the seconds of the effect. Before the first key and after
/// the last the nearest one holds.
#[derive(Debug, Clone, PartialEq)]
pub struct Tint {
    pub property: String,
    /// `[seconds, alpha]`, in time order.
    pub alpha: Vec<[f64; 2]>,
    /// Whether the gradient steps from key to key instead of blending.
    pub fixed: bool,
}

/// The tints of a render-effect asset (`gameplay/effects/vfx/<name>.json`): its custom
/// curves that carry a gradient whose alpha is not one throughout. The gradient's colour
/// is left out: how the game mixes it with a material's own (`colorMode`) is not known.
#[must_use]
pub fn tints(asset: &Value) -> Vec<Tint> {
    let Some(data) = asset.get("data") else {
        return Vec::new();
    };
    let lasts = num(data, "duration");
    if lasts <= 0.0 {
        return Vec::new();
    }
    data.get("customCurves")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|curve| {
            let property = curve.get("propertyName")?.as_str()?;
            let gradient = curve.get("gradient")?;
            let keys = usize::try_from(int(gradient, "m_NumAlphaKeys")).ok()?;
            let alpha: Vec<[f64; 2]> = (0..keys.min(8))
                .filter_map(|i| {
                    let at = gradient.get(format!("atime{i}"))?.as_f64()?;
                    let a = gradient.get(format!("key{i}"))?.get("a")?.as_f64()?;
                    Some([at / 65535.0 * lasts, a])
                })
                .collect();
            (!property.is_empty() && alpha.iter().any(|k| (k[1] - 1.0).abs() > 1e-6)).then(|| {
                Tint {
                    property: property.to_string(),
                    alpha,
                    fixed: int(gradient, "m_Mode") == 1,
                }
            })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Perform {
    /// File name without `CharIntPerform_` and `.json`.
    pub name: String,
    /// The character animation the perform plays itself, if it does.
    pub anim: Option<String>,
    pub attachments: Vec<Attachment>,
    pub effects: Vec<Effect>,
    /// The animation events (`CharPerform`, by name) its actions wait for.
    pub awaits: Vec<String>,
    config: Value,
}

/// `attachedActorType` of an effect: the character, or a temporary object.
const ON_CHARACTER: i64 = 1;
const ON_OBJECT: i64 = 3;

impl Perform {
    /// Whether it shows an attachment or plays an effect, as read.
    #[must_use]
    pub fn brings_out(&self) -> bool {
        !self.attachments.is_empty() || !self.effects.is_empty()
    }

    /// The perform read again with the times its animation events fall at (`when`, in
    /// seconds from the start of the perform), once the clips that fire them are known.
    #[must_use]
    pub fn timed(&self, when: &dyn Fn(&str) -> Option<f64>) -> Option<Self> {
        parse_timed(&self.name, &self.config, when)
    }

    /// The latest time the perform sets: a show, a hide or an effect's start or stop.
    #[must_use]
    pub fn last_time(&self) -> f64 {
        let shown = self
            .attachments
            .iter()
            .flat_map(|a| a.shown.iter().map(|k| k[0]));
        let plays = self
            .effects
            .iter()
            .flat_map(|e| e.plays.iter().flat_map(|(from, to)| [*from, *to]));
        shown
            .chain(plays)
            .filter(|t| t.is_finite())
            .fold(0.0, f64::max)
    }
}

fn num(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn int(v: &Value, key: &str) -> i64 {
    v.get(key).and_then(Value::as_i64).unwrap_or(0)
}

/// The perform of one config file; `None` when it shows no attachment, plays no effect and
/// waits for no animation event (one that does may bring something out once the events
/// are known: see [`Perform::timed`]).
///
/// The phases are read as one timeline from the start of the clip: every per-character
/// perform with attachments keeps its actions in a single phase.
#[must_use]
pub fn parse(name: &str, config: &Value) -> Option<Perform> {
    parse_timed(name, config, &|_| None)
}

/// [`parse`], with the times of the animation events its actions wait for. An action that
/// waits for an event `when` does not know is read as [`parse`] reads it.
#[must_use]
pub fn parse_timed(
    name: &str,
    config: &Value,
    when: &dyn Fn(&str) -> Option<f64>,
) -> Option<Perform> {
    let prefabs: Vec<Option<(&str, &'static str)>> = config
        .get("tmpObjects")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .map(|t| {
            let path = t.get("tmpObjectPath").and_then(Value::as_str)?;
            FOLDERS
                .iter()
                .find_map(|(prefix, folder)| Some((path.strip_prefix(prefix)?, *folder)))
        })
        .collect();
    let actions: Vec<&Value> = PHASES
        .iter()
        .filter_map(|p| config.get(*p).and_then(Value::as_array))
        .flatten()
        .collect();
    let of = |a: &Value, kind: &str| a.get("$type").and_then(Value::as_str) == Some(kind);
    let anim = actions
        .iter()
        .find(|a| of(a, "CharAnimActionData") && int(a, "charIndex") == 0)
        .and_then(|a| a.get("animName").and_then(Value::as_str))
        .map(str::to_string);
    let mut attachments = Vec::new();
    for (i, prefab) in prefabs.iter().enumerate() {
        let Some((prefab, folder)) = *prefab else {
            continue;
        };
        let mine = |a: &&&Value| usize::try_from(int(a, "actorIndex")).ok() == Some(i);
        let mut windows: Vec<(f64, f64)> = Vec::new();
        let mut hides: Vec<f64> = Vec::new();
        let mut mount = 0;
        let mut free: Option<f64> = None;
        for a in actions
            .iter()
            .filter(|a| of(a, "ObjectShowActData"))
            .filter(mine)
        {
            let at = num(a, "delay").max(0.0);
            if a.get("show").and_then(Value::as_bool) == Some(true) {
                let lasts = num(a, "duration");
                let end = if lasts > 0.0 {
                    at + lasts
                } else {
                    f64::INFINITY
                };
                windows.push((at, end));
                mount = int(a, "mountPoint");
                if a.get("detachAttach").and_then(Value::as_bool) == Some(true) {
                    let lets_go = at + num(a, "detachAttachTime").max(0.0);
                    free = Some(free.map_or(lets_go, |f| f.min(lets_go)));
                }
            } else {
                hides.push(at);
            }
        }
        for a in actions
            .iter()
            .filter(|a| of(a, "ObjectDetachAttachActData"))
            .filter(mine)
        {
            let lets_go = if on_event(a) {
                event_time(a, "useEvent", "eventId", when)
            } else {
                Some(num(a, "delay").max(0.0))
            };
            if let Some(lets_go) = lets_go {
                free = Some(free.map_or(lets_go, |f| f.min(lets_go)));
            }
        }
        let shown = shown_track(open_windows(windows, &hides));
        if shown.is_empty() {
            continue;
        }
        let state = actions
            .iter()
            .filter(|a| of(a, "ObjectAnimActData"))
            .find(mine)
            .and_then(|a| Some((a.get("animName")?.as_str()?.to_string(), num(a, "delay"))));
        attachments.push(Attachment {
            prefab: prefab.to_string(),
            folder,
            shown,
            state,
            mount,
            index: i,
            free,
        });
    }
    let effects = effects(config, &actions, when);
    let mut awaits: Vec<String> = actions
        .iter()
        .filter(|a| of(a, "EffectPlayActData") || of(a, "ObjectDetachAttachActData"))
        .flat_map(|a| {
            [("useEvent", "eventId"), ("useEventStop", "stopEventId")]
                .into_iter()
                .filter_map(|(flag, id)| {
                    (a.get(flag).and_then(Value::as_bool) == Some(true))
                        .then(|| a.get(id)?.as_str().map(str::to_string))
                        .flatten()
                })
        })
        .collect();
    awaits.sort();
    awaits.dedup();
    // One whose actions all wait for events brings out nothing until those are known.
    (!attachments.is_empty() || !effects.is_empty() || !awaits.is_empty()).then(|| Perform {
        name: name.to_string(),
        anim,
        attachments,
        effects,
        awaits,
        config: config.clone(),
    })
}

/// Whether an action waits for an animation event (`eventId`) rather than its delay.
fn on_event(action: &Value) -> bool {
    action.get("useEvent").and_then(Value::as_bool) == Some(true)
}

/// When the animation event an action names under `id` falls, if the action waits for one
/// (`flag`) and `when` knows it.
fn event_time(
    action: &Value,
    flag: &str,
    id: &str,
    when: &dyn Fn(&str) -> Option<f64>,
) -> Option<f64> {
    (action.get(flag).and_then(Value::as_bool) == Some(true))
        .then(|| when(action.get(id)?.as_str()?))
        .flatten()
}

fn effects(config: &Value, actions: &[&Value], when: &dyn Fn(&str) -> Option<f64>) -> Vec<Effect> {
    let Some(list) = config.get("effects").and_then(Value::as_array) else {
        return Vec::new();
    };
    // A delay counts from its phase's start, and only the first phase starts with the
    // clip: effects spread over phases (generic performs with a start, a loop and an end
    // animation; no character's own) cannot be put on one clip's time.
    let is_play = |a: &Value| a.get("$type").and_then(Value::as_str) == Some("EffectPlayActData");
    let phases = PHASES
        .iter()
        .filter(|p| {
            config
                .get(**p)
                .and_then(Value::as_array)
                .is_some_and(|list| list.iter().any(is_play))
        })
        .count();
    if phases > 1 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (i, entry) in list.iter().enumerate() {
        let Some(prefab) = entry
            .get("effectPath")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
        else {
            continue;
        };
        let shows = |a: &Value| a.get("show").and_then(Value::as_bool) == Some(true);
        // An action an animation event starts happens when the event falls, if the clips
        // that fire it are known. Without that it has no time of its own: a hide read at
        // its delay (zero) would close the effect before it opened, and a show would play
        // at the clip's start; a show that carries a delay beside its event keeps it.
        let at = |a: &Value| -> Option<f64> {
            if on_event(a) {
                event_time(a, "useEvent", "eventId", when)
                    .or_else(|| (shows(a) && num(a, "delay") > 0.0).then(|| num(a, "delay")))
            } else {
                Some(num(a, "delay").max(0.0))
            }
        };
        let mine: Vec<&Value> = actions
            .iter()
            .copied()
            .filter(|a| a.get("$type").and_then(Value::as_str) == Some("EffectPlayActData"))
            .filter(|a| usize::try_from(int(a, "actorIndex")).ok() == Some(i))
            .filter(|a| at(a).is_some())
            .collect();
        // Where it rides is the earliest show's, whatever order the list is in.
        let Some(first) = mine
            .iter()
            .copied()
            .filter(|a| shows(a))
            .min_by(|a, b| at(a).unwrap_or(0.0).total_cmp(&at(b).unwrap_or(0.0)))
        else {
            continue;
        };
        let on = match int(first, "attachedActorType") {
            ON_CHARACTER => None,
            ON_OBJECT => match usize::try_from(int(first, "charIndex")) {
                Ok(i) => Some(i),
                Err(_) => continue,
            },
            _ => continue,
        };
        let windows = mine
            .iter()
            .filter(|a| shows(a))
            .map(|a| {
                let at = at(a).unwrap_or(0.0);
                let lasts = num(a, "duration");
                let stopped = event_time(a, "useEventStop", "stopEventId", when);
                (
                    at,
                    // Whichever comes first of its own length and the event that stops it;
                    // an event that falls no later than the start is from before it began.
                    stopped
                        .filter(|s| *s > at)
                        .unwrap_or(f64::INFINITY)
                        .min(if lasts > 0.0 {
                            at + lasts
                        } else {
                            f64::INFINITY
                        }),
                )
            })
            .collect();
        let hides: Vec<f64> = mine
            .iter()
            .filter(|a| !shows(a))
            .filter_map(|a| at(a))
            .collect();
        let offset = first.get("mountPointOffset").and_then(|o| {
            let v = |k: &str, used: &str| {
                let on = o.get(used).and_then(Value::as_bool).unwrap_or(false);
                let at = |axis: &str| {
                    o.get(k)
                        .and_then(|p| p.get(axis))
                        .and_then(Value::as_f64)
                        .filter(|_| on)
                        .unwrap_or(0.0)
                };
                [at("x"), at("y"), at("z")]
            };
            let (pos, rot) = (v("pos", "usePos"), v("rot", "useRot"));
            (pos != [0.0; 3] || rot != [0.0; 3]).then_some((pos, rot))
        });
        out.push(Effect {
            prefab: prefab.to_string(),
            plays: play_windows(windows, &hides),
            on,
            mount: int(first, "mountPoint"),
            turns: first.get("notRotFollow").and_then(Value::as_bool) != Some(true),
            offset,
            render: first.get("isVFX").and_then(Value::as_bool) == Some(true),
        });
    }
    out.retain(|e| !e.plays.is_empty());
    out
}

/// The times an effect plays, from its shows `(from, to)`: every show is a play of its own
/// (two may overlap, and the later one starts the effect again), ended early by the first
/// hide at or after it.
fn play_windows(mut windows: Vec<(f64, f64)>, hides: &[f64]) -> Vec<(f64, f64)> {
    for w in &mut windows {
        for &h in hides {
            if h >= w.0 {
                w.1 = w.1.min(h);
            }
        }
    }
    windows.retain(|w| w.1 > w.0);
    windows.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
    windows.dedup();
    windows
}

/// The times an object is out, from its show windows `(from, to)`: while any window is open
/// (two shows of one object overlap in the game's own configs), a hide closing every window
/// opened before it.
fn open_windows(mut windows: Vec<(f64, f64)>, hides: &[f64]) -> Vec<(f64, f64)> {
    for w in &mut windows {
        for &h in hides {
            if h >= w.0 {
                w.1 = w.1.min(h);
            }
        }
    }
    windows.retain(|w| w.1 > w.0);
    windows.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut merged: Vec<(f64, f64)> = Vec::new();
    for w in windows {
        match merged.last_mut() {
            Some(last) if w.0 <= last.1 => last.1 = last.1.max(w.1),
            _ => merged.push(w),
        }
    }
    merged
}

/// The step track `[seconds, 0|1]` of the times an object is out.
fn shown_track(merged: Vec<(f64, f64)>) -> Vec<[f64; 2]> {
    let mut track = Vec::new();
    if merged.first().is_some_and(|w| w.0 > 0.0) {
        track.push([0.0, 0.0]);
    }
    for (from, to) in merged {
        track.push([from, 1.0]);
        if to.is_finite() {
            track.push([to, 0.0]);
        }
    }
    track
}

/// A character's clip and the times set beside it (a perform's, an object's own clip) are
/// measured apart: within this many seconds they are the same moment.
pub const FRAME: f64 = 0.05;

/// The longest what an effect let out is taken to stay in the air after it stops, in
/// seconds.
pub const LINGER: f64 = 10.0;

/// A step track as a clip that starts `by` seconds on sees it: the value held then opens
/// it, and the keys after come that much earlier. A key within a frame of the start is
/// taken as set by then.
#[must_use]
pub fn track_after(track: &[[f64; 2]], by: f64) -> Vec<[f64; 2]> {
    let by_then = by + FRAME;
    let held = track
        .iter()
        .rev()
        .find(|k| k[0] <= by_then)
        .or(track.first())
        .map_or(0.0, |k| k[1]);
    let mut out = vec![[0.0, held]];
    out.extend(
        track
            .iter()
            .filter(|k| k[0] > by_then)
            .map(|k| [later(k[0], by), k[1]]),
    );
    out
}

/// Whether an object with this step track is out at any time from `by` seconds on.
#[must_use]
pub fn out_after(track: &[[f64; 2]], by: f64) -> bool {
    track_after(track, by).iter().any(|k| k[1] >= 0.5)
}

/// Play windows as a clip that starts `by` seconds on sees them: one over by then is left
/// out unless it stopped within [`LINGER`] seconds (what it let out then may still be in
/// the air: its end is below zero), one still going has begun before the clip (a start
/// below zero).
#[must_use]
pub fn plays_after(plays: &[(f64, f64)], by: f64) -> Vec<(f64, f64)> {
    plays
        .iter()
        .filter(|(_, to)| *to > by - LINGER)
        .map(|(from, to)| (later(*from, by), later(*to, by)))
        .collect()
}

/// `time` counted from `by`, without the noise a subtraction leaves in the last digits.
fn later(time: f64, by: f64) -> f64 {
    // Adding zero turns a negative zero into zero.
    ((time - by) * 1e4).round() / 1e4 + 0.0
}

/// The name a character's clips and performs go by (`A_actor_<name>_…`): the third part of
/// its id, or, for a variant (`minghe02`, `zhuangfy_ult`) or a renamed one (`purrche`,
/// whose clips say `purrchena`), the clip name that continues or opens it.
#[must_use]
pub fn actor_name<'a>(clip_names: impl Iterator<Item = &'a str>, id: &str) -> Option<String> {
    let own = id.splitn(3, '_').nth(2)?.to_ascii_lowercase();
    let mut names: Vec<String> = clip_names
        .filter_map(|c| {
            let c = c.to_ascii_lowercase();
            Some(c.strip_prefix("a_actor_")?.split('_').next()?.to_string())
        })
        .filter(|n| !n.is_empty() && (own.starts_with(n.as_str()) || n.starts_with(&own)))
        .collect();
    names.sort_by_key(|n| (n.len().abs_diff(own.len()), n.clone()));
    Some(names.into_iter().next().unwrap_or(own))
}

/// Whether an attachment whose own state is named for one side (`DashL`, `DashR`) belongs
/// to a clip of the other side (`…_sp_l`, `…_sp_r`): a perform that covers both dashes lists
/// one object for each.
#[must_use]
pub fn other_side(state: Option<&str>, clip_suffix: &str) -> bool {
    let side = |s: &str, sep: bool| {
        let s = s.to_ascii_lowercase();
        let (body, last) = s.split_at(s.len().saturating_sub(1));
        match last {
            "l" | "r" if !sep || body.ends_with('_') => last.chars().next(),
            _ => None,
        }
    };
    let state = state.and_then(|s| {
        s.to_ascii_lowercase()
            .strip_suffix(['l', 'r'])
            .is_some_and(|b| b.ends_with("dash"))
            .then(|| side(s, false))
            .flatten()
    });
    matches!((state, side(clip_suffix, true)), (Some(a), Some(b)) if a != b)
}

/// Every perform with attachments or effects (or that waits for events) below `dir`,
/// sorted by name, and how many config files
/// could not be read (the MemoryPack schema did not cover them).
#[must_use]
pub fn load_dir(dir: &Path) -> (Vec<Perform>, usize) {
    let mut out = Vec::new();
    let mut unreadable = 0;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (out, 0);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_suffix(".json"))
            .and_then(|n| n.strip_prefix(PREFIX))
        else {
            continue;
        };
        match std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        {
            Some(config) => out.extend(parse(name, &config)),
            None => unreadable += 1,
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    (out, unreadable)
}

/// The character node a numbered mount point stands for on every character: the weapon
/// hands. Any other number means a different node on each character and is read from the
/// character's own table (`charinfo::Tables::mount`).
#[must_use]
pub fn mount_node(mount: i64) -> Option<&'static str> {
    Some(match mount {
        0 => "",
        62 => "wep_L",
        63 => "wep_R",
        _ => return None,
    })
}

/// For a character whose table is not at hand: the numbers matched by where Warfarin's
/// Studio hangs the same objects. Each was read off one character, so it is no answer for
/// a character that has a table.
#[must_use]
pub fn matched_mount_node(mount: i64) -> Option<&'static str> {
    Some(match mount {
        152 => "wpn_L_slot_01",
        153 => "wpn_R_slot_03",
        157 => "wpn_L_slot_02",
        170 => "Bip001_Head",
        174 => "wpn_R_slot_01",
        175 => "wpn_R_slot_02",
        _ => return mount_node(mount),
    })
}

/// The node an effect is named for: the longest of `nodes` whose name ends the effect's
/// (`p_fx_x_sit_sp_acc_m_cup_a_01_jnt` rides on `acc_m_cup_a_01_jnt`), the node's last path
/// part compared without case. A bare `_jnt` or a name under four letters is no match.
#[must_use]
pub fn named_mount<'a>(effect: &str, nodes: impl Iterator<Item = &'a str>) -> Option<String> {
    let effect = effect.to_ascii_lowercase();
    nodes
        .filter_map(|path| {
            let name = path.rsplit('/').next().unwrap_or(path);
            let lower = name.to_ascii_lowercase();
            let bare = lower.strip_suffix("_jnt").unwrap_or(&lower);
            let ends = |n: &str| n.len() >= 4 && effect.ends_with(&format!("_{n}"));
            (ends(&lower) || ends(&format!("{bare}_jnt")) || (bare != lower && ends(bare)))
                .then(|| name.to_string())
        })
        .max_by_key(|name| (name.len(), std::cmp::Reverse(name.clone())))
}

/// What is left of a perform's name once the character's is taken out (`Jsspsi_SpdashL` →
/// `SpdashL`, `SitSp_Jsspsi` → `SitSp`); `None` when the perform is not this character's.
#[must_use]
pub fn kind_for(perform: &str, character: &str) -> Option<String> {
    let parts: Vec<&str> = perform.split('_').collect();
    let at = parts
        .iter()
        .position(|p| p.eq_ignore_ascii_case(character))?;
    let rest: Vec<&str> = parts
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != at)
        .map(|(_, p)| *p)
        .collect();
    Some(rest.join("_"))
}

/// Suffixes of the character clips (`A_actor_<name>_<suffix>`) a perform plays over, from
/// the animation it names or else its kind. Empty when neither is a known one.
#[must_use]
pub fn clip_suffixes(kind: &str, anim: Option<&str>) -> Vec<String> {
    let known = |word: &str| -> Vec<String> {
        let key: String = word
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect::<String>()
            .to_ascii_lowercase();
        let digits: String = key
            .chars()
            .rev()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        let n: u32 = digits.parse().unwrap_or(1);
        match key.trim_end_matches(|c: char| c.is_ascii_digit()) {
            "spidle" => vec![format!("relax_sp_{n:02}")],
            "sitsp" => vec!["interact_sit_sp".into()],
            "spdashl" => vec!["sprint_dash_sp_l".into()],
            "spdashr" => vec!["sprint_dash_sp_r".into()],
            "spdash" => vec!["sprint_dash_sp_l".into(), "sprint_dash_sp_r".into()],
            "torelax" => vec!["idle_to_relax".into()],
            "relaxloop" => vec!["relax_loop".into()],
            "react" => vec!["relax_react".into()],
            k if k.starts_with("snapshot") => vec![format!("interact_camera_{n:02}")],
            _ => Vec::new(),
        }
    };
    let by_anim = anim.map(known).unwrap_or_default();
    if !by_anim.is_empty() {
        return by_anim;
    }
    // Named for what happens to the character, by the perform alone.
    match kind.to_ascii_lowercase().as_str() {
        "dead" => vec!["battle_dead".into()],
        "blow" => vec!["battle_blown_end".into()],
        _ => known(kind),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn show(actor: i64, delay: f64, duration: f64, mount: i64) -> Value {
        json!({"$type": "ObjectShowActData", "actorIndex": actor, "delay": delay,
            "duration": duration, "show": true, "mountPoint": mount})
    }

    #[test]
    fn a_perform_lists_its_attachments_with_their_state_and_window() {
        let config = json!({
            "tmpObjects": [
                {"tmpObjectPath": "Attachment/Att_widget_a_postmodel"},
                {"tmpObjectPath": "Dialog/TmpObject/not_read"},
                {"tmpObjectPath": "Attachment/Att_widget_b_postmodel"},
            ],
            "preStartActions": [], "startActions": [], "loopActions": [],
            "endActions": [
                {"$type": "CharAnimActionData", "animName": "SitSp"},
                {"$type": "EffectPlayActData", "actorIndex": 0},
                show(0, 0.0, -1.0, 0),
                show(1, 0.0, -1.0, 0),
                show(2, 1.5, 2.0, 63),
                {"$type": "ObjectAnimActData", "animName": "SitSp", "duration": 16.667},
                {"$type": "ObjectAnimActData", "actorIndex": 2, "animName": "Hold", "delay": 1.5},
                {"$type": "ObjectShowActData", "delay": 16.667, "charIndex": -1},
            ],
        });
        let p = parse("SitSp_X", &config).unwrap();
        assert_eq!(p.anim.as_deref(), Some("SitSp"));
        assert_eq!(p.attachments.len(), 2);
        let a = &p.attachments[0];
        assert_eq!(
            (a.prefab.as_str(), a.folder),
            ("Att_widget_a_postmodel", "attachment")
        );
        assert_eq!(a.shown, vec![[0.0, 1.0], [16.667, 0.0]]);
        assert_eq!(a.state, Some(("SitSp".into(), 0.0)));
        assert_eq!(a.mount, 0);
        assert_eq!(a.free, None);
        let b = &p.attachments[1];
        assert_eq!(b.shown, vec![[0.0, 0.0], [1.5, 1.0], [3.5, 0.0]]);
        assert_eq!(b.state, Some(("Hold".into(), 1.5)));
        assert_eq!(b.mount, 63);
    }

    #[test]
    fn an_action_that_waits_for_an_event_happens_when_its_clips_fire_it() {
        let play = |actor: i64, more: Value| {
            let mut action = json!({"$type": "EffectPlayActData", "actorIndex": actor,
                "attachedActorType": 1, "delay": 0.0, "duration": -1.0, "show": true});
            action
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            action
        };
        let config = json!({
            "tmpObjects": [{"tmpObjectPath": "Weapons/wpn_misc_0065"}],
            "effects": [{"effectPath": "P_a"}, {"effectPath": "P_b"}, {"effectPath": "P_c"},
                {"effectPath": "P_d"}],
            "endActions": [
                show(0, 0.0, 4.633, 0),
                {"$type": "ObjectDetachAttachActData", "actorIndex": 0, "delay": 0.0,
                 "useEvent": true, "eventId": "HorseDetach"},
                // Stopped by an event.
                play(0, json!({"useEventStop": true, "stopEventId": "DashEnd"})),
                // Started by one, with a delay beside it.
                play(1, json!({"delay": 3.5833, "useEvent": true, "eventId": "HorseBreak"})),
                // Hidden by one.
                play(2, json!({})),
                play(2, json!({"show": false, "useEvent": true, "eventId": "DashEnd"})),
                // Started by one that carries no delay.
                play(3, json!({"useEvent": true, "eventId": "DashSlap"})),
            ],
        });
        let untimed = parse("X_SpdashL", &config).unwrap();
        assert_eq!(
            untimed.awaits,
            ["DashEnd", "DashSlap", "HorseBreak", "HorseDetach"]
        );
        let plays = |p: &Perform| -> Vec<(String, Vec<(f64, f64)>)> {
            p.effects
                .iter()
                .map(|e| (e.prefab.clone(), e.plays.clone()))
                .collect()
        };
        let open = f64::INFINITY;
        // Not knowing when the events fall: as far as the delays say.
        assert_eq!(
            plays(&untimed),
            [
                ("P_a".to_string(), vec![(0.0, open)]),
                ("P_b".to_string(), vec![(3.5833, open)]),
                ("P_c".to_string(), vec![(0.0, open)]),
            ]
        );
        assert_eq!(untimed.attachments[0].free, None);

        let when = |event: &str| match event {
            "DashEnd" => Some(3.11),
            "HorseDetach" => Some(3.32),
            "HorseBreak" => Some(3.44),
            _ => None,
        };
        let timed = untimed.timed(&when).unwrap();
        assert_eq!(
            plays(&timed),
            [
                ("P_a".to_string(), vec![(0.0, 3.11)]),
                ("P_b".to_string(), vec![(3.44, open)]),
                ("P_c".to_string(), vec![(0.0, 3.11)]),
            ]
        );
        assert_eq!(timed.attachments[0].free, Some(3.32));
        // The earlier of a show's own time and the event.
        let mut both = config.clone();
        both["endActions"][0]["detachAttach"] = json!(true);
        both["endActions"][0]["detachAttachTime"] = json!(3.333);
        let p = parse_timed("X_SpdashL", &both, &when).unwrap();
        assert_eq!(p.attachments[0].free, Some(3.32));
        // The earlier of the two also when the show's own time is the earlier, and a
        // detach is of its own object alone.
        both["endActions"][0]["detachAttachTime"] = json!(1.0);
        both["tmpObjects"] = json!([{"tmpObjectPath": "Weapons/wpn_misc_0065"},
            {"tmpObjectPath": "Weapons/wpn_misc_0068"}]);
        both["endActions"]
            .as_array_mut()
            .unwrap()
            .push(show(1, 0.0, 4.0, 63));
        let p = parse_timed("X_SpdashL", &both, &when).unwrap();
        assert_eq!(p.attachments[0].free, Some(1.0));
        assert_eq!(p.attachments[1].free, None);
        // Nothing but actions that wait: read once their events are known.
        let waits = json!({
            "effects": [{"effectPath": "P_a"}],
            "endActions": [play(0, json!({"useEvent": true, "eventId": "DashSlap"}))],
        });
        let p = parse("X_SpdashL", &waits).unwrap();
        assert!(p.effects.is_empty());
        assert!(!p.brings_out());
        assert!(untimed.brings_out());
        let slap = |event: &str| (event == "DashSlap").then_some(1.0);
        assert_eq!(p.timed(&slap).unwrap().effects[0].plays, [(1.0, open)]);
        // A stop alone is waited for too.
        let stop_only = json!({
            "effects": [{"effectPath": "P_a"}, {"effectPath": "P_b"}],
            "endActions": [
                play(0, json!({"useEventStop": true, "stopEventId": "DashEnd"})),
                // One with a length of its own ends at the earlier of the two.
                play(1, json!({"duration": 5.0, "useEventStop": true, "stopEventId": "DashEnd"})),
            ],
        });
        let p = parse("X_SpdashL", &stop_only).unwrap();
        assert_eq!(p.awaits, ["DashEnd"]);
        let p = p.timed(&when).unwrap();
        assert_eq!(p.effects[0].plays, [(0.0, 3.11)]);
        assert_eq!(p.effects[1].plays, [(0.0, 3.11)]);
        assert_eq!(
            parse_timed("X_SpdashL", &stop_only, &|_| Some(7.0))
                .unwrap()
                .effects[1]
                .plays,
            [(0.0, 5.0)]
        );
        // A detach that waits for no event happens at its delay.
        let mut by_delay = config.clone();
        by_delay["endActions"][1] = json!({"$type": "ObjectDetachAttachActData",
            "actorIndex": 0, "delay": 2.5});
        assert_eq!(
            parse("X_SpdashL", &by_delay).unwrap().attachments[0].free,
            Some(2.5)
        );
        // Where an effect rides is its earliest show's, by when the event falls.
        let rides = json!({
            "tmpObjects": [{"tmpObjectPath": "Weapons/wpn_misc_0065"}],
            "effects": [{"effectPath": "P_a"}],
            "endActions": [
                show(0, 0.0, 9.0, 0),
                play(0, json!({"delay": 1.0})),
                play(0, json!({"delay": 4.0, "useEvent": true, "eventId": "HorseBreak",
                    "attachedActorType": 3, "charIndex": 0, "mountPoint": 160})),
            ],
        });
        let early = |event: &str| (event == "HorseBreak").then_some(0.5);
        let p = parse_timed("X_SpdashL", &rides, &early).unwrap();
        assert_eq!((p.effects[0].on, p.effects[0].mount), (Some(0), 160));
        let p = parse("X_SpdashL", &rides).unwrap();
        assert_eq!((p.effects[0].on, p.effects[0].mount), (None, 0));
        // A window that starts a hair before the clip starts at zero, not at a negative zero.
        assert!(plays_after(&[(3.09999, 9.0)], 3.1)[0].0.is_sign_positive());
        // A stop that falls before the start is no stop.
        let early = |event: &str| (event == "DashEnd").then_some(0.0);
        assert_eq!(
            untimed.timed(&early).unwrap().effects[0].plays,
            [(0.0, open)]
        );
    }

    #[test]
    fn an_object_that_lets_go_of_its_mount_says_when() {
        let lets_go = |delay: f64, detach: bool, after: f64| {
            json!({"$type": "ObjectShowActData", "actorIndex": 0, "delay": delay,
                "duration": 4.633, "show": true, "mountPoint": 0,
                "detachAttach": detach, "detachAttachTime": after})
        };
        let free = |actions: Value| {
            let config = json!({
                "tmpObjects": [{"tmpObjectPath": "Weapons/wpn_misc_0065"}],
                "endActions": actions,
            });
            parse("X_SpdashL", &config).unwrap().attachments[0].free
        };
        assert_eq!(free(json!([lets_go(0.0, true, 3.333)])), Some(3.333));
        // Counted from when it is shown.
        assert_eq!(free(json!([lets_go(1.0, true, 3.333)])), Some(4.333));
        // Shown twice, it is free from the first time it lets go.
        assert_eq!(
            free(json!([lets_go(2.0, true, 1.0), lets_go(0.0, true, 0.5)])),
            Some(0.5)
        );
        // A time alone is not the switch.
        assert_eq!(free(json!([lets_go(0.0, false, 2.2833)])), None);
    }

    #[test]
    fn a_performs_last_time_is_the_latest_it_sets() {
        let config = json!({
            "tmpObjects": [{"tmpObjectPath": "Weapons/wpn_misc_0065"}],
            "effects": [{"effectPath": "P_fx_a"}],
            "endActions": [
                show(0, 0.0, 4.633, 0),
                {"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                 "delay": 5.5, "show": true},
            ],
        });
        assert_eq!(parse("X_SpdashL", &config).unwrap().last_time(), 5.5);
        // An effect's stop counts as well as its start.
        let stopped = json!({
            "effects": [{"effectPath": "P_fx_a"}],
            "endActions": [
                {"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                 "delay": 1.0, "show": true},
                {"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                 "delay": 6.25, "show": false},
            ],
        });
        assert_eq!(parse("X_SpdashL", &stopped).unwrap().last_time(), 6.25);
        // What nothing ends sets no time but its start.
        let open = json!({
            "tmpObjects": [{"tmpObjectPath": "Weapons/wpn_misc_0065"}],
            "endActions": [show(0, 0.5, -1.0, 0)],
        });
        assert_eq!(parse("X_SpdashL", &open).unwrap().last_time(), 0.5);
    }

    #[test]
    fn a_perform_that_shows_nothing_is_left_out() {
        let config = json!({
            "tmpObjects": [{"tmpObjectPath": "Attachment/Att_widget_a_postmodel"}],
            "endActions": [{"$type": "ObjectAnimActData", "animName": "Idle"}],
        });
        assert_eq!(parse("X_Spidle1", &config), None);
        assert_eq!(parse("X_Spidle1", &json!({"tmpObjects": []})), None);
    }

    #[test]
    fn overlapping_shows_stay_up_until_the_last_one_ends() {
        let hide = |actor: i64, delay: f64| {
            json!({"$type": "ObjectShowActData", "actorIndex": actor, "delay": delay,
                "duration": -1.0, "show": false})
        };
        let config = json!({
            "tmpObjects": [
                {"tmpObjectPath": "Attachment/a"},
                {"tmpObjectPath": "Attachment/b"},
                {"tmpObjectPath": "Attachment/c"},
            ],
            "endActions": [
                show(0, 0.0, 0.05, 0), show(0, 0.0, 7.72, 0),
                show(1, 2.0, -1.0, 0), show(1, 0.0, 2.0, 0), hide(1, 15.0),
                show(2, 3.0, 1.0, 0), show(2, 6.0, -1.0, 0),
            ],
        });
        let p = parse("X_Spidle1", &config).unwrap();
        assert_eq!(p.attachments[0].shown, vec![[0.0, 1.0], [7.72, 0.0]]);
        assert_eq!(p.attachments[1].shown, vec![[0.0, 1.0], [15.0, 0.0]]);
        assert_eq!(
            p.attachments[2].shown,
            vec![[0.0, 0.0], [3.0, 1.0], [4.0, 0.0], [6.0, 1.0]]
        );
    }

    #[test]
    fn a_perform_lists_its_effects_with_what_they_ride_on() {
        let play = |actor: i64, kind: i64, on: i64, delay: f64, lasts: f64, mount: i64| {
            json!({"$type": "EffectPlayActData", "actorIndex": actor, "attachedActorType": kind,
                "charIndex": on, "delay": delay, "duration": lasts, "show": true,
                "mountPoint": mount, "notRotFollow": actor == 1,
                "mountPointOffset": {"pos": {"x": 0.0, "y": 0.5, "z": 0.0},
                    "rot": {"x": 0.0, "y": 0.0, "z": 0.0}, "usePos": actor == 0, "useRot": true}})
        };
        let config = json!({
            "tmpObjects": [],
            "effects": [
                {"effectPath": "P_fx_a"}, {"effectPath": "P_fx_b"},
                {"effectPath": null}, {"effectPath": "P_fx_npc"}, {"effectPath": "P_fx_unused"},
            ],
            "loopActions": [
                play(0, 1, 0, 1.0, -1.0, 0),
                play(1, 3, 2, 0.0, 2.0, 190),
                play(3, 2, 0, 0.0, -1.0, 0),
            ],
        });
        let p = parse("X_Snapshot_m_1", &config).unwrap();
        assert!(p.attachments.is_empty());
        assert_eq!(p.effects.len(), 2);
        let (a, b) = (&p.effects[0], &p.effects[1]);
        assert_eq!(
            (a.prefab.as_str(), a.on, a.mount, a.turns),
            ("P_fx_a", None, 0, true)
        );
        assert_eq!(a.plays, vec![(1.0, f64::INFINITY)]);
        assert_eq!(a.offset, Some(([0.0, 0.5, 0.0], [0.0; 3])));
        assert_eq!(
            (b.prefab.as_str(), b.on, b.mount, b.turns),
            ("P_fx_b", Some(2), 190, false)
        );
        assert_eq!(b.plays, vec![(0.0, 2.0)]);
        assert_eq!(b.offset, None);
    }

    #[test]
    fn what_a_perform_still_has_out_is_carried_into_the_clip_that_follows() {
        let shown = [[0.0, 1.0], [4.633, 0.0]];
        assert_eq!(track_after(&shown, 3.1), [[0.0, 1.0], [1.533, 0.0]]);
        assert_eq!(track_after(&shown, 5.0), [[0.0, 0.0]]);
        let late = [[0.0, 0.0], [1.0, 1.0], [2.0, 0.0], [6.0, 1.0]];
        assert_eq!(
            track_after(&late, 1.5),
            [[0.0, 1.0], [0.5, 0.0], [4.5, 1.0]]
        );
        // A key at the very start of the clip is the value it opens with.
        assert_eq!(track_after(&late, 2.0), [[0.0, 0.0], [4.0, 1.0]]);
        // A track that starts after zero holds its first value before it.
        assert_eq!(track_after(&[[1.0, 1.0]], 0.5), [[0.0, 1.0], [0.5, 1.0]]);
        assert_eq!(track_after(&[], 1.0), [[0.0, 0.0]]);

        // A hide a frame into the clip is the clip's start: the object is not drawn for it.
        let brief = [[0.0, 1.0], [3.1333, 0.0]];
        assert_eq!(track_after(&brief, 3.1), [[0.0, 0.0]]);
        assert!(!out_after(&brief, 3.1));
        // An effect that stopped then, or shortly before, is still there to die out.
        assert_eq!(plays_after(&[(2.0, 3.1333)], 3.1), [(-1.1, 0.0333)]);
        assert_eq!(plays_after(&[(0.0, 3.11)], 3.1), [(-3.1, 0.01)]);
        assert_eq!(plays_after(&[(1.0, 2.0)], 3.1), [(-2.1, -1.1)]);
        assert!(plays_after(&[(1.0, 2.0)], 12.0).is_empty());
        assert_eq!(plays_after(&[(1.0, 2.0)], 11.9), [(-10.9, -9.9)]);
        assert_eq!(plays_after(&[(3.12, 4.0)], 3.1), [(0.02, 0.9)]);

        assert!(out_after(&shown, 3.1));
        assert!(!out_after(&shown, 4.633));
        assert!(out_after(&late, 2.0));
        assert!(!out_after(&[], 0.0));

        let plays = [
            (0.0, 2.0),
            (0.0, f64::INFINITY),
            (3.5833, f64::INFINITY),
            (1.0, 3.1),
        ];
        assert_eq!(
            plays_after(&plays, 3.1),
            [
                (-3.1, -1.1),
                (-3.1, f64::INFINITY),
                (0.4833, f64::INFINITY),
                (-2.1, 0.0)
            ]
        );
    }

    #[test]
    fn a_hide_at_the_very_time_of_a_show_ends_that_show() {
        // Shown and hidden at 2 s: nothing plays. A hide before a show leaves it alone.
        assert!(play_windows(vec![(2.0, f64::INFINITY)], &[2.0]).is_empty());
        assert_eq!(
            play_windows(vec![(2.0, f64::INFINITY), (0.0, f64::INFINITY)], &[1.0]),
            vec![(0.0, 1.0), (2.0, f64::INFINITY)]
        );
    }

    #[test]
    fn an_effect_an_animation_event_hides_is_not_closed_at_the_start() {
        let config = json!({
            "effects": [{"effectPath": "P_fx_run"}],
            "endActions": [
                {"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                    "delay": 0.0, "duration": -1.0, "show": true, "mountPoint": 0},
                {"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                    "delay": 0.0, "duration": -1.0, "show": false,
                    "useEvent": true, "eventId": "DashEnd"},
            ],
        });
        // No `tmpObjects` at all: a perform may hold effects alone.
        let p = parse("X_SpdashL", &config).unwrap();
        assert_eq!(p.effects.len(), 1);
        assert_eq!(p.effects[0].plays, vec![(0.0, f64::INFINITY)]);
    }

    #[test]
    fn an_effect_rides_where_its_earliest_show_says() {
        let show = |delay: f64, mount: i64| {
            json!({"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                "delay": delay, "duration": 1.0, "show": true, "mountPoint": mount})
        };
        let config = json!({
            "tmpObjects": [],
            "effects": [{"effectPath": "P_fx_a"}],
            "endActions": [show(5.0, 63), show(1.0, 62)],
        });
        let p = parse("X_Snapshot_m_1", &config).unwrap();
        assert_eq!(p.effects[0].mount, 62);
        assert_eq!(p.effects[0].plays, vec![(1.0, 2.0), (5.0, 6.0)]);
    }

    #[test]
    fn every_show_of_an_effect_is_a_play_of_its_own() {
        let act = |delay: f64, lasts: f64, show: bool| {
            json!({"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                "delay": delay, "duration": lasts, "show": show, "mountPoint": 0})
        };
        let plays = |actions: Vec<Value>| {
            let config = json!({"effects": [{"effectPath": "P_fx_a"}], "endActions": actions});
            parse("X_Snapshot_m_1", &config).unwrap().effects[0]
                .plays
                .clone()
        };
        // Open-ended shows overlap for good; the second still starts the effect again.
        assert_eq!(
            plays(vec![act(1.0, -1.0, true), act(5.0, -1.0, true)]),
            vec![(1.0, f64::INFINITY), (5.0, f64::INFINITY)]
        );
        assert_eq!(
            plays(vec![act(0.0, 2.0, true), act(1.0, 2.0, true)]),
            vec![(0.0, 2.0), (1.0, 3.0)]
        );
        // A hide ends what was showing, not what shows after it.
        assert_eq!(
            plays(vec![
                act(0.0, -1.0, true),
                act(2.0, -1.0, false),
                act(3.0, -1.0, true)
            ]),
            vec![(0.0, 2.0), (3.0, f64::INFINITY)]
        );
    }

    #[test]
    fn an_effect_an_event_shows_plays_only_at_a_time_its_config_gives() {
        let show = |actor: i64, delay: f64| {
            json!({"$type": "EffectPlayActData", "actorIndex": actor, "attachedActorType": 1,
                "delay": delay, "duration": -1.0, "show": true, "mountPoint": 0,
                "useEvent": true, "eventId": "HorseBreak"})
        };
        let config = json!({
            "effects": [{"effectPath": "P_fx_timed"}, {"effectPath": "P_fx_untimed"}],
            "endActions": [show(0, 3.5), show(1, 0.0)],
        });
        let p = parse("X_SpdashL", &config).unwrap();
        assert_eq!(p.effects.len(), 1);
        assert_eq!(p.effects[0].prefab, "P_fx_timed");
        assert_eq!(p.effects[0].plays, vec![(3.5, f64::INFINITY)]);
    }

    #[test]
    fn effects_spread_over_phases_are_not_put_on_one_clip() {
        let show = |delay: f64| {
            json!({"$type": "EffectPlayActData", "actorIndex": 0, "attachedActorType": 1,
                "delay": delay, "duration": -1.0, "show": true, "mountPoint": 0})
        };
        let config = json!({
            "effects": [{"effectPath": "P_fx_a"}],
            "startActions": [show(1.0)],
            "endActions": [json!({"$type": "EffectPlayActData", "actorIndex": 0,
                "attachedActorType": 1, "delay": 0.0, "show": false})],
        });
        assert!(parse("Fix_long", &config).is_none());
    }

    #[test]
    fn a_render_effect_is_told_from_a_particle_one() {
        let show = |i: usize, vfx: bool| {
            json!({"$type": "EffectPlayActData", "actorIndex": i, "attachedActorType": 1,
                "delay": 0.0, "duration": -1.0, "show": true, "mountPoint": 0, "isVFX": vfx})
        };
        let config = json!({
            "effects": [{"effectPath": "P_fx_a"}, {"effectPath": "P_fx_b_asset"}],
            "endActions": [show(0, false), show(1, true)],
        });
        let perform = parse("Tang_Spidle2", &config).expect("a perform");
        let render: Vec<(&str, bool)> = perform
            .effects
            .iter()
            .map(|e| (e.prefab.as_str(), e.render))
            .collect();
        assert_eq!(render, [("P_fx_a", false), ("P_fx_b_asset", true)]);
    }

    #[test]
    fn a_tint_is_the_alpha_of_a_gradient_over_the_seconds_of_its_effect() {
        let gradient = |keys: &[(u32, f64)], mode: i64| {
            let mut g = serde_json::Map::new();
            g.insert("m_NumAlphaKeys".into(), json!(keys.len()));
            g.insert("m_NumColorKeys".into(), json!(2));
            g.insert("m_Mode".into(), json!(mode));
            for (i, (at, a)) in keys.iter().enumerate() {
                g.insert(format!("atime{i}"), json!(at));
                g.insert(
                    format!("key{i}"),
                    json!({"r": 0.5, "g": 0.5, "b": 0.5, "a": a}),
                );
            }
            Value::Object(g)
        };
        let asset = json!({"data": {"duration": 10.0, "customCurves": [
            {"propertyName": "_TintColor",
             "gradient": gradient(&[(0, 0.0), (13107, 0.0), (65535, 1.0)], 0)},
            {"propertyName": "_Opaque", "gradient": gradient(&[(0, 1.0), (65535, 1.0)], 0)},
            {"propertyName": "_Stepped", "gradient": gradient(&[(0, 1.0), (32768, 0.0)], 1)},
            {"propertyName": "", "gradient": gradient(&[(0, 0.0)], 0)},
            {"propertyName": "_NoGradient"},
        ]}});
        let got = tints(&asset);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].property, "_TintColor");
        assert!(!got[0].fixed);
        let near = |a: [f64; 2], b: [f64; 2]| (a[0] - b[0]).abs() < 1e-3 && a[1] == b[1];
        assert!(near(got[0].alpha[1], [2.0, 0.0]));
        assert!(near(got[0].alpha[2], [10.0, 1.0]));
        assert_eq!(got[1].property, "_Stepped");
        assert!(got[1].fixed);
        // Without a length there are no seconds to put the keys at.
        assert!(tints(&json!({"data": {"duration": 0.0, "customCurves": []}})).is_empty());
        assert!(tints(&json!({})).is_empty());
    }

    #[test]
    fn an_effect_named_for_a_node_rides_on_it() {
        let nodes = [
            "Root/Bip001",
            "Root/acc_m_cup_a_01_jnt",
            "Root/a_01_jnt",
            "jnt",
            "Root/Tip",
        ];
        let on = |effect: &str| named_mount(effect, nodes.into_iter());
        assert_eq!(
            on("p_fx_jsspsi_sit_sp_acc_m_cup_a_01_jnt").as_deref(),
            Some("acc_m_cup_a_01_jnt")
        );
        assert_eq!(
            on("P_fx_jsspsi_dash_sp_bip001_jnt").as_deref(),
            Some("Bip001")
        );
        assert_eq!(on("p_fx_jsspsi_dash_sp_start_06"), None);
        assert_eq!(on("p_fx_tip"), None);
    }

    #[test]
    fn a_variant_goes_by_the_name_of_its_clips() {
        let clips = [
            "A_actor_minghe_relax_sp_02",
            "A_actor_ming_idle",
            "A_actor_purrchena_idle",
        ];
        let name = |id: &str| actor_name(clips.into_iter(), id);
        assert_eq!(name("chr_0037_minghe").as_deref(), Some("minghe"));
        assert_eq!(name("chr_0037_minghe02").as_deref(), Some("minghe"));
        assert_eq!(name("chr_0038_purrche").as_deref(), Some("purrchena"));
        assert_eq!(
            name("chr_0030_zhuangfy_ult").as_deref(),
            Some("zhuangfy_ult")
        );
        assert_eq!(
            actor_name(
                ["A_actor_zhuangfy_idle"].into_iter(),
                "chr_0030_zhuangfy_ult"
            )
            .as_deref(),
            Some("zhuangfy")
        );
        assert_eq!(name("chr_0001"), None);
    }

    #[test]
    fn a_sided_object_stays_out_of_the_other_dash() {
        assert!(other_side(Some("DashR"), "sprint_dash_sp_l"));
        assert!(!other_side(Some("DashL"), "sprint_dash_sp_l"));
        assert!(!other_side(Some("DashR"), "relax_sp_01"));
        assert!(!other_side(Some("Idle"), "sprint_dash_sp_r"));
        assert!(!other_side(None, "sprint_dash_sp_l"));
    }

    #[test]
    fn a_held_weapon_is_read_from_its_own_folder() {
        let config = json!({
            "tmpObjects": [{"tmpObjectPath": "Weapons/wpn_misc_0013"}],
            "loopActions": [show(0, 0.0, -1.0, 62)],
        });
        let p = parse("X_Snapshot_s_1", &config).unwrap();
        assert_eq!(p.attachments[0].folder, "weapons");
        assert_eq!(p.attachments[0].prefab, "wpn_misc_0013");
        assert_eq!(mount_node(p.attachments[0].mount), Some("wep_L"));
        assert_eq!(mount_node(0), Some(""));
        assert_eq!(mount_node(85), None);
        // One character's slot is no other's.
        assert_eq!(mount_node(152), None);
        assert_eq!(matched_mount_node(152), Some("wpn_L_slot_01"));
        assert_eq!(matched_mount_node(62), Some("wep_L"));
        assert_eq!(matched_mount_node(85), None);
    }

    #[test]
    fn the_kind_is_the_name_without_the_character() {
        assert_eq!(
            kind_for("Jsspsi_SpdashL", "jsspsi").as_deref(),
            Some("SpdashL")
        );
        assert_eq!(kind_for("SitSp_Jsspsi", "jsspsi").as_deref(), Some("SitSp"));
        assert_eq!(
            kind_for("Jsspsi_Snapshot_m_1", "jsspsi").as_deref(),
            Some("Snapshot_m_1")
        );
        assert_eq!(kind_for("Liino_Spidle2", "jsspsi"), None);
        assert_eq!(
            kind_for("Vertical_Rope", "rope").as_deref(),
            Some("Vertical")
        );
    }

    #[test]
    fn a_perform_names_its_clip_by_animation_then_by_kind() {
        assert_eq!(clip_suffixes("Spidle2", None), ["relax_sp_02"]);
        assert_eq!(clip_suffixes("Spidle02", None), ["relax_sp_02"]);
        assert_eq!(clip_suffixes("Spidle", None), ["relax_sp_01"]);
        assert_eq!(clip_suffixes("Spidle", Some("SpIdle02")), ["relax_sp_02"]);
        assert_eq!(clip_suffixes("SitSp", Some("SitSp")), ["interact_sit_sp"]);
        assert_eq!(
            clip_suffixes("Snapshot_m_1", Some("Snapshot_m_1")),
            ["interact_camera_01"]
        );
        assert_eq!(clip_suffixes("SpdashL", None), ["sprint_dash_sp_l"]);
        assert_eq!(clip_suffixes("Dead", None), ["battle_dead"]);
        assert_eq!(clip_suffixes("Blow", None), ["battle_blown_end"]);
        assert!(clip_suffixes("Dead2", None).is_empty());
        assert_eq!(clip_suffixes("Spidle", Some("Blow")), ["relax_sp_01"]);
        assert_eq!(
            clip_suffixes("Spdash", None),
            ["sprint_dash_sp_l", "sprint_dash_sp_r"]
        );
        assert_eq!(clip_suffixes("toRelax", None), ["idle_to_relax"]);
        assert_eq!(clip_suffixes("RelaxLoop", None), ["relax_loop"]);
        assert_eq!(clip_suffixes("React", None), ["relax_react"]);
        assert_eq!(clip_suffixes("Spidle2", Some("DrawStart")), ["relax_sp_02"]);
        assert!(clip_suffixes("ToNormal", None).is_empty());
    }
}
