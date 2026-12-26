/**
 * Unity's curve, min-max curve and gradient types as an effect export holds
 * them (see `backend/src/extraction/rig/effects.rs`), with their evaluation.
 */

export interface CurveKey {
	time: number;
	value: number;
	inSlope: number | null;
	outSlope: number | null;
}

export interface Curve {
	m_Curve: CurveKey[];
}

/** 0 constant, 1 curve, 2 between two curves, 3 between two constants. */
export interface MinMaxCurve {
	minMaxState: number;
	scalar: number;
	minScalar: number;
	maxCurve: Curve;
	minCurve: Curve;
}

export interface Rgba {
	r: number;
	g: number;
	b: number;
	a: number;
}

/** Up to eight colour keys and eight alpha keys, times in 0..65535. */
export interface Gradient {
	m_Mode: number;
	m_NumColorKeys: number;
	m_NumAlphaKeys: number;
	[key: string]: number | Rgba;
}

/** 0 colour, 1 gradient, 2 between two colours, 3 between two gradients, 4 random colour. */
export interface MinMaxGradient {
	minMaxState: number;
	maxColor: Rgba;
	minColor: Rgba;
	maxGradient: Gradient;
	minGradient: Gradient;
}

export type Vec4 = [number, number, number, number];

/** A small seeded generator (mulberry32): the same seed gives the same effect. */
export function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const finite = (v: number | null | undefined): v is number =>
	typeof v === "number" && Number.isFinite(v);

/**
 * A Unity AnimationCurve at `t`: cubic Hermite between keys, held outside
 * them. A slope that is not a number (Unity's infinity, lost in JSON) steps.
 * An empty curve is 0.
 */
export function evalCurve(curve: Curve | undefined, t: number): number {
	const keys = curve?.m_Curve;
	if (!keys?.length) return 0;
	if (t <= keys[0].time) return keys[0].value;
	const last = keys[keys.length - 1];
	if (t >= last.time) return last.value;
	let lo = 0;
	let hi = keys.length - 1;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if (keys[mid].time <= t) lo = mid;
		else hi = mid;
	}
	const a = keys[lo];
	const b = keys[hi];
	const dt = b.time - a.time;
	if (dt <= 0) return b.value;
	if (!finite(a.outSlope) || !finite(b.inSlope)) return a.value;
	const s = (t - a.time) / dt;
	const s2 = s * s;
	const s3 = s2 * s;
	return (
		(2 * s3 - 3 * s2 + 1) * a.value +
		(s3 - 2 * s2 + s) * a.outSlope * dt +
		(-2 * s3 + 3 * s2) * b.value +
		(s3 - s2) * b.inSlope * dt
	);
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** A min-max curve at `t` (0..1 over what it runs along), `r` picking between its bounds. */
export function evalMinMax(
	c: MinMaxCurve | undefined,
	t: number,
	r: number,
): number {
	if (!c) return 0;
	switch (c.minMaxState) {
		case 1:
			return c.scalar * evalCurve(c.maxCurve, t);
		case 2:
			return (
				c.scalar * lerp(evalCurve(c.minCurve, t), evalCurve(c.maxCurve, t), r)
			);
		case 3:
			return lerp(c.minScalar, c.scalar, r);
		default:
			return c.scalar;
	}
}

/** The largest size a min-max curve can take, whatever `t` and `r`, going by its keys. */
export function reach(c: MinMaxCurve | undefined): number {
	if (!c) return 0;
	const peak = (curve: Curve | undefined) => {
		let most = 0;
		for (const key of curve?.m_Curve ?? []) {
			most = Math.max(most, Math.abs(key.value));
		}
		return most;
	};
	const scalar = Math.abs(c.scalar);
	switch (c.minMaxState) {
		case 1:
			return scalar * peak(c.maxCurve);
		case 2:
			return scalar * Math.max(peak(c.maxCurve), peak(c.minCurve));
		case 3:
			return Math.max(scalar, Math.abs(c.minScalar));
		default:
			return scalar;
	}
}

