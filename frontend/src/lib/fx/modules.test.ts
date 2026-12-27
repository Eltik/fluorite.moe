import { describe, expect, test } from "bun:test";
import type {
	Curve,
	Gradient,
	MinMaxCurve,
	MinMaxGradient,
} from "@/lib/fx/curves";
import { evalMinMaxGradient } from "@/lib/fx/curves";
import { materialParams } from "@/lib/fx/effect";
import {
	EffectSim,
	type Mat4,
	ParticleSim,
	STEP,
	type SystemDoc,
} from "@/lib/fx/sim";
import { buildTrails, trailBuffers } from "@/lib/fx/trails";

const flat: Curve = { m_Curve: [] };
const constant = (scalar: number): MinMaxCurve => ({
	minMaxState: 0,
	scalar,
	minScalar: scalar,
	maxCurve: flat,
	minCurve: flat,
});
const rgba = (r: number, g: number, b: number, a = 1) => ({ r, g, b, a });
const tint = (r: number, g: number, b: number, a = 1): MinMaxGradient =>
	({
		minMaxState: 0,
		maxColor: rgba(r, g, b, a),
		minColor: rgba(r, g, b, a),
	}) as MinMaxGradient;
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

type Init = Partial<SystemDoc["InitialModule"]>;

/** A system that gives `count` particles at once and nothing after. */
function burstOf(
	count: number,
	over: Partial<SystemDoc> = {},
	init: Init = {},
): SystemDoc {
	return {
		node: 0,
		lengthInSec: 100,
		looping: false,
		moveWithTransform: 0,
		randomSeed: 11,
		InitialModule: {
			maxNumParticles: 500,
			startLifetime: constant(50),
			startSpeed: constant(0),
			startSize: constant(1),
			startRotation: constant(0),
			startColor: tint(1, 1, 1),
			gravityModifier: constant(0),
			...init,
		},
		EmissionModule: {
			rateOverTime: constant(0),
			m_Bursts: [
				{
					time: 0,
					countCurve: constant(count),
					cycleCount: 1,
					repeatInterval: 0.01,
					probability: 1,
				},
			],
		},
		...over,
	};
}

function run(doc: SystemDoc, steps: number, emitter: Mat4 = IDENTITY) {
	const sim = new ParticleSim(doc);
	sim.advance(steps * STEP, emitter);
	return sim;
}

/** The emitter's X axis shown along Y: a quarter turn about Z. */
const QUARTER: Mat4 = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Along +X from the origin: the default direction (+Z) turned about Y. */
const ALONG_X = { type: 99, m_Rotation: { x: 0, y: 90, z: 0 } };

describe("particle modules, at birth", () => {
	test("a particle starts turned by its start rotation", () => {
		const sim = run(burstOf(1, {}, { startRotation: constant(0.5) }), 10);
		expect(sim.rot[2]).toBeCloseTo(0.5, 6);
	});

	test("a shape is scaled, then turned, then moved", () => {
		const sim = run(
			burstOf(200, {
				ShapeModule: {
					type: 12,
					radius: { value: 1 },
					m_Scale: { x: 3, y: 1, z: 1 },
					m_Rotation: { x: 0, y: 0, z: 90 },
					m_Position: { x: 0, y: 10, z: 0 },
				},
			}),
			1,
		);
		let far = 0;
		for (let i = 0; i < sim.count; i++) {
			// The line along X, three long each way, now stands along Y.
			expect(Math.abs(sim.pos[i * 3])).toBeLessThan(1e-5);
			far = Math.max(far, Math.abs(sim.pos[i * 3 + 1] - 10));
		}
		expect(far).toBeGreaterThan(2);
		expect(far).toBeLessThanOrEqual(3);
	});

	test("a hemisphere emits on one side only", () => {
		const sim = run(
			burstOf(200, { ShapeModule: { type: 2, radius: { value: 1 } } }),
			1,
		);
		let low = Number.POSITIVE_INFINITY;
		for (let i = 0; i < sim.count; i++) low = Math.min(low, sim.pos[i * 3 + 2]);
		expect(low).toBeGreaterThanOrEqual(0);
	});

	test("a cone's directions open as wide as its angle", () => {
		const sim = run(
			burstOf(
				300,
				{ ShapeModule: { type: 4, angle: 45, radius: { value: 0 } } },
				{ startSpeed: constant(1) },
			),
			1,
		);
		let least = 1;
		for (let i = 0; i < sim.count; i++) {
			least = Math.min(least, sim.velocity[i * 3 + 2]);
		}
		// Forty-five degrees off the axis is cos 45 along it.
		expect(least).toBeGreaterThan(0.7);
		expect(least).toBeLessThan(0.75);
	});

	test("particles left in the scene take the emitter's scale", () => {
		const big: Mat4 = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1];
		const sim = run(burstOf(1, { moveWithTransform: 1 }), 1, big);
		expect(sim.size[0]).toBeCloseTo(2, 6);
		expect(run(burstOf(1), 1, big).size[0]).toBeCloseTo(1, 6);
	});

	test("a burst fires only as often as its probability says", () => {
		const doc = burstOf(5);
		const bursts = doc.EmissionModule?.m_Bursts ?? [];
		bursts[0].probability = 0;
		expect(run(doc, 5).count).toBe(0);
		bursts[0].probability = 1;
		expect(run(doc, 5).count).toBe(5);
	});

	test("a burst just before a looping system wraps is not lost", () => {
		const doc = burstOf(4, { looping: true, lengthInSec: 0.99 });
		const bursts = doc.EmissionModule?.m_Bursts ?? [];
		// The step from 59/60 to 1 s crosses the wrap at 0.99.
		bursts[0].time = 0.985;
		expect(run(doc, 90).count).toBe(4);
		expect(run(doc, 120).count).toBe(8);
	});
});

