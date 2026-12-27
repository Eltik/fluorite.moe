import { describe, expect, test } from "bun:test";
import type { Curve, MinMaxCurve, MinMaxGradient } from "@/lib/fx/curves";
import { evalMinMaxGradient } from "@/lib/fx/curves";
import {
	effectClock,
	materialParams,
	parseEffect,
	parseFxTable,
} from "@/lib/fx/effect";
import {
	EffectSim,
	MAX_PARTICLES,
	type Mat4,
	ParticleSim,
	STEP,
	type SystemDoc,
} from "@/lib/fx/sim";

const flat: Curve = { m_Curve: [] };
const constant = (scalar: number): MinMaxCurve => ({
	minMaxState: 0,
	scalar,
	minScalar: scalar,
	maxCurve: flat,
	minCurve: flat,
});
const between = (low: number, high: number): MinMaxCurve => ({
	...constant(high),
	minMaxState: 3,
	minScalar: low,
});
const curve = (keys: [number, number][], scalar = 1): MinMaxCurve => ({
	...constant(scalar),
	minMaxState: 1,
	maxCurve: {
		m_Curve: keys.map(([time, value]) => ({
			time,
			value,
			inSlope: 0,
			outSlope: 0,
		})),
	},
});
const white = { r: 1, g: 1, b: 1, a: 1 };
const solid = {
	minMaxState: 0,
	maxColor: white,
	minColor: white,
} as MinMaxGradient;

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
const initial = (over: Partial<SystemDoc["InitialModule"]>) => ({
	...system().InitialModule,
	...over,
});
const burst = (count: number, time = 0, cycles = 1, every = 0.01) => ({
	time,
	countCurve: constant(count),
	cycleCount: cycles,
	repeatInterval: every,
	probability: 1,
});

/** An emitter that circles and turns as time goes. */
const path = (time: number): Mat4 => {
	const c = Math.cos(time * 0.7);
	const s = Math.sin(time * 0.7);
	return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 3 * c, 1 + s, time * 0.2, 1];
};

/** A looping parent with every kind of emission, feeding a death and a birth child. */
function effect(): EffectSim {
	const sparks = new ParticleSim(
		system({
			moveWithTransform: 1,
			InitialModule: initial({
				startLifetime: between(0.3, 0.9),
				startSpeed: between(0.5, 2),
			}),
			EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(2)] },
			ShapeModule: { type: 0, radius: { value: 0.2 } },
		}),
		0,
	);
	sparks.isSub = true;
	const wake = new ParticleSim(
		system({
			moveWithTransform: 1,
			InitialModule: initial({ startLifetime: constant(0.4) }),
			EmissionModule: {
				rateOverTime: constant(6),
				rateOverDistance: constant(3),
			},
		}),
		1,
	);
	wake.isSub = true;
	const parent = new ParticleSim(
		system({
			lengthInSec: 2.5,
			looping: true,
			simulationSpeed: 1.5,
			startDelay: constant(0.4),
			InitialModule: initial({
				startLifetime: between(0.5, 1.4),
				startSpeed: between(1, 3),
				gravityModifier: constant(0.3),
			}),
			EmissionModule: {
				rateOverTime: curve(
					[
						[0, 4],
						[1, 14],
					],
					1,
				),
				rateOverDistance: constant(2),
				m_Bursts: [burst(3, 0.2, 3, 0.6)],
			},
			ShapeModule: { type: 4, radius: { value: 0.5 }, angle: 25 },
			NoiseModule: { strength: constant(0.5), frequency: 0.8 },
			VelocityModule: {
				x: constant(0.4),
				y: constant(0),
				z: constant(0),
				inWorldSpace: true,
				orbitalY: constant(1),
			},
			TrailModule: { lifetime: constant(0.5), worldSpace: true },
		}),
		2,
	);
	parent.subs = [
		{ sim: sparks, type: 2, probability: 0.6 },
		{ sim: wake, type: 0, probability: 1 },
	];
	// Children listed first: the stepping order must not depend on the list's.
	return new EffectSim([sparks, wake, parent]);
}

