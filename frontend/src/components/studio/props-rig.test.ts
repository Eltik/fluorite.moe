import { describe, expect, test } from "bun:test";
import {
	AnimationClip,
	AnimationMixer,
	Group,
	Object3D,
	Vector3,
	VectorKeyframeTrack,
} from "three";
import {
	EffectsRig,
	type PoseSampler,
} from "@/components/studio/fx/effects-rig";
import type { LoadedModel } from "@/components/studio/load-model";
import { PropsRig } from "@/components/studio/props-rig";
import type { Curve, MinMaxCurve, MinMaxGradient } from "@/lib/fx/curves";
import type { SystemDoc } from "@/lib/fx/sim";
import { parseDecoIndex } from "@/lib/props";

/** A rig over a model without props, its effects swapped for a recorder. */
function rigged() {
	const rig = new PropsRig({
		content: new Group(),
		charscreen: null,
	} as unknown as LoadedModel);
	const steps: { time: number; sampled: boolean; pose: string }[] = [];
	const inner = rig as unknown as {
		effects: unknown;
		restep: boolean;
	};
	inner.effects = {
		warnings: [],
		update: (
			_clip: string | null,
			time: number,
			_on: boolean,
			sample: unknown,
			pose: string,
		) => {
			steps.push({ time, sampled: sample !== null, pose });
			return true;
		},
		dispose: () => {},
	};
	return { rig, steps, inner };
}

describe("props rig, stepping the effects", () => {
	test("a time already shown is not stepped again", () => {
		const { rig, steps } = rigged();
		rig.setSampler(() => {}, "inplace");
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(rig.update("clip", null, 1)).toBe(false);
		expect(steps).toHaveLength(1);
	});

	test("root motion switched at a time held still steps the effects again, with the new pose", () => {
		const { rig, steps } = rigged();
		rig.setSampler(() => {}, "inplace");
		rig.update("clip", null, 1);
		rig.setSampler(() => {}, "travel");
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(rig.update("clip", null, 1)).toBe(false);
		expect(steps.map((s) => s.pose.split("|")[0])).toEqual([
			"inplace",
			"travel",
		]);
	});

	test("a sampler that comes or goes at a time held still steps the effects again", () => {
		const { rig, steps } = rigged();
		rig.setSampler(null, "inplace");
		rig.update("clip", null, 1);
		rig.setSampler(() => {}, "inplace");
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(steps.map((s) => s.sampled)).toEqual([false, true]);
	});

	test("effects that arrive while the clip is held still are stepped once", () => {
		const { rig, steps, inner } = rigged();
		rig.update("clip", null, 1);
		inner.restep = true;
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(rig.update("clip", null, 1)).toBe(false);
		expect(steps).toHaveLength(2);
	});

	test("when the effects' loading settles, well or not, the clip held still is stepped again", async () => {
		for (const loading of [
			Promise.resolve(),
			Promise.reject(new Error("gone")),
		]) {
			const { rig, steps } = rigged();
			rig.update("clip", null, 1);
			(rig as unknown as { await(p: Promise<void>): void }).await(loading);
			await rig.effectsLoaded.catch(() => {});
			expect(rig.update("clip", null, 1)).toBe(true);
			expect(steps).toHaveLength(2);
		}
	});

	test("a state under the same clip is another pose to the effects", () => {
		const { rig, steps } = rigged();
		rig.update("clip", null, 1, "a");
		rig.update("clip", null, 1, "b");
		expect(steps[0].pose).not.toBe(steps[1].pose);
	});
});

