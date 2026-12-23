import { describe, expect, test } from "bun:test";
import {
	BufferAttribute,
	BufferGeometry,
	Group,
	type Mesh,
	Object3D,
	type ShaderMaterial,
	Texture,
} from "three";
import {
	EffectsRig,
	type PoseSampler,
	type Template,
} from "@/components/studio/fx/effects-rig";
import type { EffectAnim } from "@/lib/fx/anim";
import type { Curve, MinMaxCurve, MinMaxGradient } from "@/lib/fx/curves";
import type {
	EffectLogic,
	EffectMaterial,
	EffectNode,
	FxPlay,
} from "@/lib/fx/effect";
import type { ParticleSim, SystemDoc } from "@/lib/fx/sim";

const flat: Curve = { m_Curve: [] };
const constant = (scalar: number): MinMaxCurve => ({
	minMaxState: 0,
	scalar,
	minScalar: scalar,
	maxCurve: flat,
	minCurve: flat,
});
const white = { r: 1, g: 1, b: 1, a: 1 };
const solid = {
	minMaxState: 0,
	maxColor: white,
	minColor: white,
} as MinMaxGradient;

function system(
	over: Partial<SystemDoc> = {},
	init: Partial<SystemDoc["InitialModule"]> = {},
): SystemDoc {
	return {
		node: 0,
		lengthInSec: 5,
		looping: true,
		moveWithTransform: 0,
		randomSeed: 7,
		InitialModule: {
			maxNumParticles: 100,
			startLifetime: constant(1),
			startSpeed: constant(1),
			startSize: constant(1),
			startRotation: constant(0),
			startColor: solid,
			gravityModifier: constant(0),
			...init,
		},
		EmissionModule: { rateOverTime: constant(20), m_Bursts: [] },
		...over,
	};
}

const node: EffectNode = {
	name: "n",
	parent: null,
	active: true,
	t: [0, 0, 0],
	r: [0, 0, 0, 1],
	s: [1, 1, 1],
};

type Pose = (mount: Object3D, time: number) => void;
const turning: Pose = (mount, time) => {
	mount.rotation.set(0, 0, time * 2);
	mount.position.set(Math.sin(time), 0, 0);
};

function template(
	systems: SystemDoc[],
	logic: EffectLogic | null = null,
	nodes: EffectNode[] = [node],
): Template {
	return {
		doc: { format: 1, name: "t", logic, nodes, systems, materials: [] },
		textures: new Map(),
		meshes: new Map(),
	};
}

/** A rig with effects on one mount that a pose function moves, as a clip would. */
function stage(
	effects: { template: Template; plays?: FxPlay["plays"] }[],
	pose: Pose = turning,
) {
	const content = new Group();
	const mount = new Object3D();
	content.add(mount);
	const rig = new EffectsRig(content);
	for (const effect of effects) {
		rig.add(
			"clip",
			effect.template,
			{
				effect: "t",
				plays: effect.plays ?? [[0, null]],
				on: null,
				mount: "",
				unplaced: false,
				turns: true,
				offset: null,
			},
			mount,
		);
	}
	const world = { now: 0, pose, poses: 0, walks: 0, key: "a", walked: true };
	const sampler: PoseSampler = (times, visit) => {
		world.walks++;
		for (const time of times) {
			world.poses++;
			world.pose(mount, time);
			visit(time);
		}
		world.pose(mount, world.now);
	};
	const update = (time: number, clip = "clip") => {
		world.now = time;
		world.pose(mount, time);
		return rig.update(
			clip,
			time,
			true,
			world.walked ? sampler : null,
			world.key,
		);
	};
	const play = (to: number, from = 0) => {
		for (let time = from; time < to; time += 1 / 60) update(time);
		update(to);
	};
	return { rig, mount, world, update, play };
}

const state = (sims: ParticleSim[][]) =>
	sims.map((effect) =>
		effect.map((sim) => ({
			count: sim.count,
			pos: Array.from(sim.pos.subarray(0, sim.count * 3)),
			age: Array.from(sim.age.subarray(0, sim.count)),
		})),
	);