/** Everything a system holds that the renderer or the next step reads. */
function state(run: EffectSim): unknown[] {
	return run.sims.map((sim) => ({
		count: sim.count,
		steps: sim.steps,
		pos: Array.from(sim.pos.subarray(0, sim.count * 3)),
		velocity: Array.from(sim.velocity.subarray(0, sim.count * 3)),
		size: Array.from(sim.size.subarray(0, sim.count * 3)),
		rot: Array.from(sim.rot.subarray(0, sim.count * 3)),
		color: Array.from(sim.color.subarray(0, sim.count * 4)),
		custom: Array.from(sim.custom.subarray(0, sim.count * 4)),
		frame: Array.from(sim.frame.subarray(0, sim.count)),
		age: Array.from(sim.age.subarray(0, sim.count)),
		life: Array.from(sim.life.subarray(0, sim.count)),
		born: Array.from(sim.born.subarray(0, sim.count)),
		trail: Array.from(sim.trail.subarray(0, sim.count * sim.trailPoints * 4)),
		heads: Array.from(sim.trailHead.subarray(0, sim.count)),
		kept: Array.from(sim.trailCount.subarray(0, sim.count)),
	}));
}

const emitter = (_index: number, time: number) => path(time);

/** Plays up to `time` the way a screen does: uneven frames, one call each. */
function play(run: EffectSim, time: number, until: number | null = null) {
	const frames = [1 / 60, 1 / 144, 1 / 30, 1 / 60, 0.021];
	let at = 0;
	for (let i = 0; at < time; i++) {
		at = Math.min(time, at + frames[i % frames.length]);
		run.advance(at, emitter, until);
	}
}

describe("seeking gives what playing gives", () => {
	test("one call to a far time equals playing up to it", () => {
		const played = effect();
		play(played, 31.37);
		const sought = effect();
		sought.advance(31.37, emitter);
		expect(played.sims.some((sim) => sim.count > 0)).toBe(true);
		expect(played.sims.every((sim) => sim.steps > 60 * 31)).toBe(true);
		expect(state(sought)).toEqual(state(played));
	});

	test("the play window's end stops emission at its own time, not at the time asked for", () => {
		const played = effect();
		play(played, 9.9, 9.3);
		const sought = effect();
		sought.advance(9.9, emitter, 9.3);
		expect(sought.sims[2].count).toBeGreaterThan(0);
		expect(state(sought)).toEqual(state(played));
		// Long past the end, everything has died.
		sought.advance(14, emitter, 9.3);
		expect(sought.sims.map((sim) => sim.count)).toEqual([0, 0, 0]);
	});

	test("going back, then forth again, resumes from kept states to the same result", () => {
		const fresh = effect();
		fresh.advance(7.25, emitter);
		const scrubbed = effect();
		scrubbed.advance(20, emitter);
		scrubbed.advance(7.25, emitter);
		expect(state(scrubbed)).toEqual(state(fresh));
		expect(scrubbed.resumeTime(19.9)).toBeGreaterThan(19);
		scrubbed.advance(20, emitter);
		const straight = effect();
		straight.advance(20, emitter);
		expect(state(scrubbed)).toEqual(state(straight));
	});

	test("a step back resumes from the last kept state, not from the start", () => {
		const run = effect();
		run.advance(10, emitter);
		expect(run.resumeTime(9.9)).toBeCloseTo(9.5, 5);
		expect(run.resumeTime(0.2)).toBe(0);
	});

	test("restarting forgets the kept states", () => {
		const run = effect();
		run.advance(10, emitter);
		run.restart();
		expect(run.steps).toBe(0);
		expect(run.resumeTime(9.9)).toBe(0);
		expect(run.sims.map((sim) => sim.count)).toEqual([0, 0, 0]);
	});

	test("a kept state is a copy: later steps leave it alone", () => {
		const sim = new ParticleSim(
			system({ EmissionModule: { rateOverTime: constant(30) } }),
		);
		sim.advance(0.5);
		const kept = sim.save();
		const before = Array.from(sim.pos.subarray(0, sim.count * 3));
		const count = sim.count;
		sim.advance(3);
		sim.load(kept);
		expect(sim.count).toBe(count);
		expect(sim.steps).toBe(30);
		expect(Array.from(sim.pos.subarray(0, sim.count * 3))).toEqual(before);
	});
});

