/**
 * The clips an effect plays over its own nodes (`anims` of an exported
 * effect, see `backend/src/extraction/rig/effects.rs`): a start clip that
 * runs once, then a loop clip if there is one. Each track moves a node,
 * shows or hides it, or changes a property of its material. Read by
 * `components/studio/fx/effects-rig.ts`.
 */
import type { EffectMaterial } from "@/lib/fx/effect";

export type TrackProp =
	| "t"
	| "r"
	| "s"
	| "active"
	| "enabled"
	| "float"
	| "vector"
	| "tiling";

const WIDTHS: Record<TrackProp, number> = {
	t: 3,
	r: 4,
	s: 3,
	active: 1,
	enabled: 1,
	float: 1,
	vector: 1,
	tiling: 1,
};

export interface EffectTrack {
	node: number;
	prop: TrackProp;
	/** The material property, for `float`, `vector` and `tiling`. */
	name: string;
	/** Which of a vector's four parts; a tiling's are scale x, y, offset x, y. */
	channel: number;
	/** Sample by sample, or one sample when the value never changes. */
	values: number[];
}

export interface EffectClip {
	rate: number;
	samples: number;
	tracks: EffectTrack[];
}

export interface EffectAnim {
	/** The node the clips' paths start from. */
	node: number;
	start: EffectClip | null;
	loop: EffectClip | null;
}

function parseClip(raw: unknown, nodes: number): EffectClip | null {
	if (!raw || typeof raw !== "object") return null;
	const clip = raw as Record<string, unknown>;
	const rate = Number(clip.rate);
	const samples = Math.floor(Number(clip.samples));
	if (
		!(rate > 0) ||
		!Number.isFinite(rate) ||
		!(samples >= 1) ||
		!Number.isFinite(samples) ||
		!Array.isArray(clip.tracks)
	) {
		return null;
	}
	const tracks: EffectTrack[] = [];
	for (const entry of clip.tracks) {
		if (!entry || typeof entry !== "object") continue;
		const track = entry as Record<string, unknown>;
		const prop = track.prop as TrackProp;
		const width = WIDTHS[prop];
		const node = Number(track.node);
		const values = track.values;
		if (!width || !Number.isInteger(node) || node < 0 || node >= nodes) {
			continue;
		}
		if (!Array.isArray(values)) continue;
		// One sample, or one per sample of the clip: anything else is not this track.
		if (values.length !== width && values.length !== width * samples) continue;
		if (!values.every((v) => typeof v === "number" && Number.isFinite(v))) {
			continue;
		}
		const channel = Number(track.channel ?? 0);
		tracks.push({
			node,
			prop,
			name: typeof track.name === "string" ? track.name : "",
			channel: channel >= 0 && channel <= 3 ? Math.floor(channel) : 0,
			values: values as number[],
		});
	}
	return { rate, samples, tracks };
}

/** The clips of an effect, with whatever is not whole left out. */
export function parseAnims(raw: unknown, nodes: number): EffectAnim[] {
	if (!Array.isArray(raw)) return [];
	const out: EffectAnim[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const anim = entry as Record<string, unknown>;
		const start = parseClip(anim.start, nodes);
		const loop = parseClip(anim.loop, nodes);
		if (start || loop) out.push({ node: Number(anim.node) || 0, start, loop });
	}
	return out;
}

const length = (clip: EffectClip) => (clip.samples - 1) / clip.rate;

/**
 * Which clip plays `time` seconds after the effect started, and where in
 * it: the start clip once (held on its last frame when nothing follows),
 * then the loop clip over and over.
 */
export function animAt(
	anim: EffectAnim,
	time: number,
): { clip: EffectClip; time: number } | null {
	const t = Math.max(0, time);
	const { start, loop } = anim;
	if (start && (!loop || t < length(start))) {
		return { clip: start, time: Math.min(t, length(start)) };
	}
	if (!loop) return null;
	const span = length(loop);
	const into = t - (start ? length(start) : 0);
	return { clip: loop, time: span > 0 ? into % span : 0 };
}

/**
 * Every clip that has a say `time` seconds after the effect started, in
 * the order they are laid over the rest pose: the start clip (on its last
 * frame once it is over), then the loop clip. What the loop clip does not
 * move stays where the start clip left it, at whatever time is asked for.
 */
