import { describe, expect, test } from "bun:test";
import {
	align,
	BANDS,
	compare,
	depthInside,
	type Image,
	lab,
	matte,
	partIndices,
	shrinkMask,
	warp,
} from "./diff";

const W = 320;
const H = 240;

type Rgb = [number, number, number];

/**
 * A stand-in character: a body ellipse with a head on top, so it is neither
 * symmetric top to bottom nor a plain box. `paint` colours a subject pixel
 * from its position inside the figure (0–1 on both axes).
 */
function figure(
	backdrop: Rgb,
	paint: (u: number, v: number) => Rgb,
	{ scale = 1, dx = 0, dy = 0 } = {},
): Image {
	const data = new Uint8Array(W * H * 4);
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			const fx = (x - dx) / scale;
			const fy = (y - dy) / scale;
			const body = ((fx - 160) / 50) ** 2 + ((fy - 140) / 70) ** 2 <= 1;
			const head = (fx - 150) ** 2 + (fy - 60) ** 2 <= 28 ** 2;
			const c =
				body || head ? paint((fx - 110) / 100, (fy - 32) / 178) : backdrop;
			const o = (y * W + x) * 4;
			data[o] = c[0];
			data[o + 1] = c[1];
			data[o + 2] = c[2];
			data[o + 3] = 255;
		}
	}
	return { width: W, height: H, data };
}

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const skin = (u: number, v: number): Rgb => [
	200,
	Math.round(120 + 60 * u),
	Math.round(90 + 80 * v),
];
const pair = (
	paint: (u: number, v: number) => Rgb,
	place = {},
): [Image, Image] => [figure(WHITE, paint, place), figure(BLACK, paint, place)];

describe("matte", () => {
	test("is solid on the subject and empty on the backdrop", () => {
		const [white, black] = pair(skin);
		const alpha = matte(white, black);
		expect(alpha[140 * W + 160]).toBe(255);
		expect(alpha[5 * W + 5]).toBe(0);
	});

	test("keeps a subject pixel that happens to be white or black", () => {
		const [white, black] = pair(() => WHITE);
		expect(matte(white, black)[140 * W + 160]).toBe(255);
		const [w2, b2] = pair(() => BLACK);
		expect(matte(w2, b2)[140 * W + 160]).toBe(255);
	});

	test("rejects shots of different sizes", () => {
		const [white] = pair(skin);
		const small = { width: 2, height: 2, data: new Uint8Array(16) };
		expect(() => matte(white, small)).toThrow();
	});
});

describe("align", () => {
	test("finds no change for identical silhouettes", () => {
		const [white, black] = pair(skin);
		const alpha = matte(white, black);
		const a = align(alpha, alpha, W, H);
		expect(a.scale).toBeCloseTo(1, 2);
		expect(Math.abs(a.tx)).toBeLessThanOrEqual(2);
		expect(Math.abs(a.ty)).toBeLessThanOrEqual(2);
		expect(a.iou).toBeGreaterThan(0.98);
	});

	test("recovers a known scale and shift", () => {
		const ref = matte(...pair(skin));
		// Ours is drawn 0.8× as large and moved; laying it back over the
		// reference takes 1/0.8 and the matching shift.
		const place = { scale: 0.8, dx: 40, dy: 18 };
		const ours = matte(...pair(skin, place));
		const a = align(ref, ours, W, H);
		expect(Math.abs(a.scale - 1.25)).toBeLessThan(0.01);
		expect(Math.abs(a.tx + place.dx * 1.25)).toBeLessThanOrEqual(2);
		expect(Math.abs(a.ty + place.dy * 1.25)).toBeLessThanOrEqual(2);
		expect(a.iou).toBeGreaterThan(0.96);
	});

	test("reports no overlap when one side is empty", () => {
		const ref = matte(...pair(skin));
		expect(align(ref, new Uint8Array(W * H), W, H).iou).toBe(0);
	});
});

describe("warp", () => {
	test("is the identity for scale 1 and no shift", () => {
		const [white] = pair(skin);
		const out = warp(white, { scale: 1, tx: 0, ty: 0, iou: 1 });
		const o = (140 * W + 160) * 4;
		expect([...out.data.subarray(o, o + 3)]).toEqual([
			...white.data.subarray(o, o + 3),
		]);
	});
});