describe("particle simulation, timing", () => {
	test("simulation speed runs the whole clock: delay, bursts and lifetimes", () => {
		const sim = new ParticleSim(
			system({
				simulationSpeed: 2,
				lengthInSec: 4,
				startDelay: constant(1),
				InitialModule: initial({ startLifetime: constant(1) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(5, 1)] },
			}),
		);
		// One second of delay and one more to the burst, at twice the speed.
		sim.advance(0.95);
		expect(sim.count).toBe(0);
		sim.advance(1.05);
		expect(sim.count).toBe(5);
		sim.advance(1.45);
		expect(sim.count).toBe(5);
		sim.advance(1.6);
		expect(sim.count).toBe(0);
	});

	test("a looping burst with several cycles fires each of them every round", () => {
		const sim = new ParticleSim(
			system({
				looping: true,
				InitialModule: initial({ startLifetime: constant(50) }),
				EmissionModule: {
					rateOverTime: constant(0),
					m_Bursts: [burst(2, 0.2, 3, 0.3)],
				},
			}),
		);
		sim.advance(0.65);
		expect(sim.count).toBe(4);
		sim.advance(1.1);
		expect(sim.count).toBe(6);
		sim.advance(3.05);
		expect(sim.count).toBe(18);
	});

	test("a burst repeating without end gives what falls due and no more", () => {
		const sim = new ParticleSim(
			system({
				looping: true,
				lengthInSec: 1000,
				InitialModule: initial({ startLifetime: constant(0.05) }),
				EmissionModule: {
					rateOverTime: constant(0),
					m_Bursts: [burst(1, 0, 0, 0.001)],
				},
			}),
		);
		sim.advance(20);
		// One a millisecond, each living fifty of them; a step's bursts are
		// born together, so two or three steps' worth are alive.
		expect(sim.count).toBeGreaterThan(30);
		expect(sim.count).toBeLessThan(55);
	});

	test("a looping system's burst at time zero fires again at every wrap", () => {
		const sim = new ParticleSim(
			system({
				looping: true,
				InitialModule: initial({ startLifetime: constant(50) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(4)] },
			}),
		);
		sim.advance(0.5);
		expect(sim.count).toBe(4);
		sim.advance(2.5);
		expect(sim.count).toBe(12);
	});

	test("no system holds more than the player's cap, and asking for the moon costs nothing", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: initial({
					maxNumParticles: 1e9,
					startLifetime: constant(60),
				}),
				EmissionModule: {
					rateOverTime: constant(1e12),
					m_Bursts: [burst(1e12)],
				},
			}),
		);
		expect(sim.capacity).toBe(MAX_PARTICLES);
		sim.advance(1);
		expect(sim.count).toBe(MAX_PARTICLES);
		const odd = new ParticleSim(
			system({
				InitialModule: initial({ maxNumParticles: Number.NaN }),
			}),
		);
		expect(odd.capacity).toBe(1000);
		odd.advance(Number.POSITIVE_INFINITY);
		expect(odd.steps).toBe(0);
	});

	test("a trail's ring spans the longest life a curve reaches, not what it starts at", () => {
		const sim = new ParticleSim(
			system({
				lengthInSec: 8,
				InitialModule: initial({
					// Short-lived at the system's start and end, long in between.
					startLifetime: curve([
						[0, 0.2],
						[0.25, 6],
						[1, 0.2],
					]),
					startSpeed: constant(1),
				}),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1, 2)] },
				TrailModule: { lifetime: constant(1) },
			}),
		);
		sim.advance(7.5);
		expect(sim.count).toBe(1);
		let oldest = Number.POSITIVE_INFINITY;
		for (let k = 0; k < sim.trailCount[0]; k++) {
			oldest = Math.min(oldest, sim.trail[k * 4 + 3]);
		}
		// Born at two seconds: the ring still holds a point from near then.
		expect(oldest).toBeLessThan(2.5);
	});

	test("a system that asks for more than it may hold keeps its particles whole", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: initial({
					maxNumParticles: 5,
					startLifetime: between(0.1, 0.6),
				}),
				EmissionModule: { rateOverTime: constant(300) },
				TrailModule: { lifetime: constant(1) },
			}),
		);
		for (let step = 1; step <= 120; step++) {
			sim.advance(step * STEP);
			expect(sim.count).toBeLessThanOrEqual(5);
			const born = Array.from(sim.born.subarray(0, sim.count));
			expect(new Set(born).size).toBe(born.length);
			for (let i = 0; i < sim.count; i++) {
				expect(sim.age[i]).toBeLessThan(sim.life[i]);
				expect(sim.trailHead[i]).toBeLessThan(sim.trailPoints);
			}
		}
	});
});

