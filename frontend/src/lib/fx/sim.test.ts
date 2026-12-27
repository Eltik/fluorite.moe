import { describe, expect, test } from "bun:test";
import {
	type Curve,
	evalCurve,
	evalGradient,
	evalMinMax,
	evalMinMaxGradient,
	type Gradient,
	type MinMaxCurve,
	type MinMaxGradient,
	rng,
} from "@/lib/fx/curves";
import {
	effectTime,
	materialParams,
	parseEffect,
	parseFxTable,
	textureWraps,
} from "@/lib/fx/effect";
import { EffectSim, ParticleSim, type SystemDoc } from "@/lib/fx/sim";
import { buildTrails, trailBuffers, trailInWorld } from "@/lib/fx/trails";

const flat: Curve = { m_Curve: [] };
const constant = (scalar: number): MinMaxCurve => ({
	minMaxState: 0,
	scalar,
	minScalar: scalar,
	maxCurve: flat,
	minCurve: flat,
});
const line = (from: number, to: number): Curve => ({
	m_Curve: [
		{ time: 0, value: from, inSlope: to - from, outSlope: to - from },
		{ time: 1, value: to, inSlope: to - from, outSlope: to - from },
	],
});
const white = { r: 1, g: 1, b: 1, a: 1 };
const gradient = (keys: [number, number][]): Gradient => {
	const g: Gradient = {
		m_Mode: 0,
		m_NumColorKeys: keys.length,
		m_NumAlphaKeys: keys.length,
	};
	keys.forEach(([t, v], i) => {
		g[`ctime${i}`] = t * 65535;
		g[`atime${i}`] = t * 65535;
		g[`key${i}`] = { r: v, g: v, b: v, a: v };
	});
	return g;
};
const solid: MinMaxGradient = {
	minMaxState: 0,
	maxColor: white,
	minColor: white,
	maxGradient: gradient([[0, 1]]),
	minGradient: gradient([[0, 1]]),
};

function system(over: Partial<SystemDoc> = {}): SystemDoc {
	return {
		node: 0,
		lengthInSec: 1,
		looping: false,
		moveWithTransform: 0,
		randomSeed: 7,
		InitialModule: {
			maxNumParticles: 100,
			startLifetime: constant(1),
			startSpeed: constant(0),
			startSize: constant(1),
			startRotation: constant(0),
			startColor: solid,
			gravityModifier: constant(0),
		},
		EmissionModule: { rateOverTime: constant(0), m_Bursts: [] },
		...over,
	};
}

const burst = (count: number, time = 0) => ({
	time,
	countCurve: constant(count),
	cycleCount: 1,
	repeatInterval: 0.01,
	probability: 1,
});

