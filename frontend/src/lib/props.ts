/**
 * Character-screen props: the operator's default weapon
 * (`charinfo/weapons/<id>.json`) and the deco meshes
 * (`charinfo/deco/<id>/index.json`), with the per-clip visibility tracks the
 * exporter pulled out of the game's animator curves. Pure data helpers; the
 * three.js side lives in `components/studio/charscreen.ts`.
 *
 * Tracks are step functions `[[time, 0|1], …]` in clip seconds (1 = shown).
 */
import { type FxPlay, parseFxTable } from "@/lib/fx/effect";

export type VisibilityTrack = [number, number][];

export interface WeaponMount {
	node: string;
	scale: number;
}

export interface WeaponInfo {
	id: string;
	weapon: string;
	type: string;
	rarity: number;
	/** GLB path under the models root, or null when it was not exported. */
	glb: string | null;
	mounts: WeaponMount[];
	unresolvedMounts: string[];
	/** Visibility per clip file. Clips without a track hide the weapon. */
	clips: Record<string, VisibilityTrack>;
	/** Clips that always hide the weapon (pose props). */
	hideWeapon: string[];
}

export interface DecoItem {
	n: number;
	prefab: string;
	/** `<n>.glb` inside the deco folder, or null when it was not exported. */
	file: string | null;
	/** Node of the character to attach to; empty = the character root. */
	mount: string;
	kind: string;
}

/** What one prop does during one clip of the character. */
export interface DecoItemTracks {
	/** Visibility tracks per node path inside the prop. */
	visible: Record<string, VisibilityTrack>;
	/**
	 * The clip the prop's own animator plays meanwhile, a path beside the
	 * index. A prop with no mount (a companion) is placed by it alone.
	 */
	clip?: string;
	loop?: boolean;
	/**
	 * When the whole prop shows, for one the game spawns for the length of a
	 * clip (an attachment). Its own clip then runs off the character's clip
	 * time, `at` seconds in, instead of beside it.
	 */
	shown?: VisibilityTrack;
	at?: number;
	/** Seconds into the clip at which it lets go of its mount (see `leftBehind`). */
	free?: number;
}

/** Per item (`n`). */
export type DecoClipTracks = Record<string, DecoItemTracks>;

export interface DecoIndex {
	id: string;
	items: DecoItem[];
	/** Keyed by clip file. Clips without an entry hide every prop. */
	clips: Record<string, DecoClipTracks>;
	/**
	 * Keyed by menu state, when the export has it. Two states can play one
	 * clip while a prop differs between them (Typhoea's platform shows on the
	 * document page and not in the overview, over the same idle), so a state
	 * is asked before its clip.
	 */
	states: Record<string, DecoClipTracks> | null;
	/** Particle effects per clip file. */
	fx: Record<string, FxPlay[]>;
	/** What fades a prop's effect materials in and out, per clip file. */
	tints: Record<string, TintPlay[]>;
}

/**
 * A render effect of the game on a prop: the alpha a colour property of
 * its effect materials takes over the seconds of each play.
 */
export interface TintPlay {
	/** The prop (`n`) it plays on. */
	on: number;
	/** Seconds of the clip each play starts at, and stops at if it does. */
	plays: [number, number | null][];
	property: string;
	/** `[seconds into a play, alpha]`, in time order. */
	alpha: VisibilityTrack;
	/** Steps to each key's value as it is reached instead of blending. */
	fixed: boolean;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function strings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((v): v is string => typeof v === "string")
		: [];
}

function track(value: unknown): VisibilityTrack | null {
	if (!Array.isArray(value)) return null;
	const keys: VisibilityTrack = [];
	for (const k of value) {
		if (!Array.isArray(k) || k.length < 2) continue;
		const t = num(k[0]);
		const v = num(k[1]);
		if (t === undefined || v === undefined) continue;
		keys.push([t, v]);
	}
	keys.sort((a, b) => a[0] - b[0]);
	return keys.length ? keys : null;
}

function tracks(value: unknown): Record<string, VisibilityTrack> {
	const out: Record<string, VisibilityTrack> = {};
	if (!value || typeof value !== "object") return out;
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		const t = track(raw);
		if (t) out[key] = t;
	}
	return out;
}

