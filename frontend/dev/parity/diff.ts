/**
 * Image comparison for the Studio parity harness, free of I/O so it can be unit
 * tested. Each side is photographed twice, on a white and on a black backdrop;
 * whatever stays the same between the two is the character, which gives a
 * silhouette without knowing anything about either renderer. The two
 * silhouettes are then aligned (scale and shift) and the pixels compared.
 */

/** 8-bit RGBA, row-major, top row first. */
export interface Image {
	width: number;
	height: number;
	data: Uint8Array;
}

/** `ours → reference`: `x' = x * scale + tx`, `y' = y * scale + ty`. */
export interface Alignment {
	scale: number;
	tx: number;
	ty: number;
	/** Silhouette overlap after alignment, intersection over union. */
	iou: number;
}

export interface RegionReport {
	name: string;
	/** The whole figure and its rim and interior, a horizontal band, or a part of ours. */
	kind: "figure" | "band" | "part";
	/** Pixels both silhouettes cover in this region. */
	pixels: number;
	/** Mean CIE76 colour difference; ~2.3 is a just-noticeable difference. */
	meanDeltaE: number;
	/** Share of pixels whose difference is plainly visible (ΔE > 10). */
	visiblyDifferent: number;
	/** Ours minus the reference: lightness (L*, 0–100) and chroma. */
	lightnessBias: number;
	chromaBias: number;
	meanAbsRgb: number;
}

export interface Report {
	alignment: Alignment;
	regions: RegionReport[];
}

const ALPHA_SOLID = 128;

/**
 * Coverage of the subject from two shots that differ only in backdrop:
 * 255 where the pixel is identical on white and on black, 0 where it follows
 * the backdrop fully.
 */
export function matte(onWhite: Image, onBlack: Image): Uint8Array {
	if (onWhite.width !== onBlack.width || onWhite.height !== onBlack.height) {
		throw new Error("matte: the two shots differ in size");
	}
	const n = onWhite.width * onWhite.height;
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		const o = i * 4;
		const d = Math.max(
			Math.abs(onWhite.data[o] - onBlack.data[o]),
			Math.abs(onWhite.data[o + 1] - onBlack.data[o + 1]),
			Math.abs(onWhite.data[o + 2] - onBlack.data[o + 2]),
		);
		out[i] = 255 - d;
	}
	return out;
}

/** Box-filtered coverage at `1/factor` size, thresholded to a 0/1 mask. */
export function shrinkMask(
	alpha: Uint8Array,
	width: number,
	height: number,
	factor: number,
): { mask: Uint8Array; width: number; height: number } {
	const w = Math.max(1, Math.floor(width / factor));
	const h = Math.max(1, Math.floor(height / factor));
	const mask = new Uint8Array(w * h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			let sum = 0;
			for (let dy = 0; dy < factor; dy++) {
				const sy = Math.min(y * factor + dy, height - 1);
				for (let dx = 0; dx < factor; dx++) {
					sum += alpha[sy * width + Math.min(x * factor + dx, width - 1)];
				}
			}
			mask[y * w + x] = sum >= ALPHA_SOLID * factor * factor ? 1 : 0;
		}
	}
	return { mask, width: w, height: h };
}

function overlap(
	ref: Uint8Array,
	src: Uint8Array,
	width: number,
	height: number,
	scale: number,
	tx: number,
	ty: number,
): number {
	let both = 0;
	let either = 0;
	const inv = 1 / scale;
	for (let y = 0; y < height; y++) {
		const sy = Math.round((y - ty) * inv);
		const rowIn = sy >= 0 && sy < height;
		for (let x = 0; x < width; x++) {
			const r = ref[y * width + x];
			let s = 0;
			if (rowIn) {
				const sx = Math.round((x - tx) * inv);
				if (sx >= 0 && sx < width) s = src[sy * width + sx];
			}
			both += r & s;
			either += r | s;
		}
	}
	return either === 0 ? 0 : both / either;
}

function centroid(
	mask: Uint8Array,
	width: number,
	height: number,
): { x: number; y: number; area: number } {
	let sx = 0;
	let sy = 0;
	let area = 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (mask[y * width + x]) {
				sx += x;
				sy += y;
				area++;
			}
		}
	}
	return area ? { x: sx / area, y: sy / area, area } : { x: 0, y: 0, area: 0 };
}

interface Search {
	scale: number;
	tx: number;
	ty: number;
	iou: number;
}

