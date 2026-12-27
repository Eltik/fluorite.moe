/**
 * The effect-shader meshes of a prop: a ghost, a glowing orb, a bird of
 * light. The prop file carries them as ordinary meshes whose material names
 * one of the game's effect shaders; here each gets the effect material
 * built from its settings. Two shaders are read: `HGRP/Effect/VFXBaseV2`,
 * as an effect's own materials are, and the older `HGRP/CharacterNPR_VFX`,
 * which names its textures (`_MaskTex`, `_DisturbTex1`, `_BlendTex`)
 * instead of numbering them. Neither dissolves: nothing here moves a prop's
 * dissolve progress, and reference renders show the whole mesh. How far the older one's main texture follows
 * the disturb texture (`_MainTexUseDisturb`, a weight there) is taken as a
 * factor on the push. `HGRP/Effect/VFXTransparentDepthOnly` writes depth
 * for the mesh it shares a shape with and no colour. The water, refraction
 * and dither shaders are not rebuilt and stay hidden, as does a mesh whose
 * main texture has no pixels (it would draw a slab).
 */
import {
	type Material,
	type Mesh,
	MeshBasicMaterial,
	type Object3D,
	type ShaderMaterial,
	type Texture,
} from "three";
import {
	type DrawOptions,
	effectMaterial,
	type MaterialTextures,
} from "@/components/studio/fx/material";
import { EFFECT_LAYER, markHelper } from "@/components/studio/helpers";
import {
	dataTexturesOf,
	extrasOf,
	isVfxShader,
	type MaterialExtras,
	NPR_TEXTURES_KEY,
} from "@/components/studio/npr/extras";
import {
	blendTint,
	type EffectMaterial,
	type MaterialParams,
	materialParams,
	type SampleParams,
} from "@/lib/fx/effect";

export const EFFECT_SHADER = "HGRP/Effect/VFXBaseV2";
export const LEGACY_EFFECT_SHADER = "HGRP/CharacterNPR_VFX";
export const DEPTH_ONLY_SHADER = "HGRP/Effect/VFXTransparentDepthOnly";

type Vec4 = [number, number, number, number];

function vec4(value: unknown): Vec4 | null {
	if (Array.isArray(value) && value.length >= 4) {
		return [value[0], value[1], value[2], value[3]];
	}
	if (value && typeof value === "object" && "r" in value) {
		const c = value as { r: number; g: number; b: number; a?: number };
		return [c.r, c.g, c.b, c.a ?? 1];
	}
	return null;
}

/** A prop material's settings in the shape an effect's own come in. */
export function asEffectMaterial(
	name: string,
	extras: MaterialExtras,
): EffectMaterial {
	const colors: EffectMaterial["colors"] = {};
	for (const [key, value] of Object.entries(extras.colors ?? {})) {
		const parts = vec4(value);
		if (parts) colors[key] = parts;
	}
	const textures: EffectMaterial["textures"] = {};
	for (const [slot, entry] of Object.entries(extras.textures ?? {})) {
		if (entry === null) continue;
		textures[slot] =
			typeof entry === "number"
				? { texture: entry, name: slot }
				: {
						texture: entry.texture,
						name: entry.name ?? slot,
						scale: entry.scale,
						offset: entry.offset,
					};
	}
	return {
		name,
		shader: extras.shader,
		keywords: extras.keywords ?? [],
		queue: extras.renderQueue ?? -1,
		floats: extras.floats ?? {},
		colors,
		textures,
	};
}

function uvSet(weights: Vec4 | undefined, shown: number): number {
	if (!weights) return shown;
	const hot = weights.findIndex((w) => w > 0);
	return hot < 0 ? shown : hot;
}