describe("curves", () => {
	test("a curve is a Hermite between its keys and held outside them", () => {
		expect(evalCurve(line(2, 4), 0.5)).toBeCloseTo(3, 6);
		expect(evalCurve(line(2, 4), -1)).toBe(2);
		expect(evalCurve(line(2, 4), 9)).toBe(4);
		expect(evalCurve(flat, 0.5)).toBe(0);
		const ease: Curve = {
			m_Curve: [
				{ time: 0, value: 0, inSlope: 0, outSlope: 0 },
				{ time: 1, value: 1, inSlope: 0, outSlope: 0 },
			],
		};
		expect(evalCurve(ease, 0.25)).toBeCloseTo(0.15625, 6);
	});

	test("a slope lost to infinity steps", () => {
		const step: Curve = {
			m_Curve: [
				{ time: 0, value: 1, inSlope: 0, outSlope: null },
				{ time: 1, value: 5, inSlope: null, outSlope: 0 },
			],
		};
		expect(evalCurve(step, 0.9)).toBe(1);
		expect(evalCurve(step, 1)).toBe(5);
	});

	test("a min-max curve reads its four states", () => {
		const c = (state: number): MinMaxCurve => ({
			minMaxState: state,
			scalar: 10,
			minScalar: 2,
			maxCurve: line(0, 1),
			minCurve: line(1, 1),
		});
		expect(evalMinMax(c(0), 0.5, 0.5)).toBe(10);
		expect(evalMinMax(c(1), 0.5, 0.5)).toBeCloseTo(5, 6);
		expect(evalMinMax(c(2), 0.5, 0)).toBeCloseTo(10, 6);
		expect(evalMinMax(c(2), 0.5, 1)).toBeCloseTo(5, 6);
		expect(evalMinMax(c(3), 0.5, 0.25)).toBe(4);
		expect(evalMinMax(undefined, 0, 0)).toBe(0);
	});

	test("a gradient blends colour and alpha keys by their own times", () => {
		const g = gradient([
			[0, 0],
			[0.5, 1],
			[1, 0],
		]);
		expect(evalGradient(g, 0.25)[0]).toBeCloseTo(0.5, 4);
		expect(evalGradient(g, 0.75)[3]).toBeCloseTo(0.5, 4);
		expect(evalGradient(g, 2)).toEqual([0, 0, 0, 0]);
		const fixed = { ...g, m_Mode: 1 };
		expect(evalGradient(fixed, 0.25)[0]).toBe(1);
		const two: MinMaxGradient = {
			...solid,
			minMaxState: 2,
			minColor: { r: 0, g: 0, b: 0, a: 0 },
		};
		expect(evalMinMaxGradient(two, 0, 0.25)).toEqual([0.25, 0.25, 0.25, 0.25]);
	});

	test("the generator repeats for a seed", () => {
		const a = rng(42);
		const b = rng(42);
		const c = rng(43);
		const first = a();
		expect(b()).toBe(first);
		expect(c()).not.toBe(first);
		expect(first).toBeGreaterThanOrEqual(0);
		expect(first).toBeLessThan(1);
	});
});

