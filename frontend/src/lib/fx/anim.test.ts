import { describe, expect, test } from "bun:test";
import {
	type EffectClip,
	type EffectTrack,
	eachClipAt,
	ownMaterial,
	parseAnims,
	restoreMaterial,
	sampleTrack,
	setProperty,
} from "@/lib/fx/anim";
import type { EffectMaterial } from "@/lib/fx/effect";

const track = (over: Partial<EffectTrack>): EffectTrack => ({
	node: 0,
	prop: "float",
	name: "",
	channel: 0,
	values: [0],
	...over,
});
const clip = (samples: number, tracks: EffectTrack[] = []): EffectClip => ({
	rate: 2,
	samples,
	tracks,
});
const material = (): EffectMaterial => ({
	name: "m",
	shader: "s",
	keywords: [],
	queue: 3000,
	floats: { _TintColorAlpha: 1 },
	colors: { _BlendTint: [1, 2, 3, 4] },
	textures: { _BlendTex: { texture: 0, name: "b" } },
});

describe("effect clips, reading", () => {
	test("a clip keeps the tracks that are whole and drops the rest", () => {
		const anims = parseAnims(
			[
				{
					node: 1,
					start: {
						rate: 30,
						samples: 2,
						tracks: [
							{ node: 1, prop: "t", values: [0, 0, 0, 1, 1, 1] },
							{ node: 0, prop: "float", name: "_A", values: [0.5] },
							{ node: 1, prop: "vector", name: "_C", channel: 3, values: [1] },
							{ node: 2, prop: "t", values: [0, 0, 0] },
							{ node: 1, prop: "t", values: [0, 0, 0, 1] },
							{ node: 1, prop: "spin", values: [0] },
							{ node: 1, prop: "s", values: [1, 1, Number.NaN] },
							{ node: 1, prop: "float", values: "no" },
							null,
						],
					},
				},
				{ node: 0, start: { rate: 0, samples: 2, tracks: [] } },
				{ node: 0, start: { rate: 1 / 0, samples: 2, tracks: [] } },
				{ node: 0, start: { rate: 30, samples: 1 / 0, tracks: [] } },
				{ node: 0, start: { rate: 30, samples: 0, tracks: [] } },
				"no",
			],
			2,
		);
		expect(anims).toHaveLength(1);
		expect(anims[0].node).toBe(1);
		expect(anims[0].loop).toBeNull();
		expect(anims[0].start?.tracks).toEqual([
			track({ node: 1, prop: "t", values: [0, 0, 0, 1, 1, 1] }),
			track({ node: 0, name: "_A", values: [0.5] }),
			track({ node: 1, prop: "vector", name: "_C", channel: 3, values: [1] }),
		]);
		expect(parseAnims(undefined, 2)).toEqual([]);
	});

	test("a track keeps its step mark, and a part of a vector that is not one of four is the first", () => {
		const read = (over: Record<string, unknown>) =>
			parseAnims(
				[
					{
						node: 0,
						start: {
							rate: 30,
							samples: 2,
							tracks: [
								{
									node: 0,
									prop: "vector",
									name: "_C",
									values: [0, 1],
									...over,
								},
							],
						},
					},
				],
				1,
			)[0].start?.tracks[0];
		expect(read({ channel: 2, step: true })).toEqual(
			track({
				node: 0,
				prop: "vector",
				name: "_C",
				channel: 2,
				values: [0, 1],
				step: true,
			}),
		);
		expect(read({ channel: 2 })?.step).toBeUndefined();
		expect(read({ channel: 4 })?.channel).toBe(0);
		expect(read({ channel: -1 })?.channel).toBe(0);
		expect(read({ channel: 3 })?.channel).toBe(3);
	});
});