/** The settings of the older shader, with its named textures as samples. */
export function legacyParams(m: EffectMaterial): MaterialParams {
	const f = (name: string, fallback: number) => m.floats[name] ?? fallback;
	const c = (name: string): Vec4 => m.colors[name] ?? [0, 0, 0, 0];
	const on = (keyword: string, slot: string) =>
		m.keywords.includes(keyword) && Boolean(m.textures[slot]);
	const samples: SampleParams[] = [];
	if (on("_USE_DISTURB", "_DisturbTex1")) {
		samples.push({
			slot: "_DisturbTex1",
			use: "disturb",
			uvSet: uvSet(m.colors._DisturbUVWeights1, f("_DisturbUVSet1", 0)),
			rotate: m.colors._DisturbUVRotateMat1 ?? [1, 0, 0, 1],
			speed: c("_DisturbUVSpeed1"),
			asAlpha: true,
		});
	}
	if (on("_USE_MASK", "_MaskTex")) {
		samples.push({
			slot: "_MaskTex",
			use: "mask",
			uvSet: uvSet(m.colors._MaskTexUVWeights, f("_MaskUVSet", 0)),
			rotate: m.colors._MaskTexUVRotateMat ?? [1, 0, 0, 1],
			speed: c("_MaskTexUVSpeed"),
			asAlpha: f("_UseMaskTexAsAlpha", 1) !== 0,
		});
	}
	const blends = on("_USE_BLEND", "_BlendTex");
	if (blends) {
		samples.push({
			slot: "_BlendTex",
			use: "blend",
			uvSet: uvSet(m.colors._BlendTexUVWeights, f("_BlendUVSet", 0)),
			rotate: m.colors._BlendTexUVRotateMat ?? [1, 0, 0, 1],
			speed: c("_BlendTexUVSpeed"),
			asAlpha: false,
		});
	}
	const mode = f("_BlendMode", 0);
	const follows =
		samples[0]?.use === "disturb" ? f("_MainTexUseDisturb", 0) : 0;
	return {
		blend: mode === 1 ? 1 : mode === 2 ? 2 : 0,
		cull: f("_CullMode", 0),
		depthWrite: f("_ZWrite", 0) !== 0,
		depthTest: f("_DisableZTest", 0) === 0,
		queue: m.queue,
		tint: m.colors._TintColor ?? [1, 1, 1, 1],
		intensity: f("_TintColorIntensity", 1),
		alpha: f("_TintColorAlpha", 1),
		mainAsAlpha: f("_UseMainTexAsAlpha", 0) !== 0,
		noVertexColor: false,
		mainUvSet: uvSet(m.colors._MainTexUVWeights, f("_MainUVSet", 0)),
		mainSpeed: c("_MainTexUVSpeed"),
		mainRotate: m.colors._MainTexUVRotateMat ?? [1, 0, 0, 1],
		disturb: [
			f("_DisturbUIntensity1", 0) * follows,
			f("_DisturbVIntensity1", 0) * follows,
		],
		blendTint: blends ? blendTint({ ...m, floats: { _UseBlend: 1 } }) : null,
		fresnel:
			f("_UseFresnel", 0) !== 0 && m.keywords.includes("_USE_FRESNEL")
				? {
						color: c("_FresnelColor").slice(0, 3) as [number, number, number],
						power: f("_FresnelPower", 1),
						bias: f("_FresnelBias", 0),
						flip: f("_FresnelFlip", 0) > 0.5,
						opacity: f("_FresnelAffectOpacity", 0),
					}
				: null,
		dissolve: null,
		offset: null,
		samples,
	};
}

/** The settings of a prop's effect material, or null for a shader not rebuilt. */
export function propParams(m: EffectMaterial): MaterialParams | null {
	// No clip moves a prop's dissolve, and cut at the progress its material
	// rests at, a mesh loses most of what reference renders show of it.
	if (m.shader === EFFECT_SHADER) {
		const params = materialParams(m);
		// A prop's mesh is written with X turned over, normals and all; the
		// material's own direction is still the game's.
		const offset = params.offset && {
			...params.offset,
			dir: [
				-params.offset.dir[0],
				params.offset.dir[1],
				params.offset.dir[2],
			] as [number, number, number],
		};
		return { ...params, dissolve: null, offset };
	}
	if (m.shader === LEGACY_EFFECT_SHADER) return legacyParams(m);
	return null;
}

export function texturesOf(
	m: EffectMaterial,
	params: MaterialParams,
	loaded: Record<string, Texture>,
): MaterialTextures {
	const pick = (slot: string | undefined) => {
		const texture = slot ? loaded[slot] : undefined;
		const entry = slot ? m.textures[slot] : undefined;
		if (!texture || !entry) return null;
		const st: Vec4 = [
			entry.scale?.x ?? 1,
			entry.scale?.y ?? 1,
			entry.offset?.x ?? 0,
			entry.offset?.y ?? 0,
		];
		return { texture, st };
	};
	const find = (use: SampleParams["use"]) =>
		params.samples.find((s) => s.use === use)?.slot;
	const main = pick("_MainTex");
	return {
		main: main?.texture ?? null,
		mainST: main?.st ?? [1, 1, 0, 0],
		disturb: pick(find("disturb")),
		masks: params.samples
			.filter((s) => s.use === "mask")
			.map((s) => pick(s.slot)),
		blend: params.blendTint ? pick(find("blend")) : null,
		dissolve: params.dissolve ? pick(find("dissolve")) : null,
		offset: params.offset ? pick("_OffsetTex") : null,
		offsetMask: params.offset?.mask ? pick("_OffsetMaskTex") : null,
	};
}