describe("effects rig, seeking", () => {
	const cases: [string, SystemDoc][] = [
		[
			"rides the mount under gravity",
			system({}, { gravityModifier: constant(1) }),
		],
		[
			"rides the mount under a world-space force",
			system({
				ForceModule: {
					x: constant(0),
					y: constant(5),
					z: constant(0),
					inWorldSpace: true,
				},
			}),
		],
		[
			"rides the mount with a world-space velocity",
			system({
				VelocityModule: {
					x: constant(1),
					y: constant(0),
					z: constant(0),
					inWorldSpace: true,
				},
			}),
		],
		["stays in the scene", system({ moveWithTransform: 1 })],
	];
	for (const [name, doc] of cases) {
		test(`one jump equals playing, for a system that ${name}`, () => {
			const played = stage([{ template: template([doc]) }]);
			played.play(2);
			const sought = stage([{ template: template([doc]) }]);
			sought.update(2);
			const a = state(played.rig.simsOf("clip"));
			expect(a[0][0].count).toBeGreaterThan(10);
			expect(state(sought.rig.simsOf("clip"))).toEqual(a);
		});
	}

	test("scrubbing back and forth ends where playing ends", () => {
		const doc = system({ moveWithTransform: 1 });
		const played = stage([{ template: template([doc]) }]);
		played.play(2);
		const scrubbed = stage([{ template: template([doc]) }]);
		scrubbed.play(2);
		for (const time of [0.7, 1.2, 0.1, 2]) scrubbed.update(time);
		expect(state(scrubbed.rig.simsOf("clip"))).toEqual(
			state(played.rig.simsOf("clip")),
		);
	});
});

describe("effects rig, play windows", () => {
	test("each window is an instance of its own, and the earlier one's particles live on", () => {
		const doc = system(
			{ moveWithTransform: 1 },
			{ startLifetime: constant(3) },
		);
		const run = stage([
			{
				template: template([doc]),
				plays: [
					[0.2, 0.9],
					[1.1, null],
				],
			},
		]);
		run.play(1.5);
		const [first, second] = run.rig.simsOf("clip");
		// Fourteen emitted over 0.7 s and none died; the second runs beside it.
		expect(first[0].count).toBe(14);
		expect(second[0].count).toBeGreaterThan(5);
		const sought = stage([
			{
				template: template([doc]),
				plays: [
					[0.2, 0.9],
					[1.1, null],
				],
			},
		]);
		sought.update(1.5);
		expect(state(sought.rig.simsOf("clip"))).toEqual(
			state(run.rig.simsOf("clip")),
		);
	});

	test("an effect waits out its own delay and is gone after its duration", () => {
		const run = stage([
			{
				template: template([system()], { delay: 1, duration: 2, loop: false }),
			},
		]);
		expect(run.update(0.5)).toBe(false);
		expect(run.rig.simsOf("clip")[0][0].count).toBe(0);
		expect(run.update(1.5)).toBe(true);
		expect(run.rig.simsOf("clip")[0][0].count).toBe(10);
		expect(run.update(3.5)).toBe(false);
	});
});

describe("effects rig, the emitters' path", () => {
	const still = system(
		{ moveWithTransform: 1 },
		{ startSpeed: constant(0), startLifetime: constant(0.2) },
	);
	const far: Pose = (mount, time) => {
		mount.position.set(10 + Math.sin(time), 0, 0);
	};
	// The rig's root mirrors X: a mount at x is at -x in the effect's space.
	const meanX = (sim: ParticleSim) => {
		let sum = 0;
		for (let i = 0; i < sim.count; i++) sum += sim.pos[i * 3];
		return sum / sim.count;
	};

	test("what was learnt holds while the pose key does, and is dropped when it changes", () => {
		const run = stage([{ template: template([still]) }]);
		run.play(1);
		expect(meanX(run.rig.simsOf("clip")[0][0])).toBeGreaterThan(-2);
		run.world.pose = far;
		run.world.key = "b";
		run.play(1);
		expect(meanX(run.rig.simsOf("clip")[0][0])).toBeLessThan(-9);
	});

	test("without a sampler nothing is learnt, and getting one starts over on the true path", () => {
		const doc = system({ moveWithTransform: 1 }, { startSpeed: constant(0) });
		const blended = stage([{ template: template([doc]) }]);
		blended.world.walked = false;
		blended.play(0.25);
		expect(blended.world.poses).toBe(0);
		blended.world.walked = true;
		blended.play(1, 0.25);
		const clean = stage([{ template: template([doc]) }]);
		clean.play(1);
		expect(state(blended.rig.simsOf("clip"))).toEqual(
			state(clean.rig.simsOf("clip")),
		);
	});

	test("one walk a frame serves every effect, and a tick is posed once", () => {
		const doc = system({ moveWithTransform: 1 });
		const run = stage([
			{ template: template([doc]) },
			{ template: template([doc]) },
			{ template: template([doc]) },
		]);
		run.play(1);
		// Thirty ticks a second and one past the end, whatever the effects' number.
		expect(run.world.poses).toBeLessThanOrEqual(33);
		expect(run.world.walks).toBeLessThanOrEqual(33);
		const before = run.world.poses;
		run.play(1);
		expect(run.world.poses).toBe(before);
	});

	test("a system that needs no path asks for no pose", () => {
		const run = stage([{ template: template([system()]) }]);
		run.play(1);
		expect(run.world.poses).toBe(0);
	});
});

