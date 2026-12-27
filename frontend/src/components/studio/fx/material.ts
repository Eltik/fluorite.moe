/**
 * The material particles and trails of an effect draw with: the game's
 * effect shader (`HGRP/Effect/VFXBaseV2`) rebuilt from its settings, since
 * its program is not readable. Covered: main texture with tint, scroll,
 * turn and custom-data scroll, one disturb texture, two masks, a blend
 * texture, a dissolve texture, the three blend modes, the switch that turns
 * vertex colour off. Which custom-data component moves which texture is
 * what the shader's own property labels say: x the main texture, y every
 * other one (masks, blend, disturb, dissolve). How far the dissolve has
 * eaten in is z, which no label says: it is read off how the game's effects
 * animate it. Three formulas are not in the data and are chosen by how
 * reference renders of the same clips look. The blend texture lays over
 * the main colour by its brightness times its alpha: most are grey and
 * opaque, and by alpha alone they would replace the main colour whole. The
 * dissolve keeps what its texture has above the progress, with the edge the
 * material gives (its schedule offset is not used). The fresnel rim thins
 * the alpha after it is clamped: a material whose alpha multiplier is far
 * above one (a water ball at ten) is a rim in the reference renders, not a
 * filled disc. Colours the shader marks as gamma (tint, blend tint,
 * fresnel) are raised to linear, above one included. A main texture read
 * as alpha gives the number it stores, though the game marks it as colour.
 *
 * The game adds an effect's light in linear numbers. The stage draws into
 * a buffer of linear numbers (`npr/linear-canvas.tsx`, and the bloom pass's
 * own), and there a layer that adds is added, as in the game. It is
 * weighted as light and keeps its hue past what the screen shows: see the
 * end of the fragment shader. Drawn straight to the canvas, which holds
 * display numbers (a picture saved with a clear backdrop, a device that
 * cannot draw into half floats), plain addition would pile up on a light
 * backdrop, so there the light is laid over as a screen: exact on black
 * and where the light is strong, up to six times too strong for the
 * faintest light on a mid grey. Which of the two is picked as each layer
 * is drawn, by where it is drawn to.
 *
 * Not covered: soft blending against the scene depth, vertex offset, the
 * "Exp" threshold and intensity most materials set (what they do is not in
 * the data).
 */
import {
	BackSide,
	CustomBlending,
	DoubleSide,
	DstColorFactor,
	FrontSide,
	OneFactor,
	OneMinusDstColorFactor,
	OneMinusSrcAlphaFactor,
	ShaderMaterial,
	type Texture,
	Vector2,
	Vector3,
	Vector4,
	ZeroFactor,
} from "three";
import type { MaterialParams } from "@/lib/fx/effect";