describe("effect clips, what has a say at a time", () => {
	const start = clip(3);
	const loop = clip(5);
	const said = (anim: Parameters<typeof eachClipAt>[0], time: number) => {
		const out: [EffectClip, number][] = [];
		eachClipAt(anim, time, (c, t) => out.push([c, t]));
		return out;
	};

	test("the start clip alone until it is over, then held under the loop clip", () => {
		const anim = { node: 0, start, loop };
		expect(said(anim, 0.5)).toEqual([[start, 0.5]]);
		expect(said(anim, 1.5)).toEqual([
			[start, 1],
			[loop, 0.5],
		]);
		expect(said(anim, 1 + 2 + 2 + 0.25)).toEqual([
			[start, 1],
			[loop, 0.25],
		]);
	});

	test("one clip alone is held or goes round", () => {
		expect(said({ node: 0, start, loop: null }, 9)).toEqual([[start, 1]]);
		expect(said({ node: 0, start: null, loop }, 2.5)).toEqual([[loop, 0.5]]);
		expect(said({ node: 0, start: null, loop: null }, 1)).toEqual([]);
		expect(said({ node: 0, start, loop: null }, -4)).toEqual([[start, 0]]);
		// A loop of one sample has no length to go round.
		const one = clip(1);
		expect(said({ node: 0, start: null, loop: one }, 9)).toEqual([[one, 0]]);
	});
});

describe("effect clips, values", () => {
	test("a switch thrown on a sample shows at that sample's time, however the time was reckoned", () => {
		const out: number[] = [];
		const c: EffectClip = { rate: 30, samples: 301, tracks: [] };
		const values = Array.from({ length: 301 }, (_, k) => k);
		const on = track({ prop: "active", values });
		const stepped = track({ prop: "float", name: "_A", values, step: true });
		for (const started of [0, 0.7, 14.5]) {
			for (let frame = 0; frame <= 300; frame++) {
				// The effect's time as the rig has it: the clip's time less its start.
				const time = started + frame / 30 - started;
				sampleTrack(on, c, time, out);
				expect(out[0]).toBe(frame);
				sampleTrack(stepped, c, time, out);
				expect(out[0]).toBe(frame);
			}
		}
	});

	test("a stepped track holds each sample until the next", () => {
		const out: number[] = [];
		const c = clip(3);
		const moved = track({
			prop: "t",
			values: [0, 0, 0, 2, 4, 6, 2, 4, 8],
			step: true,
		});
		sampleTrack(moved, c, 0.45, out);
		expect(out).toEqual([0, 0, 0]);
		sampleTrack(moved, c, 0.5, out);
		expect(out).toEqual([2, 4, 6]);
		const turned = track({
			prop: "r",
			values: [0, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 0],
			step: true,
		});
		sampleTrack(turned, c, 0.25, out);
		expect(out).toEqual([0, 0, 0, 1]);
		const tiled = track({
			prop: "tiling",
			name: "_MainTex",
			channel: 2,
			values: [0, 0.25, 0.25],
			step: true,
		});
		sampleTrack(tiled, c, 0.49, out);
		expect(out[0]).toBe(0);
	});

	test("a value lies between the two samples around the time and holds at the ends", () => {
		const out: number[] = [];
		const c = clip(3);
		const t = track({ prop: "t", values: [0, 0, 0, 2, 4, 6, 2, 4, 8] });
		sampleTrack(t, c, 0.25, out);
		expect(out).toEqual([1, 2, 3]);
		sampleTrack(t, c, 0.75, out);
		expect(out).toEqual([2, 4, 7]);
		sampleTrack(t, c, 99, out);
		expect(out).toEqual([2, 4, 8]);
		sampleTrack(t, c, -1, out);
		expect(out).toEqual([0, 0, 0]);
	});

	test("a track of one sample is that sample at any time", () => {
		const out: number[] = [];
		sampleTrack(track({ prop: "s", values: [2, 3, 4] }), clip(9), 3, out);
		expect(out).toEqual([2, 3, 4]);
	});

	test("a switch takes the sample before, it does not fade", () => {
		const out: number[] = [];
		const t = track({ prop: "active", values: [1, 0, 1] });
		sampleTrack(t, clip(3), 0.49, out);
		expect(out[0]).toBe(1);
		sampleTrack(t, clip(3), 0.5, out);
		expect(out[0]).toBe(0);
	});

	test("a rotation turns the nearer way and stays a unit quaternion", () => {
		const out: number[] = [];
		const half = Math.SQRT1_2;
		// The second sample is the negative of a quarter turn about z: the same turn.
		const t = track({ prop: "r", values: [0, 0, 0, 1, 0, 0, -half, -half] });
		sampleTrack(t, clip(2), 0.25, out);
		expect(Math.hypot(...out)).toBeCloseTo(1, 9);
		expect(out[2]).toBeCloseTo(Math.sin(Math.PI / 8), 2);
		expect(out[3]).toBeCloseTo(Math.cos(Math.PI / 8), 2);
	});
});