/** Validates a weapon JSON; null when unusable. */
export function parseWeaponInfo(json: unknown): WeaponInfo | null {
	if (!json || typeof json !== "object") return null;
	const r = json as Record<string, unknown>;
	const mounts: WeaponMount[] = [];
	if (Array.isArray(r.mounts)) {
		for (const raw of r.mounts) {
			if (!raw || typeof raw !== "object") continue;
			const m = raw as Record<string, unknown>;
			const node = str(m.node);
			if (!node) continue;
			const scale = num(m.scale);
			mounts.push({ node, scale: scale && scale > 0 ? scale : 1 });
		}
	}
	return {
		id: str(r.id) ?? "",
		weapon: str(r.weapon) ?? "",
		type: str(r.type) ?? "",
		rarity: num(r.rarity) ?? 0,
		glb: str(r.glb) ?? null,
		mounts,
		unresolvedMounts: strings(r.unresolvedMounts),
		clips: tracks(r.clips),
		hideWeapon: strings(r.hideWeapon),
	};
}

/** Validates a deco index; null when unusable. */
export function parseDecoIndex(json: unknown): DecoIndex | null {
	if (!json || typeof json !== "object") return null;
	const r = json as Record<string, unknown>;
	const items: DecoItem[] = [];
	if (Array.isArray(r.items)) {
		for (const raw of r.items) {
			if (!raw || typeof raw !== "object") continue;
			const it = raw as Record<string, unknown>;
			const n = num(it.n);
			if (n === undefined) continue;
			items.push({
				n,
				prefab: str(it.prefab) ?? `deco_${n}`,
				file: str(it.file) ?? null,
				mount: typeof it.mount === "string" ? it.mount : "",
				kind: str(it.kind) ?? "deco",
			});
		}
	}
	return {
		id: str(r.id) ?? "",
		items,
		clips: decoTable(r.clips) ?? {},
		states: decoTable(r.states),
		fx: parseFxTable(r.fx),
		tints: tintTable(r.tints),
	};
}

function tintTable(raw: unknown): Record<string, TintPlay[]> {
	const table: Record<string, TintPlay[]> = {};
	if (!raw || typeof raw !== "object") return table;
	for (const [clip, list] of Object.entries(raw as Record<string, unknown>)) {
		if (!Array.isArray(list)) continue;
		const plays: TintPlay[] = [];
		for (const entry of list) {
			const e = (entry ?? {}) as Record<string, unknown>;
			const on = num(e.on);
			const property = str(e.property);
			const alpha = track(e.alpha);
			if (on === undefined || !property || !alpha) continue;
			const windows: [number, number | null][] = [];
			for (const w of Array.isArray(e.plays) ? e.plays : []) {
				const from = Array.isArray(w) ? num(w[0]) : undefined;
				if (from === undefined) continue;
				windows.push([from, num((w as unknown[])[1]) ?? null]);
			}
			if (!windows.length) continue;
			windows.sort((a, b) => a[0] - b[0]);
			plays.push({
				on,
				plays: windows,
				property,
				alpha,
				fixed: e.fixed === true,
			});
		}
		if (plays.length) table[clip] = plays;
	}
	return table;
}

/**
 * The alpha `property` of a prop's effect materials has at `time` of
 * `clip`: of the play that started most recently, the gradient's value that
 * many seconds in, held at its first key before it and at its last after.
 * One until a play has started, and again once that play is stopped: the
 * game puts back what the material had.
 */
export function decoTint(
	index: DecoIndex,
	item: DecoItem,
	clip: string | null,
	time: number,
	property = "_TintColor",
): number {
	if (!clip) return 1;
	let alpha = 1;
	let started = Number.NEGATIVE_INFINITY;
	for (const tint of index.tints[clip] ?? []) {
		if (tint.on !== item.n || tint.property !== property) continue;
		for (const [from, to] of tint.plays) {
			if (from > time || from < started) continue;
			started = from;
			alpha =
				to !== null && time >= to
					? 1
					: gradientAlpha(tint.alpha, time - from, tint.fixed);
		}
	}
	return alpha;
}

