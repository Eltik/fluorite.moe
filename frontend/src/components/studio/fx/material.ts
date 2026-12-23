/**
 * The material particles and trails of an effect draw with: the game's
 * effect shader (`HGRP/Effect/VFXBaseV2`) rebuilt from its settings, since
 * its program is not readable. Covered: main texture with tint, scroll,
 * turn and custom-data scroll, one disturb texture, two masks, a blend
 * texture, a dissolve texture, the three blend modes. Which custom-data
 * component moves which texture is read off how the game's effects pair
 * them: x the main texture, y the masks, z the dissolve (and how far it has
 * eaten in), w the disturb. Two formulas are not in the data and are chosen
 * by how reference renders of the same clips look: the blend texture lays
 * over the main colour by its own alpha, and the dissolve keeps what its
 * texture has above the progress, with the edge the material gives (its
 * schedule offset is not used). Not covered: soft blending against the
 * scene depth, fresnel, vertex offset.
 */
import {
	BackSide,
	CustomBlending,
	DoubleSide,
	DstColorFactor,
	FrontSide,
	OneFactor,
	OneMinusSrcAlphaFactor,
	ShaderMaterial,
	type Texture,
	Vector2,
	Vector3,
	Vector4,
	ZeroFactor,
} from "three";
import type { MaterialParams } from "@/lib/fx/effect";

/** How a system's particles are laid out; 5 is a trail ribbon. */
export type DrawMode = 0 | 1 | 2 | 3 | 4 | 5;

export interface DrawOptions {
	mode: DrawMode;
	/** Billboards lie in the emitter's plane instead of facing the view. */
	localAligned: boolean;
	tiles: [number, number];
	lengthScale: number;
	velocityScale: number;
	pivot: [number, number, number];
	/** Whether the geometry carries its own vertex colours. */
	vertexColors: boolean;
	/** Whether the geometry carries a second UV set. */
	secondUv: boolean;
}

type ST = [number, number, number, number];

export interface MaterialTextures {
	main: Texture | null;
	mainST: ST;
	disturb: { texture: Texture; st: ST } | null;
	/** In the order of the material's mask samples. */
	masks: ({ texture: Texture; st: ST } | null)[];
	blend: { texture: Texture; st: ST } | null;
	dissolve: { texture: Texture; st: ST } | null;
}

