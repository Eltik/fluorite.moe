import { describe, expect, test } from "bun:test";
import {
	type Color,
	DataTexture,
	MeshStandardMaterial,
	Object3D,
	type Vector2,
	Vector3,
} from "three";
import { colorOf, type MaterialExtras } from "@/components/studio/npr/extras";
import type { FaceFrame } from "@/components/studio/npr/face-frame";
import {
	BODY_LIGHT,
	createEyeMaterial,
	createNprMaterial,
	depthWriteOf,
	FACE_SATURATION,
	PARALLAX_GLOW,
	STOCKING_COVER,
	STOCKING_SHEEN,
	STOCKING_SHEEN_GREY,
	STOCKING_SHEEN_SPECULAR,
	takesCastShadow,
} from "@/components/studio/npr/material";
import { EYE_GAIN } from "@/components/studio/npr/rig";
import {
	GROUND_SHADOW_FRAGMENT,
	NPR_FRAGMENT,
	NPR_VERTEX,
} from "@/components/studio/npr/shaders";
import { fallbackRamp } from "@/components/studio/npr/textures";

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
			{
				_SilkStockings: 1,
				_SilkStockingsAdvance: 1,
				_SilkStockingsMinAffect: 0.05,
			},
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

	test("the stocking sheen is the dry colour pulled halfway to its grey", () => {
		const source = gameMaterial({ _SilkStockings: 1 }, ["_SilkStockingsMask"], {
			_SilkStockingsDryColor: [0.2, 0.5, 0.9, 1],
		});
		const dry = linear(source, "_SilkStockingsDryColor");
		const grey = dry.r * 0.2126 + dry.g * 0.7152 + dry.b * 0.0722;
		const sheen = build(source, "cloth").uniforms.uStockSheen.value as Color;
		const want = (channel: number) =>
			(channel + (grey - channel) * STOCKING_SHEEN_GREY) * STOCKING_SHEEN;
		expect(sheen.r).toBeCloseTo(want(dry.r), 6);
		expect(sheen.g).toBeCloseTo(want(dry.g), 6);
		expect(sheen.b).toBeCloseTo(want(dry.b), 6);
		expect(sheen.b).toBeGreaterThan(sheen.r);
	});

	test("the stocking sheen dims under a cast shadow without going out", () => {
		const floor = Number(
			/#define STOCK_SHADOW_FLOOR ([\d.]+)/.exec(NPR_FRAGMENT)?.[1],
		);
		expect(floor).toBeGreaterThan(0);
		expect(floor).toBeLessThan(1);
		expect(NPR_FRAGMENT).toContain("mix(STOCK_SHADOW_FLOOR, 1.0, sh)");
	});

	test("the base map is read a little sharper than the screen footprint asks", () => {
		const bias = Number(
			/#define MAP_LOD_BIAS (-?[\d.]+)/.exec(NPR_FRAGMENT)?.[1],
		);
		expect(bias).toBeLessThan(0);
		expect(bias).toBeGreaterThanOrEqual(-1);
		expect(NPR_FRAGMENT).toContain("texture2D(uMap, uv, MAP_LOD_BIAS)");
	});

	test("plain stockings have no mask: the whole material is fabric", () => {
		const material = build(
			gameMaterial(
				{
					_SilkStockings: 1,
					_SilkStockingsMinAffect: 0.1,
					_SilkStockingsMaxAffect: 0.8,
				},
				[],
			),
			"cloth",
		);
		expect(material.defines.STOCKINGS).toBe("");
		const mask = material.uniforms.uStockMask.value as DataTexture;
		expect(Array.from(mask.image.data as Uint8Array).slice(0, 3)).toEqual([
			0, 0, 0,
		]);
		// Square on they cover by the material's minimum, at the edge its maximum.
		const affect = material.uniforms.uStockAffect.value as Vector2;
		expect(affect.x).toBeCloseTo(0.1, 6);
		expect(affect.y).toBeCloseTo(0.8, 6);
	});

	test("a stocking's sheen follows its specular intensity", () => {
		const sheen = (specular: number | undefined) => {
			const floats: Record<string, number> = { _SilkStockings: 1 };
			if (specular !== undefined) floats._SilkStockingsSpecularInt = specular;
			const material = build(gameMaterial(floats, []), "cloth");
			return (material.uniforms.uStockSheen.value as Color).g;
		};
		const full = sheen(STOCKING_SHEEN_SPECULAR);
		expect(full).toBeGreaterThan(0);
		expect(sheen(STOCKING_SHEEN_SPECULAR / 10)).toBeCloseTo(full / 10, 6);
		expect(sheen(0)).toBe(0);
		// Never brighter than the measured stocking, and unset means measured.
		expect(sheen(STOCKING_SHEEN_SPECULAR * 3)).toBeCloseTo(full, 6);
		expect(sheen(undefined)).toBeCloseTo(full, 6);
	});

	test("stockings close up toward the edge of the leg", () => {
		const falloff = Number(
			/#define STOCK_FALLOFF ([\d.]+)/.exec(NPR_FRAGMENT)?.[1],
		);
		expect(falloff).toBeGreaterThan(0);
		expect(NPR_FRAGMENT).toContain("pow(stockEdge, STOCK_FALLOFF)");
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

describe("stylized PBR path", () => {
	const pbr = (flags: Record<string, number>, slots: string[] = []) =>
		"PBR_CLOTH" in build(gameMaterial(flags, slots), "cloth").defines;

	test("cloth without a diffuse ramp is lit as PBR", () => {
		expect(pbr({})).toBe(true);
	});

	test("a clear coat keeps its PBR base", () => {
		expect(pbr({ _ClearCoat: 1 })).toBe(true);
	});

	test("a diffuse ramp, or a feature the path does not model, rules it out", () => {
		expect(pbr({ _UseDiffRampMap: 1 }, ["_DiffRampMap"])).toBe(false);
		expect(pbr({ _ClearCoat: 1, _UseDiffRampMap: 1 }, ["_DiffRampMap"])).toBe(
			false,
		);
		for (const flag of ["_UseAnisotropy", "_Pantyhose", "_UseCharacterFur"]) {
			expect(pbr({ [flag]: 1 })).toBe(false);
		}
	});
});

describe("face saturation", () => {
	const face: FaceFrame = {
		head: new Object3D(),
		forward: new Vector3(0, 0, 1),
		right: new Vector3(1, 0, 0),
	};
	const skin = (source: MeshStandardMaterial, frame: FaceFrame | null) =>
		createNprMaterial(source, "skin", source.userData as MaterialExtras, frame);

	test("a face's lit skin is saturated, with or without its SDF map", () => {
		const mapped = gameMaterial({ _UseSDFLightmap: 1 }, ["_SDFLightmap"]);
		expect(skin(mapped, face).uniforms.uSkinSaturation.value).toBe(
			FACE_SATURATION,
		);
		const flat = gameMaterial({ _UseSDFLightmap: 1 }, []);
		expect(skin(flat, face).uniforms.uSkinSaturation.value).toBe(
			FACE_SATURATION,
		);
	});

	test("body skin keeps its own saturation", () => {
		const body = gameMaterial({}, []);
		expect(skin(body, null).uniforms.uSkinSaturation.value).toBe(1);
		expect(skin(body, face).uniforms.uSkinSaturation.value).toBe(1);
	});

	test("body skin takes a little more light than the face", () => {
		const body = gameMaterial({}, []);
		expect(skin(body, null).uniforms.uSkinLight.value).toBe(BODY_LIGHT);
		const sdfFace = gameMaterial({ _UseSDFLightmap: 1 }, ["_SDFLightmap"]);
		expect(skin(sdfFace, face).uniforms.uSkinLight.value).toBe(1);
		const flatFace = gameMaterial({ _UseSDFLightmap: 1 }, []);
		expect(skin(flatFace, face).uniforms.uSkinLight.value).toBe(1);
		expect(NPR_FRAGMENT).toContain("light *= uSkinLight;");
		expect(build(gameMaterial({}, []), "cloth").uniforms.uSkinLight.value).toBe(
			1,
		);
		expect(build(gameMaterial({}, []), "hair").uniforms.uSkinLight.value).toBe(
			1,
		);
	});

	test("cloth and hair are not touched", () => {
		expect(
			build(gameMaterial({}, []), "cloth").uniforms.uSkinSaturation.value,
		).toBe(1);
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

describe("fur", () => {
	test("a fur card is cut from its own mask on the second UV set", () => {
		const source = gameMaterial({ _EnableAlphaTest: 1 }, ["_ExtraAlphaMask"]);
		source.alphaTest = 0.5;
		const material = build(source, "cloth");
		expect(material.defines.EXTRA_ALPHA).toBeDefined();
		expect(material.uniforms.uExtraAlpha.value).toBe(
			source.userData.nprTextures._ExtraAlphaMask,
		);
		expect(NPR_FRAGMENT).toContain("base.a *= texture2D(uExtraAlpha, vUv2).r;");
		expect(NPR_VERTEX).toContain("vUv2 = uv1;");
	});

	test("the mask's declarations sit under the same switch as its use", () => {
		const guarded = (shader: string, line: string) => {
			const at = shader.indexOf(line);
			expect(at).toBeGreaterThan(0);
			const open = shader.lastIndexOf("#if", at);
			expect(shader.lastIndexOf("#endif", at)).toBeLessThan(open);
			expect(shader.slice(open, at)).toContain("EXTRA_ALPHA");
		};
		guarded(NPR_VERTEX, "attribute vec2 uv1;");
		guarded(NPR_VERTEX, "vUv2 = uv1;");
		guarded(NPR_FRAGMENT, "uniform sampler2D uExtraAlpha;");
		guarded(NPR_FRAGMENT, "base.a *= texture2D(uExtraAlpha, vUv2).r;");
	});

	test("a mask on a material that does not alpha test is ignored", () => {
		const source = gameMaterial({ _EnableAlphaTest: 0 }, ["_ExtraAlphaMask"]);
		source.alphaTest = 0.5;
		expect(build(source, "cloth").defines.EXTRA_ALPHA).toBeUndefined();
	});

	test("dyed fur takes its colour from the dye map, by the dye's intensity", () => {
		const source = gameMaterial(
			{ _UseCharacterFur: 1, _FurDyeEnable: 1, _FurDyeIntensity: 0.6 },
			["_FurDyeMap"],
			{ _BaseColor: [0, 0, 0, 1] },
		);
		const material = build(source, "cloth");
		expect(material.defines.FUR_DYE).toBeDefined();
		expect(material.uniforms.uFurDye.value).toBe(
			source.userData.nprTextures._FurDyeMap,
		);
		expect(material.uniforms.uFurDyeIntensity.value).toBeCloseTo(0.6);
		expect(NPR_FRAGMENT).toContain(
			"base.rgb = mix(base.rgb, texture2D(uFurDye, uv).rgb * mix(vec3(1.0), strand, FUR_STRAND), uFurDyeIntensity);",
		);
	});

	test("the dye keeps half of the strand texture under it", () => {
		expect(NPR_FRAGMENT).toContain("#define FUR_STRAND 0.5");
		expect(NPR_FRAGMENT).toContain("strand = texel.rgb;");
	});

	test("fur without the dye switch, or a dye map on plain cloth, is left alone", () => {
		const undyed = gameMaterial({ _UseCharacterFur: 1 }, ["_FurDyeMap"]);
		expect(build(undyed, "cloth").defines.FUR_DYE).toBeUndefined();
		const cloth = gameMaterial({ _FurDyeEnable: 1 }, ["_FurDyeMap"]);
		expect(build(cloth, "cloth").defines.FUR_DYE).toBeUndefined();
	});
});

describe("hair without a ramp of its own", () => {
	test("takes the common hair ramp", () => {
		const material = build(gameMaterial({}, []), "hair");
		expect(material.defines.USE_DIFF_RAMP).toBeDefined();
		expect(material.uniforms.uDiffRamp.value).toBe(fallbackRamp("hair"));
	});

	test("takes it too when the switch is on but no ramp is assigned", () => {
		const material = build(gameMaterial({ _UseDiffRampMap: 1 }, []), "hair");
		expect(material.uniforms.uDiffRamp.value).toBe(fallbackRamp("hair"));
	});

	test("keeps its own ramp when it has one", () => {
		const source = gameMaterial({ _UseDiffRampMap: 1 }, ["_DiffRampMap"]);
		expect(build(source, "hair").uniforms.uDiffRamp.value).toBe(
			source.userData.nprTextures._DiffRampMap,
		);
	});

	test("cloth without one stays unramped", () => {
		const material = build(gameMaterial({ _UseSpecRampMap: 1 }, []), "cloth");
		expect(material.defines.USE_DIFF_RAMP).toBeUndefined();
	});
});

describe("cloth with a specular ramp and no diffuse one", () => {
	test("takes the PBR path's diffuse", () => {
		const material = build(gameMaterial({ _UseSpecRampMap: 1 }, []), "cloth");
		expect(material.defines.SOFT_UNRAMPED).toBeDefined();
		expect(material.defines.PBR_CLOTH).toBeUndefined();
		expect(material.defines.USE_DIFF_RAMP).toBeUndefined();
	});

	test("so do plain stockings, which still darken toward the leg's edge", () => {
		const material = build(
			gameMaterial({ _UseSpecRampMap: 1, _SilkStockings: 1 }, []),
			"cloth",
		);
		expect(material.defines.SOFT_UNRAMPED).toBeDefined();
		expect(material.defines.STOCKINGS).toBeDefined();
	});

	test("anisotropic cloth keeps its two tones", () => {
		const material = build(
			gameMaterial({ _UseSpecRampMap: 1, _UseAnisotropy: 1 }, []),
			"cloth",
		);
		expect(material.defines.SOFT_UNRAMPED).toBeUndefined();
	});

	test("a diffuse ramp, the PBR path, or another kind rule it out", () => {
		const ramped = gameMaterial({ _UseSpecRampMap: 1, _UseDiffRampMap: 1 }, [
			"_DiffRampMap",
		]);
		expect(build(ramped, "cloth").defines.SOFT_UNRAMPED).toBeUndefined();
		const pbr = build(gameMaterial({}, []), "cloth");
		expect(pbr.defines.PBR_CLOTH).toBeDefined();
		expect(pbr.defines.SOFT_UNRAMPED).toBeUndefined();
		const hair = build(gameMaterial({ _UseSpecRampMap: 1 }, []), "hair");
		expect(hair.defines.SOFT_UNRAMPED).toBeUndefined();
	});

	test("the shader branch sits between the PBR path and the two-tone fallback", () => {
		const pbr = NPR_FRAGMENT.indexOf("#elif defined(PBR_CLOTH)");
		const soft = NPR_FRAGMENT.indexOf("#elif defined(SOFT_UNRAMPED)");
		const flat = NPR_FRAGMENT.indexOf(
			"color = mix(shadowCol, base.rgb, litK);",
		);
		expect(pbr).toBeGreaterThan(0);
		expect(soft).toBeGreaterThan(pbr);
		expect(flat).toBeGreaterThan(soft);
	});
});

describe("the P map", () => {
	test("is read when the material's switch is on", () => {
		const cloth = gameMaterial(
			{ _UseDiffRampMap: 1, _UseMetallicGlossMap: 1 },
			["_DiffRampMap", "_MetallicGlossMap"],
		);
		const material = build(cloth, "cloth");
		expect(material.defines.HAS_P_MAP).toBe("");
		expect(material.defines.USE_METAL_GLOSS).toBe("");
	});

	test("a map left in the slot of a material with the switch off is ignored", () => {
		const fur = gameMaterial({ _UseDiffRampMap: 1, _UseCharacterFur: 1 }, [
			"_DiffRampMap",
			"_MetallicGlossMap",
		]);
		const material = build(fur, "cloth");
		expect(material.defines.HAS_P_MAP).toBeUndefined();
		expect(material.defines.P_CONST).toBeUndefined();
		expect(material.defines.USE_METAL_GLOSS).toBeUndefined();
	});
});

describe("a ramp switched on with no texture assigned", () => {
	test("lights the cloth everywhere", () => {
		const sheep = gameMaterial({ _UseDiffRampMap: 1 }, ["_MetallicGlossMap"]);
		const material = build(sheep, "cloth");
		expect(material.defines.USE_DIFF_RAMP).toBe("");
		expect(material.defines.PBR_CLOTH).toBeUndefined();
		const ramp = material.uniforms.uDiffRamp.value.image.data;
		expect(Array.from(ramp as Uint8Array)).toEqual([255, 255, 255, 255]);
	});

	test("a ramp left out of the export still takes the common one", () => {
		const cloth = gameMaterial({ _UseDiffRampMap: 1 }, []);
		cloth.userData.textures._DiffRampMap = { name: "ramp", texture: null };
		const material = build(cloth, "cloth");
		expect(material.uniforms.uDiffRamp.value).toBe(fallbackRamp("cloth"));
	});
});

describe("cast shadows", () => {
	test("fall on the character, not on what it carries", () => {
		expect(takesCastShadow("M_actor_ardelia_cloth_01")).toBe(true);
		expect(takesCastShadow("M_wpn_misc_0032_01")).toBe(false);
		expect(takesCastShadow("M_item_widget_deepfin_01")).toBe(false);
		const carried = gameMaterial({}, []);
		carried.name = "M_wpn_misc_0002_01";
		expect(build(carried, "cloth").uniforms.uShadowReceive.value).toBe(0);
		expect(
			build(gameMaterial({}, []), "cloth").uniforms.uShadowReceive.value,
		).toBe(1);
		expect(NPR_FRAGMENT).toContain(
			"float sh = uShadowReceive < 0.5 ? 1.0 : selfShadow(vPosW, N, L);",
		);
	});

	test("the floor's shadow does not hang on a material's switch", () => {
		expect(GROUND_SHADOW_FRAGMENT).toContain("selfShadow(");
		expect(GROUND_SHADOW_FRAGMENT).not.toContain("uShadowReceive");
	});
});

describe("a blended surface", () => {
	const blended = (zWrite: number) => {
		const source = gameMaterial(
			{ _SurfaceType: 1, _SrcBlend: 5, _DstBlend: 10, _ZWrite: zWrite },
			[],
		);
		source.transparent = true;
		source.depthWrite = false;
		return build(source, "cloth");
	};

	test("writes depth when the game's material does", () => {
		expect(blended(1).depthWrite).toBe(true);
		expect(blended(0).depthWrite).toBe(false);
	});

	test("an opaque surface keeps what the model says", () => {
		const source = gameMaterial({ _ZWrite: 0 }, []);
		expect(build(source, "cloth").depthWrite).toBe(true);
	});

	test("a surface the Studio does not blend keeps it too, whatever its type", () => {
		const cutout = gameMaterial({ _SurfaceType: 1, _ZWrite: 0 }, []);
		expect(build(cutout, "cloth").depthWrite).toBe(true);
		const extras = cutout.userData as MaterialExtras;
		expect(depthWriteOf({ depthWrite: true }, extras, false)).toBe(true);
		expect(depthWriteOf({ depthWrite: true }, extras, true)).toBe(false);
	});

	test("with no depth switch in the material, the model decides", () => {
		const extras = gameMaterial({ _SurfaceType: 1 }, []).userData;
		expect(
			depthWriteOf({ depthWrite: false }, extras as MaterialExtras, true),
		).toBe(false);
		expect(depthWriteOf({ depthWrite: true }, null, true)).toBe(true);
	});
});
