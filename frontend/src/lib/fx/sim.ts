/**
 * A Unity particle system, simulated from the modules an effect export holds
 * (see `backend/src/extraction/rig/effects.rs`). Deterministic: the same
 * system, seed and emitter path give the same particles, so a clip can be
 * scrubbed. Everything is in Unity's left-handed space; the view mirrors it.
 *
 * Covered: start values, rate, burst and distance emission, the common
 * shapes, gravity, velocity and limit velocity over lifetime, noise, colour,
 * size and rotation over lifetime, texture sheet frames, custom data, trails
 * orbital velocity and birth/death sub-emitters. Not covered: collision,
 * triggers, external forces, lights, mesh and texture shapes.
 */
import {
	evalMinMax,
	evalMinMaxGradient,
	type MinMaxCurve,
	type MinMaxGradient,
	rng,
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
	subEmitters?: { system: number | null; type: number }[];
	renderer?: RendererDoc;
}

/** Seconds per simulation step. */
export const STEP = 1 / 60;
/** Most seconds simulated to reach a time: an effect that old shows only what still lives. */
export const CATCH_UP = 12;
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

export class ParticleSim {
	readonly doc: SystemDoc;
	readonly capacity: number;
	/** Whether particles live in the scene (true) or ride on the emitter. */
	readonly world: boolean;
	readonly trailPoints: number;
	count = 0;
	/** Seconds simulated since the effect started. */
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
	/** Systems this one emits into at a particle's birth or death. */
	subs: { sim: ParticleSim; type: number }[] = [];
	/** A system only other systems emit into. */
	isSub = false;

	private readonly base: Float32Array;
	private readonly size0: Float32Array;
	private readonly color0: Float32Array;
	private readonly spin: Float32Array;
	private random: () => number;
	private rateDebt = 0;
	private distanceDebt = 0;
	private lastLoopTime = -1;
	private lastEmitter: [number, number, number] | null = null;
	private serial = 0;
	private delay = 0;
	private trailClock = 0;
	/** Seconds between trail points: the ring spans the longest trail. */
	private readonly trailEvery: number;