const VERTEX = /* glsl */ `
uniform vec2 uTiles;
uniform float uLengthScale;
uniform float uVelocityScale;
uniform vec3 uPivot;

#if FX_MODE == 5
attribute vec3 aTangent;
attribute float aSide;
attribute vec4 aColor;
#else
attribute vec3 iPos;
attribute vec3 iSize;
attribute vec3 iRot;
attribute vec4 iColor;
attribute vec3 iVel;
attribute float iFrame;
attribute vec4 iCustom;
#endif
#ifdef FX_VERTEX_COLORS
attribute vec4 color;
#endif
#ifdef FX_SECOND_UV
attribute vec2 uv1;
#endif

varying vec2 vUv;
varying vec2 vUv2;
varying vec4 vColor;
varying vec4 vCustom;

vec2 turned(vec2 p, float angle) {
	float c = cos(angle);
	float s = sin(angle);
	return vec2(p.x * c + p.y * s, p.y * c - p.x * s);
}

void main() {
	float scale = length(modelMatrix[0].xyz);
	vec4 mv;
#if FX_MODE == 5
	mv = modelViewMatrix * vec4(position, 1.0);
	vec3 along = (modelViewMatrix * vec4(aTangent, 0.0)).xyz;
	vec3 across = cross(along, mv.xyz);
	float len = length(across);
	if (len > 1e-8) mv.xyz += (across / len) * aSide * scale;
	vColor = aColor;
	vCustom = vec4(0.0);
	vUv = uv;
#else
	vec2 corner = position.xy + uPivot.xy;
	vColor = iColor;
	vCustom = iCustom;
	vec2 cell = vec2(mod(iFrame, uTiles.x), floor(iFrame / uTiles.x));
	vUv = (uv + vec2(cell.x, uTiles.y - 1.0 - cell.y)) / uTiles;
#if FX_MODE == 4
	vec3 p = position * iSize;
	// Unity turns about Z, then X, then Y.
	p.xy = vec2(p.x * cos(iRot.z) - p.y * sin(iRot.z), p.x * sin(iRot.z) + p.y * cos(iRot.z));
	p.yz = vec2(p.y * cos(iRot.x) - p.z * sin(iRot.x), p.y * sin(iRot.x) + p.z * cos(iRot.x));
	p.zx = vec2(p.z * cos(iRot.y) - p.x * sin(iRot.y), p.z * sin(iRot.y) + p.x * cos(iRot.y));
	mv = modelViewMatrix * vec4(iPos + p, 1.0);
#elif FX_MODE == 1
	mv = modelViewMatrix * vec4(iPos, 1.0);
	vec3 flight = (modelViewMatrix * vec4(iVel, 0.0)).xyz;
	float speed = length(flight) / max(scale, 1e-6);
	vec3 dir = speed > 1e-5 ? normalize(flight) : vec3(0.0, 1.0, 0.0);
	vec3 side = cross(dir, normalize(mv.xyz));
	float sideLen = length(side);
	side = sideLen > 1e-6 ? side / sideLen : vec3(1.0, 0.0, 0.0);
	float stretch = iSize.x * uLengthScale + speed * uVelocityScale;
	mv.xyz += (dir * (corner.x - 0.5) * stretch + side * corner.y * iSize.y) * scale;
#elif FX_MODE == 2
	vec2 q = turned(corner, iRot.z) * iSize.xy;
	mv = modelViewMatrix * vec4(iPos + vec3(q.x, 0.0, q.y), 1.0);
#elif FX_MODE == 3
	vec2 q = turned(corner, iRot.z) * iSize.xy * scale;
	mv = modelViewMatrix * vec4(iPos, 1.0);
	mv.xyz += vec3(q.x, 0.0, 0.0) + normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz) * q.y;
#else
	vec2 q = turned(corner, iRot.z) * iSize.xy;
#ifdef FX_LOCAL_ALIGNED
	mv = modelViewMatrix * vec4(iPos + vec3(q, 0.0), 1.0);
#else
	mv = modelViewMatrix * vec4(iPos, 1.0);
	mv.xy += q * scale;
#endif
#endif
#endif
	// The game's particle colours are sRGB; the scene, and a mesh's own
	// vertex colours, are linear.
	vColor.rgb = pow(max(vColor.rgb, 0.0), vec3(2.2));
#ifdef FX_VERTEX_COLORS
	vColor *= color;
#endif
#ifdef FX_SECOND_UV
	vUv2 = uv1;
#else
	vUv2 = vUv;
#endif
	gl_Position = projectionMatrix * mv;
}
`;

