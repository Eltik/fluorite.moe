import { describe, expect, test } from "bun:test";
import {
	type Color,
	DataTexture,
	MeshStandardMaterial,
	type Vector2,
} from "three";
import { colorOf, type MaterialExtras } from "@/components/studio/npr/extras";
import {
	createEyeMaterial,
	createNprMaterial,
	PARALLAX_GLOW,
	STOCKING_COVER,
} from "@/components/studio/npr/material";
import { EYE_GAIN } from "@/components/studio/npr/rig";

/** A loaded game material: extras in userData, resolved data textures beside them. */
function gameMaterial(
	floats: Record<string, number>,
	slots: string[],
	colors: Record<string, number[]> = {},
): MeshStandardMaterial {
	const material = new MeshStandardMaterial();
	const textures = Object.fromEntries(
		slots.map((slot, i) => [slot, { name: slot, texture: i }]),
	);
	material.userData = {
		shader: "HGRP/CharacterNPR",
		floats,
		colors,
		textures,
		nprTextures: Object.fromEntries(
			slots.map((slot) => [slot, new DataTexture(new Uint8Array(4), 1, 1)]),
		),
	};
	return material;
}

/** A material colour as the shaders receive it. */
function linear(source: MeshStandardMaterial, name: string): Color {
	const read = colorOf(source.userData as MaterialExtras, name);
	if (!read) throw new Error(`no colour ${name}`);
	return read.color;
}

const build = (source: MeshStandardMaterial, kind: "cloth" | "hair") =>
	createNprMaterial(source, kind, source.userData as MaterialExtras, null);

describe("createNprMaterial", () => {
	test("shades stockings when the mask is embedded", () => {
		const source = gameMaterial(
			{ _SilkStockings: 1, _SilkStockingsMinAffect: 0.05 },
			["_SilkStockingsMask"],
		);
		const material = build(source, "cloth");
		expect(material.defines.STOCKINGS).toBe("");
		expect(material.uniforms.uStockMask.value).toBe(
			source.userData.nprTextures._SilkStockingsMask,
		);
		const affect = material.uniforms.uStockAffect.value as Vector2;
		expect(affect.x).toBe(STOCKING_COVER);
		expect(affect.y).toBeGreaterThanOrEqual(affect.x);
	});

	test("leaves stockings alone on a model exported without the mask", () => {
		const material = build(gameMaterial({ _SilkStockings: 1 }, []), "cloth");
		expect(material.defines.STOCKINGS).toBeUndefined();
	});

	test("ignores a mask on a material that is not a stocking", () => {
		const material = build(gameMaterial({}, ["_SilkStockingsMask"]), "cloth");
		expect(material.defines.STOCKINGS).toBeUndefined();
	});

	test("reads the hair shine from the split normal map, streaked by the line map", () => {
		const floats = { _UseSpecRampMap: 1, _UseSpecBumpMap: 1, _UseLineMap: 1 };
		const full = build(
			gameMaterial(floats, ["_SpecRampMap", "_SplitNormalMap", "_LineMap"]),
			"hair",
		);
		expect(full.defines.HAIR_BAND).toBe("");
		expect(full.defines.HAIR_LINE).toBe("");
		const noLine = build(
			gameMaterial(floats, ["_SpecRampMap", "_SplitNormalMap"]),
			"hair",
		);
		expect(noLine.defines.HAIR_BAND).toBe("");
		expect(noLine.defines.HAIR_LINE).toBeUndefined();
	});

	test("keeps the old hair shine on a model exported without the hair maps", () => {
		const material = build(
			gameMaterial({ _UseSpecRampMap: 1, _UseSpecBumpMap: 1 }, [
				"_SpecRampMap",
			]),
			"hair",
		);
		expect(material.defines.HAIR_BAND).toBeUndefined();
		expect(material.defines.USE_SPEC_RAMP).toBe("");
	});

	test("lifts a parallax shell by its inner colour", () => {
		const material0 = gameMaterial({ _UseParallax: 1 }, [], {
			_ParallaxColor: [0.6, 0.4, 0.9, 1],
		});
		const material = build(material0, "cloth");
		expect(material.defines.PARALLAX).toBe("");
		const glow = material.uniforms.uParallaxGlow.value as Color;
		const inner = linear(material0, "_ParallaxColor");
		expect(glow.r).toBeCloseTo(inner.r * PARALLAX_GLOW, 6);
		expect(glow.b).toBeCloseTo(inner.b * PARALLAX_GLOW, 6);
	});

	test("adds no parallax glow to a material without the layer", () => {
		const material = build(
			gameMaterial({}, [], { _ParallaxColor: [0.6, 0.4, 0.9, 1] }),
			"cloth",
		);
		expect(material.defines.PARALLAX).toBeUndefined();
		expect((material.uniforms.uParallaxGlow.value as Color).getHex()).toBe(0);
	});

	test("keeps the parallax glow off surfaces that are not a glossy shell", () => {
		const colors = { _ParallaxColor: [0.6, 0.4, 0.9, 1] };
		const stocking = build(
			gameMaterial({ _UseParallax: 1, _SilkStockings: 1 }, [], colors),
			"cloth",
		);
		expect(stocking.defines.PARALLAX).toBeUndefined();
		const hair = build(gameMaterial({ _UseParallax: 1 }, [], colors), "hair");
		expect(hair.defines.PARALLAX).toBeUndefined();
	});
});

describe("normal maps", () => {
	test("a material with a normal map shades with it, at its own bump scale", () => {
		const source = gameMaterial({ _BumpScale: 0.6 }, []);
		source.normalMap = new DataTexture(new Uint8Array(4), 1, 1);
		const material = build(source, "cloth");
		expect(material.defines.NORMAL_MAP).toBe("");
		expect(material.uniforms.uNormalMap.value).toBe(source.normalMap);
		expect(material.uniforms.uNormalScale.value).toBeCloseTo(0.6, 6);
	});

	test("a material without one keeps its mesh normals", () => {
		const material = build(gameMaterial({}, []), "cloth");
		expect(material.defines.NORMAL_MAP).toBeUndefined();
	});
});

describe("createEyeMaterial", () => {
	test("an iris is its base map through the eye gain, with no glow or matcap", () => {
		// Both were measured against Warfarin at double density and lost.
		const source = gameMaterial({ _EyeHighLight: 1, _UseMatcap: 1 }, [
			"_MatcapTex",
		]);
		source.map = new DataTexture(new Uint8Array(4), 1, 1);
		source.color.setRGB(0.5, 0.25, 0.1);
		const material = createEyeMaterial(source);
		expect(material.map).toBe(source.map);
		expect(material.color.r).toBeCloseTo(0.5 * EYE_GAIN, 6);
		expect(material.color.b).toBeCloseTo(0.1 * EYE_GAIN, 6);
		expect(material.toneMapped).toBe(false);
		expect(material.customProgramCacheKey()).toBe("npr-eye");
	});
});