describe("particle modules, over a life", () => {
	const delta = (doc: SystemDoc, read: (sim: ParticleSim) => number) =>
		read(run(doc, 40)) - read(run(doc, 10));

	test("rotation over lifetime turns a particle at its rate", () => {
		const doc = burstOf(1, { RotationModule: { curve: constant(2) } });
		expect(delta(doc, (sim) => sim.rot[2])).toBeCloseTo(2 * 30 * STEP, 5);
	});

	test("velocity over lifetime and its radial part add to the speed", () => {
		const doc = burstOf(1, {
			ShapeModule: { type: 99, m_Position: { x: 1, y: 0, z: 0 } },
			VelocityModule: {
				x: constant(3),
				y: constant(0),
				z: constant(0),
				radial: constant(2),
			},
		});
		const sim = run(doc, 10);
		// Three along X, and two more away from the centre, which is behind.
		expect(sim.velocity[0]).toBeCloseTo(5, 5);
		expect(sim.velocity[1]).toBeCloseTo(0, 5);
		expect(delta(doc, (s) => s.pos[0])).toBeCloseTo(5 * 30 * STEP, 4);
	});

	test("limit velocity brings a fast particle down to the limit", () => {
		const doc = burstOf(
			1,
			{
				ShapeModule: ALONG_X,
				ClampVelocityModule: { magnitude: constant(1), dampen: 1 },
			},
			{ startSpeed: constant(10) },
		);
		const sim = run(doc, 10);
		expect(Math.abs(sim.velocity[0])).toBeCloseTo(1, 5);
		expect(Math.abs(sim.velocity[2])).toBeLessThan(1e-5);
	});

	test("noise pushes a particle that would otherwise rest", () => {
		const at = { type: 99, m_Position: { x: 0.37, y: 0.21, z: 0.83 } };
		const still = run(burstOf(1, { ShapeModule: at }), 10);
		expect(still.velocity[0]).toBe(0);
		const pushed = run(
			burstOf(1, {
				ShapeModule: at,
				NoiseModule: { strength: constant(1), frequency: 1 },
			}),
			10,
		);
		for (let c = 0; c < 3; c++) {
			expect(Math.abs(pushed.velocity[c])).toBeGreaterThan(1e-3);
			expect(Math.abs(pushed.velocity[c])).toBeLessThanOrEqual(1);
		}
	});

	test("gravity pulls down in the scene, whichever way the emitter is turned", () => {
		const doc = burstOf(1, {}, { gravityModifier: constant(1) });
		const sim = run(doc, 30, QUARTER);
		// The scene's down is the turned emitter's -X.
		expect(sim.velocity[0]).toBeLessThan(-4);
		expect(Math.abs(sim.velocity[1])).toBeLessThan(1e-4);
		const upright = run(doc, 30);
		expect(upright.velocity[1]).toBeCloseTo(sim.velocity[0], 5);
		expect(Math.abs(upright.velocity[0])).toBeLessThan(1e-4);
	});

	test("size over lifetime scales each axis by its own curve", () => {
		const sim = run(
			burstOf(1, {
				SizeModule: {
					curve: constant(2),
					y: constant(3),
					z: constant(4),
					separateAxes: true,
				},
			}),
			10,
		);
		expect(Array.from(sim.size.subarray(0, 3))).toEqual([2, 3, 4]);
	});

	test("custom data carries its curves to the shader", () => {
		const sim = run(
			burstOf(1, {
				CustomDataModule: {
					mode0: 1,
					vector0_0: constant(0.25),
					vector0_1: constant(0.5),
					vector0_2: constant(0.75),
					vector0_3: constant(1),
				},
			}),
			10,
		);
		expect(Array.from(sim.custom.subarray(0, 4))).toEqual([0.25, 0.5, 0.75, 1]);
	});
});