/** Whether a min-max curve is the constant `value` whatever `t` and `r`. */
export function isConstant(c: MinMaxCurve | undefined, value: number): boolean {
	if (!c) return true;
	if (c.minMaxState === 0) return c.scalar === value;
	if (c.minMaxState === 3) return c.scalar === value && c.minScalar === value;
	return false;
}

const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 };

/** Key `i` of a gradient; white when the data does not hold it. */
function colorAt(g: Gradient, i: number): Rgba {
	const key = g[`key${i}`];
	return typeof key === "object" && key ? key : WHITE;
}

// The two keys around a time and how far between them, of the last lookup.
let keyA = 0;
let keyB = 0;
let keyMix = 0;

function channelKeys(
	g: Gradient,
	count: number,
	prefix: "ctime" | "atime",
	t: number,
): void {
	const n = Math.max(1, Math.min(8, count | 0));
	const at = (i: number) => (Number(g[`${prefix}${i}`]) || 0) / 65535;
	keyA = keyB = n - 1;
	keyMix = 0;
	if (t <= at(0)) {
		keyA = keyB = 0;
		return;
	}
	for (let i = 1; i < n; i++) {
		if (t <= at(i)) {
			const span = at(i) - at(i - 1);
			// Fixed mode holds the key that ends the span.
			keyA = g.m_Mode === 1 ? i : i - 1;
			keyB = i;
			keyMix = g.m_Mode === 1 ? 0 : span > 0 ? (t - at(i - 1)) / span : 1;
			return;
		}
	}
}

/**
 * A gradient at `t` in 0..1: colour from its colour keys, alpha from its
 * alpha keys. Written into `out` when given, to spare the caller an array.
 */
export function evalGradient(
	g: Gradient | undefined,
	t: number,
	out: Vec4 = [1, 1, 1, 1],
): Vec4 {
	if (!g) {
		out[0] = out[1] = out[2] = out[3] = 1;
		return out;
	}
	channelKeys(g, g.m_NumColorKeys, "ctime", t);
	const ca = colorAt(g, keyA);
	const cb = colorAt(g, keyB);
	out[0] = lerp(ca.r, cb.r, keyMix);
	out[1] = lerp(ca.g, cb.g, keyMix);
	out[2] = lerp(ca.b, cb.b, keyMix);
	channelKeys(g, g.m_NumAlphaKeys, "atime", t);
	out[3] = lerp(colorAt(g, keyA).a, colorAt(g, keyB).a, keyMix);
	return out;
}

const scratch: Vec4 = [1, 1, 1, 1];

function mixColors(a: Rgba, b: Rgba, r: number, out: Vec4): Vec4 {
	out[0] = lerp(a.r, b.r, r);
	out[1] = lerp(a.g, b.g, r);
	out[2] = lerp(a.b, b.b, r);
	out[3] = lerp(a.a, b.a, r);
	return out;
}

/**
 * A min-max gradient at `t`, `r` picking between its bounds (or along it,
 * for a random colour). Written into `out` when given.
 */
export function evalMinMaxGradient(
	g: MinMaxGradient | undefined,
	t: number,
	r: number,
	out: Vec4 = [1, 1, 1, 1],
): Vec4 {
	if (!g) {
		out[0] = out[1] = out[2] = out[3] = 1;
		return out;
	}
	switch (g.minMaxState) {
		case 1:
			return evalGradient(g.maxGradient, t, out);
		case 2:
			return mixColors(g.minColor ?? WHITE, g.maxColor ?? WHITE, r, out);
		case 3: {
			evalGradient(g.minGradient, t, scratch);
			evalGradient(g.maxGradient, t, out);
			for (let i = 0; i < 4; i++) out[i] = lerp(scratch[i], out[i], r);
			return out;
		}
		case 4:
			return evalGradient(g.maxGradient, r, out);
		default:
			return mixColors(g.maxColor ?? WHITE, g.maxColor ?? WHITE, r, out);
	}
}
