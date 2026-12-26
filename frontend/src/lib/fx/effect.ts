/**
 * What an exported effect (`fx-<name>.glb`, see
 * `backend/src/extraction/rig/effects.rs`) holds and when a clip plays it:
 * called by `components/studio/fx/effects-rig.ts` and `lib/props.ts`. The
 * material half reads the game's effect shader settings by their names.
 */
import { type EffectAnim, parseAnims } from "@/lib/fx/anim";
import type { SystemDoc } from "@/lib/fx/sim";

/** A plain mesh an effect node draws, with its renderer's materials. */
export interface EffectNodeMesh {
	/** Index among the GLB's `mesh:<i>` nodes. */
	mesh: number;
	materials: (number | null)[];
	/**
	 * How many indices each submesh has, one submesh included: the
	 * materials go to them one by one. Absent from a file exported before
	 * the sizes were written.
	 */
	parts?: number[];
	enabled: boolean;
	/** For a skinned mesh: the nodes that are its bones, and their bind poses. */
	skin?: EffectSkin | null;
}

/** The bones of a skinned mesh. */
export interface EffectSkin {
	/** Index of each bone's node. */
	joints: number[];
	/** Each bone's bind pose: sixteen numbers a bone, column by column. */
	inverse: number[];
}

/** A mesh's submesh sizes when there are some and every one is a whole count; else none. */
function partSizes(parts: unknown): number[] | undefined {
	if (!Array.isArray(parts) || parts.length === 0) return undefined;
	const whole = parts.every((n) => Number.isInteger(n) && n >= 0);
	return whole ? (parts as number[]) : undefined;
}

/**
 * A mesh's skin as the player can use it: every bone one of the effect's
 * `nodes`, a whole bind pose for each. Null for anything else.
 */
export function parseSkin(raw: unknown, nodes: number): EffectSkin | null {
	const skin = raw as Partial<EffectSkin> | null | undefined;
	if (!skin || !Array.isArray(skin.joints) || !Array.isArray(skin.inverse)) {
		return null;
	}
	const { joints, inverse } = skin;
	const bones = joints.every((j) => Number.isInteger(j) && j >= 0 && j < nodes);
	const poses =
		inverse.length === joints.length * 16 &&
		inverse.every((x) => typeof x === "number" && Number.isFinite(x));
	return joints.length > 0 && bones && poses ? { joints, inverse } : null;
}

export interface EffectNode {
	name: string;
	parent: number | null;
	active: boolean;
	t: [number, number, number];
	r: [number, number, number, number];
	s: [number, number, number];
	mesh?: EffectNodeMesh | null;
}

export interface EffectTexture {
	/** Index into the GLB's textures; null when its pixels were not exported. */
	texture: number | null;
	name: string;
	/** Unity's wrap along U and V: 0 repeat, 1 clamp, 2 mirror, 3 mirror once. */
	wrap?: [number, number] | null;
	/** Whether the game's texture has smaller copies to read from afar. */
	mips?: boolean | null;
	scale?: { x: number; y: number };
	offset?: { x: number; y: number };
}

export interface EffectMaterial {
	name: string;
	shader: string;
	keywords: string[];
	queue: number;
	floats: Record<string, number>;
	colors: Record<string, [number, number, number, number]>;
	textures: Record<string, EffectTexture>;
}

/** An effect's own timing, from the component on its prefab's root. */
export interface EffectLogic {
	/** Seconds after it is played before it starts. */
	delay: number;
	/** Seconds it then lasts; zero or less: as long as it is played. */
	duration: number;
	loop: boolean;
}

export interface EffectDoc {
	format: number;
	name: string;
	logic?: EffectLogic | null;
	nodes: EffectNode[];
	systems: SystemDoc[];
	materials: EffectMaterial[];
	/** The clips it plays over its own nodes. */
	anims?: EffectAnim[];
}