describe("props rig, a prop that lets go of the character", () => {
	/** A prop shown over two clips; in "dash" it lets go one second in. */
	function ridden() {
		const stage = new Group();
		stage.scale.setScalar(0.5);
		const content = new Group();
		stage.add(content);
		const root = new Group();
		root.position.set(0, 1, 0);
		content.add(root);
		const item = { n: 1, prefab: "x", file: "x.glb", mount: "" };
		const deco = parseDecoIndex({
			format: 1,
			items: [item],
			clips: {
				"dash.glb": { "1": { visible: {}, shown: [[0, 1]], free: 1 } },
				"sit.glb": { "1": { visible: {}, shown: [[0, 1]] } },
			},
		});
		const rig = new PropsRig({
			content,
			charscreen: { deco, decoDir: "", weapon: null },
		} as unknown as LoadedModel);
		(rig as unknown as { decos: unknown[] }).decos = [
			{
				item,
				root,
				targets: new Map(),
				baseline: new Map(),
				effects: [],
				clips: new Map(),
				mixer: null,
				playing: null,
				clock: 0,
				home: root.position.clone(),
			},
		];
		// The game carries the character four world units a second along z.
		const travel = (time: number) => new Vector3(0, 0, 4 * time);
		return { rig, root, travel, content };
	}

	test("shown in place, the character stays and the prop falls behind from when it let go", () => {
		const { rig, root, travel } = ridden();
		rig.setTravel(travel, false);
		rig.update("dash.glb", null, 0.5);
		expect(root.position.toArray()).toEqual([0, 1, 0]);
		expect(rig.update("dash.glb", null, 1.5)).toBe(true);
		// Two world units behind, which is four in a frame half the size.
		expect(root.position.toArray()).toEqual([0, 1, -4]);
		rig.update("dash.glb", null, 1);
		expect(root.position.toArray()).toEqual([0, 1, 0]);
	});

	test("shown travelling, the prop rides along until it lets go and stays there", () => {
		const { rig, root, travel } = ridden();
		rig.setTravel(travel, true);
		rig.update("dash.glb", null, 0.5);
		expect(root.position.toArray()).toEqual([0, 1, 4]);
		rig.update("dash.glb", null, 3);
		expect(root.position.toArray()).toEqual([0, 1, 8]);
	});

	test("a prop that never lets go, a clip that goes nowhere, and props turned off leave it on its mount", () => {
		const { rig, root, travel } = ridden();
		rig.setTravel(travel, false);
		rig.update("dash.glb", null, 2);
		expect(root.position.z).toBe(-8);
		rig.update("sit.glb", null, 2);
		expect(root.position.toArray()).toEqual([0, 1, 0]);
		rig.update("dash.glb", null, 2);
		rig.setTravel(() => null, false);
		rig.update("dash.glb", null, 2.5);
		expect(root.position.toArray()).toEqual([0, 1, 0]);
		rig.setTravel(travel, false);
		rig.update("dash.glb", null, 2);
		expect(root.position.z).toBe(-8);
		rig.setEnabled(true, false);
		rig.update("dash.glb", null, 2);
		expect(root.position.toArray()).toEqual([0, 1, 0]);
	});

	test("a change of how the character is shown is seen at a time held still", () => {
		const { rig, root, travel } = ridden();
		rig.setTravel(travel, false);
		rig.update("dash.glb", null, 1.5);
		expect(root.position.z).toBe(-4);
		rig.setTravel(travel, false);
		expect(rig.update("dash.glb", null, 1.5)).toBe(false);
		rig.setTravel(travel, true);
		expect(rig.update("dash.glb", null, 1.5)).toBe(true);
		expect(root.position.z).toBe(8);
		rig.setTravel(null, true);
		expect(rig.update("dash.glb", null, 1.5)).toBe(true);
		expect(root.position.z).toBe(0);
	});

	test("a travel that fails or is not a number leaves the prop on its mount", () => {
		const { rig, root } = ridden();
		const warn = console.warn;
		console.warn = () => {};
		try {
			rig.setTravel(() => {
				throw new Error("no track");
			}, false);
			expect(() => rig.update("dash.glb", null, 3)).not.toThrow();
			expect(root.position.toArray()).toEqual([0, 1, 0]);
			rig.setTravel((t) => new Vector3(0, 0, t > 1 ? Number.NaN : 0), false);
			rig.update("dash.glb", null, 3);
			expect(root.position.toArray()).toEqual([0, 1, 0]);
		} finally {
			console.warn = warn;
		}
	});

	test("a prop on a bone stays on its bone: the bone already goes where the character does", () => {
		const { rig, root, travel, content } = ridden();
		const hand = new Object3D();
		content.add(hand);
		hand.add(root);
		for (const travelling of [false, true]) {
			rig.setTravel(travel, travelling);
			rig.update("dash.glb", null, 3);
			expect(root.position.toArray()).toEqual([0, 1, 0]);
		}
	});

	test("the walk along the clip puts the prop where each time has it, and back", () => {
		const { rig, root, travel } = ridden();
		rig.setTravel(travel, false);
		const seen: number[] = [];
		const inner = rig as unknown as {
			walk: PoseSampler;
			walkClip: string;
			walkState: null;
		};
		rig.setSampler((times, visit) => {
			for (const time of times) visit(time);
		});
		rig.update("dash.glb", null, 1.5);
		inner.walkClip = "dash.glb";
		inner.walkState = null;
		inner.walk([1, 2, 3], () => seen.push(root.position.z));
		expect(seen).toEqual([0, -8, -16]);
		expect(root.position.z).toBe(-4);
	});
});