const FRAGMENT = /* glsl */ `
uniform float uTime;
uniform vec2 uResolution;
uniform vec4 uTint;
uniform float uIntensity;
uniform float uAlpha;
uniform sampler2D uMain;
uniform vec4 uMainST;
uniform vec4 uMainSpeed;
uniform vec4 uMainRotate;
uniform int uMainUvSet;
#ifdef FX_DISTURB
uniform sampler2D uDisturb;
uniform vec4 uDisturbST;
uniform vec4 uDisturbSpeed;
uniform vec2 uDisturbAmount;
uniform int uDisturbUvSet;
#endif
#ifdef FX_MASK0
uniform sampler2D uMask0;
uniform vec4 uMask0ST;
uniform vec4 uMask0Speed;
uniform int uMask0UvSet;
uniform float uMask0AsAlpha;
#endif
#ifdef FX_MASK1
uniform sampler2D uMask1;
uniform vec4 uMask1ST;
uniform vec4 uMask1Speed;
uniform int uMask1UvSet;
uniform float uMask1AsAlpha;
#endif
#ifdef FX_BLENDTEX
uniform sampler2D uBlend;
uniform vec4 uBlendST;
uniform vec4 uBlendSpeed;
uniform int uBlendUvSet;
uniform float uBlendAsAlpha;
uniform vec3 uBlendTint;
#endif
#ifdef FX_DISSOLVE
uniform sampler2D uDissolve;
uniform vec4 uDissolveST;
uniform vec4 uDissolveSpeed;
uniform int uDissolveUvSet;
uniform vec2 uDissolveEdge;
#endif

varying vec2 vUv;
varying vec2 vUv2;
varying vec4 vColor;
varying vec4 vCustom;

vec2 uvOf(int set) {
	if (set == 1) return vUv2;
	if (set == 2) {
		vec2 c = vUv - 0.5;
		return vec2(length(c) * 2.0, atan(c.y, c.x) / 6.2831853 + 0.5);
	}
	if (set == 3) return gl_FragCoord.xy / uResolution;
	return vUv;
}

// Textures load top row first; the game's V runs up.
vec4 sampleAt(sampler2D map, vec2 uv) {
	return texture2D(map, vec2(uv.x, 1.0 - uv.y));
}

vec2 placed(int set, vec4 st, vec4 speed, float custom) {
	return uvOf(set) * st.xy + st.zw + speed.xy * uTime + speed.zw * custom;
}

void masked(vec4 mask, float asAlpha, inout vec3 rgb, inout float alpha) {
	if (asAlpha > 0.5) {
		alpha *= mask.r;
	} else {
		rgb *= mask.rgb;
		alpha *= mask.a;
	}
}

void main() {
	vec2 uv = placed(uMainUvSet, uMainST, uMainSpeed, vCustom.x);
	vec2 c = uv - 0.5;
	uv = vec2(dot(uMainRotate.xy, c), dot(uMainRotate.zw, c)) + 0.5;
#ifdef FX_DISTURB
	float push = sampleAt(uDisturb, placed(uDisturbUvSet, uDisturbST, uDisturbSpeed, vCustom.w)).r - 0.5;
	uv += push * uDisturbAmount;
#endif
#ifdef FX_HAS_MAIN
	vec4 base = sampleAt(uMain, uv);
#else
	vec4 base = vec4(1.0);
#endif
#ifdef FX_MAIN_AS_ALPHA
	float alpha = base.r;
#else
	float alpha = base.a;
#endif
	vec3 rgb = base.rgb;
#ifdef FX_MASK0
	masked(sampleAt(uMask0, placed(uMask0UvSet, uMask0ST, uMask0Speed, vCustom.y)), uMask0AsAlpha, rgb, alpha);
#endif
#ifdef FX_MASK1
	masked(sampleAt(uMask1, placed(uMask1UvSet, uMask1ST, uMask1Speed, vCustom.y)), uMask1AsAlpha, rgb, alpha);
#endif
	rgb *= uTint.rgb;
#ifdef FX_BLENDTEX
	vec4 over = sampleAt(uBlend, placed(uBlendUvSet, uBlendST, uBlendSpeed, 0.0));
	rgb = mix(rgb, over.rgb * uBlendTint, uBlendAsAlpha > 0.5 ? over.r : over.a);
#endif
#ifdef FX_DISSOLVE
	float kept = sampleAt(uDissolve, placed(uDissolveUvSet, uDissolveST, uDissolveSpeed, vCustom.z)).r;
	alpha *= clamp((kept - vCustom.z) * uDissolveEdge.x, 0.0, 1.0);
#endif
	rgb *= uIntensity * vColor.rgb;
	alpha = clamp(alpha * uTint.a * uAlpha * vColor.a, 0.0, 1.0);
#if FX_BLEND == 2
	// A factor the picture is multiplied by, not light: no tone curve, and
	// where there is nothing it stays exactly one.
	gl_FragColor = vec4(mix(vec3(1.0), clamp(rgb, 0.0, 1.0), alpha), 1.0);
	#include <colorspace_fragment>
#else
	// The colour goes through the tone curve and the encoding before it is
	// weighted by its alpha: weighted first, soft edges come out too bright.
	gl_FragColor = vec4(rgb, 1.0);
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
	gl_FragColor.rgb *= alpha;
#if FX_BLEND == 1
	gl_FragColor.a = 0.0;
#else
	gl_FragColor.a = alpha;
#endif
#endif
}
`;

const linear = (v: number) => Math.max(v, 0) ** 2.2;