describe("particle simulation, kept states and order", () => {
	const busy = () =>
		new ParticleSim(
			system({
				looping: true,
				moveWithTransform: 1,
				InitialModule: initial({
					startLifetime: between(0.2, 0.7),
					startSpeed: between(0, 2),
				}),
				EmissionModule: {
					rateOverTime: constant(9),
					rateOverDistance: constant(4),
					m_Bursts: [burst(3, 0.33, 2, 0.21)],
				},
				ShapeModule: { type: 0, radius: { value: 0.3 } },
				TrailModule: { lifetime: constant(0.8) },
			}),
		);
	const all = (sim: ParticleSim) => state(new EffectSim([sim]));

	test("a state kept at any step carries everything the next steps need", () => {
		for (const at of [17, 41, 73]) {
			const straight = busy();
			straight.advance(3, path.bind(null));
			const resumed = busy();
			resumed.advance(at * STEP, path.bind(null));
			const kept = resumed.save();
			resumed.advance(2.2, path.bind(null));
			resumed.load(kept);
			expect(resumed.steps).toBe(at);
			// `advance` would start over on going back; step on from the state.
			while (resumed.steps < straight.steps) {
				resumed.begin(path(resumed.steps * STEP));
				resumed.step(true);
			}
			expect(all(resumed)).toEqual(all(straight));
		}
	});

	test("the particle that takes a dead one's slot brings its own trail", () => {
		const sim = new ParticleSim(
			system({
				looping: true,
				InitialModule: initial({ startLifetime: between(0.1, 1.5) }),
				EmissionModule: { rateOverTime: constant(40) },
				ShapeModule: { type: 5, m_Scale: { x: 50, y: 50, z: 50 } },
				TrailModule: { lifetime: constant(1) },
			}),
		);
		let checked = 0;
		for (let step = 1; step <= 240; step++) {
			sim.advance(step * STEP);
			for (let i = 0; i < sim.count; i++) {
				// Nothing moves: every point a particle kept is where it stands.
				for (let k = 0; k < sim.trailCount[i]; k++) {
					const at = (sim.trailHead[i] - k + sim.trailPoints) % sim.trailPoints;
					const o = (i * sim.trailPoints + at) * 4;
					expect(sim.trail[o]).toBe(sim.pos[i * 3]);
					expect(sim.trail[o + 1]).toBe(sim.pos[i * 3 + 1]);
					checked++;
				}
			}
		}
		expect(checked).toBeGreaterThan(1000);
	});

	test("a system steps after the ones that emit into it, however they are listed", () => {
		const make = (childFirst: boolean) => {
			const child = new ParticleSim(
				system({
					InitialModule: initial({ startLifetime: constant(9) }),
					EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				}),
			);
			child.isSub = true;
			const parent = new ParticleSim(
				system({
					InitialModule: initial({ startLifetime: constant(0.5) }),
					EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				}),
			);
			parent.subs = [{ sim: child, type: 2, probability: 1 }];
			const run = new EffectSim(childFirst ? [child, parent] : [parent, child]);
			run.advance(1);
			return child.age[0];
		};
		// Born in the step its parent died in, and aged by that same step.
		expect(make(true)).toBe(make(false));
		expect(make(true)).toBeCloseTo(0.5 + STEP, 5);
	});

	test("kept states thin out rather than grow past their budget", () => {
		const heavy = () =>
			new ParticleSim(
				system({
					looping: true,
					InitialModule: initial({
						maxNumParticles: 1500,
						startLifetime: constant(30),
					}),
					EmissionModule: {
						rateOverTime: constant(0),
						m_Bursts: [burst(1500)],
					},
					TrailModule: { lifetime: constant(1) },
				}),
			);
		const run = new EffectSim([heavy(), heavy()]);
		run.advance(20);
		// Forty half-seconds passed; each state of these two weighs over a megabyte.
		expect(run.keptStates).toBeGreaterThan(0);
		expect(run.keptStates).toBeLessThan(8);
		const fresh = new EffectSim([heavy(), heavy()]);
		fresh.advance(12.3);
		run.advance(12.3);
		expect(state(run)).toEqual(state(fresh));
	});
});

