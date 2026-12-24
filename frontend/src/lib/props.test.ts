import { describe, expect, test } from "bun:test";
import {
	type DecoIndex,
	decoClip,
	decoClipFiles,
	decoFree,
	decoGate,
	decoShown,
	decoTint,
	decoVisibility,
	leftBehind,
	nodeName,
	ownClipTime,
	parseDecoIndex,
	parseWeaponInfo,
	propClipTime,
	propClockStep,
	sampleTrack,
	type WeaponInfo,
	weaponVisible,
} from "@/lib/props";

const WEAPON_RAW = {
	format: 1,
	id: "chr_0005_chen",
	weapon: "wpn_sword_0015",
	rule: "signature",
	type: "Sword",
	rarity: 6,
	glb: "weapon/wpn_sword_0015.glb",
	mounts: [{ node: "wep_R", scale: 1 }, { node: "", scale: 2 }, { node: "x" }],
	unresolvedMounts: [],
	clips: {
		"a_actor_chen_ui_overview_to_weapon.glb": [
			[0.3749, 1],
			[0, 0],
		],
		"a_actor_chen_ui_overview_weapon_loop.glb": [[0, 1]],
		"a_actor_chen_ui_weapon_to_overview.glb": [
			[0, 1],
			[1.0907, 0],
		],
		junk: "nope",
	},
	hideWeapon: ["a_actor_chen_interact_camera_01.glb"],
	wipe: {},
};

const weapon = parseWeaponInfo(WEAPON_RAW) as WeaponInfo;

describe("parseWeaponInfo", () => {
	test("keeps the mounts with a node and sorts the tracks", () => {
		expect(weapon.glb).toBe("weapon/wpn_sword_0015.glb");
		expect(weapon.mounts).toEqual([
			{ node: "wep_R", scale: 1 },
			{ node: "x", scale: 1 },
		]);
		expect(weapon.clips["a_actor_chen_ui_overview_to_weapon.glb"]).toEqual([
			[0, 0],
			[0.3749, 1],
		]);
		expect(weapon.clips.junk).toBeUndefined();
		expect(weapon.hideWeapon).toEqual(["a_actor_chen_interact_camera_01.glb"]);
	});

	test("tolerates a missing GLB", () => {
		expect(parseWeaponInfo({ id: "x", glb: null })?.glb).toBeNull();
		expect(parseWeaponInfo(null)).toBeNull();
	});
});

describe("sampleTrack", () => {
	test("steps at each key and holds the first value before the start", () => {
		const t: [number, number][] = [
			[0.5, 1],
			[2, 0],
		];
		expect(sampleTrack(t, 0)).toBe(1);
		expect(sampleTrack(t, 0.5)).toBe(1);
		expect(sampleTrack(t, 1.9)).toBe(1);
		expect(sampleTrack(t, 2)).toBe(0);
		expect(sampleTrack(t, 10)).toBe(0);
	});
});

describe("weaponVisible", () => {
	test("follows the clip's track", () => {
		const clip = "a_actor_chen_ui_overview_to_weapon.glb";
		expect(weaponVisible(weapon, clip, "ui", 0.1)).toBe(false);
		expect(weaponVisible(weapon, clip, "ui", 0.4)).toBe(true);
		expect(
			weaponVisible(weapon, "a_actor_chen_ui_weapon_to_overview.glb", "ui", 2),
		).toBe(false);
	});

	test("hides it for untracked menu clips and `hideWeapon` clips", () => {
		expect(
			weaponVisible(weapon, "a_actor_chen_ui_overview_loop.glb", "ui", 1),
		).toBe(false);
		expect(
			weaponVisible(
				weapon,
				"a_actor_chen_interact_camera_01.glb",
				"interact",
				1,
			),
		).toBe(false);
		expect(weaponVisible(weapon, null, null, 0)).toBe(false);
	});

	test("shows it for battle clips", () => {
		expect(
			weaponVisible(weapon, "a_actor_chen_battle_attack_01.glb", "battle", 0),
		).toBe(true);
	});
});

