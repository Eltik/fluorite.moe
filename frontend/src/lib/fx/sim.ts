/**
 * A Unity particle system, simulated from the modules an effect export holds
 * (see `backend/src/extraction/rig/effects.rs`). Deterministic: the same
 * system, seed and emitter path give the same particles, so a clip can be
 * scrubbed. Everything is in Unity's left-handed space; the view mirrors it.
 *
 * Covered: start values, rate, burst and distance emission, the common
 * shapes, gravity, velocity, force and limit velocity over lifetime, noise,
 * colour, size and rotation over lifetime, texture sheet frames, custom
 * data, trails, orbital velocity, simulation speed and birth/death
 * sub-emitters. Not covered (none of it changes what is covered): prewarm,
 * collision, triggers, external forces, inherited velocity, lights, mesh
 * and texture shapes, the scaling mode that scales the shape alone, trails
 * that outlive their particle, sub-emitters inheriting a particle's
 * properties. A system sized by its own node's scale alone is stood by the
 * rig on a frame without its parents' scale (see `standAlone`).
 */
import {
	evalMinMax,
	evalMinMaxGradient,
	type MinMaxCurve,
	type MinMaxGradient,
	reach,
} from "@/lib/fx/curves";

interface Xyz {
	x: number;
	y: number;
	z: number;
}

interface Burst {
	time: number;
	countCurve: MinMaxCurve;
	cycleCount: number;
	repeatInterval: number;
	probability?: number;
}

export interface RendererDoc {
	m_Enabled?: boolean;
	m_RenderMode: number;
	m_RenderAlignment?: number;
	m_LengthScale?: number;
	m_VelocityScale?: number;
	m_Pivot?: Xyz;
	m_SortingOrder?: number;
	m_SortingFudge?: number;
	materials: (number | null)[];
	meshes: (number | null)[];
}

export interface SystemDoc {
	node: number;
	lengthInSec: number;
	looping: boolean;
	startDelay?: MinMaxCurve;
	simulationSpeed?: number;
	/** 0 local, 1 world. */
	moveWithTransform?: number;
	/**
	 * Whose scale sizes the particles: 0 every node's from the system's up,
	 * 1 the system's own node's alone, 2 none (the shape alone is scaled).
	 */
	scalingMode?: number;
	randomSeed?: number;
	InitialModule: {
		maxNumParticles?: number;
		startLifetime: MinMaxCurve;
		startSpeed: MinMaxCurve;
		startSize: MinMaxCurve;
		startSizeY?: MinMaxCurve;
		startSizeZ?: MinMaxCurve;
		size3D?: boolean;
		startRotation: MinMaxCurve;
		startRotationX?: MinMaxCurve;
		startRotationY?: MinMaxCurve;
		rotation3D?: boolean;
		randomizeRotationDirection?: number;
		startColor: MinMaxGradient;
		gravityModifier?: MinMaxCurve;
	};
	EmissionModule?: {
		rateOverTime: MinMaxCurve;
		rateOverDistance?: MinMaxCurve;
		m_Bursts?: Burst[];
	};
	ShapeModule?: {
		type: number;
		angle?: number;
		length?: number;
		radius?: { value: number };
		radiusThickness?: number;
		arc?: { value: number };
		m_Position?: Xyz;
		m_Rotation?: Xyz;
		m_Scale?: Xyz;
		randomDirectionAmount?: number;
		sphericalDirectionAmount?: number;
	};
	VelocityModule?: {
		x: MinMaxCurve;
		y: MinMaxCurve;
		z: MinMaxCurve;
		radial?: MinMaxCurve;
		orbitalX?: MinMaxCurve;
		orbitalY?: MinMaxCurve;
		orbitalZ?: MinMaxCurve;
		orbitalOffsetX?: MinMaxCurve;
		orbitalOffsetY?: MinMaxCurve;
		orbitalOffsetZ?: MinMaxCurve;
		speedModifier?: MinMaxCurve;
		inWorldSpace?: boolean;
	};
	ForceModule?: {
		x: MinMaxCurve;
		y: MinMaxCurve;
		z: MinMaxCurve;
		inWorldSpace?: boolean;
	};
	ClampVelocityModule?: {
		magnitude: MinMaxCurve;
		dampen: number;
		drag?: MinMaxCurve;
	};
	NoiseModule?: {
		strength: MinMaxCurve;
		frequency: number;
		scrollSpeed?: MinMaxCurve;
		positionAmount?: MinMaxCurve;
	};
	ColorModule?: { gradient: MinMaxGradient };
	SizeModule?: {
		curve: MinMaxCurve;
		y?: MinMaxCurve;
		z?: MinMaxCurve;
		separateAxes?: boolean;
	};
	RotationModule?: {
		curve: MinMaxCurve;
		x?: MinMaxCurve;
		y?: MinMaxCurve;
		separateAxes?: boolean;
	};
	UVModule?: {
		tilesX: number;
		tilesY: number;
		animationType?: number;
		/** 0 a fixed row, 1 a row picked per particle. */
		rowMode?: number;
		rowIndex?: number;
		cycles?: number;
		frameOverTime: MinMaxCurve;
		startFrame?: MinMaxCurve;
	};
	CustomDataModule?: { mode0?: number } & Record<string, unknown>;
	TrailModule?: {
		mode?: number;
		lifetime: MinMaxCurve;
		ratio?: number;
		worldSpace?: boolean;
		dieWithParticles?: boolean;
		widthOverTrail?: MinMaxCurve;
		sizeAffectsWidth?: boolean;
		inheritParticleColor?: boolean;
		colorOverLifetime?: MinMaxGradient;
		colorOverTrail?: MinMaxGradient;
	};
	/** 0 birth, 1 collision, 2 death. */
	subEmitters?: {
		system: number | null;
		type: number;
		emitProbability?: number;
	}[];
	renderer?: RendererDoc;
}

/** Seconds per simulation step. */
export const STEP = 1 / 60;
/** Most particles one system holds, whatever it asks for. */
export const MAX_PARTICLES = 1500;
/** Points kept per particle trail. */
export const TRAIL_POINTS = 32;

