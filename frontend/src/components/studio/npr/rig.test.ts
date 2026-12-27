import { describe, expect, test } from "bun:test";
import { usableLights } from "@/components/studio/npr/lights";
import {
	applyVolume,
	type CharacterLight,
	DEFAULT_VOLUME,
	KEY_GAIN,
	keyLightColors,
	rigUniforms,
} from "@/components/studio/npr/rig";

const light = (over: Partial<CharacterLight>): CharacterLight => ({
	active: true,
	type: "point",
	colorLinear: [1, 1, 1],
	intensity: 1,
	range: 1,
	position: [0, 0, 0],
	forward: [0, 0, 1],
	npr: "wrap",
	nprData: [0, 0, 0, 0],
	...over,
});

describe("key light", () => {
	test("scales each kind by the volume multiplier and its own gain", () => {
		const volume = {
			...DEFAULT_VOLUME,
			multiplier: 1.1,
			lightColor: [1, 1, 1] as [number, number, number],
			skinLightColor: [1, 0.9, 0.8] as [number, number, number],
		};
		const key = keyLightColors(volume);
		expect(key.cloth[0]).toBeCloseTo(1.1 * KEY_GAIN.cloth, 6);
		expect(key.hair[1]).toBeCloseTo(1.1 * KEY_GAIN.hair, 6);
		expect(key.skin[0]).toBeCloseTo(1.1 * KEY_GAIN.skin, 6);
		expect(key.skin[2]).toBeCloseTo(0.8 * 1.1 * KEY_GAIN.skin, 6);
	});

	test("applyVolume fills the cloth, skin and hair uniforms", () => {
		applyVolume({ ...DEFAULT_VOLUME, multiplier: 1 });
		expect(rigUniforms.uLightColor.value.r).toBeCloseTo(KEY_GAIN.cloth, 6);
		expect(rigUniforms.uSkinLightColor.value.r).toBeCloseTo(KEY_GAIN.skin, 6);
		expect(rigUniforms.uHairLightColor.value.r).toBeCloseTo(KEY_GAIN.hair, 6);
	});
});

describe("usableLights", () => {
	const lights = [
		light({ name: "fill", npr: "wrap", intensity: 1 }),
		light({ name: "rim", npr: "rim", intensity: 13 }),
		light({ name: "fog", npr: "fog" }),
		light({ name: "off", active: false }),
		light({ name: "sun", type: "directional" }),
	];

	test("keeps active wrap and rim lights, strongest first", () => {
		expect(usableLights(lights).map((l) => l.name)).toEqual(["rim", "fill"]);
	});

	test("drops the rim lights when they are switched off", () => {
		expect(usableLights(lights, false).map((l) => l.name)).toEqual(["fill"]);
	});
});