const DECO_RAW = {
	format: 1,
	id: "chr_0004_pelica",
	items: [
		{
			n: 1,
			prefab: "chr_0004_pelica_deco_1",
			file: "1.glb",
			mount: "IK_Weapon_R_001",
			kind: "deco",
			meshes: 1,
		},
		{
			n: 2,
			prefab: "chr_0004_pelica_deco_2",
			file: null,
			mount: "",
			kind: "deco",
			meshes: 1,
		},
		{ prefab: "no n" },
	],
	clips: {
		"a_actor_pelica_ui_overview_loop.glb": {
			"1": { visible: { Mesh_all: [[0, 1]] } },
			"2": { visible: { Mesh_all: [[0, 1]] } },
		},
		"a_actor_pelica_ui_relax_loop.glb": {
			"1": { visible: { Mesh_all: [[0, 0]] } },
		},
		"a_actor_pelica_ui_overview_to_weapon.glb": {
			"1": {
				visible: {
					"Mesh_all/lod0/part": [
						[0, 1],
						[1.5, 0],
					],
				},
			},
		},
	},
};

const deco = parseDecoIndex(DECO_RAW) as DecoIndex;

describe("parseDecoIndex / decoVisibility", () => {
	test("keeps items with a number and their mounts", () => {
		expect(deco.items).toHaveLength(2);
		expect(deco.items[0]).toMatchObject({
			n: 1,
			file: "1.glb",
			mount: "IK_Weapon_R_001",
		});
		expect(deco.items[1]).toMatchObject({ n: 2, file: null, mount: "" });
	});

	test("carries the effects a clip plays, and none when the index has none", () => {
		expect(deco.fx).toEqual({});
		const withFx = parseDecoIndex({
			...DECO_RAW,
			fx: {
				"a.glb": [
					{ effect: "fx-a.glb", plays: [[0.5, null]], on: 1, mount: "tip" },
				],
			},
		}) as DecoIndex;
		expect(withFx.fx["a.glb"]).toHaveLength(1);
		expect(withFx.fx["a.glb"][0]).toMatchObject({
			effect: "fx-a.glb",
			plays: [[0.5, null]],
			on: 1,
			mount: "tip",
		});
	});

	test("a tint fades a prop by the gradient of the play that started last", () => {
		expect(deco.tints).toEqual({});
		const tinted = parseDecoIndex({
			...DECO_RAW,
			tints: {
				"a.glb": [
					{
						on: 1,
						plays: [
							[1, 9],
							[20, null],
						],
						property: "_TintColor",
						alpha: [
							[2, 0],
							[4, 1],
							[6, 1],
							[7, 0],
						],
						fixed: false,
					},
					{ on: 1, plays: [[0, null]], property: "_Other", alpha: [[0, 0]] },
					{ on: 1, plays: [], property: "_TintColor", alpha: [[0, 0]] },
					{ on: 1, plays: [[0, null]], property: "_TintColor" },
				],
			},
		}) as DecoIndex;
		expect(tinted.tints["a.glb"]).toHaveLength(2);
		const [one, two] = tinted.items;
		const at = (time: number) => decoTint(tinted, one, "a.glb", time);
		// Before its play the material is its own; then the first key holds.
		expect(at(0.5)).toBe(1);
		expect(at(1)).toBe(0);
		expect(at(3)).toBe(0);
		expect(at(4)).toBeCloseTo(0.5);
		expect(at(6)).toBe(1);
		expect(at(7.5)).toBeCloseTo(0.5);
		expect(at(8.5)).toBe(0);
		// Stopped: what the material had is put back; the next play starts over.
		expect(at(9)).toBe(1);
		expect(at(21)).toBe(0);
		expect(at(30)).toBe(0);
		expect(decoTint(tinted, two, "a.glb", 3)).toBe(1);
		expect(decoTint(tinted, one, "b.glb", 3)).toBe(1);
		expect(decoTint(tinted, one, null, 3)).toBe(1);
		expect(decoTint(tinted, one, "a.glb", 3, "_Other")).toBe(0);
	});

	test("a stepped tint takes each key's value up to that key", () => {
		const stepped = parseDecoIndex({
			...DECO_RAW,
			tints: {
				"a.glb": [
					{
						on: 1,
						plays: [[0, null]],
						property: "_TintColor",
						alpha: [
							[1, 0.2],
							[2, 0.8],
						],
						fixed: true,
					},
				],
			},
		}) as DecoIndex;
		const at = (time: number) =>
			decoTint(stepped, stepped.items[0], "a.glb", time);
		expect(at(0.5)).toBe(0.2);
		expect(at(1.5)).toBe(0.8);
		expect(at(5)).toBe(0.8);
	});

	test("resolves per-node visibility at a time", () => {
		const [one, two] = deco.items;
		expect(
			decoVisibility(deco, one, "a_actor_pelica_ui_overview_loop.glb", 1),
		).toEqual({ Mesh_all: true });
		expect(
			decoVisibility(deco, one, "a_actor_pelica_ui_relax_loop.glb", 1),
		).toEqual({ Mesh_all: false });
		expect(
			decoVisibility(deco, one, "a_actor_pelica_ui_overview_to_weapon.glb", 2),
		).toEqual({ "Mesh_all/lod0/part": false });
		// Listed clip, item not mentioned: hidden.
		expect(
			decoVisibility(deco, two, "a_actor_pelica_ui_relax_loop.glb", 1),
		).toEqual({});
		// Unlisted clip: hidden.
		expect(
			decoVisibility(deco, one, "a_actor_pelica_battle_loop.glb", 0),
		).toEqual({});
		expect(decoVisibility(deco, one, null, 0)).toEqual({});
	});

	test("nodeName takes the last path segment", () => {
		expect(nodeName("Mesh_all/lod0/part")).toBe("part");
		expect(nodeName("Mesh_all")).toBe("Mesh_all");
	});
});