const GRAVITY = 9.81;
const DEG = Math.PI / 180;

/** A column-major 4x4 (three's `Matrix4.elements`): the emitter in simulation space. */
export type Mat4 = ArrayLike<number>;

export const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function hash(x: number, y: number, z: number): number {
	let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in -1..1. */
export function noise3(x: number, y: number, z: number): number {
	const xi = Math.floor(x);
	const yi = Math.floor(y);
	const zi = Math.floor(z);
	const fade = (t: number) => t * t * (3 - 2 * t);
	const u = fade(x - xi);
	const v = fade(y - yi);
	const w = fade(z - zi);
	const mix = (a: number, b: number, t: number) => a + (b - a) * t;
	const at = (dx: number, dy: number, dz: number) =>
		hash(xi + dx, yi + dy, zi + dz);
	return (
		mix(
			mix(
				mix(at(0, 0, 0), at(1, 0, 0), u),
				mix(at(0, 1, 0), at(1, 1, 0), u),
				v,
			),
			mix(
				mix(at(0, 0, 1), at(1, 0, 1), u),
				mix(at(0, 1, 1), at(1, 1, 1), u),
				v,
			),
			w,
		) *
			2 -
		1
	);
}

/** Rotates `v` by Unity Euler degrees (applied Z, then X, then Y), in place. */
function rotateEuler(v: number[], e: Xyz | undefined): void {
	if (!e || (!e.x && !e.y && !e.z)) return;
	let [x, y, z] = v;
	const turn = (a: number, b: number, deg: number): [number, number] => {
		const c = Math.cos(deg * DEG);
		const s = Math.sin(deg * DEG);
		return [a * c - b * s, a * s + b * c];
	};
	[x, y] = turn(x, y, e.z);
	[y, z] = turn(y, z, e.x);
	[z, x] = turn(z, x, e.y);
	v[0] = x;
	v[1] = y;
	v[2] = z;
}

/** A system another one emits into: at its particles' birth (0) or death (2). */
export interface SubLink {
	sim: ParticleSim;
	type: number;
	/** The share of particles that emit at all. */
	probability: number;
}

/** A system's whole state at one step, to go back to. */
export interface SimSnapshot {
	steps: number;
	count: number;
	scalars: number[];
	columns: Float32Array[];
	trailHead: Uint16Array;
	trailCount: Uint16Array;
	bytes: number;
}

/** The inverse of an affine column-major 4x4, into `out`; false when it has none. */
function invertAffine(m: Mat4, out: Float64Array): boolean {
	const a = m[0];
	const b = m[1];
	const c = m[2];
	const d = m[4];
	const e = m[5];
	const f = m[6];
	const g = m[8];
	const h = m[9];
	const k = m[10];
	const det = a * (e * k - f * h) - d * (b * k - c * h) + g * (b * f - c * e);
	if (!(Math.abs(det) > 1e-20)) return false;
	const s = 1 / det;
	out[0] = (e * k - f * h) * s;
	out[1] = (c * h - b * k) * s;
	out[2] = (b * f - c * e) * s;
	out[4] = (f * g - d * k) * s;
	out[5] = (a * k - c * g) * s;
	out[6] = (c * d - a * f) * s;
	out[8] = (d * h - e * g) * s;
	out[9] = (b * g - a * h) * s;
	out[10] = (a * e - b * d) * s;
	out[12] = -(out[0] * m[12] + out[4] * m[13] + out[8] * m[14]);
	out[13] = -(out[1] * m[12] + out[5] * m[13] + out[9] * m[14]);
	out[14] = -(out[2] * m[12] + out[6] * m[13] + out[10] * m[14]);
	out[3] = out[7] = out[11] = 0;
	out[15] = 1;
	return true;
}

export class ParticleSim {
	readonly doc: SystemDoc;
	readonly capacity: number;
	/** Whether particles live in the scene (true) or ride on the emitter. */
	readonly world: boolean;
	readonly trailPoints: number;
	count = 0;
	/** Steps taken since the effect started. */
	steps = 0;
	/** Seconds on the system's own clock: its simulation speed applied. */
	time = 0;
	readonly pos: Float32Array;
	/** Velocity this step, for stretched billboards. */
	readonly velocity: Float32Array;
	readonly size: Float32Array;
	/** Euler radians. */
	readonly rot: Float32Array;
	readonly color: Float32Array;
	readonly frame: Float32Array;
	readonly custom: Float32Array;
	readonly age: Float32Array;
	readonly life: Float32Array;
	/** Emission order, for ribbons. */
	readonly born: Float32Array;
	/** Four fixed random numbers per particle, picking between curve bounds. */
	readonly rand: Float32Array;
	/** Per particle `TRAIL_POINTS × (x, y, z, time)`, newest at `trailHead`. */
	readonly trail: Float32Array;
	readonly trailHead: Uint16Array;
	readonly trailCount: Uint16Array;
	/** Systems this one emits into. */
	subs: SubLink[] = [];
	/** A system only other systems emit into. */
	isSub = false;

	private readonly init: Partial<SystemDoc["InitialModule"]>;
	private readonly speed: number;
	private readonly length: number;
	private readonly seed0: number;
	private readonly base: Float32Array;
	private readonly size0: Float32Array;
	private readonly color0: Float32Array;
	private readonly spin: Float32Array;
	/** Every per-particle array with its width, for moving a particle. */
	private readonly columns: [Float32Array, number][];
	private seed = 0;
	private m: Mat4 = IDENTITY;
	private readonly inv = new Float64Array(16);
	private invFresh = false;
	private rateDebt = 0;
	private distanceDebt = 0;
	private lastLoopTime = -1;
	private readonly lastEmitter = new Float64Array(3);
	private hasLastEmitter = false;
	private serial = 0;
	private delay = 0;
	private gravityPick = 0;
	private trailClock = 0;
	/** Seconds between trail points: the ring spans the longest trail. */
	private readonly trailEvery: number;
	private readonly point = new Float64Array(3);
	private readonly tint: [number, number, number, number] = [1, 1, 1, 1];

	/** `index` tells systems of one effect apart when they carry no seed of their own. */
	constructor(doc: SystemDoc, index = 0) {
		this.doc = doc;
		this.init = doc.InitialModule ?? {};
		// Unity keeps it within 0 and 100; past that a step is unbounded work.
		const speed = doc.simulationSpeed ?? 1;
		this.speed = Number.isFinite(speed) ? Math.min(Math.max(speed, 0), 100) : 1;
		this.length = Math.max(doc.lengthInSec || 0, 1e-3);
		this.seed0 = doc.randomSeed
			? doc.randomSeed >>> 0
			: Math.imul(index + 1, 0x9e3779b1) >>> 0;
		const asked = Math.floor(Number(this.init.maxNumParticles ?? 1000));
		this.capacity = Math.max(
			1,
			Math.min(MAX_PARTICLES, Number.isFinite(asked) ? asked : 1000),
		);
		this.world = doc.moveWithTransform === 1;
		this.trailPoints = doc.TrailModule ? TRAIL_POINTS : 0;
		const n = this.capacity;
		this.pos = new Float32Array(n * 3);
		this.velocity = new Float32Array(n * 3);
		this.base = new Float32Array(n * 3);
		this.size = new Float32Array(n * 3);
		this.size0 = new Float32Array(n * 3);
		this.rot = new Float32Array(n * 3);
		this.spin = new Float32Array(n);
		this.color = new Float32Array(n * 4);
		this.color0 = new Float32Array(n * 4);
		this.rand = new Float32Array(n * 4);
		this.frame = new Float32Array(n);
		this.custom = new Float32Array(n * 4);
		this.age = new Float32Array(n);
		this.life = new Float32Array(n);
		this.born = new Float32Array(n);
		this.trail = new Float32Array(n * this.trailPoints * 4);
		this.trailHead = new Uint16Array(n);
		this.trailCount = new Uint16Array(n);
		this.columns = [
			[this.pos, 3],
			[this.velocity, 3],
			[this.base, 3],
			[this.size, 3],
			[this.size0, 3],
			[this.rot, 3],
			[this.spin, 1],
			[this.color, 4],
			[this.color0, 4],
			[this.rand, 4],
			[this.frame, 1],
			[this.custom, 4],
			[this.age, 1],
			[this.life, 1],
			[this.born, 1],
			[this.trail, this.trailPoints * 4],
		];
		const longest =
			reach(doc.TrailModule?.lifetime) * reach(this.init.startLifetime);
		this.trailEvery = Math.max(
			STEP * Math.abs(this.speed || 1),
			longest / (TRAIL_POINTS - 2),
		);
		this.reset();
	}

	/** The next number of this system's own random stream (mulberry32). */
	readonly random = (): number => {
		this.seed = (this.seed + 0x6d2b79f5) >>> 0;
		let t = this.seed;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};

	reset(): void {
		this.count = 0;
		this.steps = 0;
		this.time = 0;
		this.rateDebt = 0;
		this.distanceDebt = 0;
		this.lastLoopTime = -1;
		this.hasLastEmitter = false;
		this.serial = 0;
		this.trailClock = 0;
		this.seed = this.seed0;
		this.delay = evalMinMax(this.doc.startDelay, 0, this.random());
		this.gravityPick = this.random();
	}

	/** The system's state, to come back to with `load`. */
	save(): SimSnapshot {
		const columns = this.columns.map(([array, width]) =>
			array.slice(0, this.count * width),
		);
		const trailHead = this.trailHead.slice(0, this.count);
		const trailCount = this.trailCount.slice(0, this.count);
		let bytes = trailHead.byteLength + trailCount.byteLength;
		for (const column of columns) bytes += column.byteLength;
		return {
			steps: this.steps,
			count: this.count,
			scalars: [
				this.seed,
				this.rateDebt,
				this.distanceDebt,
				this.lastLoopTime,
				this.hasLastEmitter ? 1 : 0,
				this.lastEmitter[0],
				this.lastEmitter[1],
				this.lastEmitter[2],
				this.serial,
				this.delay,
				this.gravityPick,
				this.trailClock,
			],
			columns,
			trailHead,
			trailCount,
			bytes,
		};
	}

	load(from: SimSnapshot): void {
		this.steps = from.steps;
		this.time = from.steps * STEP * this.speed;
		this.count = from.count;
		const s = from.scalars;
		this.seed = s[0] >>> 0;
		this.rateDebt = s[1];
		this.distanceDebt = s[2];
		this.lastLoopTime = s[3];
		this.hasLastEmitter = s[4] === 1;
		this.lastEmitter[0] = s[5];
		this.lastEmitter[1] = s[6];
		this.lastEmitter[2] = s[7];
		this.serial = s[8];
		this.delay = s[9];
		this.gravityPick = s[10];
		this.trailClock = s[11];
		this.columns.forEach(([array], i) => {
			array.set(from.columns[i]);
		});
		this.trailHead.set(from.trailHead);
		this.trailCount.set(from.trailCount);
	}

	/**
	 * Simulates this system alone up to `time` seconds after the effect
	 * started, the emitter standing at `emitter` (or where it says it stood
	 * at each step's time). Going back in time starts over. `emitting` false
	 * lets what lives die out. Systems that emit into each other are stepped
	 * together by `EffectSim`.
	 */
	advance(
		time: number,
		emitter: Mat4 | ((time: number) => Mat4) = IDENTITY,
		emitting = true,
	): void {
		if (!Number.isFinite(time)) return;
		const target = Math.floor(time / STEP + 1e-6);
		if (target < this.steps) this.reset();
		while (this.steps < target) {
			this.begin(
				typeof emitter === "function" ? emitter(this.steps * STEP) : emitter,
			);
			this.step(emitting);
		}
	}

	/** Says where the emitter stands for the step about to be taken. */
	begin(emitter: Mat4): void {
		this.m = emitter;
		this.invFresh = false;
	}

	/** One step of `STEP` seconds, the emitter standing where `begin` put it. */
	step(emitting: boolean): void {
		const doc = this.doc;
		const m = this.m;
		const dt = STEP * this.speed;
		const t = this.time - this.delay;
		if (emitting && !this.isSub && t >= 0 && doc.EmissionModule) {
			const length = this.length;
			const running = doc.looping || t <= length;
			const loopTime = doc.looping ? t % length : t;
			if (running) {
				const tn = Math.min(1, loopTime / length);
				let n = 0;
				this.rateDebt +=
					evalMinMax(doc.EmissionModule.rateOverTime, tn, this.random()) * dt;
				n += Math.floor(this.rateDebt);
				this.rateDebt -= Math.floor(this.rateDebt);
				const rate = evalMinMax(doc.EmissionModule.rateOverDistance, tn, 0);
				if (rate > 0 && this.hasLastEmitter) {
					const moved = Math.hypot(
						m[12] - this.lastEmitter[0],
						m[13] - this.lastEmitter[1],
						m[14] - this.lastEmitter[2],
					);
					this.distanceDebt += rate * moved;
					n += Math.floor(this.distanceDebt);
					this.distanceDebt -= Math.floor(this.distanceDebt);
				}
				this.lastEmitter[0] = m[12];
				this.lastEmitter[1] = m[13];
				this.lastEmitter[2] = m[14];
				this.hasLastEmitter = true;
				n += this.bursts(this.lastLoopTime, loopTime, tn, length);
				// Data may ask for any number; no more are made than there is room for.
				n = Math.min(n, this.capacity - this.count);
				for (let i = 0; i < n; i++) this.emit(tn, null);
			}
			this.lastLoopTime = loopTime;
		}
		this.update(dt);
		this.steps++;
		this.time = this.steps * STEP * this.speed;
	}

	/** Particles the bursts between two loop times ask for. */
	private bursts(from: number, to: number, tn: number, length: number): number {
		const list = this.doc.EmissionModule?.m_Bursts;
		if (!list?.length) return 0;
		let n = 0;
		for (const b of list) {
			const every = Math.max(b.repeatInterval, 1e-3);
			const most = b.cycleCount > 0 ? b.cycleCount : Number.POSITIVE_INFINITY;
			const last = Math.min(most - 1, Math.floor((length - b.time) / every));
			// Every cycle that falls in (lo, hi].
			const within = (lo: number, hi: number) => {
				// From the first cycle at or after the loop's start: one set
				// before it never fires, and counting up to it could take for ever.
				let k = Math.max(0, Math.floor((Math.max(lo, 0) - b.time) / every) - 1);
				// At most a few steps from there, unless the numbers are too
				// large to tell one cycle from the next: such a burst never fires.
				for (let left = 4; left > 0; left--) {
					if (b.time + k * every > lo && b.time + k * every >= 0) break;
					k++;
				}
				if (!(b.time + k * every > lo && b.time + k * every >= 0)) return;
				if (!(k < 2 ** 53)) return;
				for (; k <= last; k++) {
					if (b.time + k * every > hi) break;
					if (this.random() > (b.probability ?? 1)) continue;
					n += Math.round(evalMinMax(b.countCurve, tn, this.random()));
				}
			};
			if (to < from) {
				within(from, length);
				within(Number.NEGATIVE_INFINITY, to);
			} else {
				within(from, to);
			}
		}
		return n;
	}

	/** What a sub-emitter's bursts at time zero give per event. */
	private subCount(): number {
		const list = this.doc.EmissionModule?.m_Bursts ?? [];
		let n = 0;
		for (const b of list) {
			if (b.time <= 0)
				n += Math.round(evalMinMax(b.countCurve, 0, this.random()));
		}
		return n;
	}

	private readonly shapeAt = [0, 0, 0];
	private readonly shapeDir = [0, 0, 1];

	private shape(p: number[], d: number[]): void {
		const s = this.doc.ShapeModule;
		const r = this.random;
		p[0] = p[1] = p[2] = 0;
		d[0] = d[1] = 0;
		d[2] = 1;
		if (!s) return;
		const radius = s.radius?.value ?? 0;
		const thickness = s.radiusThickness ?? 1;
		const arc = (s.arc?.value ?? 360) * DEG;
		const ring = (root: (u: number) => number) =>
			radius * (1 - thickness * (1 - root(r())));
		const unit = () => {
			const z = r() * 2 - 1;
			const a = r() * Math.PI * 2;
			const k = Math.sqrt(Math.max(0, 1 - z * z));
			return [k * Math.cos(a), k * Math.sin(a), z];
		};
		switch (s.type) {
			case 0:
			case 1:
			case 2:
			case 3: {
				const u = unit();
				if (s.type >= 2) u[2] = Math.abs(u[2]);
				const rr = ring(Math.cbrt);
				for (let i = 0; i < 3; i++) {
					p[i] = u[i] * rr;
					d[i] = u[i];
				}
				break;
			}
			case 4:
			case 7:
			case 8:
			case 9: {
				const a = r() * arc;
				const rr = ring(Math.sqrt);
				const lean =
					Math.sin((s.angle ?? 0) * DEG) * (radius > 0 ? rr / radius : r());
				const up = Math.cos((s.angle ?? 0) * DEG);
				const len = Math.hypot(lean, up) || 1;
				d[0] = (Math.cos(a) * lean) / len;
				d[1] = (Math.sin(a) * lean) / len;
				d[2] = up / len;
				p[0] = Math.cos(a) * rr;
				p[1] = Math.sin(a) * rr;
				if (s.type >= 8) {
					const along = r() * (s.length ?? 0);
					for (let i = 0; i < 3; i++) p[i] += d[i] * along;
				}
				break;
			}
			case 5:
			case 15:
			case 16:
				p[0] = r() - 0.5;
				p[1] = r() - 0.5;
				p[2] = r() - 0.5;
				break;
			case 10:
			case 11:
			case 17: {
				const a = r() * arc;
				const rr = ring(Math.sqrt);
				d[0] = Math.cos(a);
				d[1] = Math.sin(a);
				d[2] = 0;
				p[0] = d[0] * rr;
				p[1] = d[1] * rr;
				break;
			}
			case 12:
				p[0] = (r() * 2 - 1) * radius;
				d[1] = 1;
				d[2] = 0;
				break;
			case 18:
				p[0] = r() - 0.5;
				p[1] = r() - 0.5;
				break;
			default:
				break;
		}
		const spherical = s.sphericalDirectionAmount ?? 0;
		const scatter = s.randomDirectionAmount ?? 0;
		if (spherical > 0 || scatter > 0) {
			const out = Math.hypot(p[0], p[1], p[2]);
			const u = unit();
			for (let i = 0; i < 3; i++) {
				const radial = out > 1e-6 ? p[i] / out : d[i];
				d[i] += (radial - d[i]) * spherical;
				d[i] += (u[i] - d[i]) * scatter;
			}
			const len = Math.hypot(d[0], d[1], d[2]) || 1;
			for (let i = 0; i < 3; i++) d[i] /= len;
		}
		if (s.m_Scale) {
			p[0] *= s.m_Scale.x;
			p[1] *= s.m_Scale.y;
			p[2] *= s.m_Scale.z;
		}
		rotateEuler(p, s.m_Rotation);
		rotateEuler(d, s.m_Rotation);
		if (s.m_Position) {
			p[0] += s.m_Position.x;
			p[1] += s.m_Position.y;
			p[2] += s.m_Position.z;
		}
	}

	/** The emitter's inverse, worked out once a step and only when asked for. */
	private inverse(): Float64Array {
		if (!this.invFresh) {
			if (!invertAffine(this.m, this.inv)) this.inv.set(IDENTITY);
			this.invFresh = true;
		}
		return this.inv;
	}

	/** One new particle, from the emitter or (for a sub-emitter) at the scene point `origin`. */
	private emit(tn: number, origin: ArrayLike<number> | null): void {
		if (this.count >= this.capacity) return;
		const init = this.init;
		const m = this.m;
		const r = this.random;
		const life = evalMinMax(init.startLifetime, tn, r());
		const p = this.shapeAt;
		const d = this.shapeDir;
		this.shape(p, d);
		const speed = evalMinMax(init.startSpeed, tn, r());
		const sr = r();
		const sx = evalMinMax(init.startSize, tn, sr);
		const sy = init.size3D ? evalMinMax(init.startSizeY, tn, sr) : sx;
		const sz = init.size3D ? evalMinMax(init.startSizeZ, tn, sr) : sx;
		const rr = r();
		const flip = r() < (init.randomizeRotationDirection ?? 0) ? -1 : 1;
		const rz = evalMinMax(init.startRotation, tn, rr) * flip;
		const rx = init.rotation3D ? evalMinMax(init.startRotationX, tn, rr) : 0;
		const ry = init.rotation3D ? evalMinMax(init.startRotationY, tn, rr) : 0;
		const color = evalMinMaxGradient(init.startColor, tn, r(), this.tint);
		const i = this.count;
		const i3 = i * 3;
		const i4 = i * 4;
		for (let c = 0; c < 4; c++) {
			this.color0[i4 + c] = color[c];
			this.rand[i4 + c] = r();
		}
		if (!(life > 0)) return;
		let scale = 1;
		if (this.world) {
			const x = p[0];
			const y = p[1];
			const z = p[2];
			p[0] = m[0] * x + m[4] * y + m[8] * z;
			p[1] = m[1] * x + m[5] * y + m[9] * z;
			p[2] = m[2] * x + m[6] * y + m[10] * z;
			const dx = d[0];
			const dy = d[1];
			const dz = d[2];
			d[0] = m[0] * dx + m[4] * dy + m[8] * dz;
			d[1] = m[1] * dx + m[5] * dy + m[9] * dz;
			d[2] = m[2] * dx + m[6] * dy + m[10] * dz;
			scale = Math.hypot(d[0], d[1], d[2]) || 1;
			for (let c = 0; c < 3; c++) {
				d[c] /= scale;
				p[c] += origin ? origin[c] : m[12 + c];
			}
		} else if (origin) {
			// A scene point, brought onto the emitter the particles ride.
			const v = this.inverse();
			const x = origin[0];
			const y = origin[1];
			const z = origin[2];
			p[0] += v[0] * x + v[4] * y + v[8] * z + v[12];
			p[1] += v[1] * x + v[5] * y + v[9] * z + v[13];
			p[2] += v[2] * x + v[6] * y + v[10] * z + v[14];
		}
		this.count++;
		for (let c = 0; c < 3; c++) {
			this.pos[i3 + c] = p[c];
			this.base[i3 + c] = d[c] * speed * scale;
			this.velocity[i3 + c] = this.base[i3 + c];
		}
		this.size0[i3] = sx * scale;
		this.size0[i3 + 1] = sy * scale;
		this.size0[i3 + 2] = sz * scale;
		this.rot[i3] = rx;
		this.rot[i3 + 1] = ry;
		this.rot[i3 + 2] = rz;
		this.spin[i] = flip;
		this.age[i] = 0;
		this.life[i] = life;
		this.born[i] = this.serial++;
		this.trailHead[i] = 0;
		this.trailCount[i] = 0;
		// What an earlier particle left in the slot would differ between a run
		// and a restored one.
		const ring = this.trailPoints * 4;
		if (ring) this.trail.fill(0, i * ring, i * ring + ring);
		this.output(i, 0);
		for (const sub of this.subs) {
			if (sub.type === 0 && this.feeds(i, sub)) {
				sub.sim.burstAt(this.scenePoint(i3));
			}
		}
	}

	/** Whether particle `i` is one of those that emit into `sub`. */
	private feeds(i: number, sub: SubLink): boolean {
		return this.rand[i * 4 + 3] < sub.probability;
	}

	/** Where a particle is in the scene, whether it lives there or rides the emitter. */
	private scenePoint(i3: number): Float64Array {
		const out = this.point;
		const m = this.m;
		const x = this.pos[i3];
		const y = this.pos[i3 + 1];
		const z = this.pos[i3 + 2];
		if (this.world) {
			out[0] = x;
			out[1] = y;
			out[2] = z;
		} else {
			out[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
			out[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
			out[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
		}
		return out;
	}

	/** Emits a sub-emitter's bursts at the scene point `origin`. */
	burstAt(origin: ArrayLike<number>): void {
		const n = Math.min(this.subCount(), this.capacity - this.count);
		for (let i = 0; i < n; i++) this.emit(0, origin);
	}

	/**
	 * Emits what a sub-emitter riding a particle gives over one step: its
	 * rate over `dt` seconds and over the `moved` metres the particle went,
	 * at the scene point `origin`.
	 */
	follow(origin: ArrayLike<number>, dt: number, moved: number): void {
		const emission = this.doc.EmissionModule;
		if (!emission) return;
		const due =
			evalMinMax(emission.rateOverTime, 0, 0) * dt +
			evalMinMax(emission.rateOverDistance, 0, 0) * moved;
		if (!(due > 0)) return;
		// A fraction of a particle is one, that often.
		const n = Math.min(
			Math.floor(due + this.random()),
			this.capacity - this.count,
		);
		for (let i = 0; i < n; i++) this.emit(0, origin);
	}

	private kill(i: number): void {
		for (const sub of this.subs) {
			if (sub.type === 2 && this.feeds(i, sub)) {
				sub.sim.burstAt(this.scenePoint(i * 3));
			}
		}
		const last = --this.count;
		if (i === last) return;
		for (const [array, width] of this.columns) {
			if (width)
				array.copyWithin(i * width, last * width, last * width + width);
		}
		this.trailHead[i] = this.trailHead[last];
		this.trailCount[i] = this.trailCount[last];
	}

	private update(dt: number): void {
		const doc = this.doc;
		const m = this.m;
		// World "down", in the space the particles live in.
		let gx = 0;
		let gy = -1;
		let gz = 0;
		if (!this.world) {
			const len = (c: number) => Math.hypot(m[c], m[c + 1], m[c + 2]) || 1;
			gx = -m[1] / len(0);
			gy = -m[5] / len(4);
			gz = -m[9] / len(8);
		}
		const vel = doc.VelocityModule;
		const clamp = doc.ClampVelocityModule;
		const noise = doc.NoiseModule;
		const force = doc.ForceModule;
		const spin = doc.RotationModule;
		// What turns a module's vector into the particles' space, if anything.
		const frame = (inWorld: boolean | undefined): ArrayLike<number> | null => {
			if (this.world) return inWorld ? null : m;
			return inWorld ? this.inverse() : null;
		};
		const velFrame = vel ? frame(vel.inWorldSpace) : null;
		const forceFrame = force ? frame(force.inWorldSpace) : null;
		// Gravity runs along the system's time, not a particle's.
		const since = Math.max(0, this.time - this.delay);
		const along = Math.min(
			1,
			(doc.looping ? since % this.length : since) / this.length,
		);
		const g =
			GRAVITY *
			evalMinMax(this.init.gravityModifier, along, this.gravityPick) *
			dt;
		const birthSubs = this.subs.some((sub) => sub.type === 0);
		this.trailClock += dt;
		const keep = this.trailPoints > 0 && this.trailClock >= this.trailEvery;
		if (keep) this.trailClock = 0;
		for (let i = this.count - 1; i >= 0; i--) {
			const age = this.age[i] + dt;
			if (age >= this.life[i]) {
				this.kill(i);
				continue;
			}
			this.age[i] = age;
			const n = age / this.life[i];
			const i3 = i * 3;
			const r0 = this.rand[i * 4];
			let bx = this.base[i3] + gx * g;
			let by = this.base[i3 + 1] + gy * g;
			let bz = this.base[i3 + 2] + gz * g;
			if (force) {
				let fx = evalMinMax(force.x, n, r0);
				let fy = evalMinMax(force.y, n, r0);
				let fz = evalMinMax(force.z, n, r0);
				if (forceFrame) {
					const x = fx;
					const y = fy;
					const z = fz;
					fx = forceFrame[0] * x + forceFrame[4] * y + forceFrame[8] * z;
					fy = forceFrame[1] * x + forceFrame[5] * y + forceFrame[9] * z;
					fz = forceFrame[2] * x + forceFrame[6] * y + forceFrame[10] * z;
				}
				bx += fx * dt;
				by += fy * dt;
				bz += fz * dt;
			}
			if (clamp) {
				const limit = evalMinMax(clamp.magnitude, n, r0);
				const speed = Math.hypot(bx, by, bz);
				let k = 1;
				// Unity damps once a frame; its reference rate is 30 frames a second.
				if (speed > limit && speed > 0) {
					const over = (speed - limit) * (1 - clamp.dampen) ** (dt * 30);
					k = (limit + over) / speed;
				}
				k *= Math.max(0, 1 - evalMinMax(clamp.drag, n, r0) * dt);
				bx *= k;
				by *= k;
				bz *= k;
			}
			this.base[i3] = bx;
			this.base[i3 + 1] = by;
			this.base[i3 + 2] = bz;
			let vx = bx;
			let vy = by;
			let vz = bz;
			if (vel) {
				let ax = evalMinMax(vel.x, n, r0);
				let ay = evalMinMax(vel.y, n, r0);
				let az = evalMinMax(vel.z, n, r0);
				if (velFrame) {
					const x = ax;
					const y = ay;
					const z = az;
					ax = velFrame[0] * x + velFrame[4] * y + velFrame[8] * z;
					ay = velFrame[1] * x + velFrame[5] * y + velFrame[9] * z;
					az = velFrame[2] * x + velFrame[6] * y + velFrame[10] * z;
				}
				vx += ax;
				vy += ay;
				vz += az;
				const radial = evalMinMax(vel.radial, n, r0);
				if (radial) {
					const ox = this.pos[i3] - (this.world ? m[12] : 0);
					const oy = this.pos[i3 + 1] - (this.world ? m[13] : 0);
					const oz = this.pos[i3 + 2] - (this.world ? m[14] : 0);
					const len = Math.hypot(ox, oy, oz) || 1;
					vx += (ox / len) * radial;
					vy += (oy / len) * radial;
					vz += (oz / len) * radial;
				}
				const k = vel.speedModifier ? evalMinMax(vel.speedModifier, n, r0) : 1;
				vx *= k;
				vy *= k;
				vz *= k;
			}
			if (noise) {
				const s =
					evalMinMax(noise.strength, n, r0) *
					(noise.positionAmount ? evalMinMax(noise.positionAmount, n, r0) : 1);
				const f = noise.frequency;
				const scroll = evalMinMax(noise.scrollSpeed, n, 0) * this.time;
				const px = this.pos[i3] * f + scroll;
				const py = this.pos[i3 + 1] * f;
				const pz = this.pos[i3 + 2] * f;
				vx += noise3(px, py, pz) * s;
				vy += noise3(py + 31.4, pz + 47.2, px + 12.9) * s;
				vz += noise3(pz + 71.3, px + 5.1, py + 93.7) * s;
			}
			const px0 = this.pos[i3];
			const py0 = this.pos[i3 + 1];
			const pz0 = this.pos[i3 + 2];
			this.pos[i3] += vx * dt;
			this.pos[i3 + 1] += vy * dt;
			this.pos[i3 + 2] += vz * dt;
			if (vel?.orbitalX || vel?.orbitalY || vel?.orbitalZ) {
				this.orbit(i3, n, r0, dt);
			}
			if (birthSubs) {
				const moved = Math.hypot(
					this.pos[i3] - px0,
					this.pos[i3 + 1] - py0,
					this.pos[i3 + 2] - pz0,
				);
				for (const sub of this.subs) {
					if (sub.type !== 0 || !this.feeds(i, sub)) continue;
					sub.sim.follow(this.scenePoint(i3), dt, moved);
				}
			}
			this.velocity[i3] = vx;
			this.velocity[i3 + 1] = vy;
			this.velocity[i3 + 2] = vz;
			if (spin) {
				const dir = this.spin[i];
				this.rot[i3 + 2] += evalMinMax(spin.curve, n, r0) * dt * dir;
				if (spin.separateAxes) {
					this.rot[i3] += evalMinMax(spin.x, n, r0) * dt * dir;
					this.rot[i3 + 1] += evalMinMax(spin.y, n, r0) * dt * dir;
				}
			}
			this.output(i, n);
			if (keep) this.trailPoint(i);
		}
	}

	/** Turns a particle about the emitter's centre by the orbital velocity. */
	private orbit(i3: number, n: number, r: number, dt: number): void {
		const vel = this.doc.VelocityModule;
		if (!vel) return;
		const m = this.m;
		let wx = evalMinMax(vel.orbitalX, n, r);
		let wy = evalMinMax(vel.orbitalY, n, r);
		let wz = evalMinMax(vel.orbitalZ, n, r);
		const speed = Math.hypot(wx, wy, wz);
		if (!(speed > 0)) return;
		let cx = evalMinMax(vel.orbitalOffsetX, n, r);
		let cy = evalMinMax(vel.orbitalOffsetY, n, r);
		let cz = evalMinMax(vel.orbitalOffsetZ, n, r);
		if (this.world) {
			// The axis and centre are the emitter's.
			const ax = wx;
			const ay = wy;
			const az = wz;
			wx = m[0] * ax + m[4] * ay + m[8] * az;
			wy = m[1] * ax + m[5] * ay + m[9] * az;
			wz = m[2] * ax + m[6] * ay + m[10] * az;
			const ox = cx;
			const oy = cy;
			const oz = cz;
			cx = m[0] * ox + m[4] * oy + m[8] * oz + m[12];
			cy = m[1] * ox + m[5] * oy + m[9] * oz + m[13];
			cz = m[2] * ox + m[6] * oy + m[10] * oz + m[14];
		}
		const len = Math.hypot(wx, wy, wz) || 1;
		const ax = wx / len;
		const ay = wy / len;
		const az = wz / len;
		const x = this.pos[i3] - cx;
		const y = this.pos[i3 + 1] - cy;
		const z = this.pos[i3 + 2] - cz;
		// Rodrigues' rotation about the axis.
		const c = Math.cos(speed * dt);
		const s = Math.sin(speed * dt);
		const d = (ax * x + ay * y + az * z) * (1 - c);
		this.pos[i3] = cx + x * c + (ay * z - az * y) * s + ax * d;
		this.pos[i3 + 1] = cy + y * c + (az * x - ax * z) * s + ay * d;
		this.pos[i3 + 2] = cz + z * c + (ax * y - ay * x) * s + az * d;
	}

	private trailPoint(i: number): void {
		const head = (this.trailHead[i] + 1) % this.trailPoints;
		this.trailHead[i] = head;
		this.trailCount[i] = Math.min(this.trailPoints, this.trailCount[i] + 1);
		const o = (i * this.trailPoints + head) * 4;
		const i3 = i * 3;
		// A world-space trail of a particle that rides its emitter stays behind.
		const lift = !this.world && this.doc.TrailModule?.worldSpace;
		const at = lift ? this.scenePoint(i3) : null;
		this.trail[o] = at ? at[0] : this.pos[i3];
		this.trail[o + 1] = at ? at[1] : this.pos[i3 + 1];
		this.trail[o + 2] = at ? at[2] : this.pos[i3 + 2];
		this.trail[o + 3] = this.time;
	}

	/** What the renderer reads of particle `i` at `n` of its life. */
	private output(i: number, n: number): void {
		const doc = this.doc;
		const i3 = i * 3;
		const i4 = i * 4;
		const r0 = this.rand[i4];
		const r1 = this.rand[i4 + 1];
		let kx = 1;
		let ky = 1;
		let kz = 1;
		if (doc.SizeModule) {
			const axes = doc.SizeModule.separateAxes;
			kx = evalMinMax(doc.SizeModule.curve, n, r1);
			ky = axes ? evalMinMax(doc.SizeModule.y, n, r1) : kx;
			kz = axes ? evalMinMax(doc.SizeModule.z, n, r1) : kx;
		}
		this.size[i3] = this.size0[i3] * kx;
		this.size[i3 + 1] = this.size0[i3 + 1] * ky;
		this.size[i3 + 2] = this.size0[i3 + 2] * kz;
		const tint = doc.ColorModule
			? evalMinMaxGradient(
					doc.ColorModule.gradient,
					n,
					this.rand[i4 + 2],
					this.tint,
				)
			: null;
		for (let c = 0; c < 4; c++) {
			this.color[i4 + c] = this.color0[i4 + c] * (tint ? tint[c] : 1);
		}
		const uv = doc.UVModule;
		if (uv) {
			const tilesX = Math.max(1, uv.tilesX | 0);
			const tilesY = Math.max(1, uv.tilesY | 0);
			const row = uv.animationType === 1;
			const frames = row ? tilesX : tilesX * tilesY;
			const at =
				evalMinMax(uv.frameOverTime, n, r0) * (uv.cycles ?? 1) +
				evalMinMax(uv.startFrame, 0, r0);
			const f = Math.min(frames - 1, Math.floor((at % 1.000001) * frames));
			// A single-row sheet plays one row: a fixed one, or one picked per particle.
			const line =
				uv.rowMode === 1
					? Math.min(tilesY - 1, Math.floor(r1 * tilesY))
					: Math.min(tilesY - 1, Math.max(0, uv.rowIndex ?? 0));
			this.frame[i] = row ? f + line * tilesX : f;
		} else {
			this.frame[i] = 0;
		}
		const data = doc.CustomDataModule;
		if (data?.mode0 === 1) {
			for (let c = 0; c < 4; c++) {
				this.custom[i4 + c] = evalMinMax(
					data[`vector0_${c}`] as MinMaxCurve | undefined,
					n,
					this.rand[i4 + 3],
				);
			}
		} else if (data?.mode0 === 2) {
			const colour = evalMinMaxGradient(
				data.color0 as MinMaxGradient,
				n,
				this.rand[i4 + 3],
				this.tint,
			);
			for (let c = 0; c < 4; c++) this.custom[i4 + c] = colour[c];
		}
	}
}

/** Steps between two kept states of an effect: half a second. */
export const SNAPSHOT_STEPS = 30;
/** Most bytes of kept states per effect; past it, every other one goes. */
const SNAPSHOT_BYTES = 6 * 1024 * 1024;

/**
 * The systems of one effect, stepped together: every system takes a step
 * before any takes the next, parents before the systems they emit into, so
 * that reaching a time in one call gives exactly what playing up to it
 * gives. States are kept on the way, and going back resumes from the
 * nearest one.
 */
export class EffectSim {
	readonly sims: ParticleSim[];
	steps = 0;
	private readonly order: number[] = [];
	private readonly kept = new Map<number, SimSnapshot[]>();
	private every = SNAPSHOT_STEPS;
	private bytes = 0;

	constructor(sims: ParticleSim[]) {
		this.sims = sims;
		const seen = new Set<ParticleSim>();
		const visit = (sim: ParticleSim) => {
			if (seen.has(sim)) return;
			seen.add(sim);
			const index = sims.indexOf(sim);
			if (index >= 0) this.order.push(index);
			for (const sub of sim.subs) visit(sub.sim);
		};
		for (const sim of sims) if (!sim.isSub) visit(sim);
		for (const sim of sims) visit(sim);
	}

	/** How many states are kept to go back to. */
	get keptStates(): number {
		return this.kept.size;
	}

	/** Starts over and forgets the kept states: for another emitter path. */
	restart(): void {
		this.kept.clear();
		this.bytes = 0;
		this.every = SNAPSHOT_STEPS;
		this.steps = 0;
		for (const sim of this.sims) sim.reset();
	}

	private stepsAt(time: number): number {
		if (!Number.isFinite(time)) return this.steps;
		return Math.max(0, Math.floor(time / STEP + 1e-6));
	}

	/** The latest kept state at or before `target` and past `after`, if any. */
	private nearest(target: number, after: number): number {
		let best = -1;
		for (const step of this.kept.keys()) {
			if (step <= target && step > after && step > best) best = step;
		}
		return best;
	}

	/** The time `advance` would simulate from to reach `time`. */
	resumeTime(time: number): number {
		const target = this.stepsAt(time);
		const from = target < this.steps ? -1 : this.steps;
		return Math.max(0, from, this.nearest(target, from)) * STEP;
	}

	/**
	 * Simulates up to `time` seconds after the effect started. `emitterOf`
	 * says where system `index` stood at a step's time; what it returns must
	 * stay untouched until the step is over. Systems stop emitting at
	 * `until` (null: never) and what lives dies out.
	 */
	advance(
		time: number,
		emitterOf: (index: number, time: number) => Mat4 = () => IDENTITY,
		until: number | null = null,
	): void {
		const target = this.stepsAt(time);
		const from = target < this.steps ? -1 : this.steps;
		const saved = this.nearest(target, from);
		if (saved >= 0) {
			const states = this.kept.get(saved) as SimSnapshot[];
			this.sims.forEach((sim, i) => {
				sim.load(states[i]);
			});
			this.steps = saved;
		} else if (from < 0) {
			for (const sim of this.sims) sim.reset();
			this.steps = 0;
		}
		while (this.steps < target) {
			const at = this.steps * STEP;
			const emitting = until === null || at < until - 1e-9;
			for (let i = 0; i < this.sims.length; i++) {
				this.sims[i].begin(emitterOf(i, at));
			}
			for (const i of this.order) this.sims[i].step(emitting);
			this.steps++;
			if (this.steps % this.every === 0 && !this.kept.has(this.steps)) {
				this.keep();
			}
		}
	}

	private keep(): void {
		const states = this.sims.map((sim) => sim.save());
		this.kept.set(this.steps, states);
		for (const state of states) this.bytes += state.bytes;
		while (this.bytes > SNAPSHOT_BYTES && this.kept.size > 0) {
			this.every *= 2;
			for (const [step, dropped] of this.kept) {
				if (step % this.every === 0) continue;
				this.kept.delete(step);
				for (const state of dropped) this.bytes -= state.bytes;
			}
		}
	}
}
