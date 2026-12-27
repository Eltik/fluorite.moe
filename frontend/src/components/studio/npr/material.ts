/**
 * Builds the in-game look for `HGRP/CharacterNPR*` materials: one
 * ShaderMaterial whose defines and uniforms come from the glTF material and
 * its `extras`. Eyes (`_Eye`) are unlit. Data textures the exporter has not
 * embedded degrade to their documented fallbacks.
 */
import {
	Color,
	CustomBlending,
	type Material,
	MeshBasicMaterial,
	type MeshStandardMaterial,
	OneFactor,
	OneMinusSrcAlphaFactor,
	ShaderMaterial,
	type Texture,
	Vector2,
	Vector4,
} from "three";
import {
	alphaTestOf,
	colorOf,
	dataTextureOf,
	flagOf,
	floatOf,
	hasSlot,
	isFurCard,
	type MaterialExtras,
	type NprKind,
	vectorOf,
} from "@/components/studio/npr/extras";
import {
	createFaceUniforms,
	type FaceFrame,
	type FaceUniforms,
} from "@/components/studio/npr/face-frame";
import {
	addLightUniforms,
	EYE_GAIN,
	rigUniforms,
	shadowUniforms,
} from "@/components/studio/npr/rig";
import {
	NPR_FRAGMENT,
	NPR_VERTEX,
	TONE_CURVE_GLSL,
} from "@/components/studio/npr/shaders";
import {
	blackTexture,
	fallbackHairSpecRamp,
	fallbackRamp,
	placeholderTexture,
} from "@/components/studio/npr/textures";

/**
 * Any of these non-zero keeps cloth off the stylized PBR path. A clear coat
 * is not one of them: it is a layer over a PBR base, and without the base
 * the metal under it (a sheath's fittings, a pommel) renders as bare albedo.
 */
const PBR_EXCLUDES = [
	"_SilkStockings",
	"_Pantyhose",
	"_UseAnisotropy",
	"_UseSpecRampMap",
	"_EnableRealisticLighting",
	"_UseCharacterErosion",
	"_UsePuppet",
	"_UsePuppetProceduralDCurve",
	"_UseCharacterFur",
	"_EnableStylizedFresnel",
	"_UseUV2Color",
];

/**
 * Saturation of a face's lit skin. Faces come out paler than Warfarin
 * Studio's by about 2 chroma on chr_0035_liino, chr_0005_chen and
 * chr_0004_pelica alike; this is where the three meet it. Body skin is left
 * alone: it is within half a chroma already.
 */
export const FACE_SATURATION = 1.22;

/**
 * Light on body skin, over the face's. Bodies come out darker than Warfarin
 * Studio's while faces do not: by 1.4 L* across twelve operators and 1.8 to
 * 2.4 on chr_0035_liino, chr_0005_chen and chr_0004_pelica. Measured, like
 * the key light gains.
 */
export const BODY_LIGHT = 1.05;

/**
 * How bright the stocking's sheen is at a grazing angle, as a share of the
 * material's dry colour. Measured against Warfarin Studio with the parity
 * harness on chr_0035_liino, whose stockings have the specular intensity
 * below; a material with less gets proportionally less.
 */
export const STOCKING_SHEEN = 0.36;
export const STOCKING_SHEEN_SPECULAR = 4;
/**
 * How far the sheen is pulled from the dry colour toward its own grey: the
 * game's blue-grey reads too blue over the little skin the weave lets
 * through. Same measurement.
 */
export const STOCKING_SHEEN_GREY = 0.5;
/**
 * How far an advanced stocking (the kind with a mask) hides the skin seen
 * square on; same measurement. Plain stockings have no mask and use the
 * material's own minimum and maximum instead.
 */
export const STOCKING_COVER = 1;

/**
 * How strongly a parallax material's inner colour lifts its surface.
 * Measured against Warfarin Studio with the parity harness on chr_0035_liino.
 */
export const PARALLAX_GLOW = 0.02;

export interface NprUserData {
	npr: true;
	/** Present on skin materials that drive the SDF face shadow. */
	face?: FaceUniforms;
}