/** How a system's particles are laid out; 5 is a trail ribbon, 6 a plain mesh. */
export type DrawMode = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface DrawOptions {
	mode: DrawMode;
	/** Billboards lie in the emitter's plane instead of facing the view. */
	localAligned: boolean;
	/** Mesh particles take the camera's axes instead of the emitter's. */
	viewAligned?: boolean;
	tiles: [number, number];
	lengthScale: number;
	velocityScale: number;
	pivot: [number, number, number];
	/** Whether the geometry carries its own vertex colours. */
	vertexColors: boolean;
	/** Whether the geometry carries a second UV set. */
	secondUv: boolean;
	/** Whether the geometry carries normals a rim light can read. */
	normals?: boolean;
	/**
	 * The geometry's V runs down, as a model's does (an effect's own shapes
	 * keep the game's, running up).
	 */
	gltfUv?: boolean;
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
	offset?: { texture: Texture; st: ST } | null;
	offsetMask?: { texture: Texture; st: ST } | null;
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
#elif FX_MODE != 6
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
#ifdef FX_NORMALS
varying vec3 vNormal;
varying vec3 vToEye;
#endif
#include <skinning_pars_vertex>

vec2 gameUv(vec2 p) {
#ifdef FX_GLTF_UV
	return vec2(p.x, 1.0 - p.y);
#else
	return p;
#endif
}

#ifdef FX_OFFSET
uniform float uTime;
uniform sampler2D uOffset;
uniform vec4 uOffsetST;
uniform vec2 uOffsetSpeed;
// xyz the material's own direction; w one when the normal is the direction.
uniform vec4 uOffsetDir;
// x how far; y one when the texture pushes both ways about its middle.
uniform vec2 uOffsetAmount;
#ifdef FX_OFFSET_MASK
uniform sampler2D uOffsetMask;
uniform vec4 uOffsetMaskST;
uniform vec2 uOffsetMaskSpeed;
uniform float uOffsetMaskPower;
#endif

vec3 pushed(vec2 at, vec3 along) {
	vec2 c = at * uOffsetST.xy + uOffsetST.zw + uOffsetSpeed * uTime;
	float by = texture2D(uOffset, vec2(c.x, 1.0 - c.y)).r;
	by = mix(by, by * 2.0 - 1.0, uOffsetAmount.y) * uOffsetAmount.x;
#ifdef FX_OFFSET_MASK
	vec2 m = at * uOffsetMaskST.xy + uOffsetMaskST.zw + uOffsetMaskSpeed * uTime;
	// Never zero: a power of zero is undefined, and a vertex without a place
	// takes its triangles with it.
	by *= pow(max(texture2D(uOffsetMask, vec2(m.x, 1.0 - m.y)).r, 1e-4), uOffsetMaskPower);
#endif
	return mix(uOffsetDir.xyz, along, uOffsetDir.w) * by;
}
#endif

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
#elif FX_MODE == 6
	vec3 transformed = position;
	vec3 objectNormal = vec3(0.0, 0.0, 1.0);
#ifdef FX_NORMALS
	objectNormal = normal;
#endif
#ifdef FX_OFFSET
	transformed += pushed(gameUv(uv), normal);
#endif
	#include <skinbase_vertex>
	#include <skinnormal_vertex>
	#include <skinning_vertex>
	mv = modelViewMatrix * vec4(transformed, 1.0);
	vColor = vec4(1.0);
	vCustom = vec4(0.0);
	vUv = gameUv(uv);
#else
	vec2 corner = position.xy + uPivot.xy;
	vColor = iColor;
	vCustom = iCustom;
	vec2 cell = vec2(mod(iFrame, uTiles.x), floor(iFrame / uTiles.x));
	vUv = (uv + vec2(cell.x, uTiles.y - 1.0 - cell.y)) / uTiles;
#if FX_MODE == 4
	vec3 p = position;
#ifdef FX_OFFSET
	// In the mesh's own units, before the particle's size and turn: the
	// amount is set against the mesh, and a particle a hundredth its size
	// would otherwise wave many times its own width.
	p += pushed(vUv, normal);
#endif
	p *= iSize;
	// Unity turns about Z, then X, then Y.
	p.xy = vec2(p.x * cos(iRot.z) - p.y * sin(iRot.z), p.x * sin(iRot.z) + p.y * cos(iRot.z));
	p.yz = vec2(p.y * cos(iRot.x) - p.z * sin(iRot.x), p.y * sin(iRot.x) + p.z * cos(iRot.x));
	p.zx = vec2(p.z * cos(iRot.y) - p.x * sin(iRot.y), p.z * sin(iRot.y) + p.x * cos(iRot.y));
#ifdef FX_NORMALS
	vec3 n = normal;
	n.xy = vec2(n.x * cos(iRot.z) - n.y * sin(iRot.z), n.x * sin(iRot.z) + n.y * cos(iRot.z));
	n.yz = vec2(n.y * cos(iRot.x) - n.z * sin(iRot.x), n.y * sin(iRot.x) + n.z * cos(iRot.x));
	n.zx = vec2(n.z * cos(iRot.y) - n.x * sin(iRot.y), n.z * sin(iRot.y) + n.x * cos(iRot.y));
#endif
#ifdef FX_VIEW_ALIGNED
	// The mesh's axes are the camera's, not its node's: right, up and away,
	// and the view looks down -Z.
	mv = modelViewMatrix * vec4(iPos, 1.0);
	mv.xyz += vec3(p.x, p.y, -p.z) * scale;
#else
	mv = modelViewMatrix * vec4(iPos + p, 1.0);
#endif
#ifdef FX_NORMALS
#ifdef FX_VIEW_ALIGNED
	vNormal = vec3(n.x, n.y, -n.z);
#else
	vNormal = normalMatrix * n;
#endif
#endif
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
#ifdef FX_NO_VERTEX_COLOR
	// A particle's colour and its fade reach the game's shader as vertex
	// colour, so the switch drops both.
	vColor = vec4(1.0);
#endif
#ifdef FX_SECOND_UV
	vUv2 = gameUv(uv1);
#else
	vUv2 = vUv;
#endif
#ifdef FX_NORMALS
#if FX_MODE == 6
	vNormal = normalMatrix * objectNormal;
#endif
	vToEye = -mv.xyz;
#endif
	gl_Position = projectionMatrix * mv;
}
`;

const FRAGMENT = /* glsl */ `
uniform float uTime;
uniform vec2 uResolution;
uniform vec4 uTint;
uniform float uIntensity;
uniform float uSavedClear;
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
uniform vec4 uDisturbRotate;
uniform vec2 uDisturbAmount;
uniform int uDisturbUvSet;
#endif
#ifdef FX_MASK0
uniform sampler2D uMask0;
uniform vec4 uMask0ST;
uniform vec4 uMask0Speed;
uniform vec4 uMask0Rotate;
uniform int uMask0UvSet;
uniform float uMask0AsAlpha;
#endif
#ifdef FX_MASK1
uniform sampler2D uMask1;
uniform vec4 uMask1ST;
uniform vec4 uMask1Speed;
uniform vec4 uMask1Rotate;
uniform int uMask1UvSet;
uniform float uMask1AsAlpha;
#endif
#ifdef FX_BLENDTEX
uniform sampler2D uBlend;
uniform vec4 uBlendST;
uniform vec4 uBlendSpeed;
uniform vec4 uBlendRotate;
uniform int uBlendUvSet;
uniform vec4 uBlendTint;
#endif
#ifdef FX_FRESNEL
uniform vec3 uFresnelColor;
// power, bias, flip, how far it replaces the alpha
uniform vec4 uFresnel;
#endif
#ifdef FX_NORMALS
varying vec3 vNormal;
varying vec3 vToEye;
#endif
#ifdef FX_DISSOLVE
uniform sampler2D uDissolve;
uniform vec4 uDissolveST;
uniform vec4 uDissolveSpeed;
uniform vec4 uDissolveRotate;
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

