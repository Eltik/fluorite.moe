import { describe, expect, test } from "bun:test";
import {
	BufferAttribute,
	BufferGeometry,
	Group,
	Mesh,
	MeshBasicMaterial,
	MeshStandardMaterial,
	type ShaderMaterial,
	Texture,
} from "three";
import {
	asEffectMaterial,
	DEPTH_ONLY_SHADER,
	dressEffectMeshes,
	EFFECT_SHADER,
	LEGACY_EFFECT_SHADER,
	legacyParams,
	propEffectMaterial,
	propParams,
	setPropEffectTime,
	setPropEffectTint,
} from "@/components/studio/fx/prop-material";
import { EFFECT_LAYER, isHelper } from "@/components/studio/helpers";
import {
	type MaterialExtras,
	NPR_TEXTURES_KEY,
} from "@/components/studio/npr/extras";

function geometry(): BufferGeometry {
	const g = new BufferGeometry();
	g.setAttribute("position", new BufferAttribute(new Float32Array(9), 3));
	g.setAttribute("normal", new BufferAttribute(new Float32Array(9), 3));
	g.setAttribute("uv", new BufferAttribute(new Float32Array(6), 2));
	return g;
}

function source(
	name: string,
	extras: MaterialExtras,
	loaded: Record<string, Texture> = {},
): MeshStandardMaterial {
	const material = new MeshStandardMaterial({ name });
	Object.assign(material.userData, extras);
	material.userData[NPR_TEXTURES_KEY] = loaded;
	return material;
}

const legacy = (over: Partial<MaterialExtras> = {}): MaterialExtras => ({
	shader: LEGACY_EFFECT_SHADER,
	renderQueue: 3002,
	keywords: ["_USE_MASK", "_USE_DISTURB", "_USE_BLEND", "_USE_FRESNEL"],
	floats: {
		_BlendMode: 1,
		_CullMode: 2,
		_TintColorIntensity: 5,
		_TintColorAlpha: 4,
		_UseMainTexAsAlpha: 1,
		_MainTexUseDisturb: 0.5,
		_DisturbUIntensity1: 0.1,
		_DisturbVIntensity1: 0.2,
		_UseMaskTexAsAlpha: 0,
		_MaskUVSet: 0,
		_UseFresnel: 1,
		_FresnelPower: 2,
		_FresnelBias: 0.25,
		_FresnelFlip: 0.001,
		_FresnelAffectOpacity: 0.4,
		_UseDissolve: 1,
	},
	colors: {
		_TintColor: [0.5, 0.25, 1, 1],
		_MaskTexUVWeights: [0, 0, 0, 1],
		_MaskTexUVSpeed: [0.5, 0, 0, 0],
		_DisturbUVSpeed1: [0, 0.2, 0, 0],
		_BlendTint: { r: 2, g: 2, b: 2, a: 1 },
		_BlendTexUVWeights: [0, 1, 0, 0],
		_FresnelColor: [3, 9, 9, 1],
	},
	textures: {
		_MainTex: { name: "T_main", texture: 0, scale: { x: 2, y: 3 } },
		_MaskTex: { name: "T_mask", texture: 1 },
		_DisturbTex1: { name: "T_noise", texture: 2 },
		_BlendTex: { name: "T_blend", texture: 3 },
	},
	...over,
});