describe("effects rig, failure and memory", () => {
	test("an effect that cannot be built costs a warning and leaves the others playing", () => {
		const broken = template([system()], null, [
			{ ...node, t: null as unknown as [number, number, number] },
		]);
		const run = stage([
			{ template: broken },
			{ template: template([system()]) },
		]);
		const warn = console.warn;
		console.warn = () => {};
		try {
			expect(() => run.play(0.5)).not.toThrow();
		} finally {
			console.warn = warn;
		}
		const [bad, good] = run.rig.simsOf("clip");
		expect(bad).toEqual([]);
		expect(good[0].count).toBe(10);
		expect(run.rig.warnings).toEqual(["Some effects couldn't be played."]);
	});

	test("a clip that stops playing gives its instances back, and builds them again when it returns", () => {
		const run = stage([{ template: template([system()]) }]);
		run.play(0.5);
		expect(run.rig.simsOf("clip")[0]).toHaveLength(1);
		expect(run.mount.children).toHaveLength(1);
		expect(run.update(0.1, "other")).toBe(true);
		expect(run.rig.simsOf("clip")[0]).toEqual([]);
		expect(run.mount.children).toHaveLength(0);
		run.play(0.5);
		expect(run.rig.simsOf("clip")[0][0].count).toBe(10);
	});

	test("a time that is not a number is ignored", () => {
		const run = stage([{ template: template([system()]) }]);
		run.play(0.5);
		expect(run.update(Number.POSITIVE_INFINITY)).toBe(false);
		expect(run.update(Number.NaN)).toBe(false);
		expect(run.rig.simsOf("clip")[0][0].count).toBe(10);
	});
});

