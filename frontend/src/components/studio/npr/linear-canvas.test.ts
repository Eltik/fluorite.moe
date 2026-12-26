import { describe, expect, test } from "bun:test";
import { HalfFloatType, LinearSRGBColorSpace } from "three";
import {
	drawsLinear,
	encodeChannel,
	encodePixel,
	linearTarget,
	renderStage,
} from "./linear-canvas";

const decode = (v: number) =>
	v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;

describe("the stage's linear buffer", () => {
	test("is shown through the display curve of sRGB", () => {
		expect(encodeChannel(0)).toBe(0);
		expect(encodeChannel(1)).toBeCloseTo(1, 12);
		expect(encodeChannel(0.002)).toBeCloseTo(0.02584, 5);
		expect(encodeChannel(0.2140411)).toBeCloseTo(0.5, 5);
		// Past what the screen shows it stops, channel by channel.
		expect(encodeChannel(1.7)).toBeCloseTo(1, 12);
		expect(encodeChannel(-0.2)).toBe(0);
		// A page colour cleared into the buffer comes back as it went in.
		for (const byte of [0, 1, 17, 128, 168, 200, 254, 255]) {
			expect(Math.round(encodeChannel(decode(byte / 255)) * 255)).toBe(byte);
		}
	});

	test("adds light as the game does: on a mid grey a faint light stays faint", () => {
		// What the canvas held before: display numbers, light laid over as a
		// screen. Grey 128 with a light of 0.01 came out at 141.
		const grey = decode(128 / 255);
		const added = Math.round(encodeChannel(grey + 0.01) * 255);
		expect(added).toBe(131);
		const screened = 128 / 255 + encodeChannel(0.01) * (1 - 128 / 255);
		expect(Math.round(screened * 255)).toBe(141);
		// A strong light is the same either way: it fills the channel.
		expect(Math.round(encodeChannel(grey + 1) * 255)).toBe(255);
	});

	test("takes the cover off a pixel before the curve and puts it back after", () => {
		// Covered whole: the curve alone.
		const whole = encodePixel([0.2140411, 0, 1, 1]);
		expect(whole[0]).toBeCloseTo(0.5, 5);
		expect(whole[1]).toBe(0);
		expect(whole[2]).toBeCloseTo(1, 12);
		expect(whole[3]).toBe(1);
		// Half covered, as the edge of a figure over a clear canvas: the
		// figure's colour at half weight, not a brighter one.
		const edge = encodePixel([0.2140411 / 2, 0, 0.5, 0.5]);
		expect(edge[0]).toBeCloseTo(0.25, 5);
		expect(edge[2]).toBeCloseTo(0.5, 5);
		expect(edge[3]).toBe(0.5);
		// Light over a clear pixel: its hue, weighted by its greatest
		// channel, and no colour above one.
		const light = encodePixel([0.1, 0.05, 0, 0]);
		expect(light[0]).toBeCloseTo(0.1, 5);
		expect(light[1]).toBeCloseTo(encodeChannel(0.5) * 0.1, 5);
		expect(light[3]).toBe(0);
		expect(encodePixel([0, 0, 0, 0])).toEqual([0, 0, 0, 0]);
		expect(encodePixel([0, 0, 0, 1])).toEqual([0, 0, 0, 1]);
	});

	test("is drawn into as the canvas is, but for the encoding", () => {
		const target = linearTarget();
		// Half floats: light piles up past one and faint layers are not
		// rounded away on a light backdrop.
		expect(target.texture.type).toBe(HalfFloatType);
		expect(target.texture.colorSpace).toBe(LinearSRGBColorSpace);
		expect(target.samples).toBe(4);
		expect(target.depthBuffer).toBe(true);
		expect(target.stencilBuffer).toBe(true);
		// The flag three reads to tone map in each material, as it does to
		// the canvas, and to write the colour space the target names.
		expect((target as { isXRRenderTarget?: boolean }).isXRRenderTarget).toBe(
			true,
		);
		target.dispose();
	});

	test("is left out on a device that cannot draw into half floats", () => {
		const device = (webgl2: boolean, extensions: string[]) =>
			({
				capabilities: { isWebGL2: webgl2 },
				extensions: { has: (name: string) => extensions.includes(name) },
			}) as never;
		expect(drawsLinear(device(true, ["EXT_color_buffer_float"]))).toBe(true);
		expect(drawsLinear(device(true, ["EXT_color_buffer_half_float"]))).toBe(
			true,
		);
		expect(drawsLinear(device(true, []))).toBe(false);
		expect(drawsLinear(device(false, ["EXT_color_buffer_float"]))).toBe(false);
	});

	test("a stage without one is drawn straight to the canvas", () => {
		const calls: unknown[][] = [];
		const gl = { render: (...args: unknown[]) => calls.push(args) } as never;
		renderStage(gl, "scene" as never, "camera" as never);
		expect(calls).toEqual([["scene", "camera"]]);
	});
});