/** The material for one way of drawing one effect material. */
export function effectMaterial(
	params: MaterialParams,
	textures: MaterialTextures,
	draw: DrawOptions,
): ShaderMaterial {
	const maskParams = params.samples.filter((s) => s.use === "mask");
	const disturb = params.samples.find((s) => s.use === "disturb");
	const defines: Record<string, string | number> = {
		FX_MODE: draw.mode,
		FX_BLEND: params.blend,
	};
	if (draw.localAligned) defines.FX_LOCAL_ALIGNED = "";
	if (draw.vertexColors) defines.FX_VERTEX_COLORS = "";
	if (draw.secondUv) defines.FX_SECOND_UV = "";
	if (textures.main) defines.FX_HAS_MAIN = "";
	if (params.mainAsAlpha) defines.FX_MAIN_AS_ALPHA = "";
	if (textures.disturb && disturb) defines.FX_DISTURB = "";
	const [r, g, b, a] = params.tint;
	const uniforms: ShaderMaterial["uniforms"] = {
		uTime: { value: 0 },
		uResolution: { value: new Vector2(1, 1) },
		uTiles: { value: new Vector2(...draw.tiles) },
		uLengthScale: { value: draw.lengthScale },
		uVelocityScale: { value: draw.velocityScale },
		uPivot: { value: new Vector3(...draw.pivot) },
		uTint: { value: new Vector4(linear(r), linear(g), linear(b), a) },
		uIntensity: { value: params.intensity },
		uAlpha: { value: params.alpha },
		uMain: { value: textures.main },
		uMainST: { value: new Vector4(...textures.mainST) },
		uMainSpeed: { value: new Vector4(...params.mainSpeed) },
		uMainRotate: { value: new Vector4(...params.mainRotate) },
		uMainUvSet: { value: params.mainUvSet },
		uDisturb: { value: textures.disturb?.texture ?? null },
		uDisturbST: {
			value: new Vector4(...(textures.disturb?.st ?? [1, 1, 0, 0])),
		},
		uDisturbSpeed: { value: new Vector4(...(disturb?.speed ?? [0, 0, 0, 0])) },
		uDisturbAmount: { value: new Vector2(...params.disturb) },
		uDisturbUvSet: { value: disturb?.uvSet ?? 0 },
	};
	const blend = params.samples.find((s) => s.use === "blend");
	if (textures.blend && blend && params.blendTint) {
		const [br, bg, bb] = params.blendTint;
		defines.FX_BLENDTEX = "";
		uniforms.uBlend = { value: textures.blend.texture };
		uniforms.uBlendST = { value: new Vector4(...textures.blend.st) };
		uniforms.uBlendSpeed = { value: new Vector4(...blend.speed) };
		uniforms.uBlendUvSet = { value: blend.uvSet };
		uniforms.uBlendAsAlpha = { value: blend.asAlpha ? 1 : 0 };
		uniforms.uBlendTint = {
			value: new Vector3(linear(br), linear(bg), linear(bb)),
		};
	}
	const dissolve = params.samples.find((s) => s.use === "dissolve");
	if (textures.dissolve && dissolve && params.dissolve) {
		defines.FX_DISSOLVE = "";
		uniforms.uDissolve = { value: textures.dissolve.texture };
		uniforms.uDissolveST = { value: new Vector4(...textures.dissolve.st) };
		uniforms.uDissolveSpeed = { value: new Vector4(...dissolve.speed) };
		uniforms.uDissolveUvSet = { value: dissolve.uvSet };
		uniforms.uDissolveEdge = {
			value: new Vector2(params.dissolve.sharp, params.dissolve.offset),
		};
	}
	let slot = 0;
	maskParams.forEach((mask, i) => {
		const loaded = textures.masks[i];
		if (!loaded || slot > 1) return;
		defines[`FX_MASK${slot}`] = "";
		uniforms[`uMask${slot}`] = { value: loaded.texture };
		uniforms[`uMask${slot}ST`] = { value: new Vector4(...loaded.st) };
		uniforms[`uMask${slot}Speed`] = { value: new Vector4(...mask.speed) };
		uniforms[`uMask${slot}UvSet`] = { value: mask.uvSet };
		uniforms[`uMask${slot}AsAlpha`] = { value: mask.asAlpha ? 1 : 0 };
		slot++;
	});
	const material = new ShaderMaterial({
		name: "fx",
		defines,
		vertexShader: VERTEX,
		fragmentShader: FRAGMENT,
		uniforms,
		transparent: true,
		depthWrite: params.depthWrite,
		depthTest: params.depthTest,
		// Only a mesh has sides of its own: a billboard or a ribbon is built
		// facing the view, and culling one would hide it whole.
		side:
			draw.mode !== 4
				? DoubleSide
				: params.cull === 1
					? BackSide
					: params.cull === 2
						? FrontSide
						: DoubleSide,
		blending: CustomBlending,
		blendSrc: params.blend === 2 ? DstColorFactor : OneFactor,
		blendDst: params.blend === 2 ? ZeroFactor : OneMinusSrcAlphaFactor,
	});
	material.onBeforeRender = (renderer) => {
		renderer.getDrawingBufferSize(material.uniforms.uResolution.value);
	};
	return material;
}
