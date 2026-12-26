import { describe, expect, test } from "bun:test";
import {
	HalfFloatType,
	LinearSRGBColorSpace,
	MeshBasicMaterial,
	ShaderLib,
} from "three";
import { GROUND_SHADE } from "@/components/studio/npr/self-shadow";
import { GROUND_SHADOW_FRAGMENT } from "@/components/studio/npr/shaders";
import {
	compileStage,
	decodeChannel,
	drawStageWith,
	drawsIntoLinear,
	drawsLinear,
	encodeChannel,
	encodePixel,
	keepsDisplayShade,
	linearAlpha,
	linearFrame,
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
		// Light over a clear pixel goes through the curve as it is.
		const light = encodePixel([0.1, 0.05, 0, 0]);
		expect(light[0]).toBeCloseTo(encodeChannel(0.1), 12);
		expect(light[1]).toBeCloseTo(encodeChannel(0.05), 12);
		expect(light[3]).toBe(0);
		// And so over a pixel hardly covered: what is above the cover is
		// light, not a colour to clamp to the cover.
		const faint = encodePixel([0.8, 0.3, 0.05, 0.05]);
		expect(faint[0]).toBeCloseTo(0.05 + encodeChannel(0.75), 12);
		expect(faint[2]).toBeCloseTo(0.05, 12);
		// Light summed past one over a covered pixel stops channel by
		// channel: a strong blue does not lift the red and green with it.
		const bright = encodePixel([0.2, 0.3, 3, 1]);
		expect(bright[0]).toBeCloseTo(encodeChannel(0.2), 12);
		expect(bright[1]).toBeCloseTo(encodeChannel(0.3), 12);
		expect(bright[2]).toBeCloseTo(1, 12);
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

	test("a shadow set against display numbers shows as dark in linear ones", () => {
		// The floor shadow at every strength, as its shader has it: the
		// display factor to the power the curve is near.
		expect(GROUND_SHADOW_FRAGMENT).toContain(
			"mix(shade, pow(shade, vec3(2.2)), uLinear)",
		);
		for (const floor of [255, 230, 200, 168, 128]) {
			for (const strength of [0.2, 0.6, 1]) {
				const shade = 1 + (GROUND_SHADE - 1) * strength;
				const shown = encodeChannel(decodeChannel(floor / 255) * shade ** 2.2);
				expect(Math.abs(shown * 255 - floor * shade)).toBeLessThan(4);
			}
		}
		// A black layer at half: grey 168 came out at 84 on the canvas.
		const left = decodeChannel(168 / 255) * (1 - linearAlpha(0.5));
		expect(Math.abs(encodeChannel(left) * 255 - 84)).toBeLessThan(3);
		// One power stands for the curve, which is no power at its dark end:
		// across every floor and every strength in use the shadow shows
		// within nine levels of what the canvas gave, the most on a dark
		// floor under a strong layer, where it is the darker.
		let worst = 0;
		for (let floor = 20; floor <= 255; floor += 5) {
			const lit = decodeChannel(floor / 255);
			for (const strength of [0.2, 0.6, 1]) {
				const shade = 1 + (GROUND_SHADE - 1) * strength;
				const shown = encodeChannel(lit * shade ** 2.2) * 255;
				worst = Math.max(worst, Math.abs(shown - floor * shade));
			}
			for (const alpha of [0.22, 0.3, 0.55, 0.8]) {
				const shown = encodeChannel(lit * (1 - linearAlpha(alpha))) * 255;
				worst = Math.max(worst, Math.abs(shown - floor * (1 - alpha)));
			}
		}
		expect(worst).toBeGreaterThan(4);
		expect(worst).toBeLessThan(9);
		expect(linearAlpha(0)).toBe(0);
		expect(linearAlpha(1)).toBe(1);

		const canvas = { getRenderTarget: () => null } as never;
		const buffer = { getRenderTarget: () => ({}) } as never;
		expect(drawsIntoLinear(canvas)).toBe(false);
		expect(drawsIntoLinear(buffer)).toBe(true);

		const material = new MeshBasicMaterial({ transparent: true });
		keepsDisplayShade(material);
		const shader = {
			uniforms: {} as Record<string, { value: number }>,
			fragmentShader: ShaderLib.basic.fragmentShader,
		};
		material.onBeforeCompile(shader as never, null as never);
		expect(shader.fragmentShader).toContain("uniform float uLinearShade;");
		expect(shader.fragmentShader).toMatch(
			/#include <opaque_fragment>\s+gl_FragColor\.a = mix\(/,
		);
		const draw = (gl: never) =>
			material.onBeforeRender(
				gl,
				null as never,
				null as never,
				null as never,
				null as never,
				null as never,
			);
		draw(buffer);
		expect(shader.uniforms.uLinearShade.value).toBe(1);
		draw(canvas);
		expect(shader.uniforms.uLinearShade.value).toBe(0);
	});

	test("programs are compiled for where the stage draws to", async () => {
		const calls: unknown[][] = [];
		const gl = {
			compileAsync: (...args: unknown[]) => {
				calls.push(args);
				return Promise.resolve("done");
			},
		} as never;
		// No buffer: for the canvas, as three does it.
		expect(
			await compileStage(
				gl,
				"object" as never,
				"camera" as never,
				"scene" as never,
			),
		).toBe("done");
		expect(calls).toEqual([["object", "camera", "scene"]]);
	});

	test("the frame draws the scene into the buffer and the buffer to the canvas", async () => {
		const log: string[] = [];
		let bound: unknown = null;
		const size = { x: 640, y: 360 };
		const gl = {
			info: { autoReset: true, reset: () => log.push("reset") },
			getDrawingBufferSize: (v: { set: (x: number, y: number) => unknown }) =>
				v.set(size.x, size.y),
			getRenderTarget: () => bound,
			setRenderTarget: (target: unknown) => {
				bound = target;
			},
			render: (what: unknown) => {
				const to = bound as { width: number; height: number } | null;
				log.push(
					`${what === "scene" ? "scene" : "quad"}>${to ? `${to.width}x${to.height}` : "canvas"}`,
				);
				expect(gl.info.autoReset).toBe(false);
			},
			compileAsync: () => {
				log.push(`compile>${bound ? "buffer" : "canvas"}`);
				return Promise.resolve("done");
			},
		};
		const frame = linearFrame(gl as never);
		frame.render("scene" as never, "camera" as never);
		expect(log).toEqual(["reset", "scene>640x360", "quad>canvas"]);
		expect(gl.info.autoReset).toBe(true);
		// The buffer follows the canvas, whatever resized it.
		size.x = 320;
		log.length = 0;
		frame.render("scene" as never, "camera" as never);
		expect(log).toEqual(["reset", "scene>320x360", "quad>canvas"]);
		// Programs are asked for while the buffer is bound, and what was
		// bound before is bound after.
		log.length = 0;
		bound = "other";
		expect(await frame.compile("o" as never, "c" as never, "s" as never)).toBe(
			"done",
		);
		expect(log).toEqual(["compile>buffer"]);
		expect(bound).toBe("other");
		frame.dispose();
	});

	test("a stage without one is drawn straight to the canvas", () => {
		const calls: unknown[][] = [];
		const gl = { render: (...args: unknown[]) => calls.push(args) } as never;
		renderStage(gl, "scene" as never, "camera" as never);
		expect(calls).toEqual([["scene", "camera"]]);
	});

	test("a saved picture is drawn by the pass chain that has the stage's frames", () => {
		const calls: string[] = [];
		const gl = {
			render: () => calls.push("canvas"),
		} as unknown as Parameters<typeof renderStage>[0];
		drawStageWith(gl, () => calls.push("bloom"));
		renderStage(gl, "scene" as never, "camera" as never);
		expect(calls).toEqual(["bloom"]);
		drawStageWith(gl, null);
		renderStage(gl, "scene" as never, "camera" as never);
		expect(calls).toEqual(["bloom", "canvas"]);
	});
});
