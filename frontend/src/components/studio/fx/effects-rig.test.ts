import { describe, expect, test } from "bun:test";
import {
	Box3,
	BufferAttribute,
	BufferGeometry,
	DoubleSide,
	DstColorFactor,
	FrontSide,
	Group,
	Matrix4,
	type Mesh,
	Object3D,
	OneFactor,
	OneMinusDstColorFactor,
	OneMinusSrcAlphaFactor,
	PerspectiveCamera,
	type ShaderMaterial,
	type SkinnedMesh,
	Texture,
	Vector3,
	ZeroFactor,
} from "three";
import {
	EffectsRig,
	materialRuns,
	materialTextures,
	type PoseSampler,
	standAlone,
	type Template,
} from "@/components/studio/fx/effects-rig";
import {
	addingFactors,
	effectCapture,
	effectMaterial,
	refreshMaterial,
} from "@/components/studio/fx/material";
import type { EffectAnim } from "@/lib/fx/anim";
import type { Curve, MinMaxCurve, MinMaxGradient } from "@/lib/fx/curves";
import type {
	EffectLogic,
	EffectMaterial,
	EffectNode,
	FxPlay,
} from "@/lib/fx/effect";
import { materialParams } from "@/lib/fx/effect";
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
		views: new Map(),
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
		// Gone: the frame it left has to be drawn once more, then nothing changes.
		expect(run.update(3.5)).toBe(true);
		expect(run.update(3.6)).toBe(false);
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
			views: new Map(),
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

	test("a renderer's materials go to the submeshes one by one, the extra to the last", () => {
		const whole = Number.POSITIVE_INFINITY;
		expect(materialRuns([4, 7], [6])).toEqual([
			{ material: 4, start: 0, count: whole },
			{ material: 7, start: 0, count: whole },
		]);
		// A file from before the sizes were written may hold several
		// submeshes run together: the first material alone.
		expect(materialRuns([4, 7], [])).toEqual([
			{ material: 4, start: 0, count: whole },
		]);
		expect(materialRuns([4, 7], undefined)).toEqual([
			{ material: 4, start: 0, count: whole },
		]);
		expect(materialRuns([null, 7], undefined)).toEqual([
			{ material: 7, start: 0, count: whole },
		]);
		expect(materialRuns([null], undefined)).toEqual([]);
		expect(materialRuns([4, 7], [3, 6])).toEqual([
			{ material: 4, start: 0, count: 3 },
			{ material: 7, start: 3, count: 6 },
		]);
		expect(materialRuns([4, 7, 9], [3, 6])).toEqual([
			{ material: 4, start: 0, count: 3 },
			{ material: 7, start: 3, count: 6 },
			{ material: 9, start: 3, count: 6 },
		]);
		// A submesh with no material is not drawn, nor one with nothing in it.
		expect(materialRuns([4], [3, 6])).toEqual([
			{ material: 4, start: 0, count: 3 },
		]);
		expect(materialRuns([null, 7], [3, 6])).toEqual([
			{ material: 7, start: 3, count: 6 },
		]);
		expect(materialRuns([4, 7], [3, 0])).toEqual([
			{ material: 4, start: 0, count: 3 },
		]);
	});

	test("a mesh with two materials is drawn twice, and a clip moves both", () => {
		const template = panel([moved]);
		const second = { ...panelMaterial, name: "over", queue: 3100 };
		template.doc.materials.push(second);
		const mesh = template.doc.nodes[1].mesh;
		if (mesh) {
			mesh.materials = [0, 1];
			mesh.parts = [3];
		}
		const { mount, update } = stage([{ template }], still);
		update(0.5);
		const both = drawn(mount);
		expect(both.length).toBe(2);
		expect(both[0].geometry).toBe(both[1].geometry);
		expect(both[0].parent).toBe(both[1].parent);
		expect(both[1].renderOrder).toBeGreaterThan(both[0].renderOrder);
		for (const one of both) {
			expect(one.material.uniforms.uAlpha.value).toBeCloseTo(0.75, 9);
		}
		update(2);
		expect(both[0].parent?.visible).toBe(false);
	});

	test("each material of a mesh of several submeshes draws its own stretch", () => {
		const template = panel([]);
		const geometry = template.meshes.get(0) as BufferGeometry;
		geometry.setIndex([0, 1, 2, 0, 2, 1, 1, 2, 0]);
		template.doc.materials.push({ ...panelMaterial, name: "over" });
		const mesh = template.doc.nodes[1].mesh;
		if (mesh) {
			mesh.materials = [0, 1];
			mesh.parts = [3, 6];
		}
		const { mount, update } = stage([{ template }, { template }], still);
		update(0.5);
		const all = drawn(mount);
		expect(all.length).toBe(4);
		const ranges = all.map((m) => [
			m.geometry.drawRange.start,
			m.geometry.drawRange.count,
		]);
		expect(ranges).toEqual([
			[0, 3],
			[3, 6],
			[0, 3],
			[3, 6],
		]);
		// The stretches lie on the file's own buffers, one of each for every instance.
		expect(all[0].geometry.getAttribute("position")).toBe(
			geometry.getAttribute("position"),
		);
		expect(all[0].geometry.index).toBe(geometry.index);
		expect(all[2].geometry).toBe(all[0].geometry);
		expect(template.views.size).toBe(2);

		// Sizes that are not this mesh's: the first material, all of it.
		for (const wrong of [
			[3, 600],
			[3, 3],
		]) {
			const off = panel([]);
			(off.meshes.get(0) as BufferGeometry).setIndex([
				0, 1, 2, 0, 2, 1, 1, 2, 0,
			]);
			off.doc.materials.push({ ...panelMaterial, name: "over" });
			const entry = off.doc.nodes[1].mesh;
			if (entry) {
				entry.materials = [0, 1];
				entry.parts = wrong;
			}
			const made = stage([{ template: off }], still);
			made.update(0.5);
			const shown = drawn(made.mount);
			expect(shown.length).toBe(1);
			expect(shown[0].geometry).toBe(off.meshes.get(0) as BufferGeometry);
		}
		// One size places nothing: both materials, all of the mesh.
		const one = panel([]);
		one.doc.materials.push({ ...panelMaterial, name: "over" });
		const single = one.doc.nodes[1].mesh;
		if (single) {
			single.materials = [0, 1];
			single.parts = [300];
		}
		const lone = stage([{ template: one }], still);
		lone.update(0.5);
		expect(drawn(lone.mount).length).toBe(2);
	});

	test("a skinned mesh follows the nodes that are its bones", () => {
		const template = panel([moved]);
		const pose = (x: number) => [
			1,
			0,
			0,
			0,
			0,
			1,
			0,
			0,
			0,
			0,
			1,
			0,
			x,
			0,
			0,
			1,
		];
		template.doc.nodes.push({
			...node,
			name: "body",
			parent: 0,
			mesh: {
				mesh: 1,
				materials: [0],
				enabled: true,
				skin: { joints: [1, 0], inverse: [...pose(-3), ...pose(-7)] },
			},
		});
		template.doc.nodes[1] = { ...template.doc.nodes[1], mesh: null };
		const geometry = new BufferGeometry();
		geometry.setAttribute(
			"position",
			new BufferAttribute(new Float32Array(9), 3),
		);
		geometry.setAttribute(
			"skinIndex",
			new BufferAttribute(new Uint16Array(12), 4),
		);
		geometry.setAttribute(
			"skinWeight",
			new BufferAttribute(new Float32Array(12).fill(0.25), 4),
		);
		template.meshes.set(1, geometry);
		const { mount, update, rig } = stage([{ template }], still);
		update(0.5);
		const [mesh] = drawn(mount) as unknown as SkinnedMesh[];
		expect(mesh.isSkinnedMesh).toBe(true);
		expect(mesh.parent?.name).toBe("body");
		expect(mesh.skeleton.bones.map((b) => b.name)).toEqual([
			"panel",
			template.doc.nodes[0].name,
		]);
		expect(mesh.skeleton.boneInverses.map((m) => m.elements[12])).toEqual([
			-3, -7,
		]);
		expect(mesh.bindMatrix.elements).toEqual(new Matrix4().elements);
		// The clip moves the bone, not the mesh's own node.
		expect(mesh.skeleton.bones[0].position.x).toBeCloseTo(2, 9);
		expect(mesh.parent?.position.x).toBeCloseTo(0, 9);
		// The skeleton is the play's own, and goes with it.
		let gone = 0;
		mesh.skeleton.dispose = () => {
			gone++;
		};
		rig.dispose();
		expect(gone).toBe(1);
	});

	test("a skinned mesh whose geometry has no bone weights is not drawn", () => {
		const template = panel([]);
		template.doc.nodes[1] = {
			...template.doc.nodes[1],
			mesh: {
				mesh: 0,
				materials: [0],
				enabled: true,
				skin: { joints: [0], inverse: new Array(16).fill(0) },
			},
		};
		const { mount, update } = stage([{ template }], still);
		update(0.5);
		expect(drawn(mount)).toEqual([]);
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

	const looped: EffectAnim = {
		node: 0,
		start: moved.start,
		loop: {
			rate: 1,
			samples: 3,
			tracks: [
				{
					node: 1,
					prop: "s",
					name: "",
					channel: 0,
					values: [1, 1, 1, 3, 3, 3, 1, 1, 1],
				},
			],
		},
	};
	const shown = (mesh: Mesh<BufferGeometry, ShaderMaterial>) => ({
		x: mesh.parent?.position.x,
		scale: mesh.parent?.scale.x,
		visible: mesh.parent?.visible,
		alpha: mesh.material.uniforms.uAlpha.value,
	});

	test("what a start clip left stays under a loop clip that moves other things, sought or played", () => {
		const played = stage([{ template: panel([looped]) }], still);
		played.play(2.5);
		const sought = stage([{ template: panel([looped]) }], still);
		sought.update(2.5);
		const a = shown(drawn(played.mount)[0]);
		// The start clip ends at 2 s: moved to 4, faded out, hidden. The loop is half a sample in.
		expect(a).toEqual({ x: 4, scale: 2, visible: false, alpha: 0 });
		expect(shown(drawn(sought.mount)[0])).toEqual(a);
		// Back before the loop clip, nothing of it is left.
		played.update(0.5);
		expect(shown(drawn(played.mount)[0])).toEqual({
			x: 2,
			scale: 1,
			visible: true,
			alpha: 0.75,
		});
	});

	test("what only a loop clip moves is back at rest before the loop", () => {
		const late: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					{ node: 1, prop: "s", name: "", channel: 0, values: [2, 2, 2] },
				],
			},
			loop: {
				rate: 1,
				samples: 2,
				tracks: [
					{ node: 1, prop: "t", name: "", channel: 0, values: [5, 0, 0] },
					{
						node: 1,
						prop: "float",
						name: "_TintColorAlpha",
						channel: 0,
						values: [0.5],
					},
				],
			},
		};
		const { mount, update } = stage([{ template: panel([late]) }], still);
		update(1.5);
		const [mesh] = drawn(mount);
		expect(shown(mesh)).toEqual({ x: 5, scale: 2, visible: true, alpha: 0.5 });
		update(0.5);
		expect(shown(mesh)).toEqual({ x: 0, scale: 2, visible: true, alpha: 1 });
	});

	test("a clip changes every number of a material's textures, not only its tint", () => {
		const material: EffectMaterial = {
			name: "m",
			shader: "HGRP/Effect/VFXBaseV2",
			keywords: ["_SAMPLE_TEX0", "_SAMPLE_TEX1", "_USE_FRESNEL"],
			queue: 3000,
			floats: {
				_SampleTex0Use: 3,
				_SampleTex1Use: 5,
				_UseDissolve: 1,
				_DissolveScheduleOffset: 0,
				_UseFresnel: 1,
				_FresnelBias: 0,
			},
			colors: {
				_MainTexUVRotateMat: [1, 0, 0, 1],
				_MainTexUVSpeed: [0, 0, 0, 0],
				_SampleTex0UVSpeed: [0, 0, 0, 0],
				_SampleTex0UVRotateMat: [1, 0, 0, 1],
			},
			textures: {
				_MainTex: { texture: 0, name: "t" },
				_SampleTex0: { texture: 0, name: "mask" },
				_SampleTex1: { texture: 0, name: "dissolve" },
			},
		};
		const set = (
			prop: "float" | "vector" | "tiling",
			name: string,
			channel: number,
			to: number,
		) => ({
			node: 1,
			prop,
			name,
			channel,
			values: [to, to + 1],
		});
		const anim: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					set("tiling", "_MainTex", 2, 5),
					set("vector", "_MainTexUVSpeed", 0, 6),
					set("vector", "_MainTexUVRotateMat", 0, 0),
					set("tiling", "_SampleTex0", 3, 7),
					set("vector", "_SampleTex0UVSpeed", 1, 8),
					set("vector", "_SampleTex0UVRotateMat", 3, 2),
					set("tiling", "_SampleTex1", 0, 9),
					set("float", "_DissolveScheduleOffset", 0, 0.25),
					set("float", "_FresnelBias", 0, 0.5),
				],
			},
			loop: null,
		};
		const { mount, update } = stage(
			[{ template: panel([anim], material) }],
			still,
		);
		update(0);
		const u = drawn(mount)[0].material.uniforms;
		expect(u.uMainST.value.z).toBe(5);
		expect(u.uMainSpeed.value.x).toBe(6);
		expect(u.uMainRotate.value.x).toBe(0);
		expect(u.uMask0ST.value.w).toBe(7);
		expect(u.uMask0Speed.value.y).toBe(8);
		expect(u.uMask0Rotate.value.w).toBe(2);
		expect(u.uDissolveST.value.x).toBe(9);
		expect(u.uDissolveEdge.value.y).toBe(0.25);
		expect(u.uFresnel.value.y).toBe(0.5);
		update(1);
		expect(u.uMask0ST.value.w).toBe(8);
		expect(u.uFresnel.value.y).toBe(1.5);
	});

	test("a material with the rim light's switch but not its keyword draws without it", () => {
		const rim: EffectMaterial = {
			...panelMaterial,
			floats: { _UseFresnel: 1 },
		};
		const off = stage([{ template: panel([], rim) }], still);
		off.update(0);
		expect(drawn(off.mount)[0].material.defines.FX_FRESNEL).toBeUndefined();
		const on = stage(
			[{ template: panel([], { ...rim, keywords: ["_USE_FRESNEL"] }) }],
			still,
		);
		on.update(0);
		expect(drawn(on.mount)[0].material.defines.FX_FRESNEL).toBe("");
	});

	test("the rim thins the alpha after the clamp, so an alpha multiplier of ten still leaves a rim", () => {
		const rim: EffectMaterial = {
			...panelMaterial,
			floats: { _UseFresnel: 1, _TintColorAlpha: 10 },
			keywords: ["_USE_FRESNEL"],
		};
		const on = stage([{ template: panel([], rim) }], still);
		on.update(0);
		const source: string = drawn(on.mount)[0].material.fragmentShader;
		const clamp = source.indexOf("alpha = clamp(alpha * uTint.a");
		const thin = source.indexOf("alpha *= mix(1.0, rim, uFresnel.w)");
		expect(clamp).toBeGreaterThan(-1);
		expect(thin).toBeGreaterThan(clamp);
		expect(source.indexOf("alpha *= mix(1.0, rim", thin + 1)).toBe(-1);
	});

	test("a layer that covers spends light past the screen as weight and keeps its hue", () => {
		const { mount, update } = stage([{ template: panel([]) }], still);
		update(0);
		const material = drawn(mount)[0].material;
		const source: string = material.fragmentShader;
		const from = source.indexOf("#else", source.indexOf("#elif FX_BLEND == 1"));
		const cover = source.slice(from, source.indexOf("#endif", from));
		const peak = cover.indexOf(
			"float peak = max(1.0, max(rgb.r, max(rgb.g, rgb.b)));",
		);
		const shown = cover.indexOf("gl_FragColor = vec4(rgb / peak, 1.0);");
		const curve = cover.indexOf("#include <tonemapping_fragment>", shown);
		const weighted = cover.indexOf("gl_FragColor.rgb *= min(weight, 1.0);");
		expect(peak).toBeGreaterThan(-1);
		expect(cover).toContain("float weight = peak * alpha;");
		expect(shown).toBeGreaterThan(peak);
		expect(curve).toBeGreaterThan(shown);
		expect(weighted).toBeGreaterThan(curve);
		// What covers the picture behind is the alpha alone.
		expect(cover).toContain("gl_FragColor.a = alpha;");
		expect(material.defines.FX_BLEND).toBe(0);
		expect(material.blendSrc).toBe(OneFactor);
		expect(material.blendDst).toBe(OneMinusSrcAlphaFactor);
		expect(material.blendSrcAlpha).toBeNull();
	});

	test("a layer that adds its light weights it before the display curve, and is added in linear numbers or screened on the canvas", () => {
		const adds: EffectMaterial = {
			...panelMaterial,
			floats: { _BlendMode: 1 },
		};
		const { mount, update } = stage([{ template: panel([], adds) }], still);
		update(0);
		const material = drawn(mount)[0].material;
		expect(material.defines.FX_BLEND).toBe(1);
		const source: string = material.fragmentShader;
		const from = source.indexOf("#elif FX_BLEND == 1");
		const light = source.slice(from, source.indexOf("#else", from));
		const lit = light.indexOf("vec3 lit = rgb * alpha;");
		const shown = light.indexOf(
			"gl_FragColor = vec4(lit / max(1.0, max(lit.r, max(lit.g, lit.b))), 1.0);",
		);
		const curve = light.indexOf("#include <colorspace_fragment>");
		const cover = light.indexOf(
			"gl_FragColor.a = mix(least, most, uSavedClear);",
		);
		expect(light).toContain(
			"float least = min(gl_FragColor.r, min(gl_FragColor.g, gl_FragColor.b));",
		);
		expect(light).toContain(
			"float most = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));",
		);
		// One switch for every effect material, off unless a clear picture
		// is being saved.
		expect(material.uniforms.uSavedClear).toBe(effectCapture.uSavedClear);
		expect(effectCapture.uSavedClear.value).toBe(0);
		expect(lit).toBeGreaterThan(-1);
		expect(shown).toBeGreaterThan(lit);
		expect(curve).toBeGreaterThan(shown);
		// Read off the colour as it is shown: over a clear canvas on a
		// black page that is the light itself.
		expect(cover).toBeGreaterThan(curve);
		expect(light).not.toContain("min(weight, 1.0)");
		// As built it adds, as the game does in its linear numbers.
		expect(material.blendSrc).toBe(OneFactor);
		expect(material.blendDst).toBe(OneFactor);
		expect(material.blendSrcAlpha).toBe(OneFactor);
		expect(material.blendDstAlpha).toBe(OneMinusSrcAlphaFactor);
		// Which it is, is picked as it is drawn, by where to. Straight to
		// the canvas, which holds display numbers: src * (1 - dst) + dst,
		// the whole light where the canvas is clear, less of it the brighter
		// what is behind. Into any target: added.
		const drawTo = (target: object | null) =>
			material.onBeforeRender(
				{
					getDrawingBufferSize: (v: unknown) => v,
					getRenderTarget: () => target,
				} as never,
				null as never,
				null as never,
				null as never,
				null as never,
				null as never,
			);
		drawTo(null);
		expect(material.blendSrc).toBe(OneMinusDstColorFactor);
		expect(material.blendDst).toBe(OneFactor);
		drawTo({});
		expect(material.blendSrc).toBe(OneFactor);
		expect(material.blendDst).toBe(OneFactor);
		expect(addingFactors(true)).toEqual({ src: OneFactor, dst: OneFactor });
		expect(addingFactors(false)).toEqual({
			src: OneMinusDstColorFactor,
			dst: OneFactor,
		});
	});

	test("a layer that multiplies keeps its factors for colour and cover alike", () => {
		const multiplies: EffectMaterial = {
			...panelMaterial,
			floats: { _BlendMode: 2 },
		};
		const { mount, update } = stage(
			[{ template: panel([], multiplies) }],
			still,
		);
		update(0);
		const material = drawn(mount)[0].material;
		expect(material.defines.FX_BLEND).toBe(2);
		expect(material.blendSrc).toBe(DstColorFactor);
		expect(material.blendDst).toBe(ZeroFactor);
		expect(material.blendSrcAlpha).toBeNull();
		expect(material.blendDstAlpha).toBeNull();
		// Only light that adds changes with where it is drawn.
		material.onBeforeRender(
			{
				getDrawingBufferSize: (v: unknown) => v,
				getRenderTarget: () => null,
			} as never,
			null as never,
			null as never,
			null as never,
			null as never,
			null as never,
		);
		expect(material.blendSrc).toBe(DstColorFactor);
		expect(material.blendDst).toBe(ZeroFactor);
	});

	test("custom data moves each texture by the component the shader's labels name", () => {
		const { mount, update } = stage([{ template: panel([]) }], still);
		update(0);
		const source: string = drawn(mount)[0].material.fragmentShader;
		const by = (texture: string) =>
			new RegExp(
				`placed\\(u${texture}UvSet, u${texture}ST, u${texture}Speed, ([^,]+),`,
			).exec(source)?.[1];
		expect(by("Main")).toBe("vCustom.x");
		for (const texture of ["Mask0", "Mask1", "Blend", "Disturb", "Dissolve"]) {
			expect(by(texture)).toBe("vCustom.y");
		}
		// How far the dissolve has eaten in stays on z.
		expect(source).toContain("(kept - vCustom.z) * uDissolveEdge.x");
	});

	test("a main texture read as alpha gives the number it stores, not the light it decodes to", () => {
		const asAlpha: EffectMaterial = {
			...panelMaterial,
			floats: { _UseMainTexAsAlpha: 1 },
		};
		const { mount, update } = stage([{ template: panel([], asAlpha) }], still);
		update(0);
		const material = drawn(mount)[0].material;
		expect(material.defines.FX_MAIN_AS_ALPHA).toBe("");
		expect(material.fragmentShader).toContain(
			"float alpha = pow(max(base.r, 0.0), 1.0 / 2.2);",
		);
		expect(material.fragmentShader).not.toContain("float alpha = base.r;");
	});

	test("a material that turns vertex colour off draws white where a particle's colour would tint it", () => {
		const off: EffectMaterial = {
			...panelMaterial,
			floats: { _DisableVertColor: 1 },
		};
		const { mount, update } = stage([{ template: panel([], off) }], still);
		update(0);
		const material = drawn(mount)[0].material;
		expect(material.defines.FX_NO_VERTEX_COLOR).toBe("");
		const set = material.vertexShader.indexOf(
			"vColor = vec4(1.0);\n#endif\n#ifdef FX_SECOND_UV",
		);
		expect(set).toBeGreaterThan(
			material.vertexShader.indexOf("vColor *= color;"),
		);
		// Behind its switch: without it every material would lose its colour.
		const guard = material.vertexShader.lastIndexOf("#ifdef", set);
		expect(material.vertexShader.slice(guard, set)).toStartWith(
			"#ifdef FX_NO_VERTEX_COLOR\n",
		);

		const on = stage([{ template: panel([]) }], still);
		on.update(0);
		expect(
			drawn(on.mount)[0].material.defines.FX_NO_VERTEX_COLOR,
		).toBeUndefined();
	});

	test("a blend texture lays over by its brightness times its alpha, so a grey opaque one does not replace the colour", () => {
		const blended: EffectMaterial = {
			...panelMaterial,
			keywords: ["_SAMPLE_TEX0"],
			floats: { _SampleTex0Use: 4, _UseBlend: 1 },
			colors: { _BlendTint: [1, 1, 1, 1] },
			textures: {
				_MainTex: { texture: 0, name: "t" },
				_SampleTex0: { texture: 0, name: "over" },
			},
		};
		const { mount, update } = stage([{ template: panel([], blended) }], still);
		update(0);
		const material = drawn(mount)[0].material;
		expect(material.defines.FX_BLENDTEX).toBe("");
		expect(material.fragmentShader).toContain(
			"rgb = mix(rgb, over.rgb * uBlendTint.rgb, over.r * over.a * uBlendTint.a);",
		);
	});

	test("a mesh keeps the clock of its effect, its renderer's switch, and gives its material back", () => {
		const off = panel([]);
		off.doc.nodes[1] = {
			...off.doc.nodes[1],
			mesh: { mesh: 0, materials: [0], enabled: false },
		};
		const hidden = stage([{ template: off }], still);
		hidden.update(0.5);
		expect(drawn(hidden.mount)[0].visible).toBe(false);

		const switched: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					{ node: 1, prop: "enabled", name: "", channel: 0, values: [0, 1] },
				],
			},
			loop: null,
		};
		const { rig, mount, update } = stage(
			[{ template: panel([switched]) }],
			still,
		);
		update(0.5);
		const [mesh] = drawn(mount);
		expect(mesh.visible).toBe(false);
		expect(mesh.material.uniforms.uTime.value).toBe(0.5);
		update(1);
		expect(mesh.visible).toBe(true);
		let disposed = 0;
		mesh.material.addEventListener("dispose", () => disposed++);
		rig.dispose();
		expect(disposed).toBe(1);
	});

	test("particles hide with their node or their renderer, and a node a clip turns on plays", () => {
		const emitters = (anims: EffectAnim[], active = true) => {
			const t = template([system({ node: 1, moveWithTransform: 1 })], null, [
				node,
				{ ...node, name: "emitter", parent: 0, active },
			]);
			t.doc.materials = [panelMaterial];
			t.doc.systems[0].renderer = {
				m_RenderMode: 0,
				materials: [0],
				meshes: [],
			};
			t.textures.set("0", new Texture());
			t.textures.set("0:srgb", new Texture());
			t.doc.anims = anims;
			return t;
		};
		const particles = (root: Object3D) => {
			const out: Mesh[] = [];
			root.traverse((o) => {
				const mesh = o as Mesh<BufferGeometry, ShaderMaterial>;
				if (mesh.isMesh && mesh.material.defines?.FX_MODE === 0) out.push(mesh);
			});
			return out;
		};
		const flip = (
			prop: "active" | "enabled",
			values: number[],
		): EffectAnim => ({
			node: 0,
			start: {
				rate: 1,
				samples: 3,
				tracks: [{ node: 1, prop, name: "", channel: 0, values }],
			},
			loop: null,
		});
		for (const prop of ["active", "enabled"] as const) {
			const { mount, update } = stage(
				[{ template: emitters([flip(prop, [1, 0, 1])]) }],
				still,
			);
			const all = () => particles(mount.parent as Object3D);
			update(0.5);
			expect(all().map((m) => m.visible)).toEqual([true]);
			update(1.5);
			expect(all().map((m) => m.visible)).toEqual([false]);
			update(2);
			expect(all().map((m) => m.visible)).toEqual([true]);
		}
		const woken = stage(
			[{ template: emitters([flip("active", [0, 1, 1])], false) }],
			still,
		);
		woken.update(1.5);
		expect(woken.rig.simsOf("clip")[0]).toHaveLength(1);
		expect(
			particles(woken.mount.parent as Object3D).map((m) => m.visible),
		).toEqual([true]);
		const asleep = stage([{ template: emitters([], false) }], still);
		asleep.update(1.5);
		expect(asleep.rig.simsOf("clip")[0]).toHaveLength(0);
	});

	test("a play is built when its window is reached, not with the clip", () => {
		const { rig, update } = stage(
			[
				{
					template: template([system()]),
					plays: [
						[0, null],
						[50, null],
						[100, null],
					],
				},
			],
			still,
		);
		update(0.1);
		expect(rig.simsOf("clip").map((sims) => sims.length)).toEqual([1, 0, 0]);
		update(60);
		expect(rig.simsOf("clip").map((sims) => sims.length)).toEqual([1, 1, 0]);
	});

	test("a mesh is taken away when its play window ends, and is back when sought before it", () => {
		const { mount, update } = stage(
			[{ template: panel([]), plays: [[0.5, 1]] }],
			still,
		);
		update(0.75);
		const [mesh] = drawn(mount);
		expect(mesh.visible).toBe(true);
		update(5);
		expect(mesh.visible).toBe(false);
		update(0.9);
		expect(mesh.visible).toBe(true);
	});

	test("a switch a clip threw is back as the file has it when sought before the clip threw it", () => {
		const off = (prop: "active" | "enabled"): EffectAnim => ({
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					{
						node: 1,
						prop: "s",
						name: "",
						channel: 0,
						values: [1, 1, 1, 1, 1, 1],
					},
				],
			},
			loop: {
				rate: 1,
				samples: 2,
				tracks: [{ node: 1, prop, name: "", channel: 0, values: [0, 0] }],
			},
		});
		for (const prop of ["active", "enabled"] as const) {
			const { mount, update } = stage(
				[{ template: panel([off(prop)]) }],
				still,
			);
			update(1.5);
			const [mesh] = drawn(mount);
			const on = () => mesh.visible && mesh.parent?.visible;
			expect(on()).toBe(false);
			update(0.5);
			expect(on()).toBe(true);
		}
	});

	const sprites = (root: Object3D, mode: number) => {
		const out: Mesh<BufferGeometry, ShaderMaterial>[] = [];
		root.traverse((o) => {
			const mesh = o as Mesh<BufferGeometry, ShaderMaterial>;
			if (mesh.isMesh && mesh.material.defines?.FX_MODE === mode)
				out.push(mesh);
		});
		return out;
	};
	const emitter = (
		anims: EffectAnim[],
		over: Partial<SystemDoc> = {},
		renderer: Partial<NonNullable<SystemDoc["renderer"]>> = {},
	) => {
		const t = template(
			[system({ node: 1, moveWithTransform: 1, ...over })],
			null,
			[node, { ...node, name: "emitter", parent: 0 }],
		);
		t.doc.materials = [panelMaterial, panelMaterial];
		t.doc.systems[0].renderer = {
			m_RenderMode: 0,
			materials: [0, 1],
			meshes: [],
			...renderer,
		};
		t.textures.set("0", new Texture());
		t.textures.set("0:srgb", new Texture());
		t.doc.anims = anims;
		return t;
	};
	const flick = (
		prop: "active" | "enabled" | "float",
		values: number[],
		name = "",
	): EffectAnim => ({
		node: 0,
		start: {
			rate: 1,
			samples: values.length,
			tracks: [{ node: 1, prop, name, channel: 0, values }],
		},
		loop: null,
	});

	test("a clip changes the material of particles and of their trail, and its switches hide both", () => {
		const trails = { TrailModule: { enabled: true, lifetime: constant(1) } };
		const faded = stage(
			[
				{
					template: emitter(
						[flick("float", [1, 0], "_TintColorAlpha")],
						trails as Partial<SystemDoc>,
					),
				},
			],
			turning,
		);
		faded.update(0.5);
		const root = faded.mount.parent as Object3D;
		expect(sprites(root, 0)[0].material.uniforms.uAlpha.value).toBeCloseTo(
			0.5,
			9,
		);
		expect(sprites(root, 5)[0].material.uniforms.uAlpha.value).toBeCloseTo(
			0.5,
			9,
		);

		for (const prop of ["active", "enabled"] as const) {
			const { mount, update } = stage(
				[
					{
						template: emitter(
							[flick(prop, [1, 0, 1])],
							trails as Partial<SystemDoc>,
						),
					},
				],
				turning,
			);
			const all = mount.parent as Object3D;
			update(0.9);
			expect(sprites(all, 5).map((m) => m.visible)).toEqual([true]);
			update(1.4);
			expect(sprites(all, 5).map((m) => m.visible)).toEqual([false]);
			expect(sprites(all, 0).map((m) => m.visible)).toEqual([false]);
		}
	});

	test("a particle renderer the file has off draws once a clip turns it on, and not without one", () => {
		const off = { m_Enabled: false };
		const woken = stage(
			[{ template: emitter([flick("enabled", [0, 1, 1])], {}, off) }],
			still,
		);
		const root = woken.mount.parent as Object3D;
		woken.update(0.4);
		expect(sprites(root, 0).map((m) => m.visible)).toEqual([false]);
		woken.update(1.5);
		expect(sprites(root, 0).map((m) => m.visible)).toEqual([true]);
		woken.update(0.4);
		expect(sprites(root, 0).map((m) => m.visible)).toEqual([false]);
		const asleep = stage([{ template: emitter([], {}, off) }], still);
		asleep.update(1.5);
		expect(sprites(asleep.mount.parent as Object3D, 0)).toHaveLength(0);
	});

	test("a window that starts late, with a delay, steps a clip-moved emitter the same sought, played or scrubbed", () => {
		const carried: EffectAnim = {
			node: 0,
			start: {
				rate: 3,
				samples: 4,
				tracks: [
					{
						node: 1,
						prop: "t",
						name: "",
						channel: 0,
						values: [0, 0, 0, 4, 0, 0, 4, 6, 0, 1, 1, 1],
					},
				],
			},
			loop: null,
		};
		const make = () => {
			const t = template(
				[
					system(
						{ node: 1, moveWithTransform: 1 },
						{ gravityModifier: constant(1) },
					),
				],
				{ delay: 0.3, duration: 0, loop: true },
				[node, { ...node, name: "emitter", parent: 0 }],
			);
			t.doc.anims = [carried];
			return stage([{ template: t, plays: [[0.25, 2.2]] }]);
		};
		for (const to of [0.7, 1.3, 2.6]) {
			const played = make();
			played.play(to);
			const sought = make();
			sought.update(to);
			const scrubbed = make();
			for (const at of [2.9, 0.1, 1.77, 0.6, 2.2]) scrubbed.update(at);
			scrubbed.update(to);
			const a = state(played.rig.simsOf("clip"));
			expect(a[0][0].count).toBeGreaterThan(0);
			expect(state(sought.rig.simsOf("clip"))).toEqual(a);
			expect(state(scrubbed.rig.simsOf("clip"))).toEqual(a);
		}
	});

	test("a mesh particle set to face the view takes the camera's axes, one set to its node keeps the node's", () => {
		const made = (alignment: number | undefined) => {
			const geometry = new BufferGeometry();
			geometry.setAttribute(
				"position",
				new BufferAttribute(new Float32Array(9), 3),
			);
			const t = emitter(
				[],
				{},
				{ m_RenderMode: 4, meshes: [0], m_RenderAlignment: alignment },
			);
			t.meshes.set(0, geometry);
			const { mount, update } = stage([{ template: t }], still);
			update(0.5);
			return sprites(mount.parent as Object3D, 4)[0].material;
		};
		for (const alignment of [0, 3]) {
			expect(made(alignment).defines.FX_VIEW_ALIGNED).toBe("");
		}
		for (const alignment of [1, 2, 4, undefined]) {
			expect(made(alignment).defines.FX_VIEW_ALIGNED).toBeUndefined();
		}
		const source: string = made(0).vertexShader;
		const from = source.indexOf("#ifdef FX_VIEW_ALIGNED");
		const view = source.slice(from, source.indexOf("#else", from));
		// Placed from the particle's centre in view space, so the node's
		// turn does not reach it; its size does, by the emitter's scale.
		expect(view).toContain("mv = modelViewMatrix * vec4(iPos, 1.0);");
		expect(view).toContain("mv.xyz += vec3(p.x, p.y, -p.z) * scale;");
		const lit = source.indexOf("#ifdef FX_VIEW_ALIGNED", from + 1);
		expect(source.slice(lit, source.indexOf("#else", lit))).toContain(
			"vNormal = vec3(n.x, n.y, -n.z);",
		);

		// The signs, by the one case where both ways must agree: a camera
		// that looks down the game's +Z with its right along the game's +X
		// sees a mesh on its own axes as one on its unturned node's. The
		// effect's holder turns the game's X about.
		const holder = new Object3D();
		holder.scale.set(-1, 1, 1);
		holder.updateMatrixWorld(true);
		const camera = new PerspectiveCamera();
		camera.position.set(0, 0, -5);
		camera.lookAt(0, 0, 0);
		camera.updateMatrixWorld(true);
		const modelView = camera.matrixWorldInverse
			.clone()
			.multiply(holder.matrixWorld);
		const at = new Vector3(0.3, 0.2, 1);
		for (const p of [
			new Vector3(1, 0, 0),
			new Vector3(0, 1, 0),
			new Vector3(0, 0, 1),
		]) {
			const onNode = at.clone().add(p).applyMatrix4(modelView);
			const onCamera = at
				.clone()
				.applyMatrix4(modelView)
				.add(new Vector3(p.x, p.y, -p.z));
			expect(onCamera.distanceTo(onNode)).toBeLessThan(1e-6);
		}
		// A billboard is not a mesh: the switch is for meshes alone.
		const flat = emitter([], {}, { m_RenderMode: 0, m_RenderAlignment: 0 });
		const drawnFlat = stage([{ template: flat }], still);
		drawnFlat.update(0.5);
		expect(
			sprites(drawnFlat.mount.parent as Object3D, 0)[0].material.defines
				.FX_VIEW_ALIGNED,
		).toBeUndefined();
	});

	test("mesh particles hand the rim light their normals, and a mesh is culled as its material says", () => {
		const rim: EffectMaterial = {
			...panelMaterial,
			keywords: ["_USE_FRESNEL"],
			floats: { _UseFresnel: 1, _CullMode: 2 },
		};
		const geometry = new BufferGeometry();
		geometry.setAttribute(
			"position",
			new BufferAttribute(new Float32Array(9), 3),
		);
		geometry.setAttribute(
			"normal",
			new BufferAttribute(new Float32Array(9), 3),
		);
		const t = emitter([], {}, { m_RenderMode: 4, meshes: [0] });
		t.doc.materials = [rim];
		t.meshes.set(0, geometry);
		const made = stage([{ template: t }], still);
		made.update(0.5);
		const [mesh] = sprites(made.mount.parent as Object3D, 4);
		expect(mesh.material.defines.FX_NORMALS).toBe("");
		expect(mesh.geometry.getAttribute("normal")).toBe(
			geometry.getAttribute("normal"),
		);

		const bare = new BufferGeometry();
		bare.setAttribute("position", new BufferAttribute(new Float32Array(9), 3));
		const flatOne = panel([], rim);
		flatOne.meshes.set(0, bare);
		const plain = stage([{ template: flatOne }], still);
		plain.update(0);
		const [solidMesh] = drawn(plain.mount);
		expect(solidMesh.material.defines.FX_NORMALS).toBeUndefined();
		expect(solidMesh.material.side).toBe(FrontSide);
		const both = stage([{ template: panel([], panelMaterial) }], still);
		both.update(0);
		expect(drawn(both.mount)[0].material.side).toBe(DoubleSide);
	});

	test("a clip fades a blend texture by its tint", () => {
		const blended: EffectMaterial = {
			...panelMaterial,
			keywords: ["_SAMPLE_TEX0"],
			floats: { _SampleTex0Use: 4, _UseBlend: 1 },
			colors: { _BlendTint: [1, 1, 1, 1] },
			textures: {
				_MainTex: { texture: 0, name: "t" },
				_SampleTex0: { texture: 0, name: "over" },
			},
		};
		const fade: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					{
						node: 1,
						prop: "vector",
						name: "_BlendTint",
						channel: 3,
						values: [1, 0],
					},
				],
			},
			loop: null,
		};
		const { mount, update } = stage(
			[{ template: panel([fade], blended) }],
			still,
		);
		update(0.75);
		expect(drawn(mount)[0].material.uniforms.uBlendTint.value.w).toBeCloseTo(
			0.25,
			9,
		);
	});

	test("particles are left where the effect's own clip had the emitter when they were born, counted from the window's start", () => {
		const slide: EffectAnim = {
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
						values: [0, 0, 0, 3, 0, 0, 6, 0, 0],
					},
				],
			},
			loop: null,
		};
		const t = template(
			[
				system(
					{ node: 1, moveWithTransform: 1 },
					{ startSpeed: constant(0), startLifetime: constant(9) },
				),
			],
			null,
			[node, { ...node, name: "emitter", parent: 0 }],
		);
		t.doc.anims = [slide];
		const { rig, update } = stage([{ template: t, plays: [[1, null]] }], still);
		update(2);
		const [sim] = rig.simsOf("clip")[0];
		const xs = Array.from({ length: sim.count }, (_, k) =>
			Math.abs(sim.pos[k * 3]),
		);
		expect(sim.count).toBeGreaterThan(10);
		// One second into the effect the emitter has gone from 0 to 3, not to 6.
		expect(Math.min(...xs)).toBeLessThan(0.3);
		expect(Math.max(...xs)).toBeGreaterThan(2.7);
		expect(Math.max(...xs)).toBeLessThanOrEqual(3.0001);
	});

	test("a particle renderer a loop clip turns off is on again when sought before the loop", () => {
		const late: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					{
						node: 1,
						prop: "s",
						name: "",
						channel: 0,
						values: [1, 1, 1, 1, 1, 1],
					},
				],
			},
			loop: {
				rate: 1,
				samples: 2,
				tracks: [
					{ node: 1, prop: "enabled", name: "", channel: 0, values: [0, 0] },
				],
			},
		};
		const { mount, update } = stage([{ template: emitter([late]) }], still);
		const root = mount.parent as Object3D;
		update(1.5);
		expect(sprites(root, 0).map((m) => m.visible)).toEqual([false]);
		update(0.5);
		expect(sprites(root, 0).map((m) => m.visible)).toEqual([true]);
	});

	const scaled = (scalingMode: number, parentScale: number, world = false) => {
		const t = template(
			[
				system(
					{
						node: 1,
						scalingMode,
						moveWithTransform: world ? 1 : 0,
						EmissionModule: {
							rateOverTime: constant(0),
							m_Bursts: [
								{
									time: 0,
									countCurve: constant(1),
									cycleCount: 1,
									repeatInterval: 1,
								},
							],
						},
					},
					{ startSpeed: constant(0), startSize: constant(1) },
				),
			],
			null,
			[
				{ ...node, s: [parentScale, parentScale, parentScale] },
				{
					...node,
					name: "emitter",
					parent: 0,
					t: [1, 0, 0],
					s: [0.5, 0.5, 0.5],
				},
			],
		);
		t.doc.materials = [panelMaterial];
		t.doc.systems[0].renderer = { m_RenderMode: 0, materials: [0], meshes: [] };
		t.textures.set("0", new Texture());
		t.textures.set("0:srgb", new Texture());
		const { mount, update } = stage([{ template: t }], still);
		update(0.1);
		const mesh = sprites(mount.parent as Object3D, 0)[0];
		mesh.updateWorldMatrix(true, false);
		const e = mesh.matrixWorld.elements;
		return {
			mesh,
			scale: Math.hypot(e[0], e[1], e[2]),
			at: [e[12], e[13], e[14]].map(Math.abs),
			size: mesh.geometry.getAttribute("iSize").getX(0),
		};
	};

	test("a system sized by its own node alone ignores the scale of what it hangs from", () => {
		// The whole tree's scale: three times a half.
		const tree = scaled(0, 3);
		expect(tree.scale).toBeCloseTo(1.5, 6);
		expect(tree.at[0]).toBeCloseTo(3, 6);
		// Its own alone: a half, standing where the tree puts it all the same.
		const own = scaled(1, 3);
		expect(own.scale).toBeCloseTo(0.5, 6);
		expect(own.at[0]).toBeCloseTo(3, 6);
		expect(own.mesh.visible).toBe(true);
	});

	test("a parent scaled to nothing hides a system sized by the tree, not one sized by its own node", () => {
		expect(scaled(0, 0).scale).toBe(0);
		const own = scaled(1, 0);
		expect(own.scale).toBeCloseTo(0.5, 6);
		// Drawn onto the parent, which is all a scale of nothing leaves of its place.
		expect(own.at).toEqual([0, 0, 0]);
		expect(own.mesh.visible).toBe(true);
	});

	test("particles left in the scene by a system sized by its own node are that node's size", () => {
		expect(scaled(0, 3, true).size).toBeCloseTo(1.5, 6);
		expect(scaled(1, 3, true).size).toBeCloseTo(0.5, 6);
	});

	test("the frame of a system sized by its own node turns as every node down to it turns", () => {
		const holder = new Group();
		const parent = new Object3D();
		const child = new Object3D();
		holder.add(parent);
		parent.add(child);
		parent.scale.set(2, 2, 2);
		parent.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
		child.position.set(1, 0, 0);
		child.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
		child.scale.set(0.25, 0.5, 1);
		const frame = new Object3D();
		holder.add(frame);
		standAlone(frame, child, holder);
		expect(frame.position.x).toBeCloseTo(0, 6);
		expect(frame.position.y).toBeCloseTo(2, 6);
		const x = new Vector3(1, 0, 0).applyQuaternion(frame.quaternion);
		expect([x.x, x.y]).toEqual([expect.closeTo(-1, 6), expect.closeTo(0, 6)]);
		expect(frame.scale.toArray()).toEqual([0.25, 0.5, 1]);
	});

	test("a clip changes which UV a texture reads, what a mask is read as, and the rim's colour", () => {
		const material: EffectMaterial = {
			...panelMaterial,
			keywords: ["_SAMPLE_TEX0", "_USE_FRESNEL"],
			floats: { _SampleTex0Use: 3, _UseSampleTex0AsAlpha: 1, _UseFresnel: 1 },
			colors: {
				_MainTexUVWeights: [1, 0, 0, 0],
				_SampleTex0UVWeights: [1, 0, 0, 0],
				_FresnelColor: [1, 1, 1, 1],
			},
			textures: {
				_MainTex: { texture: 0, name: "t" },
				_SampleTex0: { texture: 0, name: "mask" },
			},
		};
		const to = (
			prop: "float" | "vector",
			name: string,
			channel: number,
			value: number,
		) => ({
			node: 1,
			prop,
			name,
			channel,
			values: [value, value],
		});
		const anim: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					to("vector", "_MainTexUVWeights", 0, 0),
					to("vector", "_MainTexUVWeights", 1, 1),
					to("vector", "_SampleTex0UVWeights", 0, 0),
					to("vector", "_SampleTex0UVWeights", 2, 1),
					to("float", "_UseSampleTex0AsAlpha", 0, 0),
					to("vector", "_FresnelColor", 1, 4),
				],
			},
			loop: null,
		};
		const resting = panel([], material);
		const rest = stage([{ template: resting }], still);
		rest.update(0);
		const before = drawn(rest.mount)[0].material.uniforms;
		expect([before.uMainUvSet.value, before.uMask0UvSet.value]).toEqual([0, 0]);
		expect(before.uMask0AsAlpha.value).toBe(1);
		expect(before.uMask0.value).toBe(resting.textures.get("0"));
		const moved = panel([anim], material);
		const { mount, update } = stage([{ template: moved }], still);
		update(0.5);
		const u = drawn(mount)[0].material.uniforms;
		expect([u.uMainUvSet.value, u.uMask0UvSet.value]).toEqual([1, 2]);
		expect(u.uMask0AsAlpha.value).toBe(0);
		expect(u.uMask0.value).toBe(moved.textures.get("0:srgb"));
		// The game marks the colour as gamma: 4 there is 4^2.2 in light.
		expect(before.uFresnelColor.value.y).toBe(1);
		expect(u.uFresnelColor.value.y).toBeCloseTo(4 ** 2.2, 5);
	});

	test("an effect starts its own delay after its window does: the clip is that far along", () => {
		const t = panel([moved]);
		t.doc.logic = { delay: 0.5, duration: 0, loop: true };
		const { mount, update } = stage(
			[{ template: t, plays: [[1, null]] }],
			still,
		);
		update(2);
		// Half a second into the clip, not one: x goes 0 to 4 over its first second.
		expect(drawn(mount)[0].parent?.position.x).toBeCloseTo(2, 9);
	});

	test("an effect that began in the clip before is that far along when this one starts", () => {
		const before = panel([moved]);
		const { mount, update } = stage(
			[{ template: before, plays: [[-0.25, null]] }],
			still,
		);
		update(0.25);
		// Half a second old a quarter second in: x goes 0 to 4 over its first second.
		expect(drawn(mount)[0].parent?.position.x).toBeCloseTo(2, 9);

		const emitting = () =>
			template([system({}, { startLifetime: constant(9) })]);
		const early = stage([{ template: emitting(), plays: [[-1, null]] }]);
		const whole = stage([{ template: emitting(), plays: [[0, null]] }]);
		early.update(0.5);
		whole.update(1.5);
		const [a] = early.rig.simsOf("clip")[0];
		const [b] = whole.rig.simsOf("clip")[0];
		expect(a.count).toBeGreaterThan(0);
		expect(a.count).toBe(b.count);
	});

	test("particles are left where the mount was when they were born, the effect's delay counted", () => {
		const t = template(
			[
				system(
					{ moveWithTransform: 1 },
					{ startSpeed: constant(0), startLifetime: constant(9) },
				),
			],
			{ delay: 0.5, duration: 0, loop: true },
		);
		const along: Pose = (mount, time) => {
			mount.position.set(time, 0, 0);
		};
		const { rig, update } = stage([{ template: t, plays: [[1, null]] }], along);
		update(2.5);
		const [sim] = rig.simsOf("clip")[0];
		const xs = Array.from({ length: sim.count }, (_, k) =>
			Math.abs(sim.pos[k * 3]),
		);
		// Born from 1.5 s of the clip on, not from 1 s.
		expect(Math.min(...xs)).toBeGreaterThan(1.45);
		expect(Math.min(...xs)).toBeLessThan(1.7);
		expect(Math.max(...xs)).toBeGreaterThan(2.3);
	});

	test("an effect whose nodes cannot be walked fails alone, and the walk along the clip is finished", () => {
		const knot = template(
			[
				system(
					{ node: 0, moveWithTransform: 1 },
					{ gravityModifier: constant(1) },
				),
			],
			null,
			[
				{ ...node, parent: 1 },
				{ ...node, name: "b", parent: 0 },
			],
		);
		const sound = template([
			system({ moveWithTransform: 1 }, { gravityModifier: constant(1) }),
		]);
		const { rig, update, world } = stage([
			{ template: knot },
			{ template: sound },
		]);
		const warn = console.warn;
		console.warn = () => {};
		try {
			expect(() => update(0.5)).not.toThrow();
			update(0.6);
		} finally {
			console.warn = warn;
		}
		expect(rig.warnings).toHaveLength(1);
		expect(rig.simsOf("clip")[0]).toHaveLength(0);
		expect(rig.simsOf("clip")[1][0].count).toBeGreaterThan(0);
		expect(world.walks).toBeGreaterThan(0);
	});

	test("an effect on a hidden mount is out of the scene, its scene-space particles too, and is given back when the clip is left", () => {
		const t = emitter([], { moveWithTransform: 1 });
		const { rig, mount, update } = stage([{ template: t }], still);
		update(0.5);
		const root = mount.parent as Object3D;
		const [mesh] = sprites(root, 0);
		const chain = () => {
			for (let o: Object3D | null = mesh; o; o = o.parent) {
				if (!o.visible) return false;
			}
			return true;
		};
		expect(chain()).toBe(true);
		mount.visible = false;
		update(0.6);
		expect(chain()).toBe(false);
		expect(mount.children.every((child) => !child.visible)).toBe(true);
		mount.visible = true;
		update(0.7);
		expect(chain()).toBe(true);
		const gone = { geometry: 0, material: 0 };
		mesh.geometry.addEventListener("dispose", () => gone.geometry++);
		mesh.material.addEventListener("dispose", () => gone.material++);
		rig.update("another", 0, true, null, "a");
		expect(gone).toEqual({ geometry: 1, material: 1 });
	});

	test("a clip changes a material's strength, its disturbance and how its textures run", () => {
		const material: EffectMaterial = {
			...panelMaterial,
			keywords: ["_SAMPLE_TEX0", "_SAMPLE_TEX1", "_SAMPLE_TEX2"],
			floats: {
				_TintColorIntensity: 1,
				_MainTexUseDisturb: 1,
				_DisturbUIntensity1: 0,
				_SampleTex0Use: 0,
				_SampleTex1Use: 4,
				_SampleTex2Use: 5,
				_UseBlend: 1,
				_UseDissolve: 1,
			},
			colors: {
				_SampleTex1UVSpeed: [0, 0, 0, 0],
				_SampleTex1UVWeights: [1, 0, 0, 0],
				_SampleTex2UVSpeed: [0, 0, 0, 0],
			},
			textures: {
				_MainTex: { texture: 0, name: "t" },
				_SampleTex0: { texture: 0, name: "disturb" },
				_SampleTex1: { texture: 0, name: "over" },
				_SampleTex2: { texture: 0, name: "dissolve" },
			},
		};
		const to = (
			prop: "float" | "vector",
			name: string,
			channel: number,
			value: number,
		) => ({
			node: 1,
			prop,
			name,
			channel,
			values: [value, value],
		});
		const anim: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					to("float", "_TintColorIntensity", 0, 3),
					to("float", "_DisturbUIntensity1", 0, 0.5),
					to("vector", "_SampleTex1UVSpeed", 0, 6),
					to("vector", "_SampleTex1UVWeights", 0, 0),
					to("vector", "_SampleTex1UVWeights", 1, 1),
					to("vector", "_SampleTex2UVSpeed", 1, 7),
				],
			},
			loop: null,
		};
		const { mount, update } = stage(
			[{ template: panel([anim], material) }],
			still,
		);
		update(0.5);
		const u = drawn(mount)[0].material.uniforms;
		expect(u.uIntensity.value).toBe(3);
		expect(u.uDisturbAmount.value.x).toBe(0.5);
		expect(u.uBlendSpeed.value.x).toBe(6);
		expect(u.uBlendUvSet.value).toBe(1);
		expect(u.uDissolveSpeed.value.y).toBe(7);
	});

	test("a clip that turns a mask into something else leaves the other mask its own numbers", () => {
		const material: EffectMaterial = {
			...panelMaterial,
			keywords: ["_SAMPLE_TEX0", "_SAMPLE_TEX1"],
			floats: { _SampleTex0Use: 3, _SampleTex1Use: 3 },
			colors: {
				_SampleTex0UVSpeed: [1, 0, 0, 0],
				_SampleTex1UVSpeed: [2, 0, 0, 0],
			},
			textures: {
				_MainTex: { texture: 0, name: "t" },
				_SampleTex0: { texture: 0, name: "a" },
				_SampleTex1: { texture: 0, name: "b" },
			},
		};
		const anim: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					{
						node: 1,
						prop: "float",
						name: "_SampleTex0Use",
						channel: 0,
						values: [1, 1],
					},
					{
						node: 1,
						prop: "vector",
						name: "_SampleTex1UVSpeed",
						channel: 0,
						values: [5, 5],
					},
				],
			},
			loop: null,
		};
		const { mount, update } = stage(
			[{ template: panel([anim], material) }],
			still,
		);
		update(0.5);
		const u = drawn(mount)[0].material.uniforms;
		expect(u.uMask0Speed.value.x).toBe(1);
		expect(u.uMask1Speed.value.x).toBe(5);
	});

	test("an effect's mesh adds nothing to the model's bounds", () => {
		const t = panel([]);
		const wide = new BufferGeometry();
		wide.setAttribute(
			"position",
			new BufferAttribute(
				new Float32Array([-100, 0, 0, 100, 0, 0, 0, 100, 0]),
				3,
			),
		);
		t.meshes.set(0, wide);
		const { mount, update } = stage([{ template: t }], still);
		update(0.5);
		const root = mount.parent as Object3D;
		root.updateWorldMatrix(true, true);
		expect(new Box3().setFromObject(root).isEmpty()).toBe(true);
	});

	test("an effect that fails after it was built gives back what it drew", () => {
		const { rig, mount, update } = stage([{ template: emitter([]) }], still);
		update(0.5);
		const [mesh] = sprites(mount.parent as Object3D, 0);
		let gone = 0;
		mesh.material.addEventListener("dispose", () => gone++);
		const [sim] = rig.simsOf("clip")[0];
		sim.begin = () => {
			throw new Error("broken");
		};
		const warn = console.warn;
		console.warn = () => {};
		try {
			update(0.6);
		} finally {
			console.warn = warn;
		}
		expect(gone).toBe(1);
		expect(sprites(mount.parent as Object3D, 0)).toHaveLength(0);
	});

	test("between two kept poses an emitter is where it was on the way, not at the earlier one", () => {
		const t = template([
			system(
				{ moveWithTransform: 1 },
				{ startSpeed: constant(0), startLifetime: constant(9) },
			),
		]);
		const along: Pose = (mount, time) => {
			mount.position.set(time, 0, 0);
		};
		const { rig, update } = stage([{ template: t }], along);
		update(1);
		const [sim] = rig.simsOf("clip")[0];
		expect(sim.count).toBeGreaterThan(10);
		for (let k = 0; k < sim.count; k++) {
			// Born `age` seconds ago, where the mount then was.
			expect(
				Math.abs(Math.abs(sim.pos[k * 3]) - (1 - sim.age[k])),
			).toBeLessThan(0.012);
		}
	});

	test("a clip changes a material's tint and its blend texture's tiling", () => {
		const material: EffectMaterial = {
			...panelMaterial,
			keywords: ["_SAMPLE_TEX0"],
			floats: { _SampleTex0Use: 4, _UseBlend: 1 },
			colors: { _TintColor: [1, 1, 1, 1], _BlendTint: [1, 1, 1, 1] },
			textures: {
				_MainTex: { texture: 0, name: "t" },
				_SampleTex0: { texture: 0, name: "over" },
			},
		};
		const anim: EffectAnim = {
			node: 0,
			start: {
				rate: 1,
				samples: 2,
				tracks: [
					{
						node: 1,
						prop: "vector",
						name: "_TintColor",
						channel: 3,
						values: [0.5, 0.5],
					},
					{
						node: 1,
						prop: "tiling",
						name: "_SampleTex0",
						channel: 2,
						values: [0.75, 0.75],
					},
				],
			},
			loop: null,
		};
		const { mount, update } = stage(
			[{ template: panel([anim], material) }],
			still,
		);
		update(0.5);
		const u = drawn(mount)[0].material.uniforms;
		expect(u.uTint.value.w).toBe(0.5);
		expect(u.uBlendST.value.z).toBe(0.75);
	});

	test("an effect that does not turn with its mount stays upright while the mount turns", () => {
		const content = new Group();
		const mount = new Object3D();
		content.add(mount);
		const rig = new EffectsRig(content);
		for (const turns of [false, true]) {
			rig.add(
				"clip",
				template([system()]),
				{
					effect: "t",
					plays: [[0, null]],
					on: null,
					mount: "",
					unplaced: false,
					turns,
					offset: null,
				},
				mount,
			);
		}
		mount.rotation.set(0, 0, 1.2);
		rig.update("clip", 0.5, true, null, "a");
		content.updateWorldMatrix(true, true);
		const tilt = mount.children.map((holder) => {
			const e = holder.matrixWorld.elements;
			return Math.abs(Math.atan2(e[1], e[0]));
		});
		// The mirrored x axis of the upright one still lies along x; the other turned 1.2.
		expect(Math.min(tilt[0], Math.PI - tilt[0])).toBeCloseTo(0, 6);
		expect(Math.min(tilt[1], Math.PI - tilt[1])).toBeCloseTo(1.2, 6);
	});

	test("a walk along the clip that breaks stops nothing: the effects step where they are", () => {
		const t = template([
			system({ moveWithTransform: 1 }, { gravityModifier: constant(1) }),
		]);
		const { rig, world, update } = stage([{ template: t }]);
		world.pose = (mount, time) => {
			if (world.poses > 3 && time !== world.now) throw new Error("no pose");
			turning(mount, time);
		};
		const warn = console.warn;
		console.warn = () => {};
		try {
			expect(() => update(0.5)).not.toThrow();
		} finally {
			console.warn = warn;
		}
		expect(rig.simsOf("clip")[0][0].count).toBeGreaterThan(0);
	});
});