describe("the older effect shader's settings", () => {
	test("its named textures become samples, each with its own numbers", () => {
		const params = legacyParams(asEffectMaterial("m", legacy()));
		expect(params.samples.map((s) => [s.slot, s.use])).toEqual([
			["_DisturbTex1", "disturb"],
			["_MaskTex", "mask"],
			["_BlendTex", "blend"],
		]);
		const mask = params.samples[1];
		// The weights say which UV, whatever the number beside them shows.
		expect(mask.uvSet).toBe(3);
		expect(mask.speed).toEqual([0.5, 0, 0, 0]);
		expect(mask.asAlpha).toBe(false);
		expect(params.samples[2].uvSet).toBe(1);
		expect(params.blendTint).toEqual([2, 2, 2, 1]);
		expect(params.blend).toBe(1);
		expect(params.cull).toBe(2);
		expect(params.intensity).toBe(5);
		expect(params.alpha).toBe(4);
		expect(params.mainAsAlpha).toBe(true);
		expect(params.queue).toBe(3002);
	});

	test("the main texture follows the disturb texture by its weight", () => {
		const params = legacyParams(asEffectMaterial("m", legacy()));
		expect(params.disturb[0]).toBeCloseTo(0.05);
		expect(params.disturb[1]).toBeCloseTo(0.1);
	});

	test("a texture whose switch is off is not sampled", () => {
		const params = legacyParams(
			asEffectMaterial("m", legacy({ keywords: ["_USE_MASK"] })),
		);
		expect(params.samples.map((s) => s.use)).toEqual(["mask"]);
		expect(params.disturb).toEqual([0, 0]);
		expect(params.blendTint).toBeNull();
		expect(params.fresnel).toBeNull();
	});

	test("a switch without its texture samples nothing", () => {
		const params = legacyParams(
			asEffectMaterial(
				"m",
				legacy({ textures: { _MainTex: { name: "T_main", texture: 0 } } }),
			),
		);
		expect(params.samples).toEqual([]);
		expect(params.blendTint).toBeNull();
	});

	test("the rim light reads the same settings as the newer shader's", () => {
		const { fresnel } = legacyParams(asEffectMaterial("m", legacy()));
		expect(fresnel).toEqual({
			color: [3, 9, 9],
			power: 2,
			bias: 0.25,
			flip: false,
			opacity: 0.4,
		});
	});

	test("it has no dissolve: its switch names no texture", () => {
		expect(legacyParams(asEffectMaterial("m", legacy())).dissolve).toBeNull();
	});
});

describe("a prop on the newer effect shader", () => {
	test("keeps what its dissolve texture would eat: nothing moves its progress", () => {
		const m = asEffectMaterial("m", {
			shader: EFFECT_SHADER,
			keywords: ["_SAMPLE_TEX0"],
			floats: {
				_UseDissolve: 1,
				_DissolveEdgeSharp: 0.55,
				_DissolveScheduleOffset: 0.5,
				_UseSampleTex0: 1,
				_SampleTex0Use: 5,
			},
			textures: { _SampleTex0: { name: "T_dissolve", texture: 0 } },
		});
		const params = propParams(m);
		expect(params?.dissolve).toBeNull();
		expect(params?.samples.some((s) => s.use === "dissolve")).toBe(true);
	});
});

describe("which shaders are rebuilt", () => {
	test("the two effect shaders are, the others are not", () => {
		const of = (shader: string) =>
			propParams(asEffectMaterial("m", { shader }));
		expect(of(EFFECT_SHADER)).not.toBeNull();
		expect(of(LEGACY_EFFECT_SHADER)).not.toBeNull();
		expect(of("HGRP/Effect/VFXWater")).toBeNull();
		expect(of("HGRP/Effect/VFXRefract")).toBeNull();
		expect(of(DEPTH_ONLY_SHADER)).toBeNull();
	});
});

describe("a prop mesh's effect material", () => {
	const textures = () => ({
		_MainTex: new Texture(),
		_MaskTex: new Texture(),
		_DisturbTex1: new Texture(),
		_BlendTex: new Texture(),
	});

	test("draws as a mesh with the model's UVs and the loaded textures", () => {
		const loaded = textures();
		const mesh = new Mesh(geometry(), source("M_a", legacy(), loaded));
		const material = propEffectMaterial(mesh.material, mesh) as ShaderMaterial;
		expect(material.defines.FX_MODE).toBe(6);
		expect(material.defines.FX_GLTF_UV).toBe("");
		expect(material.defines.FX_NORMALS).toBe("");
		expect(material.defines.FX_SECOND_UV).toBeUndefined();
		expect(material.uniforms.uMain.value).toBe(loaded._MainTex);
		expect(material.uniforms.uMainST.value.toArray()).toEqual([2, 3, 0, 0]);
		expect(material.uniforms.uMask0.value).toBe(loaded._MaskTex);
		expect(material.uniforms.uDisturb.value).toBe(loaded._DisturbTex1);
		expect(material.uniforms.uBlend.value).toBe(loaded._BlendTex);
		// Disposal finds the textures by this.
		expect(material.userData[NPR_TEXTURES_KEY]).toBe(loaded);
	});

	test("the vertex program poses a skinned mesh", () => {
		const mesh = new Mesh(geometry(), source("M_a", legacy(), textures()));
		const material = propEffectMaterial(mesh.material, mesh) as ShaderMaterial;
		expect(material.vertexShader).toContain("#include <skinning_vertex>");
		expect(material.vertexShader).toContain("#include <skinning_pars_vertex>");
	});

	test("a main texture without pixels draws nothing", () => {
		const mesh = new Mesh(geometry(), source("M_a", legacy(), {}));
		expect(propEffectMaterial(mesh.material, mesh)).toBeNull();
	});

	test("a material with no main texture at all still draws", () => {
		const extras = legacy({ textures: {}, keywords: [] });
		const mesh = new Mesh(geometry(), source("M_a", extras));
		const material = propEffectMaterial(mesh.material, mesh);
		expect(material).not.toBeNull();
		expect(material?.defines.FX_HAS_MAIN).toBeUndefined();
	});
});