describe("particle state, kept and restored", () => {
	const moving = (time: number): Mat4 => [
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
		time * 3,
		0,
		0,
		1,
	];
	const byDistance = () =>
		new ParticleSim({
			...burstOf(0, { looping: true, moveWithTransform: 1 }),
			EmissionModule: {
				rateOverTime: constant(0),
				rateOverDistance: constant(5),
				m_Bursts: [],
			},
		});

	test("a state loaded into another system goes on exactly as the first", () => {
		const straight = byDistance();
		straight.advance(1, moving);
		const first = byDistance();
		first.advance(0.5, moving);
		const other = byDistance();
		other.load(first.save());
		while (other.steps < straight.steps) {
			other.begin(moving(other.steps * STEP));
			other.step(true);
		}
		expect(other.count).toBe(straight.count);
		expect(Array.from(other.pos.subarray(0, other.count * 3))).toEqual(
			Array.from(straight.pos.subarray(0, straight.count * 3)),
		);
	});

	test("going one step on costs one step, however many states are kept", () => {
		const effect = new EffectSim([byDistance()]);
		let asked = 0;
		const emitter = (_index: number, time: number) => {
			asked++;
			return moving(time);
		};
		// Five steps past the last kept state: going on must not start from it.
		effect.advance(3 + 5 * STEP, emitter);
		expect(effect.keptStates).toBeGreaterThan(2);
		asked = 0;
		effect.advance(3 + 6 * STEP, emitter);
		expect(asked).toBe(1);
		effect.advance(Number.POSITIVE_INFINITY, emitter);
		effect.advance(Number.NaN, emitter);
		expect(asked).toBe(1);
	});
});

describe("colours and materials", () => {
	const ramp = (from: number, to: number): Gradient =>
		({
			m_Mode: 0,
			m_NumColorKeys: 2,
			m_NumAlphaKeys: 2,
			key0: rgba(from, from, from, from),
			key1: rgba(to, to, to, to),
			ctime0: 0,
			ctime1: 65535,
			atime0: 0,
			atime1: 65535,
		}) as unknown as Gradient;

	test("a random colour is picked along the gradient, not read at the time", () => {
		const g = { minMaxState: 4, maxGradient: ramp(0, 1) } as MinMaxGradient;
		expect(evalMinMaxGradient(g, 0.9, 0.25)[0]).toBeCloseTo(0.25, 5);
	});

	test("two gradients are mixed by the particle's pick", () => {
		const g = {
			minMaxState: 3,
			minGradient: ramp(0, 0),
			maxGradient: ramp(1, 1),
		} as MinMaxGradient;
		expect(evalMinMaxGradient(g, 0.5, 0.25)[0]).toBeCloseTo(0.25, 5);
		expect(evalMinMaxGradient(g, 0.5, 1)[3]).toBeCloseTo(1, 5);
	});

	test("only an opaque material writes depth", () => {
		const material = (floats: Record<string, number>) =>
			materialParams({
				name: "m",
				shader: "HGRP/Effect/VFXBaseV2",
				keywords: [],
				queue: 3000,
				floats,
				colors: {},
				textures: {},
			});
		expect(material({ _ZWrite: 1, _SurfaceType: 1 }).depthWrite).toBe(false);
		expect(material({ _ZWrite: 1, _SurfaceType: 0 }).depthWrite).toBe(true);
		expect(material({ _ZWrite: 0, _SurfaceType: 0 }).depthWrite).toBe(false);
	});
});

describe("trails", () => {
	const trailed = (trail: Partial<NonNullable<SystemDoc["TrailModule"]>>) =>
		burstOf(
			20,
			{
				ShapeModule: { type: 0, radius: { value: 1 } },
				TrailModule: { lifetime: constant(1), ...trail },
			},
			// A trail as long as a two-second life keeps a point every 1/15 s.
			{ startSpeed: constant(1), startLifetime: constant(2) },
		);
	const built = (doc: SystemDoc, emitter: Mat4 = IDENTITY) => {
		const sim = run(doc, 30, emitter);
		const out = trailBuffers(sim);
		const indices = buildTrails(sim, out, emitter);
		return { sim, out, indices };
	};

	test("only the given share of the particles leaves a trail", () => {
		expect(built(trailed({ ratio: 0 })).indices).toBe(0);
		const all = built(trailed({ ratio: 1 })).indices;
		const half = built(trailed({ ratio: 0.5 })).indices;
		expect(half).toBeGreaterThan(0);
		expect(half).toBeLessThan(all);
	});

	test("a trail left in the scene starts where the particle is in the scene", () => {
		const shifted: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1];
		const { sim, out } = built(trailed({ worldSpace: true }), shifted);
		expect(out.position[0]).toBeCloseTo(sim.pos[0] + 5, 4);
		const riding = built(trailed({}), shifted);
		expect(riding.out.position[0]).toBeCloseTo(riding.sim.pos[0], 4);
	});

	test("a trail takes the particle's colour times its own", () => {
		const { out } = built(
			trailed({ colorOverLifetime: tint(0.5, 0.25, 1, 0.5) }),
		);
		expect(Array.from(out.color.subarray(0, 4))).toEqual([0.5, 0.25, 1, 0.5]);
	});

	test("each point of a strip knows the way to the next", () => {
		const { out } = built(trailed({}));
		for (let c = 0; c < 3; c++) {
			// Vertices 0 and 1 are the first point, 2 and 3 the second.
			const way = out.position[6 + c] - out.position[c];
			expect(out.tangent[c]).toBe(way);
			expect(out.tangent[3 + c]).toBe(way);
		}
		expect(
			Math.hypot(out.tangent[0], out.tangent[1], out.tangent[2]),
		).toBeGreaterThan(0);
	});
});