/**
 * The effect material for a prop mesh's own material, or null when it
 * cannot draw: a shader not rebuilt, or a main texture without pixels.
 */
export function propEffectMaterial(
	source: Material,
	mesh: Mesh,
): ShaderMaterial | null {
	const extras = extrasOf(source);
	if (!extras) return null;
	const settings = asEffectMaterial(source.name, extras);
	const params = propParams(settings);
	if (!params) return null;
	const loaded = dataTexturesOf(source);
	if (settings.textures._MainTex && !loaded._MainTex) return null;
	const geometry = mesh.geometry;
	const draw: DrawOptions = {
		mode: 6,
		localAligned: false,
		tiles: [1, 1],
		lengthScale: 1,
		velocityScale: 0,
		pivot: [0, 0, 0],
		vertexColors: Boolean(geometry.getAttribute("color")),
		secondUv: Boolean(geometry.getAttribute("uv1")),
		normals: Boolean(geometry.getAttribute("normal")),
		gltfUv: true,
	};
	const material = effectMaterial(
		params,
		texturesOf(settings, params, loaded),
		draw,
	);
	material.name = `fx:${source.name}`;
	material.userData.queue = params.queue;
	// What disposal finds the textures by.
	material.userData[NPR_TEXTURES_KEY] = loaded;
	return material;
}

function depthOnly(source: Material): MeshBasicMaterial {
	const material = new MeshBasicMaterial({ name: `depth:${source.name}` });
	material.colorWrite = false;
	return material;
}

function isDepthOnly(material: Material): boolean {
	return extrasOf(material)?.shader === DEPTH_ONLY_SHADER;
}

/**
 * Gives every effect-shader mesh under a prop its material and returns the
 * ones that draw with time, for `setPropEffectTime`. A mesh that cannot
 * be drawn is hidden. A depth-only mesh shows when another mesh of its
 * shape does.
 */
export function dressEffectMeshes(root: Object3D): ShaderMaterial[] {
	const drawn: ShaderMaterial[] = [];
	const depth: Mesh[] = [];
	const shown = new Set<Object3D | null>();
	root.traverse((node) => {
		const mesh = node as Mesh;
		if (!mesh.isMesh || !mesh.visible) return;
		const source = Array.isArray(mesh.material)
			? mesh.material[0]
			: mesh.material;
		if (!source || !isVfxShader(extrasOf(source)?.shader)) return;
		if (isDepthOnly(source)) {
			depth.push(mesh);
			return;
		}
		const material = propEffectMaterial(source, mesh);
		if (!material) {
			mesh.visible = false;
			return;
		}
		mesh.material = material;
		const queue = material.userData.queue > 0 ? material.userData.queue : 3000;
		mesh.renderOrder = 100 + (queue - 3000) / 100;
		mesh.layers.set(EFFECT_LAYER);
		markHelper(mesh);
		drawn.push(material);
		shown.add(mesh.parent);
	});
	for (const mesh of depth) {
		if (!shown.has(mesh.parent)) {
			mesh.visible = false;
			continue;
		}
		const source = mesh.material as Material;
		mesh.material = depthOnly(source);
		// Before the colour of the same shape, after everything opaque.
		mesh.renderOrder = 99;
		mesh.layers.set(EFFECT_LAYER);
		markHelper(mesh);
	}
	return drawn;
}

/**
 * Fades a prop's effect materials: `alpha` (see `decoTint`) times the alpha
 * of each one's own tint.
 */
export function setPropEffectTint(
	materials: ShaderMaterial[],
	alpha: number,
): boolean {
	let changed = false;
	for (const material of materials) {
		const tint = material.uniforms.uTint.value;
		material.userData.tintAlpha ??= tint.w;
		const next = material.userData.tintAlpha * alpha;
		if (tint.w !== next) {
			tint.w = next;
			changed = true;
		}
	}
	return changed;
}

/** Moves the scrolling textures of a prop's effect materials to a time. */
export function setPropEffectTime(
	materials: ShaderMaterial[],
	time: number,
): boolean {
	let changed = false;
	for (const material of materials) {
		if (material.uniforms.uTime.value !== time) {
			material.uniforms.uTime.value = time;
			changed = true;
		}
	}
	return changed;
}