describe("particle simulation", () => {
	test("a rate emits that many a second and each dies at its lifetime", () => {
		const sim = new ParticleSim(
			system({
				lengthInSec: 5,
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(0.5),
				},
				EmissionModule: { rateOverTime: constant(20) },
			}),
		);
		sim.advance(2);
		expect(sim.count).toBeGreaterThanOrEqual(9);
		expect(sim.count).toBeLessThanOrEqual(11);
	});

	test("a burst comes out at its time, and nothing after the system's length", () => {
		const sim = new ParticleSim(
			system({
				EmissionModule: {
					rateOverTime: constant(0),
					m_Bursts: [burst(30, 0.2)],
				},
			}),
		);
		sim.advance(0.1);
		expect(sim.count).toBe(0);
		sim.advance(0.5);
		expect(sim.count).toBe(30);
		sim.advance(1.3);
		expect(sim.count).toBe(0);
		sim.advance(3);
		expect(sim.count).toBe(0);
	});

	test("a looping system fires its burst every round", () => {
		const sim = new ParticleSim(
			system({
				looping: true,
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(0.3),
				},
				EmissionModule: {
					rateOverTime: constant(0),
					m_Bursts: [burst(5, 0.5)],
				},
			}),
		);
		sim.advance(0.6);
		expect(sim.count).toBe(5);
		sim.advance(1.2);
		expect(sim.count).toBe(0);
		sim.advance(1.6);
		expect(sim.count).toBe(5);
	});

	test("gravity pulls a particle down by half g t squared", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(5),
					gravityModifier: constant(1),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
			}),
		);
		sim.advance(1);
		expect(sim.count).toBe(1);
		expect(sim.pos[1]).toBeCloseTo(-0.5 * 9.81, 0);
		expect(sim.pos[0]).toBe(0);
	});

	test("going back in time gives what a fresh run gives", () => {
		const doc = system({
			lengthInSec: 3,
			InitialModule: {
				...system().InitialModule,
				startSpeed: { ...constant(2), minMaxState: 3, minScalar: 0.5 },
			},
			EmissionModule: { rateOverTime: constant(15) },
			ShapeModule: { type: 0, radius: { value: 1 } },
		});
		const a = new ParticleSim(doc);
		a.advance(2);
		a.advance(0.8);
		const b = new ParticleSim(doc);
		b.advance(0.8);
		expect(a.count).toBe(b.count);
		expect(Array.from(a.pos.subarray(0, a.count * 3))).toEqual(
			Array.from(b.pos.subarray(0, b.count * 3)),
		);
	});

	test("size and colour follow their curves over the lifetime", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: { ...system().InitialModule, startSize: constant(2) },
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				SizeModule: {
					curve: { ...constant(1), minMaxState: 1, maxCurve: line(1, 0) },
				},
				ColorModule: {
					gradient: {
						...solid,
						minMaxState: 1,
						maxGradient: gradient([
							[0, 1],
							[1, 0],
						]),
					},
				},
			}),
		);
		sim.advance(0.5);
		expect(sim.size[0]).toBeCloseTo(1, 1);
		expect(sim.color[3]).toBeCloseTo(0.5, 1);
	});

	test("a world-space particle starts where the emitter is and stays", () => {
		const doc = system({
			moveWithTransform: 1,
			InitialModule: { ...system().InitialModule, startLifetime: constant(5) },
			EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
		});
		const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
		const sim = new ParticleSim(doc);
		sim.advance(0.1, at(3));
		sim.advance(0.5, at(9));
		expect(sim.pos[0]).toBe(3);
	});

	test("a system moving emits by the distance it covers", () => {
		const doc = system({
			moveWithTransform: 1,
			lengthInSec: 10,
			InitialModule: { ...system().InitialModule, startLifetime: constant(9) },
			EmissionModule: {
				rateOverTime: constant(0),
				rateOverDistance: constant(10),
			},
		});
		const sim = new ParticleSim(doc);
		for (let i = 1; i <= 60; i++) {
			const x = i / 60;
			sim.advance(i / 60, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1]);
		}
		expect(sim.count).toBeGreaterThanOrEqual(9);
		expect(sim.count).toBeLessThanOrEqual(10);
	});

	test("emission by distance stops at the system's capacity", () => {
		const doc = system({
			moveWithTransform: 1,
			lengthInSec: 10,
			InitialModule: {
				...system().InitialModule,
				maxNumParticles: 5,
				startLifetime: constant(9),
			},
			EmissionModule: {
				rateOverTime: constant(0),
				rateOverDistance: constant(1e9),
			},
		});
		const sim = new ParticleSim(doc);
		for (let i = 1; i <= 30; i++) {
			sim.advance(i / 60, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i, 0, 0, 1]);
		}
		expect(sim.count).toBe(5);
	});

	test("a sub-emitter's bursts stop at its capacity", () => {
		const child = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					maxNumParticles: 4,
					startLifetime: constant(4),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1e9)] },
			}),
		);
		child.isSub = true;
		const parent = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(0.5),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(3)] },
			}),
		);
		parent.subs = [{ sim: child, type: 2, probability: 1 }];
		new EffectSim([child, parent]).advance(0.7);
		expect(child.count).toBe(4);
	});

	test("a burst set before the loop starts fires from the loop's start on, at no cost", () => {
		const doc = system({
			lengthInSec: 1,
			looping: true,
			InitialModule: {
				...system().InitialModule,
				startLifetime: constant(0.05),
			},
			EmissionModule: {
				rateOverTime: constant(0),
				m_Bursts: [
					{
						time: -3e4,
						countCurve: constant(1),
						cycleCount: 0,
						repeatInterval: 0.001,
						probability: 1,
					},
				],
			},
		});
		const sim = new ParticleSim(doc);
		const began = performance.now();
		sim.advance(5);
		expect(performance.now() - began).toBeLessThan(200);
		expect(sim.count).toBeGreaterThan(10);
	});

	test("a burst cycle that falls before the loop's start never fires", () => {
		const sim = new ParticleSim(
			system({
				lengthInSec: 1,
				looping: true,
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(100),
				},
				EmissionModule: {
					rateOverTime: constant(0),
					m_Bursts: [
						{
							time: -0.5,
							countCurve: constant(1),
							cycleCount: 0,
							repeatInterval: 1,
							probability: 1,
						},
					],
				},
			}),
		);
		// Half a second into each of three loops, and not once at the wraps between.
		sim.advance(2.9);
		expect(sim.count).toBe(3);
	});

	test("a burst too far off to tell one cycle from the next never fires, and costs nothing", () => {
		for (const [time, repeatInterval] of [
			[-1e13, 0],
			[-1e17, 1],
		]) {
			const sim = new ParticleSim(
				system({
					lengthInSec: 1,
					looping: true,
					EmissionModule: {
						rateOverTime: constant(0),
						m_Bursts: [
							{
								time,
								countCurve: constant(1),
								cycleCount: 0,
								repeatInterval,
								probability: 1,
							},
						],
					},
				}),
			);
			sim.advance(1);
			expect(sim.count).toBe(0);
		}
	});

	test("a system set absurdly fast and long, with bursts without end, still steps at once", () => {
		for (const [simulationSpeed, lengthInSec, looping] of [
			[1e6, 1e9, true],
			[1e9, 1e12, false],
		] as const) {
			const sim = new ParticleSim(
				system({
					simulationSpeed,
					lengthInSec,
					looping,
					EmissionModule: {
						rateOverTime: constant(0),
						m_Bursts: [
							{
								time: 0,
								countCurve: constant(1),
								cycleCount: 0,
								repeatInterval: 0,
								probability: 0,
							},
						],
					},
				}),
			);
			const began = performance.now();
			sim.advance(2);
			expect(performance.now() - began).toBeLessThan(1500);
		}
	});

	test("a death sub-emitter bursts where the particle died", () => {
		const child = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(4),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(3)] },
			}),
		);
		child.isSub = true;
		const parent = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(0.5),
					startSpeed: constant(2),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
			}),
		);
		parent.subs = [{ sim: child, type: 2, probability: 1 }];
		const effect = new EffectSim([child, parent]);
		effect.advance(0.4);
		expect(child.count).toBe(0);
		effect.advance(0.7);
		expect(child.count).toBe(3);
		expect(child.pos[2]).toBeCloseTo(1, 1);
	});

	test("a texture sheet frame follows its curve", () => {
		const sim = new ParticleSim(
			system({
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				UVModule: {
					tilesX: 4,
					tilesY: 2,
					frameOverTime: {
						...constant(1),
						minMaxState: 1,
						maxCurve: line(0, 1),
					},
				},
			}),
		);
		sim.advance(0.5);
		expect(sim.frame[0]).toBe(4);
	});
});