/** Whether a skin material wants the head axes computed for its mesh. */
export function wantsFaceFrame(extras: MaterialExtras): boolean {
	return flagOf(extras, "_UseSDFLightmap") && hasSlot(extras, "_SDFLightmap");
}

/**
 * Whether a surface writes depth. One the Studio blends follows the game's
 * material: without it the far side of Minghe's sleeve draws over the near
 * side in patches. Anything else keeps what the model says.
 */
export function depthWriteOf(
	source: { depthWrite: boolean },
	extras: MaterialExtras | null,
	blended: boolean,
): boolean {
	if (!blended || floatOf(extras, "_SurfaceType", 0) !== 1) {
		return source.depthWrite;
	}
	return floatOf(extras, "_ZWrite", source.depthWrite ? 1 : 0) !== 0;
}

/**
 * Whether a material darkens under the cast shadow map. A carried item or a
 * prop takes none, its own included: against Warfarin Studio, an arm throws
 * no shadow on Ardelia's sheep or on Chen's blade. It still casts.
 */
export function takesCastShadow(materialName: string): boolean {
	return !/^M_(wpn|item)_/.test(materialName);
}

/** A 2D-unwrapped 3D LUT is an N×N² strip. */
function lutSize(lut: Texture): number | null {
	const img = lut.image as { width?: number; height?: number } | undefined;
	if (!img?.width || !img.height) return null;
	return img.width === img.height * img.height ? img.height : null;
}