vec2 placed(int set, vec4 st, vec4 speed, float custom, vec4 rotate) {
	vec2 c = uvOf(set) * st.xy + st.zw + speed.xy * uTime + speed.zw * custom - 0.5;
	return vec2(dot(rotate.xy, c), dot(rotate.zw, c)) + 0.5;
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
	vec2 uv = placed(uMainUvSet, uMainST, uMainSpeed, vCustom.x, uMainRotate);
#ifdef FX_DISTURB
	float push = sampleAt(uDisturb, placed(uDisturbUvSet, uDisturbST, uDisturbSpeed, vCustom.y, uDisturbRotate)).r - 0.5;
	uv += push * uDisturbAmount;
#endif
#ifdef FX_HAS_MAIN
	vec4 base = sampleAt(uMain, uv);
#else
	vec4 base = vec4(1.0);
#endif
#ifdef FX_MAIN_AS_ALPHA
	// The number the texture stores, not the light it decodes to: decoded,
	// a mid grey is a fifth and what it draws is far fainter than the
	// reference renders.
	float alpha = pow(max(base.r, 0.0), 1.0 / 2.2);
#else
	float alpha = base.a;
#endif
	vec3 rgb = base.rgb;
#ifdef FX_MASK0
	masked(sampleAt(uMask0, placed(uMask0UvSet, uMask0ST, uMask0Speed, vCustom.y, uMask0Rotate)), uMask0AsAlpha, rgb, alpha);
#endif
#ifdef FX_MASK1
	masked(sampleAt(uMask1, placed(uMask1UvSet, uMask1ST, uMask1Speed, vCustom.y, uMask1Rotate)), uMask1AsAlpha, rgb, alpha);
#endif
	rgb *= uTint.rgb;
#ifdef FX_BLENDTEX
	vec4 over = sampleAt(uBlend, placed(uBlendUvSet, uBlendST, uBlendSpeed, vCustom.y, uBlendRotate));
	rgb = mix(rgb, over.rgb * uBlendTint.rgb, over.r * over.a * uBlendTint.a);
#endif
#ifdef FX_FRESNEL
	// What has no normals of its own (a billboard, a ribbon) faces the view.
	float facing = 1.0;
#ifdef FX_NORMALS
	facing = abs(dot(normalize(vNormal), normalize(vToEye)));
#endif
	float rim = clamp(pow(uFresnel.z > 0.5 ? facing : 1.0 - facing, uFresnel.x) + uFresnel.y, 0.0, 1.0);
#endif
#ifdef FX_DISSOLVE
	float kept = sampleAt(uDissolve, placed(uDissolveUvSet, uDissolveST, uDissolveSpeed, vCustom.y, uDissolveRotate)).r;
#if FX_MODE == 6
	// A mesh has no custom data: its clip moves the material's own progress.
	alpha *= clamp((kept - uDissolveEdge.y) * uDissolveEdge.x, 0.0, 1.0);
#else
	alpha *= clamp((kept - vCustom.z) * uDissolveEdge.x, 0.0, 1.0);
#endif
#endif
	rgb *= uIntensity * vColor.rgb;
#ifdef FX_FRESNEL
	// A light of its own, not the texture's colour made brighter.
	rgb += uFresnelColor * rim;
#endif
	alpha = clamp(alpha * uTint.a * uAlpha * vColor.a, 0.0, 1.0);
#ifdef FX_FRESNEL
	alpha *= mix(1.0, rim, uFresnel.w);
#endif
#if FX_BLEND == 2
	// A factor the picture is multiplied by, not light: no tone curve, and
	// where there is nothing it stays exactly one.
	gl_FragColor = vec4(mix(vec3(1.0), clamp(rgb, 0.0, 1.0), alpha), 1.0);
	#include <colorspace_fragment>
#elif FX_BLEND == 1
	// Light that adds is weighted by its alpha as light, before the display
	// curve: a strong layer at a low alpha is then as bright as the game's.
	// One layer past what the screen shows keeps its hue, as the reference
	// renders keep it: a clamp channel by channel turns a strong blue white.
	// (Layers that sum past it in the linear buffer do stop channel by
	// channel, when the buffer is shown.)
	vec3 lit = rgb * alpha;
	gl_FragColor = vec4(lit / max(1.0, max(lit.r, max(lit.g, lit.b))), 1.0);
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
	// Over the page behind a clear canvas only one alpha is to be had: the
	// light's least channel, a screen for white light, which never darkens.
	// (Of display numbers on the canvas, of linear ones in the buffer, where
	// it matters only over a pixel nothing else has covered.)
	// A picture saved with a clear backdrop takes the greatest instead: no
	// file holds a colour above its alpha, and light of one hue would be
	// saved white or not at all.
	float least = min(gl_FragColor.r, min(gl_FragColor.g, gl_FragColor.b));
	float most = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));
	gl_FragColor.a = mix(least, most, uSavedClear);