describe("particle simulation, spaces and links", () => {
	const turned: Mat4 = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 4, 0, 0, 1];
	const scene = (sim: ParticleSim, i = 0) => {
		const [x, y, z] = sim.pos.subarray(i * 3, i * 3 + 3);
		return [
			turned[0] * x + turned[4] * y + turned[8] * z + turned[12],
			turned[1] * x + turned[5] * y + turned[9] * z + turned[13],
			turned[2] * x + turned[6] * y + turned[10] * z + turned[14],
		];
	};

	test("a world-space velocity moves a particle that rides a turned emitter along the scene's axis", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: initial({ startLifetime: constant(5) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				VelocityModule: {
					x: constant(2),
					y: constant(0),
					z: constant(0),
					inWorldSpace: true,
				},
			}),
		);
		sim.advance(1, turned);
		const [x, y] = scene(sim);
		expect(x).toBeCloseTo(4 + 2, 1);
		expect(y).toBeCloseTo(0, 5);
	});

	test("a world-space force does the same", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: initial({ startLifetime: constant(5) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				ForceModule: {
					x: constant(0),
					y: constant(2),
					z: constant(0),
					inWorldSpace: true,
				},
			}),
		);
		sim.advance(1, turned);
		const [x, y] = scene(sim);
		expect(x).toBeCloseTo(4, 5);
		expect(y).toBeCloseTo(1, 1);
	});

	test("a child that rides its own emitter is given the parent's particle in its own space", () => {
		const child = new ParticleSim(
			system({
				InitialModule: initial({ startLifetime: constant(9) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
			}),
		);
		child.isSub = true;
		const parent = new ParticleSim(
			system({
				moveWithTransform: 1,
				InitialModule: initial({ startLifetime: constant(0.5) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
			}),
		);
		parent.subs = [{ sim: child, type: 2, probability: 1 }];
		const away: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 7, 0, 1];
		new EffectSim([parent, child]).advance(1, (index) =>
			index === 0 ? away : turned,
		);
		expect(child.count).toBe(1);
		// The parent's particle died at the parent's emitter; the child holds
		// that scene point on its own turned one.
		const [x, y, z] = scene(child);
		expect(x).toBeCloseTo(-2, 4);
		expect(y).toBeCloseTo(7, 4);
		expect(z).toBeCloseTo(0, 4);
	});

	test("only the share of particles a link asks for emits into it", () => {
		const run = (probability: number) => {
			const child = new ParticleSim(
				system({
					InitialModule: initial({ startLifetime: constant(9) }),
					EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				}),
			);
			child.isSub = true;
			const parent = new ParticleSim(
				system({
					InitialModule: initial({ startLifetime: constant(0.3) }),
					EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(80)] },
				}),
			);
			parent.subs = [{ sim: child, type: 2, probability }];
			new EffectSim([parent, child]).advance(1);
			return child.count;
		};
		expect(run(0)).toBe(0);
		expect(run(1)).toBe(80);
		expect(run(0.5)).toBeGreaterThan(20);
		expect(run(0.5)).toBeLessThan(60);
	});

	test("a death link does not invent a particle the child's bursts do not give", () => {
		const child = new ParticleSim(
			system({ EmissionModule: { rateOverTime: constant(40) } }),
		);
		child.isSub = true;
		const parent = new ParticleSim(
			system({
				InitialModule: initial({ startLifetime: constant(0.3) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(10)] },
			}),
		);
		parent.subs = [{ sim: child, type: 2, probability: 1 }];
		new EffectSim([parent, child]).advance(1);
		expect(child.count).toBe(0);
	});

	test("systems without a seed of their own do not share one stream", () => {
		const doc = system({
			randomSeed: 0,
			InitialModule: initial({ startSpeed: between(0.5, 4) }),
			EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(6)] },
			ShapeModule: { type: 0, radius: { value: 1 } },
		});
		const a = new ParticleSim(doc, 0);
		const b = new ParticleSim(doc, 1);
		const again = new ParticleSim(doc, 0);
		for (const sim of [a, b, again]) sim.advance(0.5);
		expect(Array.from(again.pos)).toEqual(Array.from(a.pos));
		expect(Array.from(b.pos)).not.toEqual(Array.from(a.pos));
	});
});