// chr_0025_ardelia's sheep: no mount, no visibility track, placed and hidden
// by the clips of its own animator.
const COMPANION = parseDecoIndex({
	id: "chr_0025_ardelia",
	items: [
		{ n: 1, prefab: "chr_0025_ardelia_deco_1", file: "1.glb", mount: "" },
		{ n: 2, prefab: "chr_0025_ardelia_deco_2", file: "2.glb", mount: "" },
	],
	clips: {
		"loop.glb": {
			"1": { visible: {}, clip: "clips/1/sheep_loop.glb", loop: true },
		},
		"start.glb": {
			"1": { visible: {}, clip: "clips/1/sheep_start.glb", loop: false },
			"2": { visible: { Mesh_all: [[0, 0]] }, clip: "clips/2/off.glb" },
		},
		"relax.glb": {
			"1": { visible: {}, clip: "clips/1/sheep_loop.glb", loop: true },
			"2": { visible: {}, clip: 7 },
		},
	},
}) as DecoIndex;

describe("a prop's own clips", () => {
	const [sheep, other] = COMPANION.items;

	test("names the clip a prop plays during a character clip", () => {
		expect(decoClip(COMPANION, sheep, "loop.glb")).toEqual({
			file: "clips/1/sheep_loop.glb",
			loop: true,
			at: 0,
			synced: false,
		});
		expect(decoClip(COMPANION, sheep, "start.glb")?.loop).toBe(false);
		// A missing loop flag plays once.
		expect(decoClip(COMPANION, other, "start.glb")?.loop).toBe(false);
		expect(decoClip(COMPANION, other, "loop.glb")).toBeNull();
		expect(decoClip(COMPANION, other, "relax.glb")).toBeNull();
		expect(decoClip(COMPANION, sheep, "battle.glb")).toBeNull();
		expect(decoClip(COMPANION, sheep, null)).toBeNull();
	});

	test("lists each clip file of a prop once", () => {
		expect(decoClipFiles(COMPANION, sheep).sort()).toEqual([
			"clips/1/sheep_loop.glb",
			"clips/1/sheep_start.glb",
		]);
		expect(decoClipFiles(COMPANION, other)).toEqual(["clips/2/off.glb"]);
		expect(decoClipFiles(deco, deco.items[0])).toEqual([]);
	});

	test("a prop with a clip and no tracked node is shown; tracked nodes decide otherwise", () => {
		expect(decoShown({}, true)).toBe(true);
		expect(decoShown({}, false)).toBe(false);
		expect(decoShown({ Mesh_all: false }, true)).toBe(false);
		expect(decoShown({ Mesh_all: true }, false)).toBe(true);
		expect(decoShown({ a: false, b: true }, false)).toBe(true);
	});

	test("a looping prop clip wraps, a one-shot holds its last frame", () => {
		expect(propClipTime(1, 2.5, true)).toBe(1);
		expect(propClipTime(6, 2.5, true)).toBe(1);
		expect(propClipTime(6, 2.5, false)).toBe(2.5);
		expect(propClipTime(-1, 2.5, true)).toBe(0);
		expect(propClipTime(1, 0, true)).toBe(0);
		expect(propClipTime(Number.NaN, 2.5, false)).toBe(0);
	});
});