describe("effect clips, material properties", () => {
	test("a track sets the float, the vector part or the tiling part it names", () => {
		const m = material();
		expect(setProperty(m, track({ name: "_TintColorAlpha" }), 0.25)).toBe(true);
		expect(m.floats._TintColorAlpha).toBe(0.25);
		expect(
			setProperty(
				m,
				track({ prop: "vector", name: "_BlendTint", channel: 3 }),
				9,
			),
		).toBe(true);
		expect(m.colors._BlendTint).toEqual([1, 2, 3, 9]);
		for (const [channel, value] of [5, 6, 7, 8].entries()) {
			expect(
				setProperty(
					m,
					track({ prop: "tiling", name: "_BlendTex", channel }),
					value,
				),
			).toBe(true);
		}
		expect(m.textures._BlendTex.scale).toEqual({ x: 5, y: 6 });
		expect(m.textures._BlendTex.offset).toEqual({ x: 7, y: 8 });
	});

	test("what the material does not have is not set", () => {
		const m = material();
		expect(setProperty(m, track({ prop: "vector", name: "_No" }), 1)).toBe(
			false,
		);
		expect(setProperty(m, track({ prop: "tiling", name: "_No" }), 1)).toBe(
			false,
		);
		expect(setProperty(m, track({ prop: "t" }), 1)).toBe(false);
		expect(m).toEqual(material());
	});

	test("a material is put back to the file's, whatever was written to it", () => {
		const rest = material();
		const own = ownMaterial(rest);
		setProperty(own, track({ name: "_TintColorAlpha" }), 0);
		setProperty(own, track({ name: "_New" }), 3);
		setProperty(
			own,
			track({ prop: "vector", name: "_BlendTint", channel: 2 }),
			0,
		);
		setProperty(
			own,
			track({ prop: "tiling", name: "_BlendTex", channel: 0 }),
			7,
		);
		setProperty(
			own,
			track({ prop: "tiling", name: "_BlendTex", channel: 3 }),
			7,
		);
		const colors = own.colors._BlendTint;
		restoreMaterial(own, rest);
		expect(own.floats).toEqual(rest.floats);
		expect(own.colors).toEqual(rest.colors);
		// Nothing new is made: the list the shader's settings are read from is the same one.
		expect(own.colors._BlendTint).toBe(colors);
		expect(own.textures._BlendTex.scale).toEqual({ x: 1, y: 1 });
		expect(own.textures._BlendTex.offset).toEqual({ x: 0, y: 0 });
	});

	test("a texture's own tiling and offset come back, not ones and noughts", () => {
		const rest = material();
		rest.textures._BlendTex.scale = { x: 2, y: 3 };
		rest.textures._BlendTex.offset = { x: 0.25, y: 0.5 };
		const own = ownMaterial(rest);
		for (let channel = 0; channel < 4; channel++) {
			setProperty(
				own,
				track({ prop: "tiling", name: "_BlendTex", channel }),
				9,
			);
		}
		restoreMaterial(own, rest);
		expect(own.textures._BlendTex.scale).toEqual({ x: 2, y: 3 });
		expect(own.textures._BlendTex.offset).toEqual({ x: 0.25, y: 0.5 });
	});

	test("a material of its own does not write through to the file's", () => {
		const shared = material();
		shared.textures._BlendTex.scale = { x: 1, y: 1 };
		const own = ownMaterial(shared);
		expect(own).toEqual(shared);
		setProperty(own, track({ name: "_TintColorAlpha" }), 0);
		setProperty(own, track({ prop: "vector", name: "_BlendTint" }), 0);
		setProperty(own, track({ prop: "tiling", name: "_BlendTex" }), 0);
		expect(shared.floats._TintColorAlpha).toBe(1);
		expect(shared.colors._BlendTint[0]).toBe(1);
		expect(shared.textures._BlendTex.scale).toEqual({ x: 1, y: 1 });
	});
});