describe("dressing a prop", () => {
	function prop() {
		const root = new Group();
		const body = new Mesh(
			geometry(),
			source("M_body", { shader: "HGRP/CharacterNPR" }),
		);
		const glow = new Mesh(
			geometry(),
			source("M_glow", legacy(), { _MainTex: new Texture() }),
		);
		const slab = new Mesh(geometry(), source("M_slab", legacy(), {}));
		const water = new Mesh(
			geometry(),
			source("M_water", { shader: "HGRP/Effect/VFXWater" }),
		);
		root.add(body, glow, slab, water);
		return { root, body, glow, slab, water };
	}

	test("effect meshes that can draw are shown with their material, the rest hidden", () => {
		const { root, body, glow, slab, water } = prop();
		const drawn = dressEffectMeshes(root);
		expect(drawn).toHaveLength(1);
		expect(glow.material as unknown).toBe(drawn[0]);
		expect(glow.visible).toBe(true);
		// The shading pass and the floor shadow leave it alone.
		expect(isHelper(glow)).toBe(true);
		expect(glow.layers.isEnabled(EFFECT_LAYER)).toBe(true);
		expect(glow.layers.isEnabled(0)).toBe(false);
		expect(glow.renderOrder).toBeCloseTo(100.02);
		expect(slab.visible).toBe(false);
		expect(water.visible).toBe(false);
		expect(body.visible).toBe(true);
		expect(isHelper(body)).toBe(false);
		expect((body.material as MeshStandardMaterial).name).toBe("M_body");
	});

	test("a depth-only mesh writes depth for a shape that draws, and is hidden otherwise", () => {
		const shape = new Group();
		const colour = new Mesh(
			geometry(),
			source("M_c", legacy(), { _MainTex: new Texture() }),
		);
		const depth = new Mesh(
			geometry(),
			source("M_d", { shader: DEPTH_ONLY_SHADER }),
		);
		shape.add(colour, depth);
		const alone = new Group();
		const orphan = new Mesh(
			geometry(),
			source("M_o", { shader: DEPTH_ONLY_SHADER }),
		);
		alone.add(orphan, new Mesh(geometry(), source("M_s", legacy(), {})));
		const root = new Group();
		root.add(shape, alone);
		dressEffectMeshes(root);
		const written = depth.material as unknown as MeshBasicMaterial;
		expect(written).toBeInstanceOf(MeshBasicMaterial);
		expect(written.colorWrite).toBe(false);
		expect(written.depthWrite).toBe(true);
		expect(depth.renderOrder).toBeLessThan(colour.renderOrder);
		expect(orphan.visible).toBe(false);
	});

	test("a mesh already hidden (a lower level of detail) is left alone", () => {
		const { root, glow } = prop();
		glow.visible = false;
		expect(dressEffectMeshes(root)).toHaveLength(0);
		expect((glow.material as MeshStandardMaterial).name).toBe("M_glow");
	});

	test("the time moves every material once, and says when nothing changed", () => {
		const { root } = prop();
		const drawn = dressEffectMeshes(root);
		expect(setPropEffectTime(drawn, 1.5)).toBe(true);
		expect(drawn[0].uniforms.uTime.value).toBe(1.5);
		expect(setPropEffectTime(drawn, 1.5)).toBe(false);
		expect(setPropEffectTime([], 2)).toBe(false);
		const before = drawn.map((m) => m.uniforms.uTint.value.w);
		expect(setPropEffectTint(drawn, 0)).toBe(true);
		expect(drawn.every((m) => m.uniforms.uTint.value.w === 0)).toBe(true);
		expect(setPropEffectTint(drawn, 0)).toBe(false);
		expect(setPropEffectTint(drawn, 1)).toBe(true);
		expect(drawn.map((m) => m.uniforms.uTint.value.w)).toEqual(before);
		expect(setPropEffectTint(drawn, 0.5)).toBe(true);
		expect(drawn.map((m) => m.uniforms.uTint.value.w)).toEqual(
			before.map((w) => w * 0.5),
		);
	});
});