function gradientAlpha(
	keys: VisibilityTrack,
	at: number,
	fixed: boolean,
): number {
	if (at <= keys[0][0]) return keys[0][1];
	for (let i = 1; i < keys.length; i++) {
		const [t1, v1] = keys[i];
		if (at > t1) continue;
		if (fixed) return v1;
		const [t0, v0] = keys[i - 1];
		return t1 > t0 ? v0 + ((v1 - v0) * (at - t0)) / (t1 - t0) : v1;
	}
	return keys[keys.length - 1][1];
}

function decoTable(raw: unknown): Record<string, DecoClipTracks> | null {
	if (!raw || typeof raw !== "object") return null;
	const table: Record<string, DecoClipTracks> = {};
	for (const [file, rawItems] of Object.entries(
		raw as Record<string, unknown>,
	)) {
		if (!rawItems || typeof rawItems !== "object") continue;
		const perItem: DecoClipTracks = {};
		for (const [n, rawItem] of Object.entries(
			rawItems as Record<string, unknown>,
		)) {
			const item = (rawItem ?? {}) as Record<string, unknown>;
			const own = str(item.clip);
			perItem[n] = { visible: tracks(item.visible) };
			if (own) {
				perItem[n].clip = own;
				perItem[n].loop = item.loop === true;
			}
			const shown = track(item.shown);
			if (shown) {
				perItem[n].shown = shown;
				perItem[n].at = num(item.at) ?? 0;
				const free = num(item.free);
				if (free !== undefined) perItem[n].free = Math.max(free, 0);
			}
		}
		table[file] = perItem;
	}
	return table;
}

function decoTracks(
	index: DecoIndex,
	item: DecoItem,
	clip: string | null,
	state: string | null,
): DecoItemTracks | null {
	const key = String(item.n);
	if (state && index.states) return index.states[state]?.[key] ?? null;
	return (clip && index.clips[clip]?.[key]) || null;
}

/**
 * Samples a step track: the value of the last key at or before `time`, the
 * first key's value before the track starts.
 */
export function sampleTrack(track: VisibilityTrack, time: number): number {
	let value = track[0][1];
	for (const [t, v] of track) {
		if (t > time) break;
		value = v;
	}
	return value;
}

/** Clip sources whose clips hold the weapon even without a UI track. */
export type WeaponClipSource =
	| "ui"
	| "battle"
	| "3c"
	| "interact"
	| "dialog"
	| "other";

/**
 * Whether the default weapon shows during `clip` at `time`. UI clips follow
 * their exported track (hidden when the clip has none: the overview loop
 * never draws it), `hideWeapon` clips always hide it, and battle clips show
 * it since the game fights with it drawn.
 */
export function weaponVisible(
	info: WeaponInfo,
	clip: string | null,
	source: WeaponClipSource | null,
	time: number,
): boolean {
	if (!clip) return false;
	if (info.hideWeapon.includes(clip)) return false;
	const t = info.clips[clip];
	if (t) return sampleTrack(t, time) >= 0.5;
	return source === "battle";
}

/**
 * Per-node visibility of one deco item during `clip`: node path → shown.
 * An empty map means the whole item is hidden (no entry for this clip).
 * `state` is the menu state playing the clip, null for a clip on its own.
 */
export function decoVisibility(
	index: DecoIndex,
	item: DecoItem,
	clip: string | null,
	time: number,
	state: string | null = null,
): Record<string, boolean> {
	const perItem = decoTracks(index, item, clip, state);
	if (!perItem) return {};
	const out: Record<string, boolean> = {};
	for (const [path, t] of Object.entries(perItem.visible)) {
		out[path] = sampleTrack(t, time) >= 0.5;
	}
	return out;
}

/**
 * When in `clip` an attachment lets go of its mount and stays where it is
 * while the character moves on; null for one that never does.
 */
export function decoFree(
	index: DecoIndex,
	item: DecoItem,
	clip: string | null,
	state: string | null = null,
): number | null {
	return decoTracks(index, item, clip, state)?.free ?? null;
}

/**
 * Where a prop that lets go of the character at `free` stands at `time`,
 * from where its mount has it. `travel` says how far the game has carried
 * the character over the ground by a time of the clip. A character shown
 * `travelling` moves away from under its mount, so the prop is carried with
 * it until it lets go; one shown in place stays put, and the prop falls
 * behind by what the character has covered since.
 */