describe("a prop that differs between states sharing one clip", () => {
	const PLATFORM = parseDecoIndex({
		format: 1,
		id: "chr_0034_typhoea",
		items: [{ n: 1, prefab: "p", file: "1.glb", mount: "wep_R" }],
		clips: {
			"raw.glb": { "1": { visible: {}, clip: "clips/1/raw.glb", loop: true } },
		},
		states: {
			"Document.DocumentIdle": {
				"1": { visible: {}, clip: "clips/1/idle.glb", loop: true },
			},
			"Weapon.WeaponIdle": { "1": { visible: { Mesh_all: [[0, 1]] } } },
		},
	}) as DecoIndex;
	const [platform] = PLATFORM.items;

	test("the state is asked, not the clip", () => {
		expect(
			decoClip(PLATFORM, platform, "idle.glb", "Document.DocumentIdle"),
		).toMatchObject({ file: "clips/1/idle.glb", loop: true });
		expect(
			decoClip(PLATFORM, platform, "idle.glb", "Overview.OverviewIdle"),
		).toBeNull();
		expect(
			decoVisibility(
				PLATFORM,
				platform,
				"idle.glb",
				0,
				"Overview.OverviewIdle",
			),
		).toEqual({});
		expect(
			decoVisibility(PLATFORM, platform, "w.glb", 0, "Weapon.WeaponIdle"),
		).toEqual({ Mesh_all: true });
	});

	test("a clip played outside the menu, and an export without states, go by clip", () => {
		expect(decoClip(PLATFORM, platform, "idle.glb")).toBeNull();
		expect(decoClip(PLATFORM, platform, "raw.glb")?.file).toBe(
			"clips/1/raw.glb",
		);
		expect(
			decoClip(PLATFORM, platform, "raw.glb", "Overview.OverviewIdle"),
		).toBeNull();
		const [sheep] = COMPANION.items;
		expect(COMPANION.states).toBeNull();
		expect(
			decoClip(COMPANION, sheep, "loop.glb", "Overview.OverviewIdle")?.file,
		).toBe("clips/1/sheep_loop.glb");
	});

	test("clips named only by a state are still fetched", () => {
		expect(decoClipFiles(PLATFORM, platform).sort()).toEqual([
			"clips/1/idle.glb",
			"clips/1/raw.glb",
		]);
	});
});