describe("effects rig, a material's textures", () => {
	test("a colour mask reads the colour copy of its texture, a brightness mask the stored copy", () => {
		const t = template([]);
		const stored = new Texture();
		const colour = new Texture();
		t.textures.set("0", stored);
		t.textures.set("0:srgb", colour);
		const mask = (asAlpha: number) =>
			materialTextures(t, {
				name: "m",
				shader: "HGRP/Effect/VFXBaseV2",
				keywords: ["_SAMPLE_TEX0"],
				queue: 3000,
				floats: { _SampleTex0Use: 3, _UseSampleTex0AsAlpha: asAlpha },
				colors: {},
				textures: { _SampleTex0: { texture: 0, name: "mask" } },
			}).masks[0]?.texture;
		expect(mask(0)).toBe(colour);
		expect(mask(1)).toBe(stored);
	});

	test("of two masks, each one's texture copy follows its own switch", () => {
		const t = template([]);
		const copies = ["0", "0:srgb", "1", "1:srgb"].map((key) => {
			const texture = new Texture();
			t.textures.set(key, texture);
			return texture;
		});
		const material = (first: number, second: number) => ({
			name: "m",
			shader: "HGRP/Effect/VFXBaseV2",
			keywords: ["_SAMPLE_TEX0", "_SAMPLE_TEX1"],
			queue: 3000,
			floats: {
				_SampleTex0Use: 3,
				_UseSampleTex0AsAlpha: first,
				_SampleTex1Use: 3,
				_UseSampleTex1AsAlpha: second,
			},
			colors: {},
			textures: {
				_SampleTex0: { texture: 0, name: "a" },
				_SampleTex1: { texture: 1, name: "b" },
			},
		});
		const built = effectMaterial(
			materialParams(material(1, 1)),
			materialTextures(t, material(1, 1)),
			{
				mode: 6,
				localAligned: false,
				tiles: [1, 1],
				lengthScale: 1,
				velocityScale: 0,
				pivot: [0, 0, 0],
				vertexColors: false,
				secondUv: false,
			},
		);
		const bound = () => [
			built.uniforms.uMask0.value,
			built.uniforms.uMask1.value,
		];
		expect(bound()).toEqual([copies[0], copies[2]]);
		refreshMaterial(
			built,
			materialParams(material(1, 0)),
			materialTextures(t, material(1, 0)),
		);
		expect(bound()).toEqual([copies[0], copies[3]]);
		refreshMaterial(
			built,
			materialParams(material(0, 1)),
			materialTextures(t, material(0, 1)),
		);
		expect(bound()).toEqual([copies[1], copies[2]]);
	});

	test("a mask's texture copy follows its switch both ways", () => {
		const t = template([]);
		const stored = new Texture();
		const colour = new Texture();
		t.textures.set("0", stored);
		t.textures.set("0:srgb", colour);
		const material = (asAlpha: number) => ({
			name: "m",
			shader: "HGRP/Effect/VFXBaseV2",
			keywords: ["_SAMPLE_TEX0"],
			queue: 3000,
			floats: { _SampleTex0Use: 3, _UseSampleTex0AsAlpha: asAlpha },
			colors: {},
			textures: { _SampleTex0: { texture: 0, name: "mask" } },
		});
		const built = effectMaterial(
			materialParams(material(1)),
			materialTextures(t, material(1)),
			{
				mode: 6,
				localAligned: false,
				tiles: [1, 1],
				lengthScale: 1,
				velocityScale: 0,
				pivot: [0, 0, 0],
				vertexColors: false,
				secondUv: false,
			},
		);
		expect(built.uniforms.uMask0.value).toBe(stored);
		refreshMaterial(
			built,
			materialParams(material(0)),
			materialTextures(t, material(0)),
		);
		expect(built.uniforms.uMask0.value).toBe(colour);
		expect(built.uniforms.uMask0AsAlpha.value).toBe(0);
		refreshMaterial(
			built,
			materialParams(material(1)),
			materialTextures(t, material(1)),
		);
		expect(built.uniforms.uMask0.value).toBe(stored);
		expect(built.uniforms.uMask0AsAlpha.value).toBe(1);
	});
});