/** The effect a GLB's `asset.extras` carries; null when it is not one this player reads. */
export function parseEffect(json: unknown): EffectDoc | null {
	const effect = (json as { asset?: { extras?: { effect?: EffectDoc } } })
		?.asset?.extras?.effect;
	if (!effect || effect.format !== 1) return null;
	if (!Array.isArray(effect.nodes) || !Array.isArray(effect.systems)) {
		return null;
	}
	const record = <T>(v: unknown): Record<string, T> =>
		v && typeof v === "object" && !Array.isArray(v)
			? (v as Record<string, T>)
			: {};
	const materials = Array.isArray(effect.materials) ? effect.materials : [];
	const logic = effect.logic;
	return {
		...effect,
		logic:
			logic && typeof logic === "object"
				? {
						delay: Math.max(0, Number(logic.delay) || 0),
						duration: Number(logic.duration) || 0,
						loop: logic.loop === true,
					}
				: null,
		name: typeof effect.name === "string" ? effect.name : "",
		anims: parseAnims(effect.anims, effect.nodes.length),
		nodes: effect.nodes.map((node) => {
			// A skinned mesh has a key of its own, which a player from before
			// skins does not read: it would draw the mesh unbound.
			const { skinned, ...rest } = (node ?? {}) as EffectNode & {
				skinned?: EffectNodeMesh;
			};
			const mesh = skinned ?? rest.mesh;
			const whole =
				mesh &&
				typeof mesh === "object" &&
				typeof mesh.mesh === "number" &&
				Array.isArray(mesh.materials);
			// A skin that cannot be used leaves no mesh: unskinned it would
			// draw in its bind pose, somewhere it never is.
			const skin = whole ? parseSkin(mesh.skin, effect.nodes.length) : null;
			// `mesh.skin` is where an export from before the key put it.
			const bound = skinned !== undefined || mesh?.skin != null;
			const drawable = whole && (bound ? skin !== null : true);
			return {
				...rest,
				mesh: drawable
					? {
							...mesh,
							enabled: mesh.enabled !== false,
							skin,
							parts: partSizes(mesh.parts),
						}
					: null,
			};
		}),
		// A hole keeps its place (systems name each other by index) as a
		// system on no node, which nothing simulates.
		systems: effect.systems.map((system) =>
			system && typeof system === "object"
				? system
				: ({ node: -1, lengthInSec: 0, looping: false } as SystemDoc),
		),
		// A material the exporter could not read comes with holes.
		materials: materials.map((material) => {
			const m = record<unknown>(material);
			const textures: Record<string, EffectTexture> = {};
			for (const [slot, entry] of Object.entries(record<unknown>(m.textures))) {
				if (!entry || typeof entry !== "object") continue;
				const texture = (entry as EffectTexture).texture;
				textures[slot] = {
					...(entry as EffectTexture),
					texture: typeof texture === "number" ? texture : null,
				};
			}
			return {
				name: typeof m.name === "string" ? m.name : "",
				shader: typeof m.shader === "string" ? m.shader : "",
				keywords: Array.isArray(m.keywords) ? (m.keywords as string[]) : [],
				queue: typeof m.queue === "number" ? m.queue : 0,
				floats: record<number>(m.floats),
				colors: record<[number, number, number, number]>(m.colors),
				textures,
			};
		}),
	};
}

/** The one shader of the game's effects this player draws. */
export const EFFECT_SHADER = "HGRP/Effect/VFXBaseV2";

// ------------------------------------------------------------- plays

/** One effect a clip of the character plays. */
export interface FxPlay {
	/** The effect's file, beside the index. */
	effect: string;
	/**
	 * Seconds of the clip it runs over; an open end runs to the clip's. One
	 * from the clip before starts below zero, and may have stopped there too.
	 */
	plays: [number, number | null][];
	/** The prop (`n`) it rides on; null for the character. */
	on: number | null;
	/** Node of what it rides on; empty = its root. */
	mount: string;
	/** Whether the exporter could not tell which node the game mounts it on. */
	unplaced: boolean;
	/** Whether it turns with its mount. */
	turns: boolean;
	/** Unity-space position and Euler degrees on the mount. */
	offset: {
		pos: [number, number, number] | null;
		rot: [number, number, number] | null;
	} | null;
}

const num = (v: unknown): number | null =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

function vec3(v: unknown): [number, number, number] | null {
	if (!Array.isArray(v) || v.length < 3) return null;
	const out = v.slice(0, 3).map(num);
	return out.every((n) => n !== null)
		? (out as [number, number, number])
		: null;
}

/** The longest a play window may have run, in seconds, when its clip starts. */
export const FX_LEAD = 60;