function searchAround(
	ref: Uint8Array,
	src: Uint8Array,
	width: number,
	height: number,
	start: Search,
	scales: number[],
	reach: number,
	step: number,
): Search {
	// The start is scored first and only a strictly better overlap replaces it,
	// so ties (rounding hides small changes) never drift away from it.
	let best: Search = {
		...start,
		iou: overlap(ref, src, width, height, start.scale, start.tx, start.ty),
	};
	for (const scale of scales) {
		for (let dy = -reach; dy <= reach; dy += step) {
			for (let dx = -reach; dx <= reach; dx += step) {
				const tx = start.tx + dx;
				const ty = start.ty + dy;
				const iou = overlap(ref, src, width, height, scale, tx, ty);
				if (iou > best.iou) best = { scale, tx, ty, iou };
			}
		}
	}
	return best;
}

const range = (from: number, to: number, step: number): number[] => {
	const out: number[] = [];
	for (let v = from; v <= to + step / 2; v += step) out.push(v);
	return out;
};

/**
 * The scale and shift that lay our silhouette over the reference's, found by
 * maximising their overlap: a coarse search at 1/8 size seeded from the
 * silhouettes' areas and centroids, refined at 1/2 size and then at full size.
 */
export function align(
	refAlpha: Uint8Array,
	oursAlpha: Uint8Array,
	width: number,
	height: number,
): Alignment {
	const coarse = 8;
	const r8 = shrinkMask(refAlpha, width, height, coarse);
	const o8 = shrinkMask(oursAlpha, width, height, coarse);
	const rc = centroid(r8.mask, r8.width, r8.height);
	const oc = centroid(o8.mask, o8.width, o8.height);
	if (!rc.area || !oc.area) return { scale: 1, tx: 0, ty: 0, iou: 0 };
	const guess = Math.sqrt(rc.area / oc.area);
	let best: Search = { scale: 1, tx: 0, ty: 0, iou: -1 };
	for (const scale of range(guess * 0.6, guess * 1.6, guess * 0.02)) {
		const seed = {
			scale,
			tx: Math.round(rc.x - oc.x * scale),
			ty: Math.round(rc.y - oc.y * scale),
			iou: -1,
		};
		const found = searchAround(
			r8.mask,
			o8.mask,
			r8.width,
			r8.height,
			seed,
			[scale],
			12,
			2,
		);
		if (found.iou > best.iou) best = found;
	}
	const fine = 2;
	const r2 = shrinkMask(refAlpha, width, height, fine);
	const o2 = shrinkMask(oursAlpha, width, height, fine);
	const k = coarse / fine;
	let at: Search = { ...best, tx: best.tx * k, ty: best.ty * k };
	at = searchAround(
		r2.mask,
		o2.mask,
		r2.width,
		r2.height,
		at,
		range(best.scale * 0.97, best.scale * 1.03, best.scale * 0.005),
		6,
		2,
	);
	at = searchAround(
		r2.mask,
		o2.mask,
		r2.width,
		r2.height,
		at,
		range(at.scale * 0.996, at.scale * 1.004, at.scale * 0.001),
		2,
		1,
	);
	const full = (alpha: Uint8Array) => shrinkMask(alpha, width, height, 1).mask;
	at = searchAround(
		full(refAlpha),
		full(oursAlpha),
		width,
		height,
		{ ...at, tx: at.tx * fine, ty: at.ty * fine },
		range(at.scale * 0.998, at.scale * 1.002, at.scale * 0.001),
		2,
		1,
	);
	return at;
}

/**
 * Whether a source coordinate lands on a pixel of the picture. Every warp
 * below uses this one rule, so a pixel is inside for all of them or for none.
 */
function inside(f: number, size: number): boolean {
	const r = Math.round(f);
	return r >= 0 && r < size;
}