export function leftBehind(
	travel: (time: number) => readonly [number, number, number],
	time: number,
	free: number,
	travelling: boolean,
): [number, number, number] {
	if (travelling) {
		const [x, y, z] = travel(Math.min(time, free));
		return [x, y, z];
	}
	if (!(time > free)) return [0, 0, 0];
	const now = travel(time);
	const then = travel(free);
	return [then[0] - now[0], then[1] - now[1], then[2] - now[2]];
}

/** What a prop's own clip is timed by and where it starts. */
export interface DecoOwnClip {
	file: string;
	loop: boolean;
	/**
	 * Seconds into the character's clip at which it starts; below zero when
	 * it began in the clip before.
	 */
	at: number;
	/** Whether it follows the character's clip time (an attachment's does). */
	synced: boolean;
}

/** The clip a prop plays by itself during `clip`, if any. */
export function decoClip(
	index: DecoIndex,
	item: DecoItem,
	clip: string | null,
	state: string | null = null,
): DecoOwnClip | null {
	const own = decoTracks(index, item, clip, state);
	if (!own?.clip) return null;
	return {
		file: own.clip,
		loop: own.loop === true,
		at: own.at ?? 0,
		synced: own.shown !== undefined,
	};
}

/**
 * Whether an attachment is out at `time` of `clip`; null for a prop that has
 * no such window (a deco prop, or an attachment outside its clips).
 */
export function decoGate(
	index: DecoIndex,
	item: DecoItem,
	clip: string | null,
	time: number,
	state: string | null = null,
): boolean | null {
	const shown = decoTracks(index, item, clip, state)?.shown;
	return shown ? sampleTrack(shown, time) >= 0.5 : null;
}

/** Every clip file a prop plays by itself, once each. */
export function decoClipFiles(index: DecoIndex, item: DecoItem): string[] {
	const files = new Set<string>();
	for (const table of [index.clips, index.states ?? {}]) {
		for (const perItem of Object.values(table)) {
			const file = perItem[String(item.n)]?.clip;
			if (file) files.add(file);
		}
	}
	return [...files];
}

/**
 * Whether a prop shows during a clip. An attachment's window (`gate`) comes
 * first: closed hides it, open shows it even with no clip of its own. Then
 * tracked nodes decide when there are any; a prop with only a clip of its
 * own is shown, since its clip is what hides it (it scales the prop to
 * nothing).
 */
export function decoShown(
	visible: Record<string, boolean>,
	playsOwnClip: boolean,
	gate: boolean | null = null,
): boolean {
	if (gate === false) return false;
	const paths = Object.keys(visible);
	if (paths.length) return paths.some((p) => visible[p]);
	return gate === true || playsOwnClip;
}

/**
 * How far a prop's own clock moves between two readings of the character's
 * clip time. A prop's animator runs beside the character's, not off it: its
 * loop is often a different length (Deepfin's is 3.15 s under a 2.5 s idle),
 * so when the character's loop wraps the prop carries on. `previous` is null
 * when the character has just changed clip, whose time is then all that has
 * passed.
 */
export function propClockStep(
	previous: number | null,
	time: number,
	duration: number,
	loops: boolean,
): number {
	if (previous === null) return Math.max(time, 0);
	const step = time - previous;
	// A time that is not a number must not get into the clock: it never leaves.
	if (!Number.isFinite(step)) return 0;
	return loops && duration > 0 && step < -duration / 2 ? step + duration : step;
}

/** Where a prop's clip of `duration` seconds stands `time` seconds into it. */
export function propClipTime(
	time: number,
	duration: number,
	loop: boolean,
): number {
	if (!(duration > 0) || !(time > 0)) return 0;
	return loop ? time % duration : Math.min(time, duration);
}

/**
 * Where a prop's own clip stands: an attachment's runs off the character's
 * clip `time` (it restarts with it), any other prop's off its own `clock`.
 */
export function ownClipTime(
	own: DecoOwnClip,
	clock: number,
	time: number,
	duration: number,
): number {
	return propClipTime((own.synced ? time : clock) - own.at, duration, own.loop);
}

/** The last path segment of a node path (`a/b/Mesh_all` → `Mesh_all`). */
export function nodeName(path: string): string {
	const i = path.lastIndexOf("/");
	return i >= 0 ? path.slice(i + 1) : path;
}