/** The `fx` table of a deco index: effects per clip file. */
export function parseFxTable(raw: unknown): Record<string, FxPlay[]> {
	const table: Record<string, FxPlay[]> = {};
	if (!raw || typeof raw !== "object") return table;
	for (const [clip, list] of Object.entries(raw as Record<string, unknown>)) {
		if (!Array.isArray(list)) continue;
		const plays: FxPlay[] = [];
		for (const entry of list) {
			const e = (entry ?? {}) as Record<string, unknown>;
			if (typeof e.effect !== "string" || !e.effect) continue;
			const windows: [number, number | null][] = [];
			for (const w of Array.isArray(e.plays) ? e.plays : []) {
				const from = Array.isArray(w) ? num(w[0]) : null;
				if (from === null) continue;
				// A window that began in the clip before starts below zero; one
				// set far in the past would be that many seconds of stepping.
				windows.push([Math.max(from, -FX_LEAD), num((w as unknown[])[1])]);
			}
			if (!windows.length) continue;
			windows.sort((a, b) => a[0] - b[0]);
			const offset = (e.offset ?? null) as Record<string, unknown> | null;
			plays.push({
				effect: e.effect,
				plays: windows,
				on: num(e.on),
				mount: typeof e.mount === "string" ? e.mount : "",
				unplaced: e.mountPoint !== undefined && e.mountPoint !== null,
				turns: e.turns !== false,
				offset: offset
					? { pos: vec3(offset.pos), rot: vec3(offset.rot) }
					: null,
			});
		}
		if (plays.length) table[clip] = plays;
	}
	return table;
}

/**
 * Where an effect is at `time` of the clip: the window that has started
 * most recently, seconds into it, and when in those seconds it stops
 * emitting (null: it runs on). Null before the first window.
 */
export function effectTime(
	plays: [number, number | null][],
	time: number,
): { window: number; time: number; until: number | null } | null {
	let current = -1;
	for (let i = 0; i < plays.length; i++) {
		if (plays[i][0] <= time) current = i;
	}
	if (current < 0) return null;
	const [from, to] = plays[current];
	return {
		window: current,
		time: time - from,
		until: to === null ? null : Math.max(0, to - from),
	};
}

/**
 * Where an effect's systems are, given where its play window is (see
 * `effectTime`) and the effect's own timing: it starts `delay` seconds into
 * the window and, unless it loops, is taken away `duration` seconds later.
 * Null while it is not there.
 */
export function effectClock(
	logic: EffectLogic | null | undefined,
	at: { time: number; until: number | null },
): { time: number; until: number | null } | null {
	if (!logic) return at;
	const time = at.time - logic.delay;
	if (time < 0) return null;
	const lasts = !logic.loop && logic.duration > 0 ? logic.duration : null;
	if (lasts !== null && time >= lasts) return null;
	const ends = at.until === null ? null : Math.max(0, at.until - logic.delay);
	return {
		time,
		until:
			ends === null ? lasts : lasts === null ? ends : Math.min(ends, lasts),
	};
}

// ------------------------------------------------------------- material

/** What a sampled texture is for. */
export type SampleUse = "disturb" | "mask" | "blend" | "dissolve" | "other";

/** How each of an effect's textures wraps, by its index in the file. */
export function textureWraps(doc: EffectDoc): Map<number, [number, number]> {
	const wraps = new Map<number, [number, number]>();
	for (const material of doc.materials) {
		for (const entry of Object.values(material.textures ?? {})) {
			if (entry.texture === null || entry.texture === undefined) continue;
			if (Array.isArray(entry.wrap)) wraps.set(entry.texture, entry.wrap);
		}
	}
	return wraps;
}

/**
 * The textures of an effect the game stores at one size only, by their
 * index in the file. Read with smaller copies made here, a pattern tiled a
 * hundred times along a strip blurs into its mean and fills the strip.
 */
export function texturesWithoutMips(doc: EffectDoc): Set<number> {
	const flat = new Set<number>();
	for (const material of doc.materials) {
		for (const entry of Object.values(material.textures ?? {})) {
			if (entry.texture === null || entry.texture === undefined) continue;
			if (entry.mips === false) flat.add(entry.texture);
		}
	}
	return flat;
}