export function createNprMaterial(
	source: Material,
	kind: NprKind,
	extras: MaterialExtras,
	face: FaceFrame | null,
): ShaderMaterial {
	const s = source as MeshStandardMaterial;
	const f = (name: string, fallback: number) => floatOf(extras, name, fallback);
	const on = (name: string) => flagOf(extras, name);
	const tex = (slot: string) => dataTextureOf(source, slot);
	const map: Texture | null = s.map ?? null;

	// Hair is ramp-shaded even when the material names no ramp of its own: it
	// takes the common hair ramp.
	const ownRamp = on("_UseDiffRampMap") ? tex("_DiffRampMap") : null;
	const wantsRamp =
		kind === "hair" ||
		(on("_UseDiffRampMap") && hasSlot(extras, "_DiffRampMap"));
	// A ramp switched on with no texture assigned reads the engine's white
	// default: lit everywhere (Ardelia's sheep, flat and pale in Warfarin Studio).
	const unassignedRamp =
		kind === "cloth" &&
		on("_UseDiffRampMap") &&
		!hasSlot(extras, "_DiffRampMap");
	const diffRamp =
		ownRamp ??
		(wantsRamp
			? fallbackRamp(kind)
			: unassignedRamp
				? placeholderTexture()
				: null);
	const specRamp = on("_UseSpecRampMap")
		? (tex("_SpecRampMap") ??
			(kind === "hair" && hasSlot(extras, "_SpecRampMap")
				? fallbackHairSpecRamp()
				: null))
		: null;
	// The slot can hold a map left over from the material this one was copied
	// from (Whiten's fur hat carries Pelica's cloth map): the switch says
	// whether it is read.
	const usesP = kind !== "skin" && on("_UseMetallicGlossMap");
	const pMap = usesP ? tex("_MetallicGlossMap") : null;
	// A declared but missing P map falls back to the material constants.
	const pConst = usesP && !pMap && hasSlot(extras, "_MetallicGlossMap");
	const useMetalGloss = pMap !== null || pConst;
	const sdf =
		kind === "skin" && face && on("_UseSDFLightmap")
			? tex("_SDFLightmap")
			: null;
	const faceFlat = kind === "skin" && face && on("_UseSDFLightmap") && !sdf;
	const sdfMask = sdf ? tex("_SDFMask") : null;
	const highlight = sdf ? tex("_HighlightMap") : null;
	const lut = on("_UseShadowLutTex") ? tex("_ShadowLutTex") : null;
	const lutN = lut ? lutSize(lut) : null;
	const pbrCloth =
		kind === "cloth" &&
		!diffRamp &&
		PBR_EXCLUDES.every((name) => f(name, 0) === 0);
	// Cloth with a specular ramp but no diffuse one, and no anisotropy: the
	// two-tone fallback leaves it 12 to 15 L* light against Warfarin Studio
	// (Pelica's tights, Yvonne's trousers), the PBR path's diffuse is within
	// 3. Anisotropic cloth measures the other way round and keeps two tones.
	const softUnramped =
		kind === "cloth" &&
		!diffRamp &&
		!pbrCloth &&
		on("_UseSpecRampMap") &&
		!on("_UseAnisotropy");
	const emissionMap =
		kind === "cloth" && on("_UseEmission")
			? (tex("_EmissionMap") ?? s.emissiveMap ?? null)
			: null;

	// Plain stockings ship no mask: the whole material is fabric, which is
	// what a mask of 0 says.
	const stockMask =
		kind === "cloth" && on("_SilkStockings")
			? (tex("_SilkStockingsMask") ?? blackTexture())
			: null;

	// The hair's shine band: the split normal map's alpha runs along each
	// strand of the fringe, the line map breaks the band into streaks.
	const hairShift =
		kind === "hair" && specRamp && on("_UseSpecBumpMap")
			? tex("_SplitNormalMap")
			: null;
	const hairLine = hairShift && on("_UseLineMap") ? tex("_LineMap") : null;

	const normalMap = s.normalMap ?? null;

	// The moving layer under a glossy shell (its flow texture is a VFX asset
	// the exporter leaves out); its colour still lifts the surface.
	const parallax =
		pbrCloth && on("_UseParallax")
			? (colorOf(extras, "_ParallaxColor")?.color ?? null)
			: null;

	// Unity alpha-blended surfaces with premultiplied output.
	const premulBlend =
		f("_SurfaceType", 0) === 1 &&
		f("_SrcBlend", 1) === 1 &&
		f("_DstBlend", 0) === 10;
	const alphaPremul = f("_AlphaPremultiply", 0);
	const transparent = s.transparent || premulBlend;
	const alphaTest = alphaTestOf(source, extras);
	const extraAlpha = isFurCard(source, extras) ? tex("_ExtraAlphaMask") : null;

	// Dyed fur: the base map is a shared strand texture, often under a black
	// base colour, and the colour comes from the dye map.
	const furDye =
		on("_UseCharacterFur") && on("_FurDyeEnable") ? tex("_FurDyeMap") : null;

	const defines: Record<string, string> = {};
	defines[`NPR_${kind.toUpperCase()}`] = "";
	if (map) defines.HAS_MAP = "";
	if (normalMap) defines.NORMAL_MAP = "";
	if (alphaTest > 0) defines.ALPHA_TEST = "";
	if (transparent) defines.TRANSPARENT = "";
	if (diffRamp) defines.USE_DIFF_RAMP = "";
	if (specRamp) defines.USE_SPEC_RAMP = "";
	if (pMap) defines.HAS_P_MAP = "";
	if (pConst) defines.P_CONST = "";
	if (useMetalGloss) defines.USE_METAL_GLOSS = "";
	if (sdf) defines.FACE_SDF = "";
	if (faceFlat) defines.FACE_FLAT = "";
	if (sdfMask) defines.SDF_MASK = "";
	if (highlight) defines.HIGHLIGHT = "";
	if (lut && lutN) defines.SHADOW_LUT = "";
	if (pbrCloth) defines.PBR_CLOTH = "";
	if (softUnramped) defines.SOFT_UNRAMPED = "";
	if (emissionMap) defines.EMISSION = "";
	if (premulBlend && alphaPremul === 1) defines.PREMUL = "";
	if (stockMask) defines.STOCKINGS = "";
	if (parallax) defines.PARALLAX = "";
	if (hairShift) defines.HAIR_BAND = "";
	if (hairLine) defines.HAIR_LINE = "";
	if (extraAlpha) defines.EXTRA_ALPHA = "";
	if (furDye) defines.FUR_DYE = "";

	const baseColor = colorOf(extras, "_BaseColor");
	const emission = colorOf(extras, "_EmissionColor");
	const highlightVec = vectorOf(extras, "_HighlightMapVector");
	const faceUniforms = face ? createFaceUniforms() : null;
	const fill = placeholderTexture();

	const material = new ShaderMaterial({
		name: `${source.name || "material"} (npr)`,
		vertexShader: NPR_VERTEX,
		fragmentShader: NPR_FRAGMENT,
		defines,
		uniforms: {
			uMap: { value: map ?? fill },
			uBaseColor: {
				value: baseColor?.color ?? s.color?.clone() ?? new Color(1, 1, 1),
			},
			uOpacity: { value: (s.opacity ?? 1) * (baseColor?.alpha ?? 1) },
			uAlphaTest: { value: alphaTest },
			uExtraAlpha: { value: extraAlpha ?? fill },
			uFurDye: { value: furDye ?? fill },
			uFurDyeIntensity: { value: f("_FurDyeIntensity", 1) },
			uDiffRamp: { value: diffRamp ?? fill },
			uSpecRamp: { value: specRamp ?? fill },
			uMetalGloss: { value: pMap ?? fill },
			uPbrConst: {
				value:
					on("_UseMetallicGlossMap") && pMap
						? new Vector4(1, 1, 1, 1)
						: new Vector4(
								f("_Metallic", 0),
								f("_Specular", 1),
								1,
								f("_Smoothness", 0.5),
							),
			},
			uSdf: { value: sdf ?? fill },
			uSdfMask: { value: sdfMask ?? fill },
			uShadowLut: { value: lut ?? fill },
			uLutSize: { value: lutN ?? 1 },
			uShadowBrightness: { value: f("_ShadowColorBrightness", 0.5) },
			uShadowSaturation: { value: f("_ShadowColorSaturation", 1) },
			uSpecular: { value: f("_Specular", 1) },
			uRimEnable: { value: kind === "skin" ? 0 : 1 },
			uSkinSaturation: { value: sdf || faceFlat ? FACE_SATURATION : 1 },
			uSkinLight: {
				value: kind === "skin" && !sdf && !faceFlat ? BODY_LIGHT : 1,
			},
			uSdfRimColor: {
				value: colorOf(extras, "_SDFRimColor")?.color ?? new Color(1, 1, 1),
			},
			uSkinRimOffScale: { value: f("_SkinRimOffScale", 1) },
			uFaceRimOffScale: { value: f("_FaceRimOffScale", 1) },
			uHighlightMap: { value: highlight ?? fill },
			uHighlightVec: {
				value: highlightVec
					? new Vector2(highlightVec[0], highlightVec[1])
					: new Vector2(),
			},
			...(faceUniforms ?? createFaceUniforms()),
			uAlphaPremul: { value: alphaPremul },
			uEmissionMap: { value: emissionMap ?? fill },
			uNormalMap: { value: normalMap },
			uNormalScale: { value: f("_BumpScale", 1) },
			uParallaxGlow: {
				value: (parallax?.clone() ?? new Color(0, 0, 0)).multiplyScalar(
					PARALLAX_GLOW,
				),
			},
			uShadowReceive: { value: takesCastShadow(source.name) ? 1 : 0 },
			uEmissionColor: {
				value: (emission?.color ?? new Color(0, 0, 0)).multiplyScalar(
					f("_EmissionBrightness", 1),
				),
			},
			uHairShift: { value: hairShift ?? fill },
			uHairLine: { value: hairLine ?? fill },
			uHairLineK: { value: f("_LineIntensity", 0.5) },
			uStockMask: { value: stockMask ?? fill },
			uStockColor: {
				value:
					colorOf(extras, "_SilkStockingsColor")?.color ?? new Color(0, 0, 0),
			},
			uStockSheen: { value: stockingSheen(extras) },
			uStockAffect: {
				value: on("_SilkStockingsAdvance")
					? new Vector2(
							STOCKING_COVER,
							Math.max(STOCKING_COVER, 1 - f("_SilkStockingsMinAffect", 0.05)),
						)
					: new Vector2(
							f("_SilkStockingsMinAffect", 0),
							f("_SilkStockingsMaxAffect", 0.9),
						),
			},
			uLightDir: rigUniforms.uLightDir,
			uLightColor:
				kind === "hair" ? rigUniforms.uHairLightColor : rigUniforms.uLightColor,
			uSkinLightColor: rigUniforms.uSkinLightColor,
			uShadowTint:
				kind === "skin" ? rigUniforms.uSkinShadowTint : rigUniforms.uShadowTint,
			uRangeBias: rigUniforms.uRangeBias,
			uEnvMul: rigUniforms.uEnvMul,
			uEnvShadowMul: rigUniforms.uEnvShadowMul,
			uRimColor: rigUniforms.uRimColor,
			uRimWidth: rigUniforms.uRimWidth,
			uSpecStrength: rigUniforms.uSpecStrength,
			...addLightUniforms,
			...shadowUniforms,
		},
		side: s.side,
		transparent,
		depthTest: s.depthTest,
		depthWrite: depthWriteOf(s, extras, transparent),
	});
	if (premulBlend) {
		material.blending = CustomBlending;
		material.blendSrc = OneFactor;
		material.blendDst = OneMinusSrcAlphaFactor;
		material.premultipliedAlpha = true;
	} else {
		material.blending = s.blending;
	}
	// An alpha-blended, premultiplied, fully transparent tint with no map
	// draws nothing in-game.
	if (
		f("_SurfaceType", 0) === 1 &&
		alphaPremul === 1 &&
		(baseColor?.alpha ?? 1) === 0 &&
		!map
	) {
		material.visible = false;
	}
	const data: NprUserData = { npr: true };
	if (faceUniforms) data.face = faceUniforms;
	material.userData = data;
	return material;
}