describe("a prop's own clock", () => {
	test("moves with the character's clip time", () => {
		expect(propClockStep(1, 1.25, 2.5, true)).toBeCloseTo(0.25);
		expect(propClockStep(1, 1, 2.5, true)).toBe(0);
	});

	test("carries on when the character's loop wraps", () => {
		// 2.4 s → 0.1 s of a 2.5 s loop is 0.2 s passing, not 2.3 s back.
		expect(propClockStep(2.4, 0.1, 2.5, true)).toBeCloseTo(0.2);
		// Deepfin's 3.15 s prop loop under a 2.5 s idle: no jump at the wrap.
		let clock = 0;
		let previous: number | null = null;
		for (const t of [0, 1, 2, 2.4, 0.1, 1.1]) {
			clock += propClockStep(previous, t, 2.5, true);
			previous = t;
		}
		expect(clock).toBeCloseTo(3.6);
		expect(propClipTime(clock, 3.15, true)).toBeCloseTo(0.45);
	});

	test("a step from or to a time that is not a number has no length", () => {
		expect(propClockStep(Number.NaN, 1.5, 2.5, true)).toBe(0);
		expect(propClockStep(1, Number.NaN, 2.5, false)).toBe(0);
	});

	test("follows a seek back, and a clip that does not loop", () => {
		expect(propClockStep(2, 1.5, 2.5, true)).toBeCloseTo(-0.5);
		expect(propClockStep(2.4, 0.1, 2.5, false)).toBeCloseTo(-2.3);
	});

	test("starts from the new clip's time when the character changes clip", () => {
		expect(propClockStep(null, 0.3, 2.5, true)).toBe(0.3);
		expect(propClockStep(null, -1, 2.5, true)).toBe(0);
	});
});

// chr_0036_jsspsi: a teapot the game brings out for the length of one clip,
// and a brush that is out for part of another and starts its own clip late.
const ATTACHED = parseDecoIndex({
	id: "chr_0036_jsspsi",
	items: [
		{ n: 1, prefab: "pot", file: "1.glb", mount: "", kind: "attachment" },
		{ n: 2, prefab: "brush", file: "2.glb", mount: "", kind: "attachment" },
	],
	clips: {
		"sit.glb": {
			"1": {
				visible: {},
				shown: [
					[0, 1],
					[16.667, 0],
				],
				clip: "clips/1/pot_sit.glb",
				loop: false,
			},
		},
		"pose.glb": {
			"2": {
				visible: {},
				shown: [
					[0, 0],
					[1.5, 1],
				],
				at: 1.5,
				clip: "clips/2/brush_pose.glb",
			},
			"1": {
				visible: {},
				shown: [[0, 1]],
			},
		},
	},
	states: {},
}) as DecoIndex;