export interface SampleParams {
	/** Slot name in the material's textures. */
	slot: string;
	use: SampleUse;
	/** 0 first UV, 1 second UV, 2 polar, 3 screen. */
	uvSet: number;
	/** Row-major 2x2 the UV turns by, about its centre. */
	rotate: [number, number, number, number];
	/** Scroll a second, and scroll per unit of the particle's custom data. */
	speed: [number, number, number, number];
	/** Whether its brightness (not its alpha) is what counts. */
	asAlpha: boolean;
}

export interface MaterialParams {
	/** 0 alpha, 1 additive, 2 multiply; all drawn premultiplied. */
	blend: 0 | 1 | 2;
	/** Unity's cull: 0 neither side, 1 back, 2 front. */
	cull: number;
	depthWrite: boolean;
	depthTest: boolean;
	queue: number;
	tint: [number, number, number, number];
	intensity: number;
	alpha: number;
	/** Whether the main texture's brightness is its alpha. */
	mainAsAlpha: boolean;
	/** The material ignores vertex colour, which is also a particle's colour. */
	noVertexColor: boolean;
	mainUvSet: number;
	mainSpeed: [number, number, number, number];
	/** Row-major 2x2 the main UV turns by, about its centre. */
	mainRotate: [number, number, number, number];
	disturb: [number, number];
	/**
	 * The colour a blend texture lays over the main one, or null without one
	 * (see `blendTint`).
	 */
	blendTint: [number, number, number, number] | null;
	/**
	 * Light at glancing angles (or, flipped, facing ones): the colour it adds
	 * and how far it takes the place of the alpha. Null without it.
	 */
	fresnel: {
		color: [number, number, number];
		power: number;
		bias: number;
		flip: boolean;
		opacity: number;
	} | null;
	/** How hard a dissolve texture's edge is and where it starts, or null. */
	dissolve: { sharp: number; offset: number } | null;
	/**
	 * Vertices pushed by a scrolling texture, or null: along each vertex's
	 * normal or along the material's own direction, by `amount` where the
	 * texture is white (from minus to plus it when `bothWays`), held back
	 * where the mask is dark.
	 */
	offset: {
		alongNormal: boolean;
		dir: [number, number, number];
		amount: number;
		bothWays: boolean;
		speed: [number, number];
		mask: { power: number; speed: [number, number] } | null;
	} | null;
	samples: SampleParams[];
}

// The first four sample slots and the last two number their uses differently.
const USES_A: SampleUse[] = [
	"disturb",
	"other",
	"other",
	"mask",
	"blend",
	"dissolve",
];
const USES_B: SampleUse[] = [
	"other",
	"other",
	"mask",
	"blend",
	"other",
	"dissolve",
];

/**
 * Which UV a texture reads. The shader weighs the four by a vector; the
 * number beside it is what the editor last showed and can be stale.
 */
function uvSet(weights: number[] | undefined, shown: number): number {
	if (!weights) return shown;
	const hot = weights.findIndex((w) => w > 0);
	return hot < 0 ? 0 : hot;
}

/** The settings of the game's effect shader this player draws with. */
/**
 * The tint of a material's blend texture, or null when it lays nothing
 * over the main colour: the blend is off, or its tint is black. Laid over
 * as it reads, a black tint would put out the whole layer, and reference
 * renders show those layers lit (a spreading ring of mist at a hundred
 * times its texture's brightness), so a black tint is read as a blend
 * left unused.
 */
export function blendTint(
	m: EffectMaterial,
): [number, number, number, number] | null {
	if ((m.floats._UseBlend ?? 0) === 0) return null;
	const tint = m.colors._BlendTint ?? [1, 1, 1, 1];
	return tint[0] === 0 && tint[1] === 0 && tint[2] === 0 ? null : tint;
}

// `_OffsetSwitchDir`: 2 is the normal. The strips that say 2 leave their own
// direction at zero and carry normals in their own plane, which only a
// push along the normal reads.
const OFFSET_ALONG_NORMAL = 2;