#else
	// A layer that covers goes through the tone curve and the encoding
	// before it is weighted by its alpha: on the canvas, weighted first,
	// soft edges come out too bright. (Into the linear buffer the encoding
	// does nothing and the weight is one of linear numbers, as the game's
	// is.) A colour brighter than the screen shows would lose
	// that excess to the clamp, so the excess is spent as weight instead,
	// up to a whole, and the hue is kept.
	float peak = max(1.0, max(rgb.r, max(rgb.g, rgb.b)));
	float weight = peak * alpha;
	gl_FragColor = vec4(rgb / peak, 1.0);
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
	gl_FragColor.rgb *= min(weight, 1.0);
	gl_FragColor.a = alpha;
#endif
}
`;

const linear = (v: number) => Math.max(v, 0) ** 2.2;

/**
 * One for every effect material while a picture with a clear backdrop is
 * being saved, zero otherwise (see the alpha of a layer that adds).
 */
export const effectCapture = { uSavedClear: { value: 0 } };

// By blend mode: cover, add, multiply, as drawn into linear numbers.
const BLEND_SRC = [OneFactor, OneFactor, DstColorFactor];
const BLEND_DST = [OneMinusSrcAlphaFactor, OneFactor, ZeroFactor];

/**
 * The factors light that adds is laid over with. Into a buffer of linear
 * numbers (`linear`) it is added. Straight to the canvas it is a screen,
 * `src * (1 - dst) + dst`: the light itself where the canvas is clear.
 */
export function addingFactors(linear: boolean): {
	src: typeof OneFactor | typeof OneMinusDstColorFactor;
	dst: typeof OneFactor;
} {
	return { src: linear ? OneFactor : OneMinusDstColorFactor, dst: OneFactor };
}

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
	if (draw.viewAligned) defines.FX_VIEW_ALIGNED = "";
	if (draw.vertexColors) defines.FX_VERTEX_COLORS = "";
	if (draw.secondUv) defines.FX_SECOND_UV = "";
	if (draw.normals && params.fresnel) defines.FX_NORMALS = "";
	if (draw.gltfUv) defines.FX_GLTF_UV = "";
	if (textures.main) defines.FX_HAS_MAIN = "";
	if (params.mainAsAlpha) defines.FX_MAIN_AS_ALPHA = "";
	if (params.noVertexColor) defines.FX_NO_VERTEX_COLOR = "";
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
		uSavedClear: effectCapture.uSavedClear,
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
		uDisturbRotate: {
			value: new Vector4(...(disturb?.rotate ?? [1, 0, 0, 1])),
		},
		uDisturbAmount: { value: new Vector2(...params.disturb) },
		uDisturbUvSet: { value: disturb?.uvSet ?? 0 },
	};
	const blend = params.samples.find((s) => s.use === "blend");
	if (textures.blend && blend && params.blendTint) {
		const [br, bg, bb, ba] = params.blendTint;
		defines.FX_BLENDTEX = "";
		uniforms.uBlend = { value: textures.blend.texture };
		uniforms.uBlendST = { value: new Vector4(...textures.blend.st) };
		uniforms.uBlendSpeed = { value: new Vector4(...blend.speed) };
		uniforms.uBlendRotate = { value: new Vector4(...blend.rotate) };
		uniforms.uBlendUvSet = { value: blend.uvSet };
		uniforms.uBlendTint = {
			value: new Vector4(linear(br), linear(bg), linear(bb), ba),
		};
	}
	if (params.fresnel) {
		const { color, power, bias, flip, opacity } = params.fresnel;
		defines.FX_FRESNEL = "";
		uniforms.uFresnelColor = {
			value: new Vector3(...color.map(linear)),
		};
		uniforms.uFresnel = {
			value: new Vector4(power, bias, flip ? 1 : 0, opacity),
		};
	}
	const dissolve = params.samples.find((s) => s.use === "dissolve");
	if (textures.dissolve && dissolve && params.dissolve) {
		defines.FX_DISSOLVE = "";
		uniforms.uDissolve = { value: textures.dissolve.texture };
		uniforms.uDissolveST = { value: new Vector4(...textures.dissolve.st) };
		uniforms.uDissolveSpeed = { value: new Vector4(...dissolve.speed) };
		uniforms.uDissolveRotate = { value: new Vector4(...dissolve.rotate) };
		uniforms.uDissolveUvSet = { value: dissolve.uvSet };
		uniforms.uDissolveEdge = {
			value: new Vector2(params.dissolve.sharp, params.dissolve.offset),
		};
	}
	if (
		textures.offset &&
		params.offset &&
		(draw.mode === 4 || draw.mode === 6)
	) {
		const { alongNormal, dir, amount, bothWays, speed, mask } = params.offset;
		defines.FX_OFFSET = "";
		uniforms.uOffset = { value: textures.offset.texture };
		uniforms.uOffsetST = { value: new Vector4(...textures.offset.st) };
		uniforms.uOffsetSpeed = { value: new Vector2(...speed) };
		uniforms.uOffsetDir = { value: new Vector4(...dir, alongNormal ? 1 : 0) };
		uniforms.uOffsetAmount = { value: new Vector2(amount, bothWays ? 1 : 0) };
		if (textures.offsetMask && mask) {
			defines.FX_OFFSET_MASK = "";
			uniforms.uOffsetMask = { value: textures.offsetMask.texture };
			uniforms.uOffsetMaskST = {
				value: new Vector4(...textures.offsetMask.st),
			};
			uniforms.uOffsetMaskSpeed = { value: new Vector2(...mask.speed) };
			uniforms.uOffsetMaskPower = { value: mask.power };
		}
	}
	let slot = 0;
	const maskSlots: string[] = [];
	maskParams.forEach((mask, i) => {
		const loaded = textures.masks[i];
		if (!loaded || slot > 1) return;
		defines[`FX_MASK${slot}`] = "";
		uniforms[`uMask${slot}`] = { value: loaded.texture };
		uniforms[`uMask${slot}ST`] = { value: new Vector4(...loaded.st) };
		uniforms[`uMask${slot}Speed`] = { value: new Vector4(...mask.speed) };
		uniforms[`uMask${slot}Rotate`] = { value: new Vector4(...mask.rotate) };
		uniforms[`uMask${slot}UvSet`] = { value: mask.uvSet };
		uniforms[`uMask${slot}AsAlpha`] = { value: mask.asAlpha ? 1 : 0 };
		maskSlots.push(mask.slot);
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
			draw.mode !== 4 && draw.mode !== 6
				? DoubleSide
				: params.cull === 1
					? BackSide
					: params.cull === 2
						? FrontSide
						: DoubleSide,
		blending: CustomBlending,
		blendSrc: BLEND_SRC[params.blend],
		blendDst: BLEND_DST[params.blend],
		// How much is covered follows the colour's factors, but for light
		// that adds: its alpha lays over as a cover's does.
		blendSrcAlpha: params.blend === 1 ? OneFactor : null,
		blendDstAlpha: params.blend === 1 ? OneMinusSrcAlphaFactor : null,
	});
	material.userData.maskSlots = maskSlots;
	material.onBeforeRender = (renderer) => {
		renderer.getDrawingBufferSize(material.uniforms.uResolution.value);
		// Every target the stage draws into holds linear numbers; the canvas
		// does not.
		if (params.blend === 1) {
			const { src, dst } = addingFactors(renderer.getRenderTarget() !== null);
			material.blendSrc = src;
			material.blendDst = dst;
		}
	};
	return material;
}

/**
 * Brings a material up to settings a clip has changed: the numbers only,
 * what it draws with (its textures, its blend mode) stays as built.
 */
export function refreshMaterial(
	material: ShaderMaterial,
	params: MaterialParams,
	textures: MaterialTextures,
): void {
	const u = material.uniforms;
	const [r, g, b, a] = params.tint;
	u.uTint.value.set(linear(r), linear(g), linear(b), a);
	u.uIntensity.value = params.intensity;
	u.uAlpha.value = params.alpha;
	u.uMainST.value.set(...textures.mainST);
	u.uMainSpeed.value.set(...params.mainSpeed);
	u.uMainRotate.value.set(...params.mainRotate);
	u.uMainUvSet.value = params.mainUvSet;
	u.uDisturbAmount.value.set(...params.disturb);
	const disturb = params.samples.find((s) => s.use === "disturb");
	if (textures.disturb) u.uDisturbST.value.set(...textures.disturb.st);
	if (disturb) {
		u.uDisturbSpeed.value.set(...disturb.speed);
		u.uDisturbUvSet.value = disturb.uvSet;
		u.uDisturbRotate.value.set(...disturb.rotate);
	}
	const blend = params.samples.find((s) => s.use === "blend");
	if (u.uBlendTint && params.blendTint) {
		const [br, bg, bb, ba] = params.blendTint;
		u.uBlendTint.value.set(linear(br), linear(bg), linear(bb), ba);
	}
	if (u.uBlendST && textures.blend) u.uBlendST.value.set(...textures.blend.st);
	if (u.uBlendSpeed && blend) {
		u.uBlendSpeed.value.set(...blend.speed);
		u.uBlendUvSet.value = blend.uvSet;
		u.uBlendRotate.value.set(...blend.rotate);
	}
	if (u.uFresnel && params.fresnel) {
		const { color, power, bias, flip, opacity } = params.fresnel;
		u.uFresnelColor.value.set(
			linear(color[0]),
			linear(color[1]),
			linear(color[2]),
		);
		u.uFresnel.value.set(power, bias, flip ? 1 : 0, opacity);
	}
	if (u.uOffsetAmount && params.offset) {
		const { alongNormal, dir, amount, bothWays, speed, mask } = params.offset;
		u.uOffsetAmount.value.set(amount, bothWays ? 1 : 0);
		u.uOffsetDir.value.set(...dir, alongNormal ? 1 : 0);
		u.uOffsetSpeed.value.set(...speed);
		if (textures.offset) u.uOffsetST.value.set(...textures.offset.st);
		if (u.uOffsetMaskPower && mask) {
			u.uOffsetMaskPower.value = mask.power;
			u.uOffsetMaskSpeed.value.set(...mask.speed);
			if (textures.offsetMask) {
				u.uOffsetMaskST.value.set(...textures.offsetMask.st);
			}
		}
	}
	const dissolve = params.samples.find((s) => s.use === "dissolve");
	if (u.uDissolveEdge && params.dissolve) {
		u.uDissolveEdge.value.set(params.dissolve.sharp, params.dissolve.offset);
	}
	if (u.uDissolveST && textures.dissolve) {
		u.uDissolveST.value.set(...textures.dissolve.st);
	}
	if (u.uDissolveSpeed && dissolve) {
		u.uDissolveSpeed.value.set(...dissolve.speed);
		u.uDissolveUvSet.value = dissolve.uvSet;
		u.uDissolveRotate.value.set(...dissolve.rotate);
	}
	// Each mask by the texture it was built from: a clip that changes what a
	// texture is used for must not hand one mask the numbers of another.
	const masks = params.samples.filter((s) => s.use === "mask");
	const built: string[] = material.userData.maskSlots ?? [];
	built.forEach((name, slot) => {
		const i = masks.findIndex((mask) => mask.slot === name);
		const loaded = textures.masks[i];
		if (i < 0 || !loaded) return;
		const mask = masks[i];
		// Which copy of the texture is read follows the switch below, and a
		// clip can flip that switch.
		u[`uMask${slot}`].value = loaded.texture;
		u[`uMask${slot}ST`].value.set(...loaded.st);
		u[`uMask${slot}Speed`].value.set(...mask.speed);
		u[`uMask${slot}Rotate`].value.set(...mask.rotate);
		u[`uMask${slot}UvSet`].value = mask.uvSet;
		u[`uMask${slot}AsAlpha`].value = mask.asAlpha ? 1 : 0;
	});
}
