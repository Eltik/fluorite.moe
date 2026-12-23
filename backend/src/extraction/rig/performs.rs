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
}

#[derive(Debug, Clone, PartialEq)]
pub struct Perform {
    /// File name without `CharIntPerform_` and `.json`.
    pub name: String,
    /// The character animation the perform plays itself, if it does.
    pub anim: Option<String>,
    pub attachments: Vec<Attachment>,
}

fn num(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn int(v: &Value, key: &str) -> i64 {
    v.get(key).and_then(Value::as_i64).unwrap_or(0)
}

/// The perform of one config file; `None` when it shows no attachment.
///
/// The phases are read as one timeline from the start of the clip: every per-character
/// perform with attachments keeps its actions in a single phase.
#[must_use]
pub fn parse(name: &str, config: &Value) -> Option<Perform> {
    let prefabs: Vec<Option<(&str, &'static str)>> = config
        .get("tmpObjects")?
        .as_array()?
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
            } else {
                hides.push(at);
            }
        }
        let shown = shown_track(windows, &hides);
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
        });
    }
    (!attachments.is_empty()).then(|| Perform {
        name: name.to_string(),
        anim,
        attachments,
    })
}

/// The step track of an object's show windows `(from, to)`: shown while any window is open
/// (two shows of one object overlap in the game's own configs), a hide closing every window
/// opened before it.
fn shown_track(mut windows: Vec<(f64, f64)>, hides: &[f64]) -> Vec<[f64; 2]> {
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

/// Every perform with attachments below `dir`, sorted by name, and how many config files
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

/// The character node a numbered mount point of the game stands for. The numbers are an
/// enum in the game's code that no table spells out; these are the ones the performs use,
/// matched to nodes by where Warfarin's Studio hangs the same objects.
#[must_use]
pub fn mount_node(mount: i64) -> Option<&'static str> {
    Some(match mount {
        0 => "",
        62 => "wep_L",
        63 => "wep_R",
        152 => "wpn_L_slot_01",
        153 => "wpn_R_slot_03",
        157 => "wpn_L_slot_02",
        170 => "Bip001_Head",
        174 => "wpn_R_slot_01",
        175 => "wpn_R_slot_02",
        _ => return None,
    })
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
    if by_anim.is_empty() {
        known(kind)
    } else {
        by_anim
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
        let b = &p.attachments[1];
        assert_eq!(b.shown, vec![[0.0, 0.0], [1.5, 1.0], [3.5, 0.0]]);
        assert_eq!(b.state, Some(("Hold".into(), 1.5)));
        assert_eq!(b.mount, 63);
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