/** `image` laid into the reference frame with bilinear sampling; outside is transparent. */
export function warp(image: Image, a: Alignment): Image {
	const { width, height } = image;
	const data = new Uint8Array(width * height * 4);
	const inv = 1 / a.scale;
	for (let y = 0; y < height; y++) {
		const fy = (y - a.ty) * inv;
		if (!inside(fy, height)) continue;
		const cy = Math.min(Math.max(fy, 0), height - 1);
		const y0 = Math.min(Math.floor(cy), height - 1);
		const y1 = Math.min(y0 + 1, height - 1);
		const wy = cy - y0;
		for (let x = 0; x < width; x++) {
			const fx = (x - a.tx) * inv;
			if (!inside(fx, width)) continue;
			const cx = Math.min(Math.max(fx, 0), width - 1);
			const x0 = Math.min(Math.floor(cx), width - 1);
			const x1 = Math.min(x0 + 1, width - 1);
			const wx = cx - x0;
			const i00 = (y0 * width + x0) * 4;
			const i10 = (y0 * width + x1) * 4;
			const i01 = (y1 * width + x0) * 4;
			const i11 = (y1 * width + x1) * 4;
			const o = (y * width + x) * 4;
			for (let c = 0; c < 4; c++) {
				const top = image.data[i00 + c] * (1 - wx) + image.data[i10 + c] * wx;
				const bottom =
					image.data[i01 + c] * (1 - wx) + image.data[i11 + c] * wx;
				data[o + c] = Math.round(top * (1 - wy) + bottom * wy);
			}
		}
	}
	return { width, height, data };
}

/** Coverage laid into the reference frame, nearest neighbour. */
export function warpAlpha(
	alpha: Uint8Array,
	width: number,
	height: number,
	a: Alignment,
): Uint8Array {
	const out = new Uint8Array(width * height);
	const inv = 1 / a.scale;
	for (let y = 0; y < height; y++) {
		const fy = (y - a.ty) * inv;
		if (!inside(fy, height)) continue;
		const sy = Math.round(fy);
		for (let x = 0; x < width; x++) {
			const sx = Math.round((x - a.tx) * inv);
			if (sx >= 0 && sx < width) out[y * width + x] = alpha[sy * width + sx];
		}
	}
	return out;
}

/** A picture of our side where each part is one flat colour, and the colours' names. */
export interface Parts {
	image: Image;
	/** `#rrggbb` → part name. */
	legend: Record<string, string>;
}

/**
 * Which legend entry each pixel shows, or -1. Pixels on the border between
 * two parts are left out: antialiasing blends them, and a blend can land on
 * a third part's colour.
 */
export function partIndices(parts: Parts, tolerance = 10): Int16Array {
	const colors = Object.keys(parts.legend).map((hex) => [
		Number.parseInt(hex.slice(1, 3), 16),
		Number.parseInt(hex.slice(3, 5), 16),
		Number.parseInt(hex.slice(5, 7), 16),
	]);
	const { data, width, height } = parts.image;
	const out = new Int16Array(width * height).fill(-1);
	for (let i = 0; i < out.length; i++) {
		const o = i * 4;
		for (let k = 0; k < colors.length; k++) {
			const c = colors[k];
			if (
				Math.abs(data[o] - c[0]) <= tolerance &&
				Math.abs(data[o + 1] - c[1]) <= tolerance &&
				Math.abs(data[o + 2] - c[2]) <= tolerance
			) {
				out[i] = k;
				break;
			}
		}
	}
	const border = new Uint8Array(out.length);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = y * width + x;
			const k = out[i];
			if (k < 0) continue;
			const differs = (j: number) => out[j] >= 0 && out[j] !== k;
			if (
				(x > 0 && differs(i - 1)) ||
				(x < width - 1 && differs(i + 1)) ||
				(y > 0 && differs(i - width)) ||
				(y < height - 1 && differs(i + width))
			) {
				border[i] = 1;
			}
		}
	}
	for (let i = 0; i < out.length; i++) if (border[i]) out[i] = -1;
	return out;
}

/** Part indices laid into the reference frame, nearest neighbour. */
export function warpIndices(
	indices: Int16Array,
	width: number,
	height: number,
	a: Alignment,
): Int16Array {
	const out = new Int16Array(width * height).fill(-1);
	const inv = 1 / a.scale;
	for (let y = 0; y < height; y++) {
		const fy = (y - a.ty) * inv;
		if (!inside(fy, height)) continue;
		const sy = Math.round(fy);
		for (let x = 0; x < width; x++) {
			const sx = Math.round((x - a.tx) * inv);
			if (sx >= 0 && sx < width) out[y * width + x] = indices[sy * width + sx];
		}
	}
	return out;
}