describe("particle simulation, motion", () => {
	const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];

	test("orbital velocity turns a particle about the centre and keeps its distance", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(9),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				ShapeModule: {
					type: 12,
					radius: { value: 0 },
					m_Position: { x: 2, y: 0, z: 0 },
				},
				VelocityModule: {
					x: constant(0),
					y: constant(0),
					z: constant(0),
					orbitalZ: constant(Math.PI / 2),
				},
			}),
		);
		sim.advance(1);
		expect(Math.hypot(sim.pos[0], sim.pos[1])).toBeCloseTo(2, 3);
		expect(sim.pos[0]).toBeCloseTo(0, 1);
		expect(Math.abs(sim.pos[1])).toBeCloseTo(2, 1);
	});

	test("a birth sub-emitter emits along the path of the particle it rides", () => {
		const child = new ParticleSim(
			system({
				moveWithTransform: 1,
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(9),
				},
				EmissionModule: {
					rateOverTime: constant(0),
					rateOverDistance: constant(10),
				},
			}),
		);
		child.isSub = true;
		const parent = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(9),
					startSpeed: constant(2),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
			}),
		);
		parent.subs = [{ sim: child, type: 0, probability: 1 }];
		new EffectSim([child, parent]).advance(1, () => at(5));
		// Two metres at ten a metre, give or take the rounding.
		expect(child.count).toBeGreaterThan(14);
		expect(child.count).toBeLessThan(26);
		// The parent rides an emitter at x = 5; the child lives in the scene.
		expect(child.pos[0]).toBeCloseTo(5, 3);
		expect(child.pos[2]).toBeGreaterThan(0);
	});

	test("the emitter is asked where it stood at each step", () => {
		const sim = new ParticleSim(
			system({
				moveWithTransform: 1,
				lengthInSec: 5,
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(9),
				},
				EmissionModule: { rateOverTime: constant(10) },
			}),
		);
		sim.advance(1, (time) => at(time));
		const xs = Array.from({ length: sim.count }, (_, i) => sim.pos[i * 3]);
		expect(Math.min(...xs)).toBeLessThan(0.2);
		expect(Math.max(...xs)).toBeGreaterThan(0.8);
	});

	test("a trail follows its particle and fades by its own lifetime", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(4),
					startSpeed: constant(1),
				},
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				TrailModule: {
					mode: 0,
					lifetime: constant(0.25),
					widthOverTrail: constant(0.2),
					sizeAffectsWidth: false,
					worldSpace: false,
				},
			}),
		);
		expect(trailInWorld(sim)).toBe(false);
		const out = trailBuffers(sim);
		sim.advance(2);
		const count = buildTrails(sim, out, at(0));
		expect(count).toBeGreaterThan(0);
		expect(count % 6).toBe(0);
		const vertices = (count / 6 + 1) * 2;
		// Head at the particle, tail a trail's length (1 s of 4) behind it.
		expect(out.position[2]).toBeCloseTo(sim.pos[2], 5);
		const tail = out.position[(vertices - 1) * 3 + 2];
		expect(sim.pos[2] - tail).toBeGreaterThan(0.8);
		expect(sim.pos[2] - tail).toBeLessThan(1.05);
		expect(out.side[0]).toBeCloseTo(-0.1, 5);
		expect(out.side[1]).toBeCloseTo(0.1, 5);
		expect(out.uv[0]).toBe(0);
		expect(out.uv[(vertices - 1) * 2]).toBeGreaterThan(0.8);
	});

	test("a ribbon runs through the particles, newest first", () => {
		const sim = new ParticleSim(
			system({
				lengthInSec: 5,
				InitialModule: {
					...system().InitialModule,
					startLifetime: constant(9),
					startSpeed: constant(1),
				},
				EmissionModule: { rateOverTime: constant(10) },
				TrailModule: { mode: 1, lifetime: constant(1) },
			}),
		);
		const out = trailBuffers(sim);
		sim.advance(1);
		const count = buildTrails(sim, out, at(0));
		expect(count).toBe((sim.count - 1) * 6);
		expect(out.position[2]).toBeLessThan(
			out.position[(sim.count * 2 - 1) * 3 + 2],
		);
	});
});