describe("lab", () => {
	test("matches the reference values for white, black and sRGB red", () => {
		const white = lab(255, 255, 255);
		expect(white[0]).toBeCloseTo(100, 1);
		expect(Math.hypot(white[1], white[2])).toBeLessThan(0.05);
		expect(lab(0, 0, 0)[0]).toBeCloseTo(0, 3);
		const red = lab(255, 0, 0);
		expect(red[0]).toBeCloseTo(53.24, 1);
		expect(red[1]).toBeCloseTo(80.09, 1);
		expect(red[2]).toBeCloseTo(67.2, 1);
	});
});

describe("depthInside", () => {
	test("counts pixels in from the edge and caps at the reach", () => {
		const alpha = new Uint8Array(9 * 9);
		for (let y = 1; y < 8; y++) {
			for (let x = 1; x < 8; x++) alpha[y * 9 + x] = 255;
		}
		const d = depthInside(alpha, 9, 9, 3);
		expect(d[0]).toBe(0);
		expect(d[1 * 9 + 1]).toBe(1);
		expect(d[2 * 9 + 2]).toBe(2);
		expect(d[4 * 9 + 4]).toBe(3);
	});
});

describe("compare", () => {
	const region = (
		report: ReturnType<typeof compare>["report"],
		name: string,
	) => {
		const r = report.regions.find((x) => x.name === name);
		if (!r) throw new Error(`no region ${name}`);
		return r;
	};

	test("scores an identical render as zero difference", () => {
		const [white, black] = pair(skin);
		const { report } = compare(white, black, white, black);
		const all = region(report, "all");
		expect(all.pixels).toBeGreaterThan(5000);
		expect(all.meanDeltaE).toBe(0);
		expect(all.visiblyDifferent).toBe(0);
		expect(report.regions).toHaveLength(3 + BANDS);
	});

	test("sees through a different camera distance", () => {
		const [white, black] = pair(skin);
		const [ow, ob] = pair(skin, { scale: 0.8, dx: 40, dy: 18 });
		const { report } = compare(white, black, ow, ob);
		// Same colours, resampled: only sub-pixel blur and the gradient shift
		// along the edge remain.
		expect(region(report, "interior").meanDeltaE).toBeLessThan(2.5);
	});

	test("reports a darker render as a negative lightness bias", () => {
		const [white, black] = pair(skin);
		const dark = (u: number, v: number): Rgb =>
			skin(u, v).map((c) => Math.round(c * 0.7)) as Rgb;
		const [ow, ob] = pair(dark);
		const all = region(compare(white, black, ow, ob).report, "all");
		expect(all.lightnessBias).toBeLessThan(-8);
		expect(all.meanDeltaE).toBeGreaterThan(8);
	});

	test("localises a difference to the band it is in", () => {
		const [white, black] = pair(skin);
		// Only the head (the top of the figure) changes colour.
		const blueHead = (u: number, v: number): Rgb =>
			v < 0.3 ? [40, 60, 220] : skin(u, v);
		const [ow, ob] = pair(blueHead);
		const { report } = compare(white, black, ow, ob);
		expect(region(report, `band 1/${BANDS}`).meanDeltaE).toBeGreaterThan(40);
		expect(region(report, `band ${BANDS}/${BANDS}`).meanDeltaE).toBe(0);
	});

	test("puts a missing outline in the rim, not the interior", () => {
		const [white, black] = pair(skin);
		const ref = matte(white, black);
		const depth = depthInside(ref, W, H, 3);
		// The reference gets a dark 2 px outline; ours has none.
		const outlined = (image: Image): Image => {
			const data = image.data.slice();
			for (let i = 0; i < depth.length; i++) {
				if (depth[i] === 1 || depth[i] === 2) data.fill(20, i * 4, i * 4 + 3);
			}
			return { ...image, data };
		};
		const { report } = compare(outlined(white), outlined(black), white, black);
		expect(region(report, "rim").meanDeltaE).toBeGreaterThan(20);
		expect(region(report, "rim").lightnessBias).toBeGreaterThan(15);
		expect(region(report, "interior").meanDeltaE).toBe(0);
		// At twice the pixel density the rim band is twice as deep, so an
		// outline that is 5 and 6 px in still counts as rim.
		const deep = depthInside(ref, W, H, 7);
		const thick = (image: Image): Image => {
			const data = image.data.slice();
			for (let i = 0; i < deep.length; i++) {
				if (deep[i] === 5 || deep[i] === 6) data.fill(20, i * 4, i * 4 + 3);
			}
			return { ...image, data };
		};
		const at1 = compare(thick(white), thick(black), white, black).report;
		const at2 = compare(
			thick(white),
			thick(black),
			white,
			black,
			undefined,
			2,
		).report;
		expect(region(at1, "interior").meanDeltaE).toBeGreaterThan(0);
		expect(region(at2, "interior").meanDeltaE).toBe(0);
		expect(region(at2, "rim").meanDeltaE).toBeGreaterThan(0);
	});

	test("scores each part of ours separately and skips unseen ones", () => {
		const [white, black] = pair(skin);
		const blueHead = (u: number, v: number): Rgb =>
			v < 0.3 ? [40, 60, 220] : skin(u, v);
		const [ow, ob] = pair(blueHead);
		const parts = {
			image: figure(WHITE, (_u, v) =>
				v < 0.3 ? [224, 32, 32] : [32, 224, 32],
			),
			legend: { "#e02020": "head", "#20e020": "body", "#2020e0": "tail" },
		};
		const { report } = compare(white, black, ow, ob, parts);
		expect(region(report, "head").meanDeltaE).toBeGreaterThan(40);
		expect(region(report, "body").meanDeltaE).toBe(0);
		expect(report.regions.some((r) => r.name === "tail")).toBe(false);
		// Only the one-pixel border between the two parts is left unassigned.
		const assigned =
			region(report, "head").pixels + region(report, "body").pixels;
		const all = region(report, "all").pixels;
		expect(assigned).toBeLessThan(all);
		expect(assigned).toBeGreaterThan(all * 0.97);
		expect(region(report, "head").kind).toBe("part");
		expect(region(report, "all").kind).toBe("figure");
	});

	test("follows the alignment when ours is framed differently", () => {
		const [white, black] = pair(skin);
		const place = { scale: 0.8, dx: 40, dy: 18 };
		const blueHead = (u: number, v: number): Rgb =>
			v < 0.3 ? [40, 60, 220] : skin(u, v);
		const [ow, ob] = pair(blueHead, place);
		const parts = {
			image: figure(
				WHITE,
				(_u, v) => (v < 0.3 ? [224, 32, 32] : [32, 224, 32]),
				place,
			),
			legend: { "#e02020": "head", "#20e020": "body" },
		};
		const { report } = compare(white, black, ow, ob, parts);
		// The parts picture is in our framing; laid into the reference's, the
		// head part still covers the blue head and nothing of the body.
		expect(region(report, "head").meanDeltaE).toBeGreaterThan(35);
		expect(region(report, "body").meanDeltaE).toBeLessThan(4);
	});

	test("scores a figure cut off by the frame like any other", () => {
		// Shifted down so the frame's bottom edge crops the body.
		const place = { dy: 60 };
		const [white, black] = pair(skin, place);
		const { report } = compare(white, black, white, black);
		expect(region(report, "all").meanDeltaE).toBe(0);
		expect(region(report, "rim").meanDeltaE).toBe(0);
	});

	test("refuses shots whose backdrop never changed", () => {
		const [white, black] = pair(skin);
		expect(() => compare(white, white, white, black)).toThrow(/backdrop/);
		expect(() => compare(white, black, black, black)).toThrow(/backdrop/);
	});

	test("refuses a parts picture of another size", () => {
		const [white, black] = pair(skin);
		const parts = {
			image: { width: 2, height: 2, data: new Uint8Array(16) },
			legend: {},
		};
		expect(() => compare(white, black, white, black, parts)).toThrow(/size/);
	});
});

describe("partIndices", () => {
	test("leaves out colours that match no part", () => {
		const image = {
			width: 3,
			height: 1,
			data: new Uint8Array([
				224, 32, 32, 255, 128, 128, 128, 255, 228, 30, 35, 255,
			]),
		};
		const got = partIndices({ image, legend: { "#e02020": "head" } });
		expect([...got]).toEqual([0, -1, 0]);
	});

	test("leaves out the border between two parts", () => {
		const px = (c: Rgb) => [...c, 255];
		const image = {
			width: 4,
			height: 1,
			data: new Uint8Array([
				...px([224, 32, 32]),
				...px([224, 32, 32]),
				...px([32, 224, 32]),
				...px([32, 224, 32]),
			]),
		};
		const got = partIndices({
			image,
			legend: { "#e02020": "head", "#20e020": "body" },
		});
		expect([...got]).toEqual([0, -1, -1, 1]);
	});
});

describe("shrinkMask", () => {
	test("handles a picture smaller than the factor", () => {
		const tiny = new Uint8Array(3 * 3).fill(255);
		expect(shrinkMask(tiny, 3, 3, 8).mask).toEqual(new Uint8Array([1]));
	});
});