const srgbToLinear = (v: number): number => {
	const c = v / 255;
	return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

const labF = (t: number): number =>
	t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116;

/** sRGB (0–255) to CIE L*a*b* under D65. */
export function lab(r: number, g: number, b: number): [number, number, number] {
	const lr = srgbToLinear(r);
	const lg = srgbToLinear(g);
	const lb = srgbToLinear(b);
	const x = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
	const y = 0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb;
	const z = (0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / 1.08883;
	const fx = labF(x);
	const fy = labF(y);
	const fz = labF(z);
	return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** Per-pixel CIE76 difference where both silhouettes are solid, else -1. */
export function deltaMap(
	ref: Image,
	ours: Image,
	refAlpha: Uint8Array,
	oursAlpha: Uint8Array,
): Float32Array {
	const n = ref.width * ref.height;
	const out = new Float32Array(n).fill(-1);
	for (let i = 0; i < n; i++) {
		if (refAlpha[i] < ALPHA_SOLID || oursAlpha[i] < ALPHA_SOLID) continue;
		const o = i * 4;
		const a = lab(ref.data[o], ref.data[o + 1], ref.data[o + 2]);
		const b = lab(ours.data[o], ours.data[o + 1], ours.data[o + 2]);
		out[i] = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
	}
	return out;
}

/**
 * Distance in pixels (capped at `reach`) from each solid pixel to the nearest
 * non-solid one, by repeated erosion. 0 outside the silhouette.
 */
export function depthInside(
	alpha: Uint8Array,
	width: number,
	height: number,
	reach: number,
): Uint8Array {
	const depth = new Uint8Array(width * height);
	let current = new Uint8Array(width * height);
	for (let i = 0; i < current.length; i++) {
		current[i] = alpha[i] >= ALPHA_SOLID ? 1 : 0;
	}
	for (let d = 1; d <= reach; d++) {
		const next = new Uint8Array(width * height);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const i = y * width + x;
				if (!current[i]) continue;
				depth[i] = d;
				const inner =
					x > 0 &&
					y > 0 &&
					x < width - 1 &&
					y < height - 1 &&
					current[i - 1] &&
					current[i + 1] &&
					current[i - width] &&
					current[i + width];
				if (inner) next[i] = 1;
			}
		}
		current = next;
	}
	return depth;
}

/** A subject filling more of the frame than this means the backdrop never changed. */
export const MAX_COVERAGE = 0.9;

/** Share of the frame the silhouette covers. */
export function coverage(alpha: Uint8Array): number {
	let solid = 0;
	for (let i = 0; i < alpha.length; i++) if (alpha[i] >= ALPHA_SOLID) solid++;
	return alpha.length ? solid / alpha.length : 0;
}

/** How many horizontal bands the silhouette is cut into, top to bottom. */
export const BANDS = 5;
/** Pixels in from the silhouette counted as its rim (where the outline is drawn). */
export const RIM = 3;

export interface Comparison {
	report: Report;
	/** Our shot on white, laid into the reference frame. */
	aligned: Image;
	delta: Float32Array;
}

/**
 * Compares two subjects, each shot on white and on black. Regions are the
 * whole silhouette, its rim, its interior, `BANDS` horizontal bands of the
 * reference silhouette's bounding box and, given `parts`, each part of ours.
 */
export function compare(
	refWhite: Image,
	refBlack: Image,
	oursWhite: Image,
	oursBlack: Image,
	parts?: Parts,
	/** Device pixels per CSS pixel of the shots; the rim band is measured in CSS pixels. */
	scale = 1,
): Comparison {
	const rimDepth = RIM * scale;
	const { width, height } = refWhite;
	if (oursWhite.width !== width || oursWhite.height !== height) {
		throw new Error("compare: the two sides differ in size");
	}
	if (parts && (parts.image.width !== width || parts.image.height !== height)) {
		throw new Error("compare: the parts picture differs in size");
	}
	const refAlpha = matte(refWhite, refBlack);
	const rawAlpha = matte(oursWhite, oursBlack);
	for (const [side, alpha] of [
		["reference", refAlpha],
		["our", rawAlpha],
	] as const) {
		if (coverage(alpha) > MAX_COVERAGE) {
			throw new Error(
				`compare: the ${side} side looks the same on white and on black, so its backdrop did not change and there is no silhouette`,
			);
		}
	}
	const alignment = align(refAlpha, rawAlpha, width, height);
	const aligned = warp(oursWhite, alignment);
	const oursAlpha = warpAlpha(rawAlpha, width, height, alignment);
	const delta = deltaMap(refWhite, aligned, refAlpha, oursAlpha);
	const depth = depthInside(refAlpha, width, height, rimDepth + 1);

	let top = height;
	let bottom = -1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (refAlpha[y * width + x] >= ALPHA_SOLID) {
				if (y < top) top = y;
				if (y > bottom) bottom = y;
			}
		}
	}
	const span = Math.max(bottom - top + 1, 1);

	const partAt = parts
		? warpIndices(partIndices(parts), width, height, alignment)
		: null;
	const fixed = 3 + BANDS;
	const names = [
		"all",
		"rim",
		"interior",
		...Array.from({ length: BANDS }, (_, i) => `band ${i + 1}/${BANDS}`),
		...(parts ? Object.values(parts.legend) : []),
	];
	const acc = names.map(() => ({
		n: 0,
		de: 0,
		visible: 0,
		dl: 0,
		dc: 0,
		rgb: 0,
	}));
	for (let y = 0; y < height; y++) {
		const band = Math.min(BANDS - 1, Math.floor(((y - top) / span) * BANDS));
		for (let x = 0; x < width; x++) {
			const i = y * width + x;
			const de = delta[i];
			if (de < 0) continue;
			const o = i * 4;
			const a = lab(
				refWhite.data[o],
				refWhite.data[o + 1],
				refWhite.data[o + 2],
			);
			const b = lab(aligned.data[o], aligned.data[o + 1], aligned.data[o + 2]);
			const dl = b[0] - a[0];
			const dc = Math.hypot(b[1], b[2]) - Math.hypot(a[1], a[2]);
			const rgb =
				(Math.abs(refWhite.data[o] - aligned.data[o]) +
					Math.abs(refWhite.data[o + 1] - aligned.data[o + 1]) +
					Math.abs(refWhite.data[o + 2] - aligned.data[o + 2])) /
				3;
			const rim = depth[i] > 0 && depth[i] <= rimDepth;
			const part = partAt ? partAt[i] : -1;
			const hit = [0, rim ? 1 : 2, 3 + band];
			if (part >= 0) hit.push(fixed + part);
			for (const k of hit) {
				const r = acc[k];
				r.n++;
				r.de += de;
				if (de > 10) r.visible++;
				r.dl += dl;
				r.dc += dc;
				r.rgb += rgb;
			}
		}
	}
	const round = (v: number) => Math.round(v * 1000) / 1000;
	const regions = names.flatMap((name, k) => {
		const r = acc[k];
		// A part nobody can see in this pose says nothing.
		if (k >= fixed && r.n === 0) return [];
		const n = Math.max(r.n, 1);
		return {
			name,
			kind: (k < 3
				? "figure"
				: k < fixed
					? "band"
					: "part") as RegionReport["kind"],
			pixels: r.n,
			meanDeltaE: round(r.de / n),
			visiblyDifferent: round(r.visible / n),
			lightnessBias: round(r.dl / n),
			chromaBias: round(r.dc / n),
			meanAbsRgb: round(r.rgb / n),
		};
	});
	return {
		report: {
			alignment: {
				scale: round(alignment.scale),
				tx: alignment.tx,
				ty: alignment.ty,
				iou: round(alignment.iou),
			},
			regions,
		},
		aligned,
		delta,
	};
}