describe("effect data", () => {
	test("an effect is read from a file's extras, or refused", () => {
		const doc = {
			format: 1,
			name: "fx",
			nodes: [],
			systems: [],
			materials: [],
		};
		expect(parseEffect({ asset: { extras: { effect: doc } } })?.name).toBe(
			"fx",
		);
		expect(
			parseEffect({ asset: { extras: { effect: { ...doc, format: 2 } } } }),
		).toBeNull();
		expect(parseEffect({ asset: {} })).toBeNull();
	});

	test("a mesh keeps its submesh sizes when each is a whole count, and none otherwise", () => {
		const node = (parts: unknown) => ({
			name: "n",
			parent: null,
			active: true,
			mesh: { mesh: 0, materials: [0, 1], enabled: true, parts },
		});
		const read = (parts: unknown) =>
			parseEffect({
				asset: {
					extras: {
						effect: {
							format: 1,
							name: "fx",
							nodes: [node(parts)],
							systems: [],
							materials: [],
						},
					},
				},
			})?.nodes[0].mesh?.parts;
		expect(read([3, 6])).toEqual([3, 6]);
		expect(read([6])).toEqual([6]);
		// Without sizes, or with ones that cannot be, only the first
		// material is drawn (see `materialRuns`).
		expect(read(undefined)).toBeUndefined();
		expect(read([])).toBeUndefined();
		expect(read([3, -1])).toBeUndefined();
		expect(read([1.5])).toBeUndefined();
		expect(read("3")).toBeUndefined();
	});

	test("a mesh keeps a skin it can be bound by, and is dropped with one it cannot", () => {
		const bone = { name: "b", parent: null, active: true };
		const pose = new Array(16).fill(0);
		const mesh = (skin: unknown) => ({
			...bone,
			[skin === undefined ? "mesh" : "skinned"]: {
				mesh: 0,
				materials: [0],
				skin,
			},
		});
		const doc = parseEffect({
			asset: {
				extras: {
					effect: {
						format: 1,
						name: "fx",
						nodes: [
							bone,
							mesh({ joints: [0, 1], inverse: [...pose, ...pose] }),
							// A bone that is no node, a short pose, and no skin at all.
							mesh({ joints: [9], inverse: pose }),
							mesh({ joints: [0], inverse: [1, 2, 3] }),
							mesh(undefined),
							// A skinned mesh with no skin at all.
							{ ...bone, skinned: { mesh: 0, materials: [0] } },
							// An export from before the key: the skin sits on `mesh`.
							{
								...bone,
								mesh: { mesh: 0, materials: [0], skin: { joints: [9] } },
							},
							{
								...bone,
								mesh: {
									mesh: 0,
									materials: [0],
									skin: { joints: [0], inverse: pose },
								},
							},
							// Both keys: the skinned one is the mesh.
							{
								...bone,
								mesh: { mesh: 0, materials: [0] },
								skinned: {
									mesh: 1,
									materials: [0],
									skin: { joints: [0], inverse: pose },
								},
							},
						],
						systems: [],
						materials: [],
					},
				},
			},
		});
		expect(doc?.nodes[1].mesh?.skin?.joints).toEqual([0, 1]);
		expect(doc?.nodes[2].mesh).toBeNull();
		expect(doc?.nodes[3].mesh).toBeNull();
		expect(doc?.nodes[4].mesh?.skin).toBeNull();
		expect(doc?.nodes[4].mesh?.enabled).toBe(true);
		expect(doc?.nodes[5].mesh).toBeNull();
		expect(doc?.nodes[6].mesh).toBeNull();
		expect(doc?.nodes[7].mesh?.skin?.joints).toEqual([0]);
		expect(doc?.nodes[8].mesh?.mesh).toBe(1);
		expect(doc?.nodes[1]).not.toHaveProperty("skinned");
	});

	test("each texture's wrap is taken from the slots that use it", () => {
		const material = (textures: Record<string, unknown>) => ({
			name: "m",
			shader: "s",
			keywords: [],
			queue: 3000,
			floats: {},
			colors: {},
			textures,
		});
		const doc = parseEffect({
			asset: {
				extras: {
					effect: {
						format: 1,
						name: "fx",
						nodes: [],
						systems: [],
						materials: [
							material({
								_MainTex: { texture: 0, name: "a", wrap: [1, 0] },
								_MaskTex: { texture: null, name: "b", wrap: [1, 1] },
							}),
							material({ _MainTex: { texture: 2, name: "c" } }),
						],
					},
				},
			},
		});
		expect(doc).not.toBeNull();
		if (!doc) return;
		expect([...textureWraps(doc)]).toEqual([[0, [1, 0]]]);
	});

	test("the table of a clip's effects keeps what is usable", () => {
		const table = parseFxTable({
			"a.glb": [
				{
					effect: "fx-a.glb",
					plays: [
						[1, null],
						[0, 0.5],
					],
					on: 5,
					mount: "tip",
					turns: false,
					offset: { pos: [1, 2, 3], rot: null },
				},
				{ effect: "", plays: [[0, null]] },
				{ effect: "fx-b.glb", plays: [] },
			],
			"b.glb": "nonsense",
		});
		// A window may have begun in the clip before, but not out of all measure.
		expect(
			parseFxTable({
				"c.glb": [
					{
						effect: "fx-c.glb",
						plays: [
							[-1e7, -5],
							[-3.1, null],
						],
					},
				],
			})["c.glb"][0].plays,
		).toEqual([
			[-60, -5],
			[-3.1, null],
		]);
		expect(Object.keys(table)).toEqual(["a.glb"]);
		expect(table["a.glb"]).toEqual([
			{
				effect: "fx-a.glb",
				plays: [
					[0, 0.5],
					[1, null],
				],
				on: 5,
				mount: "tip",
				unplaced: false,
				turns: false,
				offset: { pos: [1, 2, 3], rot: null },
			},
		]);
		expect(parseFxTable(null)).toEqual({});
	});

	test("an effect runs from its window's start and dies out past its end", () => {
		const plays: [number, number | null][] = [
			[1, 2],
			[5, null],
		];
		expect(effectTime(plays, 0.5)).toBeNull();
		expect(effectTime(plays, 1.5)).toEqual({ window: 0, time: 0.5, until: 1 });
		expect(effectTime(plays, 3)).toEqual({ window: 0, time: 2, until: 1 });
		expect(effectTime(plays, 6)).toEqual({ window: 1, time: 1, until: null });
	});

	test("material settings are read by the game's names", () => {
		const params = materialParams({
			name: "m",
			shader: "HGRP/Effect/VFXBaseV2",
			keywords: ["_SAMPLE_TEX0", "_SAMPLE_TEX1", "_SAMPLE_TEX4"],
			queue: 3100,
			floats: {
				_BlendMode: 1,
				_CullMode: 2,
				_TintColorIntensity: 5,
				_UseMainTexAsAlpha: 1,
				_MainTexUseDisturb: 1,
				_DisturbUIntensity1: 0.3,
				_SampleTex0Use: 0,
				_SampleTex1Use: 3,
				_SampleTex1UVSet: 3,
				_UseSampleTex1AsAlpha: 0,
				_SampleTex4Use: 3,
			},
			colors: {
				_TintColor: [1, 0.5, 0, 1],
				_SampleTex1UVSpeed: [0, 0.3, 0, 0],
				_SampleTex1UVRotateMat: [0, 1, -1, 0],
			},
			textures: {
				_SampleTex0: { texture: 0, name: "d" },
				_SampleTex1: { texture: 1, name: "m" },
			},
		});
		expect(params.blend).toBe(1);
		expect(params.cull).toBe(2);
		expect(params.intensity).toBe(5);
		expect(params.mainAsAlpha).toBe(true);
		expect(params.disturb).toEqual([0.3, 0]);
		expect(params.depthWrite).toBe(false);
		expect(params.blendTint).toBeNull();
		expect(params.dissolve).toBeNull();
		// The fifth slot has no texture, so it is not sampled.
		expect(params.samples).toEqual([
			{
				slot: "_SampleTex0",
				use: "disturb",
				uvSet: 0,
				rotate: [1, 0, 0, 1],
				speed: [0, 0, 0, 0],
				asAlpha: true,
			},
			{
				slot: "_SampleTex1",
				use: "mask",
				uvSet: 3,
				rotate: [0, 1, -1, 0],
				speed: [0, 0.3, 0, 0],
				asAlpha: false,
			},
		]);
	});

	test("the UV a texture reads is the one its weights name, not the number beside them", () => {
		const material = (
			colors: Record<string, [number, number, number, number]>,
		) =>
			materialParams({
				name: "m",
				shader: "HGRP/Effect/VFXBaseV2",
				keywords: ["_SAMPLE_TEX0"],
				queue: 3000,
				floats: { _MainUVSet: 2, _SampleTex0Use: 3, _SampleTex0UVSet: 3 },
				colors,
				textures: { _SampleTex0: { texture: 0, name: "m" } },
			});
		const stale = material({
			_MainTexUVWeights: [1, 0, 0, 0],
			_SampleTex0UVWeights: [0, 1, 0, 0],
		});
		expect(stale.mainUvSet).toBe(0);
		expect(stale.samples[0].uvSet).toBe(1);
		const polar = material({ _MainTexUVWeights: [0, 0, 1, 0] });
		expect(polar.mainUvSet).toBe(2);
		expect(polar.samples[0].uvSet).toBe(3);
		expect(material({ _MainTexUVWeights: [0, 0, 0, 0] }).mainUvSet).toBe(0);
	});

	test("blend and dissolve textures are read with their settings", () => {
		const params = materialParams({
			name: "m",
			shader: "HGRP/Effect/VFXBaseV2",
			keywords: ["_SAMPLE_TEX2", "_SAMPLE_TEX3", "_SAMPLE_TEX5"],
			queue: 3000,
			floats: {
				_UseBlend: 1,
				_UseDissolve: 1,
				_DissolveEdgeSharp: 5,
				_DissolveScheduleOffset: 0.5,
				_SampleTex2Use: 4,
				_UseSampleTex2AsAlpha: 0,
				_SampleTex3Use: 5,
				_SampleTex5Use: 5,
			},
			colors: { _BlendTint: [0.8, 3, 3, 1] },
			textures: {
				_SampleTex2: { texture: 0, name: "b" },
				_SampleTex3: { texture: 1, name: "d" },
				_SampleTex5: { texture: 2, name: "e" },
			},
		});
		expect(params.blendTint).toEqual([0.8, 3, 3, 1]);
		expect(params.dissolve).toEqual({ sharp: 5, offset: 0.5 });
		expect(params.samples.map((s) => [s.slot, s.use])).toEqual([
			["_SampleTex2", "blend"],
			["_SampleTex3", "dissolve"],
			["_SampleTex5", "dissolve"],
		]);
	});

	test("each use number means one thing, whichever slot carries it", () => {
		const drawn: (string | null)[] = [
			"disturb",
			null,
			null,
			"mask",
			"blend",
			"dissolve",
		];
		for (let slot = 0; slot < 6; slot++) {
			for (let use = 0; use < 6; use++) {
				const want = drawn[use];
				const params = materialParams({
					name: "m",
					shader: "HGRP/Effect/VFXBaseV2",
					keywords: [`_SAMPLE_TEX${slot}`],
					queue: 3000,
					floats: { [`_SampleTex${slot}Use`]: use },
					colors: {},
					textures: { [`_SampleTex${slot}`]: { texture: 0, name: "t" } },
				});
				expect([slot, use, params.samples.map((s): string => s.use)]).toEqual([
					slot,
					use,
					want ? [want] : [],
				]);
			}
		}
	});

	test("a black blend tint is a blend left unused, not a layer put out", () => {
		const material = (tint: [number, number, number, number]) => ({
			name: "m",
			shader: "HGRP/Effect/VFXBaseV2",
			keywords: [],
			queue: 3000,
			floats: { _UseBlend: 1, _SampleTex2Use: 4 },
			colors: { _BlendTint: tint },
			textures: { _SampleTex2: { texture: 0, name: "b" } },
		});
		expect(materialParams(material([0, 0, 0, 1])).blendTint).toBeNull();
		expect(materialParams(material([0, 0, 0, 0.1])).blendTint).toBeNull();
		expect(materialParams(material([0, 0.5, 0, 1])).blendTint).toEqual([
			0, 0.5, 0, 1,
		]);
		expect(
			materialParams({ ...material([2, 2, 2, 1]), floats: {} }).blendTint,
		).toBeNull();
	});
});