describe("particle simulation, data that is not whole", () => {
	test("a gradient with no keys is white, and one without its colours too", () => {
		const empty = {
			minMaxState: 1,
			maxGradient: { m_Mode: 0, m_NumColorKeys: 0, m_NumAlphaKeys: 0 },
		} as unknown as MinMaxGradient;
		expect(evalMinMaxGradient(empty, 0.5, 0)).toEqual([1, 1, 1, 1]);
		const bare = { minMaxState: 2 } as unknown as MinMaxGradient;
		expect(evalMinMaxGradient(bare, 0.5, 0.5)).toEqual([1, 1, 1, 1]);
	});

	test("a system without its start values simulates nothing and throws nothing", () => {
		const sim = new ParticleSim({
			node: 0,
			lengthInSec: 1,
			looping: true,
			EmissionModule: { rateOverTime: constant(10) },
		} as unknown as SystemDoc);
		sim.advance(2);
		expect(sim.count).toBe(0);
	});

	test("a texture sheet with no tiles shows its first frame", () => {
		const sim = new ParticleSim(
			system({
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(1)] },
				UVModule: { tilesX: 0, tilesY: 0, frameOverTime: constant(0.5) },
			}),
		);
		sim.advance(0.5);
		expect(sim.frame[0]).toBe(0);
	});

	test("a single-row sheet picks a row per particle when asked to", () => {
		const sim = new ParticleSim(
			system({
				InitialModule: initial({ startLifetime: constant(5) }),
				EmissionModule: { rateOverTime: constant(0), m_Bursts: [burst(40)] },
				UVModule: {
					tilesX: 4,
					tilesY: 4,
					animationType: 1,
					rowMode: 1,
					frameOverTime: constant(0),
				},
			}),
		);
		sim.advance(0.1);
		const rows = new Set(
			Array.from(sim.frame.subarray(0, sim.count), (f) => Math.floor(f / 4)),
		);
		expect(rows.size).toBe(4);
	});
});

describe("effect data that is not whole", () => {
	test("a material with holes is read as one with nothing set", () => {
		const doc = parseEffect({
			asset: {
				extras: {
					effect: {
						format: 1,
						name: "fx",
						nodes: [],
						systems: [null, { node: 0 }],
						materials: [
							{ name: "m", shader: "s", keywords: null, floats: null },
							null,
							{ textures: { _MainTex: { name: "t" }, _Bad: null } },
						],
					},
				},
			},
		});
		// The hole keeps its place: systems name each other by index.
		expect(doc?.systems.map((system) => system.node)).toEqual([-1, 0]);
		expect(doc?.materials).toHaveLength(3);
		for (const material of doc?.materials ?? []) {
			expect(materialParams(material).samples).toEqual([]);
		}
		expect(doc?.materials[2].textures).toEqual({
			_MainTex: { name: "t", texture: null },
		});
	});

	test("an effect whose mount the exporter could not name is marked", () => {
		const table = parseFxTable({
			"a.glb": [
				{ effect: "fx-a.glb", plays: [[0, null]], on: null, mount: "" },
				{
					effect: "fx-b.glb",
					plays: [[0, null]],
					on: null,
					mount: "",
					mountPoint: 200,
				},
			],
		});
		expect(table["a.glb"].map((play) => play.unplaced)).toEqual([false, true]);
	});
});

describe("an effect's own timing", () => {
	const logic = { delay: 1.5, duration: 4, loop: false };

	test("it starts its delay into the window and is gone its duration later", () => {
		expect(effectClock(logic, { time: 1, until: null })).toBeNull();
		expect(effectClock(logic, { time: 2, until: null })).toEqual({
			time: 0.5,
			until: 4,
		});
		expect(effectClock(logic, { time: 5.4, until: null })?.time).toBeCloseTo(
			3.9,
		);
		expect(effectClock(logic, { time: 5.5, until: null })).toBeNull();
	});

	test("the window's end still stops it, counted from when it started", () => {
		expect(effectClock(logic, { time: 2, until: 3 })?.until).toBe(1.5);
		expect(effectClock(logic, { time: 2, until: 1 })?.until).toBe(0);
		expect(effectClock(logic, { time: 2, until: 99 })?.until).toBe(4);
	});

	test("a looping effect, or one with no duration, runs as long as it is played", () => {
		expect(
			effectClock({ ...logic, loop: true }, { time: 50, until: null }),
		).toEqual({ time: 48.5, until: null });
		expect(
			effectClock({ ...logic, duration: -1 }, { time: 50, until: 60 }),
		).toEqual({ time: 48.5, until: 58.5 });
	});

	test("an effect without timing of its own runs by its window alone", () => {
		const at = { time: 3, until: 2 };
		expect(effectClock(null, at)).toEqual(at);
		const doc = parseEffect({
			asset: {
				extras: {
					effect: {
						format: 1,
						nodes: [],
						systems: [],
						logic: { delay: -3, duration: "x", loop: 1 },
					},
				},
			},
		});
		expect(doc?.logic).toEqual({ delay: 0, duration: 0, loop: false });
	});
});