export function eachClipAt(
	anim: EffectAnim,
	time: number,
	visit: (clip: EffectClip, time: number) => void,
): void {
	const t = Math.max(0, time);
	const { start, loop } = anim;
	if (start) visit(start, Math.min(t, length(start)));
	if (!loop || (start && t < length(start))) return;
	const span = length(loop);
	const into = t - (start ? length(start) : 0);
	visit(loop, span > 0 ? into % span : 0);
}

/**
 * A track's value at `time` of its clip, written into `out` (as many
 * numbers as the property has): between the two samples around it, a
 * rotation kept a unit quaternion, a switch taken from the sample before.
 */
export function sampleTrack(
	track: EffectTrack,
	clip: EffectClip,
	time: number,
	out: number[],
): void {
	const width = WIDTHS[track.prop];
	const values = track.values;
	if (values.length === width) {
		for (let k = 0; k < width; k++) out[k] = values[k];
		return;
	}
	const at = Math.min(Math.max(time * clip.rate, 0), clip.samples - 1);
	const a = Math.floor(at);
	const b = Math.min(a + 1, clip.samples - 1);
	const w = at - a;
	if (track.prop === "active" || track.prop === "enabled") {
		out[0] = values[a];
		return;
	}
	if (track.prop === "r") {
		// The nearer way round: a quaternion and its negative are one turn.
		let dot = 0;
		for (let k = 0; k < 4; k++) dot += values[a * 4 + k] * values[b * 4 + k];
		const sign = dot < 0 ? -1 : 1;
		let norm = 0;
		for (let k = 0; k < 4; k++) {
			out[k] = values[a * 4 + k] * (1 - w) + values[b * 4 + k] * sign * w;
			norm += out[k] * out[k];
		}
		norm = Math.sqrt(norm) || 1;
		for (let k = 0; k < 4; k++) out[k] /= norm;
		return;
	}
	for (let k = 0; k < width; k++) {
		out[k] = values[a * width + k] * (1 - w) + values[b * width + k] * w;
	}
}

/** Sets the material property a track names to `value`; false when the material has no such thing to set. */
export function setProperty(
	material: EffectMaterial,
	track: EffectTrack,
	value: number,
): boolean {
	if (track.prop === "float") {
		material.floats[track.name] = value;
		return true;
	}
	if (track.prop === "vector") {
		const vector = material.colors[track.name];
		if (!vector) return false;
		vector[track.channel] = value;
		return true;
	}
	if (track.prop === "tiling") {
		const texture = material.textures[track.name];
		if (!texture) return false;
		texture.scale ??= { x: 1, y: 1 };
		texture.offset ??= { x: 0, y: 0 };
		const { scale, offset } = texture;
		if (track.channel === 0) scale.x = value;
		else if (track.channel === 1) scale.y = value;
		else if (track.channel === 2) offset.x = value;
		else offset.y = value;
		return true;
	}
	return false;
}

/** Puts `material` back to what `rest` holds, without making anything new. */
export function restoreMaterial(
	material: EffectMaterial,
	rest: EffectMaterial,
): void {
	for (const name in rest.floats) material.floats[name] = rest.floats[name];
	for (const name in material.floats) {
		if (!(name in rest.floats)) delete material.floats[name];
	}
	for (const name in rest.colors) {
		const from = rest.colors[name];
		const to = material.colors[name];
		for (let k = 0; k < 4; k++) to[k] = from[k];
	}
	for (const slot in rest.textures) {
		const from = rest.textures[slot];
		const to = material.textures[slot];
		if (from.scale) {
			to.scale ??= { x: 1, y: 1 };
			to.scale.x = from.scale.x;
			to.scale.y = from.scale.y;
		} else if (to.scale) {
			to.scale.x = 1;
			to.scale.y = 1;
		}
		if (from.offset) {
			to.offset ??= { x: 0, y: 0 };
			to.offset.x = from.offset.x;
			to.offset.y = from.offset.y;
		} else if (to.offset) {
			to.offset.x = 0;
			to.offset.y = 0;
		}
	}
}

/** A material of its own to animate: the lists a track writes are not shared with the file's. */
export function ownMaterial(material: EffectMaterial): EffectMaterial {
	const textures: EffectMaterial["textures"] = {};
	for (const [slot, texture] of Object.entries(material.textures)) {
		textures[slot] = {
			...texture,
			scale: texture.scale ? { ...texture.scale } : undefined,
			offset: texture.offset ? { ...texture.offset } : undefined,
		};
	}
	const colors: EffectMaterial["colors"] = {};
	for (const [name, value] of Object.entries(material.colors)) {
		colors[name] = [...value];
	}
	return { ...material, floats: { ...material.floats }, colors, textures };
}