describe("attachments", () => {
	const [pot, brush] = ATTACHED.items;

	test("show inside their window of the clip that brings them out", () => {
		expect(decoGate(ATTACHED, pot, "sit.glb", 3)).toBe(true);
		expect(decoGate(ATTACHED, pot, "sit.glb", 16.7)).toBe(false);
		expect(decoGate(ATTACHED, brush, "pose.glb", 1)).toBe(false);
		expect(decoGate(ATTACHED, brush, "pose.glb", 2)).toBe(true);
		// Another clip, no clip, or a menu state: no window, so hidden like
		// any prop the clip does not name.
		expect(decoGate(ATTACHED, brush, "sit.glb", 2)).toBeNull();
		expect(decoGate(ATTACHED, pot, null, 0)).toBeNull();
		expect(decoGate(ATTACHED, pot, "sit.glb", 3, "Overview.Idle")).toBeNull();
		expect(decoShown({}, false, null)).toBe(false);
	});

	test("an open window shows one that plays no clip, a closed one hides one that does", () => {
		expect(decoClip(ATTACHED, pot, "pose.glb")).toBeNull();
		expect(decoShown({}, false, true)).toBe(true);
		expect(decoShown({}, true, false)).toBe(false);
		expect(decoShown({ Mesh: false }, true, true)).toBe(false);
		expect(decoShown({ Mesh: true }, true, false)).toBe(false);
		// A deco prop has no window and keeps its own rule.
		expect(decoShown({}, true)).toBe(true);
		expect(decoShown({}, false)).toBe(false);
	});

	test("say when they let go of the character, and stand from then where it left them", () => {
		const read = parseDecoIndex({
			format: 1,
			items: [
				{ n: 1, prefab: "horse", mount: "", file: "1.glb" },
				{ n: 2, prefab: "cup", mount: "", file: "2.glb" },
			],
			clips: {
				"dash.glb": {
					"1": { visible: {}, shown: [[0, 1]], free: 0.2333 },
					"2": { visible: {}, shown: [[0, 1]], free: -2 },
				},
				"sit.glb": { "1": { visible: {}, shown: [[0, 1]], free: "soon" } },
			},
		});
		if (!read) throw new Error("no index");
		const [horse, cup] = read.items;
		expect(decoFree(read, horse, "dash.glb")).toBe(0.2333);
		expect(decoFree(read, cup, "dash.glb")).toBe(0);
		expect(decoFree(read, horse, "sit.glb")).toBeNull();
		expect(decoFree(read, horse, null)).toBeNull();

		// The character covers 2 units a second along z, 1 along x.
		const travel = (time: number) => [time, 0, 2 * time] as const;
		// In place: nothing until it lets go, then behind by what was covered since.
		expect(leftBehind(travel, 0.5, 1, false)).toEqual([0, 0, 0]);
		expect(leftBehind(travel, 1, 1, false)).toEqual([0, 0, 0]);
		expect(leftBehind(travel, 3, 1, false)).toEqual([-2, 0, -4]);
		// A time that is not a number leaves it on its mount.
		const held = (t: number): [number, number, number] => [
			0,
			0,
			Number.isFinite(t) ? 4 * t : 0,
		];
		expect(leftBehind(held, Number.NaN, 1, false)).toEqual([0, 0, 0]);
		// Travelling: carried along until it lets go, left there after.
		expect(leftBehind(travel, 0.5, 1, true)).toEqual([0.5, 0, 1]);
		expect(leftBehind(travel, 3, 1, true)).toEqual([1, 0, 2]);
	});

	test("play their own clip off the character's clip time", () => {
		const own = decoClip(ATTACHED, brush, "pose.glb");
		expect(own).toEqual({
			file: "clips/2/brush_pose.glb",
			loop: false,
			at: 1.5,
			synced: true,
		});
		if (!own) throw new Error("no clip");
		// Its own clock is ignored; the character's time minus the delay counts.
		expect(ownClipTime(own, 40, 1, 3)).toBe(0);
		expect(ownClipTime(own, 40, 2.5, 3)).toBeCloseTo(1);
		expect(ownClipTime(own, 40, 9, 3)).toBe(3);
		// The character's loop wrapping restarts it.
		expect(ownClipTime(own, 40, 1.6, 3)).toBeCloseTo(0.1);
		// One that began in the clip before is that far along at the start.
		const read = parseDecoIndex({
			format: 1,
			items: [{ n: 1, prefab: "p", mount: "", file: "1.glb" }],
			clips: {
				"end.glb": {
					"1": { visible: {}, shown: [[0, 1]], at: -3.1, clip: "c.glb" },
				},
			},
		});
		if (!read) throw new Error("no index");
		expect(decoClip(read, read.items[0], "end.glb")?.at).toBe(-3.1);
		const carried = { ...own, at: -3.1 };
		expect(ownClipTime(carried, 40, 0, 5)).toBeCloseTo(3.1);
		expect(ownClipTime(carried, 40, 0.5, 5)).toBeCloseTo(3.6);
		expect(ownClipTime(carried, 40, 4, 5)).toBe(5);
		const sheep = decoClip(COMPANION, COMPANION.items[0], "loop.glb");
		if (!sheep) throw new Error("no clip");
		expect(ownClipTime(sheep, 3.6, 0.1, 3.15)).toBeCloseTo(0.45);
	});
});