/** The reference in grey with the difference painted over it, yellow (ΔE 5) to red (ΔE 40+). */
export function heatmap(ref: Image, delta: Float32Array): Image {
	const data = new Uint8Array(ref.data.length);
	for (let i = 0; i < delta.length; i++) {
		const o = i * 4;
		const grey = Math.round(
			0.299 * ref.data[o] + 0.587 * ref.data[o + 1] + 0.114 * ref.data[o + 2],
		);
		const base = 96 + (grey >> 1);
		const de = delta[i];
		const t = de < 0 ? 0 : Math.min(Math.max((de - 5) / 35, 0), 1);
		const strength = de < 5 ? 0 : 0.35 + 0.65 * t;
		data[o] = Math.round(base * (1 - strength) + 255 * strength);
		data[o + 1] = Math.round(base * (1 - strength) + 220 * (1 - t) * strength);
		data[o + 2] = Math.round(base * (1 - strength));
		data[o + 3] = 255;
	}
	return { width: ref.width, height: ref.height, data };
}

/** Images of one size next to each other, left to right. */
export function sideBySide(images: Image[]): Image {
	const { width, height } = images[0];
	const out = new Uint8Array(width * images.length * height * 4);
	images.forEach((image, k) => {
		for (let y = 0; y < height; y++) {
			const from = y * width * 4;
			out.set(
				image.data.subarray(from, from + width * 4),
				(y * width * images.length + k * width) * 4,
			);
		}
	});
	return { width: width * images.length, height, data: out };
}