function vertexOffset(m: EffectMaterial): MaterialParams["offset"] {
	const f = (name: string, fallback: number) => m.floats[name] ?? fallback;
	// The keyword is what the game compiles the push in by; the switch beside
	// it is a number a clip can change, so it scales the push and does not
	// decide whether the material is built with one.
	if (!m.keywords.includes("_USE_VERTOFFSET") || !m.textures._OffsetTex) {
		return null;
	}
	const on = f("_UseVertexOffset", 0) !== 0;
	const dir = m.colors._OffsetDir ?? [0, 0, 0, 0];
	const speed = m.colors._OffsetSpeed ?? [0, 0, 0, 0];
	const maskSpeed = m.colors._OffsetMaskSpeed ?? [0, 0, 0, 0];
	const masked =
		m.keywords.includes("_USE_VERTOFFSETMASK") &&
		Boolean(m.textures._OffsetMaskTex);
	// As with the push's own switch: off, the mask is raised to nothing and
	// holds nothing back.
	const maskOn = f("_UseVertexOffsetMask", 0) !== 0;
	return {
		alongNormal: f("_OffsetSwitchDir", 0) === OFFSET_ALONG_NORMAL,
		dir: [dir[0], dir[1], dir[2]],
		amount: on ? f("_OffsetIntensity", 0) : 0,
		bothWays: f("_Bi_Offset", 0) !== 0,
		speed: [speed[0], speed[1]],
		mask: masked
			? {
					power: maskOn ? f("_OffsetMaskPower", 1) : 0,
					speed: [maskSpeed[0], maskSpeed[1]],
				}
			: null,
	};
}

export function materialParams(m: EffectMaterial): MaterialParams {
	const f = (name: string, fallback: number) => m.floats[name] ?? fallback;
	const c = (name: string): [number, number, number, number] =>
		m.colors[name] ?? [0, 0, 0, 0];
	const samples: SampleParams[] = [];
	for (let i = 0; i < 6; i++) {
		if (!m.keywords.includes(`_SAMPLE_TEX${i}`)) continue;
		if (!m.textures[`_SampleTex${i}`]) continue;
		const use = (i < 4 ? USES_A : USES_B)[f(`_SampleTex${i}Use`, -1)];
		if (!use || use === "other") continue;
		samples.push({
			slot: `_SampleTex${i}`,
			use,
			uvSet: uvSet(
				m.colors[`_SampleTex${i}UVWeights`],
				f(`_SampleTex${i}UVSet`, 0),
			),
			rotate: m.colors[`_SampleTex${i}UVRotateMat`] ?? [1, 0, 0, 1],
			speed: c(`_SampleTex${i}UVSpeed`),
			asAlpha: f(`_UseSampleTex${i}AsAlpha`, 1) !== 0,
		});
	}
	const mode = f("_BlendMode", 0);
	const disturbs = f("_MainTexUseDisturb", 0) !== 0;
	return {
		blend: mode === 1 ? 1 : mode === 2 ? 2 : 0,
		cull: f("_CullMode", 0),
		depthWrite: f("_ZWrite", 0) !== 0 && f("_SurfaceType", 1) === 0,
		depthTest: f("_DisableZTest", 0) === 0,
		queue: m.queue,
		tint: m.colors._TintColor ?? [1, 1, 1, 1],
		intensity: f("_TintColorIntensity", 1),
		alpha: f("_TintColorAlpha", 1),
		mainAsAlpha: f("_UseMainTexAsAlpha", 0) !== 0,
		noVertexColor: f("_DisableVertColor", 0) !== 0,
		mainUvSet: uvSet(m.colors._MainTexUVWeights, f("_MainUVSet", 0)),
		mainSpeed: c("_MainTexUVSpeed"),
		mainRotate: m.colors._MainTexUVRotateMat ?? [1, 0, 0, 1],
		disturb: disturbs
			? [f("_DisturbUIntensity1", 0), f("_DisturbVIntensity1", 0)]
			: [0, 0],
		blendTint: blendTint(m),
		fresnel:
			f("_UseFresnel", 0) !== 0 && m.keywords.includes("_USE_FRESNEL")
				? {
						color: (m.colors._FresnelColor ?? [1, 1, 1, 1]).slice(0, 3) as [
							number,
							number,
							number,
						],
						power: f("_FresnelPower", 1),
						bias: f("_FresnelBias", 0),
						flip: f("_FresnelFlip", 0) > 0.5,
						opacity: f("_FresnelAffectOpacity", 0),
					}
				: null,
		dissolve:
			f("_UseDissolve", 0) !== 0
				? {
						sharp: f("_DissolveEdgeSharp", 1),
						offset: f("_DissolveScheduleOffset", 0),
					}
				: null,
		offset: vertexOffset(m),
		samples,
	};
}