/**
 * Unlit albedo through the game's tone curve. This is both the iris / brow
 * look in toon mode and, with `exposure`, the whole character in the
 * Standard mode (the game's menu renders no lighting there either, only the
 * tone curve over the base colour).
 */
export function createUnlitMaterial(
	source: Material,
	options: { exposure?: boolean } = {},
): MeshBasicMaterial {
	const s = source as MeshStandardMaterial;
	const exposure = options.exposure === true;
	const material = new MeshBasicMaterial({
		name: `${source.name || "material"} (${exposure ? "flat" : "eye"})`,
		map: s.map ?? null,
		color: s.color?.clone() ?? new Color(1, 1, 1),
		alphaTest: s.alphaTest,
		transparent: s.transparent,
		opacity: s.opacity,
		side: s.side,
		depthWrite: depthWriteOf(
			s,
			(source.userData ?? null) as MaterialExtras | null,
			s.transparent,
		),
		// The renderer's tone mapping is bypassed; the curve below is applied
		// instead. With `toneMapped` off three omits its exposure declaration,
		// so it is declared here; the renderer still uploads the value.
		toneMapped: false,
	});
	const input = exposure
		? "gl_FragColor.rgb * toneMappingExposure"
		: "gl_FragColor.rgb";
	const declare = exposure ? "uniform float toneMappingExposure;\n" : "";
	material.onBeforeCompile = (shader) => {
		shader.fragmentShader = shader.fragmentShader
			.replace(
				"#include <common>",
				`#include <common>\n${declare}${TONE_CURVE_GLSL}`,
			)
			.replace(
				"#include <tonemapping_fragment>",
				`gl_FragColor.rgb = nprToneMap(${input});`,
			);
	};
	material.customProgramCacheKey = () => (exposure ? "npr-flat" : "npr-eye");
	return material;
}

/** Iris and brows: unlit, through the same tone curve. */
export function createEyeMaterial(source: Material): MeshBasicMaterial {
	const material = createUnlitMaterial(source);
	material.color.multiplyScalar(EYE_GAIN);
	return material;
}

function stockingSheen(extras: MaterialExtras): Color {
	const dry =
		colorOf(extras, "_SilkStockingsDryColor")?.color ?? new Color(1, 1, 1);
	const grey = dry.r * 0.2126 + dry.g * 0.7152 + dry.b * 0.0722;
	return dry
		.lerp(new Color(grey, grey, grey), STOCKING_SHEEN_GREY)
		.multiplyScalar(
			STOCKING_SHEEN *
				Math.min(
					1,
					floatOf(
						extras,
						"_SilkStockingsSpecularInt",
						STOCKING_SHEEN_SPECULAR,
					) / STOCKING_SHEEN_SPECULAR,
				),
		);
}

export function isNprMaterial(material: Material): material is ShaderMaterial {
	return (material.userData as Partial<NprUserData>).npr === true;
}