describe("effects rig, an effect's own meshes and clips", () => {
	const panelMaterial: EffectMaterial = {
		name: "m",
		shader: "HGRP/Effect/VFXBaseV2",
		keywords: [],
		queue: 3000,
		floats: { _TintColorAlpha: 1 },
		colors: {},
		textures: { _MainTex: { texture: 0, name: "t" } },
	};
	const still: Pose = () => {};
	const moved: EffectAnim = {
		node: 0,
		start: {
			rate: 1,
			samples: 3,
			tracks: [
				{
					node: 1,
					prop: "t",
					name: "",
					channel: 0,
					values: [0, 0, 0, 4, 0, 0, 4, 0, 0],
				},
				{ node: 1, prop: "active", name: "", channel: 0, values: [1, 1, 0] },
				{
					node: 1,
					prop: "float",
					name: "_TintColorAlpha",
					channel: 0,
					values: [1, 0.5, 0],
				},
			],
		},
		loop: null,
	};

	function panel(anims: EffectAnim[], material = panelMaterial): Template {
		const geometry = new BufferGeometry();
		geometry.setAttribute(
			"position",
			new BufferAttribute(new Float32Array(9), 3),
		);
		return {
			doc: {
				format: 1,
				name: "t",
				logic: null,
				nodes: [
					node,
					{
						...node,
						name: "panel",
						parent: 0,
						mesh: { mesh: 0, materials: [0], enabled: true },
					},
				],
				systems: [],
				materials: [material],
				anims,
			},
			textures: new Map([
				["0", new Texture()],
				["0:srgb", new Texture()],
			]),
			meshes: new Map([[0, geometry]]),
		};
	}
	const drawn = (root: Object3D) => {
		const out: Mesh<BufferGeometry, ShaderMaterial>[] = [];
		root.traverse((o) => {
			const mesh = o as Mesh<BufferGeometry, ShaderMaterial>;
			if (mesh.isMesh && mesh.material.defines?.FX_MODE === 6) out.push(mesh);
		});
		return out;
	};

	test("a mesh node is drawn under its node, and a clip moves it, fades it and hides it", () => {
		const { mount, update } = stage([{ template: panel([moved]) }], still);
		update(0.5);
		const [mesh] = drawn(mount);
		expect(mesh.parent?.name).toBe("panel");
		expect(mesh.parent?.position.x).toBeCloseTo(2, 9);
		expect(mesh.parent?.visible).toBe(true);
		expect(mesh.material.uniforms.uAlpha.value).toBeCloseTo(0.75, 9);
		update(1.5);
		expect(mesh.parent?.position.x).toBeCloseTo(4, 9);
		expect(mesh.material.uniforms.uAlpha.value).toBeCloseTo(0.25, 9);
		update(2);
		expect(mesh.parent?.visible).toBe(false);
		// Going back gives what playing gave.
		update(0.5);
		expect(mesh.parent?.position.x).toBeCloseTo(2, 9);
		expect(mesh.parent?.visible).toBe(true);
		expect(mesh.material.uniforms.uAlpha.value).toBeCloseTo(0.75, 9);
	});

	test("two plays of one effect do not share the material a clip changes", () => {
		const shared = panel([moved]);
		const { mount, update } = stage(
			[
				{
					template: shared,
					plays: [
						[0, null],
						[1, null],
					],
				},
			],
			still,
		);
		update(1.5);
		const alphas = drawn(mount).map(
			(mesh) => mesh.material.uniforms.uAlpha.value,
		);
		expect(alphas).toHaveLength(2);
		expect(alphas[0]).toBeCloseTo(0.25, 9);
		expect(alphas[1]).toBeCloseTo(0.75, 9);
		expect(shared.doc.materials[0].floats._TintColorAlpha).toBe(1);
	});

	test("a mesh whose material this player cannot draw, or whose data is missing, is left out", () => {
		const other = stage(
			[{ template: panel([], { ...panelMaterial, shader: "HGRP/Lit" }) }],
			still,
		);
		other.update(0.5);
		expect(drawn(other.mount)).toHaveLength(0);
		const unloaded = panel([]);
		unloaded.meshes.clear();
		const missing = stage([{ template: unloaded }], still);
		missing.update(0.5);
		expect(drawn(missing.mount)).toHaveLength(0);
	});

	test("an emitter a clip moves leaves its particles along the clip's path, sought or played", () => {
		const emitter: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 3,
				tracks: [
					{
						node: 1,
						prop: "t",
						name: "",
						channel: 0,
						values: [0, 0, 0, 4, 0, 0, 4, 6, 0],
					},
				],
			},
			loop: null,
		};
		const moving = () => {
			const t = template(
				[
					system(
						{ node: 1, moveWithTransform: 1 },
						{ startSpeed: constant(0) },
					),
				],
				null,
				[node, { ...node, name: "emitter", parent: 0 }],
			);
			t.doc.anims = [emitter];
			return t;
		};
		const played = stage([{ template: moving() }], still);
		played.play(1.75);
		const sought = stage([{ template: moving() }], still);
		sought.update(1.75);
		const a = state(played.rig.simsOf("clip"));
		expect(state(sought.rig.simsOf("clip"))).toEqual(a);
		const xs = a[0][0].pos.filter((_, i) => i % 3 === 0);
		const ys = a[0][0].pos.filter((_, i) => i % 3 === 1);
		expect(Math.min(...xs)).toBeGreaterThan(2.5);
		expect(Math.max(...ys)).toBeGreaterThan(3);
	});
});