describe("props rig, a prop that plays a clip of its own", () => {
	const flat: Curve = { m_Curve: [] };
	const constant = (scalar: number): MinMaxCurve => ({
		minMaxState: 0,
		scalar,
		minScalar: scalar,
		maxCurve: flat,
		minCurve: flat,
	});
	const white = { r: 1, g: 1, b: 1, a: 1 };

	/** A prop whose arm slides 3.15 units over a 3.15 s loop, particles left behind it. */
	function sliding() {
		const content = new Group();
		const root = new Group();
		const arm = new Object3D();
		arm.name = "arm";
		root.add(arm);
		content.add(root);
		const own = new AnimationClip("own", 3.15, [
			new VectorKeyframeTrack("arm.position", [0, 3.15], [0, 0, 0, 3.15, 0, 0]),
		]);
		const item = { n: 1, prefab: "x", file: "x.glb", mount: "" };
		const deco = {
			id: "d",
			items: [item],
			clips: {
				clip: { "1": { clip: "own.glb", loop: true, at: 0, visible: {} } },
			},
			states: null,
			fx: {},
			tints: {},
		};
		const rig = new PropsRig({
			content,
			charscreen: { deco, decoDir: "", weapon: null },
		} as unknown as LoadedModel);
		const inner = rig as unknown as { decos: unknown[]; effects: EffectsRig };
		inner.decos = [
			{
				item,
				root,
				targets: new Map(),
				baseline: new Map(),
				effects: [],
				clips: new Map([["own.glb", own]]),
				mixer: new AnimationMixer(root),
				playing: null,
				clock: 0,
				home: new Vector3(),
			},
		];
		const effects = new EffectsRig(content);
		const system: SystemDoc = {
			node: 0,
			lengthInSec: 5,
			looping: true,
			moveWithTransform: 1,
			randomSeed: 7,
			InitialModule: {
				maxNumParticles: 100,
				startLifetime: constant(0.5),
				startSpeed: constant(0),
				startSize: constant(1),
				startRotation: constant(0),
				startColor: {
					minMaxState: 0,
					maxColor: white,
					minColor: white,
				} as MinMaxGradient,
				gravityModifier: constant(0),
			},
			EmissionModule: { rateOverTime: constant(20), m_Bursts: [] },
		};
		effects.add(
			"clip",
			{
				doc: {
					format: 1,
					name: "t",
					logic: null,
					nodes: [
						{
							name: "n",
							parent: null,
							active: true,
							t: [0, 0, 0],
							r: [0, 0, 0, 1],
							s: [1, 1, 1],
						},
					],
					systems: [system],
					materials: [],
				},
				textures: new Map(),
				meshes: new Map(),
				views: new Map(),
			},
			{
				effect: "t",
				plays: [[0, null]],
				on: 1,
				mount: "arm",
				unplaced: false,
				turns: true,
				offset: null,
			},
			arm,
		);
		inner.effects = effects;
		let sampler: PoseSampler = (times, visit) => {
			for (const time of times) visit(time);
		};
		let key = "inplace";
		const update = (time: number) => {
			rig.setSampler(sampler, key);
			return rig.update("clip", null, time, null, 2.5, true);
		};
		const xs = () => {
			const [sim] = effects.simsOf("clip")[0];
			return Array.from({ length: sim.count }, (_, k) =>
				Math.abs(sim.pos[k * 3]),
			);
		};
		return {
			arm,
			update,
			xs,
			walk: (to: PoseSampler) => {
				sampler = to;
			},
			relearn: () => {
				key = key === "inplace" ? "travel" : "inplace";
			},
		};
	}

	test("the walk along the clip poses the prop too: particles trail where its arm was", () => {
		const { update, xs } = sliding();
		update(1);
		// Born over the last half second, while the arm went from 0.5 to 1.
		expect(Math.min(...xs())).toBeLessThan(0.6);
		expect(Math.max(...xs())).toBeGreaterThan(0.9);
	});

	test("after the walk the prop is back in the pose of the time shown, even when the walk broke", () => {
		const whole = sliding();
		whole.update(1);
		expect(whole.arm.position.x).toBeCloseTo(1, 6);
		const broken = sliding();
		broken.walk((times, visit) => {
			visit(times[0]);
			throw new Error("no pose");
		});
		const warn = console.warn;
		console.warn = () => {};
		try {
			expect(() => broken.update(1)).not.toThrow();
		} finally {
			console.warn = warn;
		}
		expect(broken.arm.position.x).toBeCloseTo(1, 6);
	});

	test("what was learnt of the path before the character's loop wrapped is not used after it", () => {
		const { update, xs, relearn } = sliding();
		for (let time = 0; time < 2.5; time += 1 / 60) update(time);
		// The character's 2.5 s loop wraps; the prop's 3.15 s loop carries on.
		for (let time = 0.004; time < 0.6; time += 1 / 60) update(time);
		update(0.6);
		const kept = xs();
		relearn();
		update(0.6);
		expect(kept.length).toBeGreaterThan(5);
		expect(kept).toEqual(xs());
		// 3.1 s on the prop's clock: its arm is near the end of its slide, not at 0.6.
		expect(Math.max(...kept)).toBeGreaterThan(2.9);
	});

	test("what the effects warn of after loading is passed on once", () => {
		const { rig, inner } = rigged();
		const effects = inner.effects as { warnings: string[] };
		const told: string[][] = [];
		rig.onWarnings = (warnings) => told.push([...warnings]);
		rig.update("clip", null, 1);
		effects.warnings.push("Some effects couldn't be played.");
		rig.update("clip", null, 2);
		rig.update("clip", null, 3);
		expect(told).toEqual([["Some effects couldn't be played."]]);
	});
});