	constructor(doc: SystemDoc) {
		this.doc = doc;
		this.capacity = Math.max(
			1,
			Math.min(MAX_PARTICLES, doc.InitialModule.maxNumParticles ?? 1000),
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
		this.random = rng(doc.randomSeed ?? 1);
		const longest =
			evalMinMax(doc.TrailModule?.lifetime, 0, 1) *
			Math.max(
				evalMinMax(doc.InitialModule.startLifetime, 0, 1),
				evalMinMax(doc.InitialModule.startLifetime, 1, 1),
			);
		this.trailEvery = Math.max(STEP, longest / (TRAIL_POINTS - 2));
		this.reset();
	}

	/** Starts over as if `time` seconds had already passed with nothing alive. */
	restart(time: number): void {
		this.reset();
		this.time = Math.max(0, time);
	}

	reset(): void {
		this.count = 0;
		this.time = 0;
		this.rateDebt = 0;
		this.distanceDebt = 0;
		this.lastLoopTime = -1;
		this.lastEmitter = null;
		this.serial = 0;
		this.trailClock = 0;
		this.random = rng(this.doc.randomSeed ?? 1);
		this.delay = evalMinMax(this.doc.startDelay, 0, this.random());
	}

	/**
	 * Simulates up to `time` seconds after the effect started, the emitter
	 * standing at `emitter` (or where it says it stood at each step's time).
	 * Going back in time starts over. `emitting` false lets what lives die
	 * out.
	 */
	advance(
		time: number,
		emitter: Mat4 | ((time: number) => Mat4) = IDENTITY,
		emitting = true,
	): void {
		if (time < this.time - 1e-6) this.reset();
		if (time - this.time > CATCH_UP) this.restart(time - CATCH_UP);
		while (this.time + STEP <= time + 1e-6) {
			const at = typeof emitter === "function" ? emitter(this.time) : emitter;
			this.step(STEP * (this.doc.simulationSpeed ?? 1), at, emitting);
			this.time += STEP;
		}
	}

	private step(dt: number, m: Mat4, emitting: boolean): void {
		const doc = this.doc;
		const t = this.time - this.delay;
		if (emitting && !this.isSub && t >= 0 && doc.EmissionModule) {
			const length = Math.max(doc.lengthInSec, 1e-3);
			const running = doc.looping || t <= length;
			const loopTime = doc.looping ? t % length : t;
			if (running) {
				const tn = Math.min(1, loopTime / length);
				let n = 0;
				this.rateDebt +=
					evalMinMax(doc.EmissionModule.rateOverTime, tn, this.random()) * dt;
				n += Math.floor(this.rateDebt);
				this.rateDebt -= Math.floor(this.rateDebt);
				const here: [number, number, number] = [m[12], m[13], m[14]];
				const rate = evalMinMax(doc.EmissionModule.rateOverDistance, tn, 0);
				if (rate > 0 && this.lastEmitter) {
					const moved = Math.hypot(
						here[0] - this.lastEmitter[0],
						here[1] - this.lastEmitter[1],
						here[2] - this.lastEmitter[2],
					);
					this.distanceDebt += rate * moved;
					n += Math.floor(this.distanceDebt);
					this.distanceDebt -= Math.floor(this.distanceDebt);
				}
				this.lastEmitter = here;
				n += this.bursts(this.lastLoopTime, loopTime, tn, length);
				for (let i = 0; i < n; i++) this.emit(m, tn, null);
			}
			this.lastLoopTime = loopTime;
		}
		this.update(dt, m);
	}

	/** Particles the bursts between two loop times ask for. */
	private bursts(from: number, to: number, tn: number, length: number): number {
		const list = this.doc.EmissionModule?.m_Bursts;
		if (!list?.length) return 0;
		const wrapped = to < from;
		let n = 0;
		for (const b of list) {
			const cycles = b.cycleCount > 0 ? b.cycleCount : 1e6;
			const every = Math.max(b.repeatInterval, 1e-3);
			for (let k = 0; k < cycles; k++) {
				const at = b.time + k * every;
				if (at > length) break;
				const due = wrapped ? at > from || at <= to : at > from && at <= to;
				if (!due) continue;
				if (this.random() > (b.probability ?? 1)) continue;
				n += Math.round(evalMinMax(b.countCurve, tn, this.random()));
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

	/** One new particle, from the emitter or (for a sub-emitter) at `origin`. */
	private emit(m: Mat4, tn: number, origin: ArrayLike<number> | null): void {
		if (this.count >= this.capacity) return;
		const init = this.doc.InitialModule;
		const r = this.random;
		const life = evalMinMax(init.startLifetime, tn, r());
		const p = [0, 0, 0];
		const d = [0, 0, 1];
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
		const color = evalMinMaxGradient(init.startColor, tn, r());
		const seeds = [r(), r(), r(), r()];
		if (!(life > 0)) return;
		let scale = 1;
		if (this.world) {
			const x = p[0];
			const y = p[1];
			const z = p[2];
			p[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
			p[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
			p[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
			const dx = d[0];
			const dy = d[1];
			const dz = d[2];
			d[0] = m[0] * dx + m[4] * dy + m[8] * dz;
			d[1] = m[1] * dx + m[5] * dy + m[9] * dz;
			d[2] = m[2] * dx + m[6] * dy + m[10] * dz;
			scale = Math.hypot(d[0], d[1], d[2]) || 1;
			for (let i = 0; i < 3; i++) d[i] /= scale;
		}
		if (origin) {
			const from = this.world ? [m[12], m[13], m[14]] : [0, 0, 0];
			for (let i = 0; i < 3; i++) p[i] += origin[i] - from[i];
		}
		const i = this.count++;
		const i3 = i * 3;
		const i4 = i * 4;
		this.pos.set(p, i3);
		this.base.set(
			[d[0] * speed * scale, d[1] * speed * scale, d[2] * speed * scale],
			i3,
		);
		this.size0.set([sx * scale, sy * scale, sz * scale], i3);
		this.rot.set([rx, ry, rz], i3);
		this.spin[i] = flip;
		this.color0.set(color, i4);
		this.rand.set(seeds, i4);
		this.age[i] = 0;
		this.life[i] = life;
		this.born[i] = this.serial++;
		this.trailHead[i] = 0;
		this.trailCount[i] = 0;
		this.velocity.set(this.base.subarray(i3, i3 + 3), i3);
		this.output(i, 0);
		for (const sub of this.subs) {
			if (sub.type === 0) {
				sub.sim.burstAt(m, this.subOrigin(i3, m, sub.sim), 0);
			}
		}
	}

	/**
	 * Where a particle is for a system it emits into: one that rides the
	 * emitter is lifted into the scene for a child that lives there.
	 */
	private subOrigin(
		i3: number,
		m: Mat4,
		child: ParticleSim,
	): ArrayLike<number> {
		const x = this.pos[i3];
		const y = this.pos[i3 + 1];
		const z = this.pos[i3 + 2];
		if (this.world || !child.world) return [x, y, z];
		return [
			m[0] * x + m[4] * y + m[8] * z + m[12],
			m[1] * x + m[5] * y + m[9] * z + m[13],
			m[2] * x + m[6] * y + m[10] * z + m[14],
		];
	}

	/** Emits a sub-emitter's burst at `origin`: at least `least` particles. */
	burstAt(m: Mat4, origin: ArrayLike<number>, least = 1): void {
		const n = Math.max(least, this.subCount());
		for (let i = 0; i < n; i++) this.emit(m, 0, origin);
	}

	/**
	 * Emits what a sub-emitter riding a particle gives over one step: its
	 * rate over `dt` seconds and over the `moved` metres the particle went.
	 */
	follow(m: Mat4, origin: ArrayLike<number>, dt: number, moved: number): void {
		const emission = this.doc.EmissionModule;
		if (!emission) return;
		const due =
			evalMinMax(emission.rateOverTime, 0, 0) * dt +
			evalMinMax(emission.rateOverDistance, 0, 0) * moved;
		// A fraction of a particle is one, that often.
		const n = Math.floor(due + this.random());
		for (let i = 0; i < n; i++) this.emit(m, 0, origin);
	}

	private kill(i: number, m: Mat4): void {
		for (const sub of this.subs) {
			if (sub.type === 2) {
				sub.sim.burstAt(m, this.subOrigin(i * 3, m, sub.sim));
			}
		}
		const last = --this.count;
		if (i === last) return;
		for (const [a, w] of [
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
		] as [Float32Array, number][]) {
			if (w) a.copyWithin(i * w, last * w, last * w + w);
		}
		this.trailHead[i] = this.trailHead[last];
		this.trailCount[i] = this.trailCount[last];
	}

	private update(dt: number, m: Mat4): void {
		const doc = this.doc;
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
		this.trailClock += dt;
		const keep = this.trailPoints > 0 && this.trailClock >= this.trailEvery;
		if (keep) this.trailClock = 0;
		for (let i = this.count - 1; i >= 0; i--) {
			const age = this.age[i] + dt;
			if (age >= this.life[i]) {
				this.kill(i, m);
				continue;
			}
			this.age[i] = age;
			const n = age / this.life[i];
			const i3 = i * 3;
			const r0 = this.rand[i * 4];
			const g =
				GRAVITY * evalMinMax(doc.InitialModule.gravityModifier, n, r0) * dt;
			let bx = this.base[i3] + gx * g;
			let by = this.base[i3 + 1] + gy * g;
			let bz = this.base[i3 + 2] + gz * g;
			if (force) {
				bx += evalMinMax(force.x, n, r0) * dt;
				by += evalMinMax(force.y, n, r0) * dt;
				bz += evalMinMax(force.z, n, r0) * dt;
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
				if (this.world && !vel.inWorldSpace) {
					const x = ax;
					const y = ay;
					const z = az;
					ax = m[0] * x + m[4] * y + m[8] * z;
					ay = m[1] * x + m[5] * y + m[9] * z;
					az = m[2] * x + m[6] * y + m[10] * z;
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
				this.orbit(i3, n, r0, dt, m);
			}
			if (this.subs.length) {
				const moved = Math.hypot(
					this.pos[i3] - px0,
					this.pos[i3 + 1] - py0,
					this.pos[i3 + 2] - pz0,
				);
				for (const sub of this.subs) {
					if (sub.type !== 0) continue;
					sub.sim.follow(m, this.subOrigin(i3, m, sub.sim), dt, moved);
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
			if (keep) this.trailPoint(i, m);
		}
	}

	/** Turns a particle about the emitter's centre by the orbital velocity. */
	private orbit(i3: number, n: number, r: number, dt: number, m: Mat4): void {
		const vel = this.doc.VelocityModule;
		if (!vel) return;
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
			const turn = (x: number, y: number, z: number, w: number) => [
				m[0] * x + m[4] * y + m[8] * z + m[12] * w,
				m[1] * x + m[5] * y + m[9] * z + m[13] * w,
				m[2] * x + m[6] * y + m[10] * z + m[14] * w,
			];
			[wx, wy, wz] = turn(wx, wy, wz, 0);
			[cx, cy, cz] = turn(cx, cy, cz, 1);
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

	private trailPoint(i: number, m: Mat4): void {
		const head = (this.trailHead[i] + 1) % this.trailPoints;
		this.trailHead[i] = head;
		this.trailCount[i] = Math.min(this.trailPoints, this.trailCount[i] + 1);
		const o = (i * this.trailPoints + head) * 4;
		const i3 = i * 3;
		let x = this.pos[i3];
		let y = this.pos[i3 + 1];
		let z = this.pos[i3 + 2];
		// A world-space trail of a particle that rides its emitter stays behind.
		if (!this.world && this.doc.TrailModule?.worldSpace) {
			const lx = x;
			const ly = y;
			const lz = z;
			x = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
			y = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
			z = m[2] * lx + m[6] * ly + m[10] * lz + m[14];
		}
		this.trail[o] = x;
		this.trail[o + 1] = y;
		this.trail[o + 2] = z;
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
			? evalMinMaxGradient(doc.ColorModule.gradient, n, this.rand[i4 + 2])
			: null;
		for (let c = 0; c < 4; c++) {
			this.color[i4 + c] = this.color0[i4 + c] * (tint ? tint[c] : 1);
		}
		const uv = doc.UVModule;
		if (uv) {
			const row = uv.animationType === 1;
			const frames = row ? uv.tilesX : uv.tilesX * uv.tilesY;
			const at =
				evalMinMax(uv.frameOverTime, n, r0) * (uv.cycles ?? 1) +
				evalMinMax(uv.startFrame, 0, r0);
			const f = Math.min(frames - 1, Math.floor((at % 1.000001) * frames));
			this.frame[i] = row ? f + (uv.rowIndex ?? 0) * uv.tilesX : f;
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
			this.custom.set(
				evalMinMaxGradient(data.color0 as MinMaxGradient, n, this.rand[i4 + 3]),
				i4,
			);
		}
	}
}
