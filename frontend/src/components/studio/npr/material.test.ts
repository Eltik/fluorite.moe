import { describe, expect, test } from "bun:test";
import {
	type Color,
	DataTexture,
	MeshStandardMaterial,
	type Vector2,
	type WebGLProgramParametersWithUniforms,
	type WebGLRenderer,
} from "three";
import { colorOf, type MaterialExtras } from "@/components/studio/npr/extras";
import {
	createEyeMaterial,
	createNprMaterial,
	EYE_HIGHLIGHT,
	PARALLAX_GLOW,
	STOCKING_COVER,
} from "@/components/studio/npr/material";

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

/** The fragment shader an eye material hands to the renderer. */
function compiled(material: ReturnType<typeof createEyeMaterial>) {
	const shader = {
		uniforms: {},
		vertexShader: "#include <common>",
		fragmentShader:
			"#include <common>\n#include <map_fragment>\n#include <tonemapping_fragment>",
	} as unknown as WebGLProgramParametersWithUniforms;
	material.onBeforeCompile(shader, null as unknown as WebGLRenderer);
	return shader;
}

describe("createEyeMaterial", () => {
	const irisFloats = { _EyeHighLight: 1, _UseMatcap: 1 };
	const irisColors = {
		_EyeHighLightColor: [4, 3, 2, 1],
		_MatcapColor: [0.2, 0.4, 0.8, 0.5],
	};
	const iris = (slots: string[], withMap = true) => {
		const source = gameMaterial(irisFloats, slots, irisColors);
		source.userData.shader = "HGRP/CharacterNPR_Eye";
		if (withMap) source.map = new DataTexture(new Uint8Array(4), 1, 1);
		return source;
	};

	test("an iris glows by its base alpha and carries its matcap", () => {
		const source = iris(["_MatcapTex"]);
		const material = createEyeMaterial(source);
		const shader = compiled(material);
		expect(shader.fragmentShader).toContain("#define EYE_HIGHLIGHT");
		expect(shader.fragmentShader).toContain("#define EYE_MATCAP");
		// The glow follows the base map lookup, declared uniforms and all, and
		// the unlit hook underneath still ran.
		const body = shader.fragmentShader;
		expect(body.split("#include <map_fragment>").length).toBe(2);
		expect(body.indexOf("uEyeHighlight * texture2D(map")).toBeGreaterThan(
			body.indexOf("#include <map_fragment>"),
		);
		expect(body).toContain("uniform sampler2D uEyeMatcap;");
		expect(body).toContain("diffuseColor.a = opacity;");
		expect(body).toContain("nprToneMap(");
		expect(body).not.toContain("#include <tonemapping_fragment>");
		expect(shader.uniforms.uEyeMatcap.value).toBe(
			source.userData.nprTextures._MatcapTex,
		);
		const glow = shader.uniforms.uEyeHighlight.value as Color;
		expect(glow.r).toBeCloseTo(
			linear(source, "_EyeHighLightColor").r * EYE_HIGHLIGHT,
			6,
		);
		// The matcap colour's alpha is its strength.
		const tint = shader.uniforms.uEyeMatcapColor.value as Color;
		expect(tint.b).toBeCloseTo(linear(source, "_MatcapColor").b * 0.5, 6);
		expect(material.customProgramCacheKey()).toBe("npr-eye-highlight-matcap");
	});

	test("an iris exported without the matcap keeps only the glow", () => {
		const material = createEyeMaterial(iris([]));
		const shader = compiled(material);
		expect(shader.fragmentShader).toContain("#define EYE_HIGHLIGHT");
		expect(shader.fragmentShader).not.toContain("#define EYE_MATCAP");
	});

	test("an iris with no base map gets neither, both read its UV", () => {
		const material = createEyeMaterial(iris(["_MatcapTex"], false));
		expect(compiled(material).fragmentShader).not.toContain("EYE_");
		expect(material.customProgramCacheKey()).toBe("npr-eye");
	});

	test("an iris flagged for a glow but exported without its colour stays plain", () => {
		const source = gameMaterial({ _EyeHighLight: 1 }, []);
		source.map = new DataTexture(new Uint8Array(4), 1, 1);
		const material = createEyeMaterial(source);
		expect(compiled(material).fragmentShader).not.toContain("EYE_");
	});

	test("brows stay plain", () => {
		const source = gameMaterial(
			{ _EyeHighLight: 0, _UseMatcap: 0 },
			[],
			irisColors,
		);
		source.map = new DataTexture(new Uint8Array(4), 1, 1);
		const material = createEyeMaterial(source);
		expect(compiled(material).fragmentShader).not.toContain("EYE_");
		expect(material.customProgramCacheKey()).toBe("npr-eye");
	});
});
