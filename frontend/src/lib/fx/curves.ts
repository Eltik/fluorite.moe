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

/** Whether a min-max curve is the constant `value` whatever `t` and `r`. */
export function isConstant(c: MinMaxCurve | undefined, value: number): boolean {
	if (!c) return true;
	if (c.minMaxState === 0) return c.scalar === value;
	if (c.minMaxState === 3) return c.scalar === value && c.minScalar === value;
	return false;
}

function colorAt(g: Gradient, i: number): Rgba {
	return g[`key${i}`] as Rgba;
}

function channelKeys(
	g: Gradient,
	count: number,
	prefix: "ctime" | "atime",
	t: number,
): [number, number, number] {
	const n = Math.max(1, Math.min(8, count));
	const at = (i: number) => (g[`${prefix}${i}`] as number) / 65535;
	if (t <= at(0)) return [0, 0, 0];
	for (let i = 1; i < n; i++) {
		if (t <= at(i)) {
			const span = at(i) - at(i - 1);
			// Fixed mode holds the key that ends the span.
			if (g.m_Mode === 1) return [i, i, 0];
			return [i - 1, i, span > 0 ? (t - at(i - 1)) / span : 1];
		}
	}
	return [n - 1, n - 1, 0];
}

/** A gradient at `t` in 0..1: colour from its colour keys, alpha from its alpha keys. */
export function evalGradient(g: Gradient | undefined, t: number): Vec4 {
	if (!g) return [1, 1, 1, 1];
	const [c0, c1, cw] = channelKeys(g, g.m_NumColorKeys, "ctime", t);
	const [a0, a1, aw] = channelKeys(g, g.m_NumAlphaKeys, "atime", t);
	const ca = colorAt(g, c0);
	const cb = colorAt(g, c1);
	return [
		lerp(ca.r, cb.r, cw),
		lerp(ca.g, cb.g, cw),
		lerp(ca.b, cb.b, cw),
		lerp(colorAt(g, a0).a, colorAt(g, a1).a, aw),
	];
}

const rgba = (c: Rgba): Vec4 => [c.r, c.g, c.b, c.a];

/** A min-max gradient at `t`, `r` picking between its bounds (or along it, for a random colour). */
export function evalMinMaxGradient(
	g: MinMaxGradient | undefined,
	t: number,
	r: number,
): Vec4 {
	if (!g) return [1, 1, 1, 1];
	switch (g.minMaxState) {
		case 1:
			return evalGradient(g.maxGradient, t);
		case 2: {
			const a = rgba(g.minColor);
			const b = rgba(g.maxColor);
			return [0, 1, 2, 3].map((i) => lerp(a[i], b[i], r)) as Vec4;
		}
		case 3: {
			const a = evalGradient(g.minGradient, t);
			const b = evalGradient(g.maxGradient, t);
			return [0, 1, 2, 3].map((i) => lerp(a[i], b[i], r)) as Vec4;
		}
		case 4:
			return evalGradient(g.maxGradient, r);
		default:
			return rgba(g.maxColor);
	}
}
