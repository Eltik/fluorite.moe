/**
 * Studio display preferences, persisted per viewer in localStorage.
 * A tiny external store (useSyncExternalStore) so the canvas and the overlay
 * read the same values without prop drilling.
 */
import { useSyncExternalStore } from "react";

export const BACKGROUND_IDS = [
	"auto",
	"stage-light",
	"stage-dark",
	"black",
	"white",
	"grey",
	"custom",
] as const;
export type BackgroundId = (typeof BACKGROUND_IDS)[number];

export const LIGHTING_IDS = ["studio", "soft", "dramatic", "flat"] as const;
export type LightingId = (typeof LIGHTING_IDS)[number];

export const SHADING_IDS = ["toon", "standard"] as const;
export type ShadingId = (typeof SHADING_IDS)[number];

export const PICKER_KINDS = [
	"operators",
	"enemies",
	"weapons",
	"npcs",
] as const;
export type PickerKind = (typeof PICKER_KINDS)[number];

export type ZUpMode = "auto" | "on" | "off";

export const DPR_CAPS = [1, 1.5, 2, 3] as const;

/** Debug surface views drawn instead of the shaded materials. */
export const SURFACE_IDS = ["shaded", "albedo", "uv", "material"] as const;
export type SurfaceId = (typeof SURFACE_IDS)[number];

/** On-screen zoom buttons: touch devices only, always, or never. */
export const ZOOM_CONTROL_MODES = ["auto", "always", "never"] as const;
export type ZoomControlMode = (typeof ZOOM_CONTROL_MODES)[number];

export const VIEW_TABS = ["camera", "display", "inspect", "capture"] as const;
export type ViewTab = (typeof VIEW_TABS)[number];

export interface StudioPrefs {
	background: BackgroundId;
	customColor: string;
	lighting: LightingId;
	shading: ShadingId;
	outlines: boolean;
	exposure: number;
	grid: boolean;
	floor: boolean;
	groundShadow: boolean;
	wireframe: boolean;
	/** Draw the wireframe over the shaded model instead of replacing it. */
	wireframeOverlay: boolean;
	skeleton: boolean;
	/** Whole-model bounding box. */
	bounds: boolean;
	/** World axes at the origin. */
	axes: boolean;
	/** Shaded materials, flat base colour, or a UV checker. */
	surface: SurfaceId;
	autoRotate: boolean;
	stats: boolean;
	zoomControls: ZoomControlMode;
	/** Capture without the backdrop (PNG alpha). */
	captureTransparent: boolean;
	/** Last tab opened in the View panel. */
	viewTab: ViewTab;
	/** Toon mode: the key light follows the camera (else the front view). */
	lightFollow: boolean;
	/** Toon mode: soft bloom post pass. */
	bloom: boolean;
	/** Toon mode: the character's additional wrap lights. */
	extraLights: boolean;
	/** Toon mode: the character's rim lights (needs `extraLights`). */
	rimLights: boolean;
	/** Toon mode: the character shadows itself (and the floor). */
	selfShadow: boolean;
	dprCap: number;
	zUp: ZUpMode;
	welcomeDismissed: boolean;
	/** Last tab opened in the model picker. */
	pickerKind: PickerKind;
	/** Let root-motion clips travel instead of playing in place. */
	rootMotion: boolean;
	/** Last tab opened in the animations panel. */
	clipTab: ClipTab;
	/** Show the operator's default weapon on its mount. */
	showWeapon: boolean;
	/** Show the character-screen props (deco meshes). */
	showProps: boolean;
}

export const CLIP_TABS = ["featured", "all"] as const;
export type ClipTab = (typeof CLIP_TABS)[number];

export const DEFAULT_PREFS: StudioPrefs = {
	background: "auto",
	customColor: "#2b2540",
	lighting: "studio",
	shading: "toon",
	outlines: true,
	exposure: 1,
	grid: false,
	floor: true,
	groundShadow: true,
	wireframe: false,
	wireframeOverlay: false,
	skeleton: false,
	bounds: false,
	axes: false,
	surface: "shaded",
	autoRotate: false,
	stats: false,
	zoomControls: "auto",
	captureTransparent: false,
	viewTab: "camera",
	lightFollow: true,
	bloom: false,
	extraLights: true,
	rimLights: false,
	selfShadow: true,
	dprCap: 2,
	zUp: "auto",
	welcomeDismissed: false,
	pickerKind: "operators",
	rootMotion: false,
	clipTab: "featured",
	showWeapon: true,
	showProps: true,
};

const KEY = "fluorite.studio";

function pick<T extends string>(
	value: unknown,
	allowed: readonly T[],
	fallback: T,
): T {
	return typeof value === "string" &&
		(allowed as readonly string[]).includes(value)
		? (value as T)
		: fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

export function isHexColor(value: unknown): value is string {
	return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

function read(): StudioPrefs {
	try {
		const raw = window.localStorage.getItem(KEY);
		if (!raw) return DEFAULT_PREFS;
		const p = JSON.parse(raw) as Record<string, unknown>;
		const d = DEFAULT_PREFS;
		return {
			background: pick(p.background, BACKGROUND_IDS, d.background),
			customColor: isHexColor(p.customColor) ? p.customColor : d.customColor,
			lighting: pick(p.lighting, LIGHTING_IDS, d.lighting),
			shading: pick(p.shading, SHADING_IDS, d.shading),
			outlines: bool(p.outlines, d.outlines),
			exposure:
				typeof p.exposure === "number" &&
				p.exposure >= 0.25 &&
				p.exposure <= 2.5
					? p.exposure
					: d.exposure,
			grid: bool(p.grid, d.grid),
			floor: bool(p.floor, d.floor),
			groundShadow: bool(p.groundShadow, d.groundShadow),
			wireframe: bool(p.wireframe, d.wireframe),
			wireframeOverlay: bool(p.wireframeOverlay, d.wireframeOverlay),
			skeleton: bool(p.skeleton, d.skeleton),
			bounds: bool(p.bounds, d.bounds),
			axes: bool(p.axes, d.axes),
			surface: pick(p.surface, SURFACE_IDS, d.surface),
			autoRotate: bool(p.autoRotate, d.autoRotate),
			stats: bool(p.stats, d.stats),
			zoomControls: pick(p.zoomControls, ZOOM_CONTROL_MODES, d.zoomControls),
			captureTransparent: bool(p.captureTransparent, d.captureTransparent),
			viewTab: pick(p.viewTab, VIEW_TABS, d.viewTab),
			lightFollow: bool(p.lightFollow, d.lightFollow),
			bloom: bool(p.bloom, d.bloom),
			extraLights: bool(p.extraLights, d.extraLights),
			rimLights: bool(p.rimLights, d.rimLights),
			selfShadow: bool(p.selfShadow, d.selfShadow),
			dprCap:
				typeof p.dprCap === "number" &&
				(DPR_CAPS as readonly number[]).includes(p.dprCap)
					? p.dprCap
					: d.dprCap,
			zUp: pick(p.zUp, ["auto", "on", "off"] as const, d.zUp),
			welcomeDismissed: bool(p.welcomeDismissed, d.welcomeDismissed),
			pickerKind: pick(p.pickerKind, PICKER_KINDS, d.pickerKind),
			rootMotion: bool(p.rootMotion, d.rootMotion),
			clipTab: pick(p.clipTab, CLIP_TABS, d.clipTab),
			showWeapon: bool(p.showWeapon, d.showWeapon),
			showProps: bool(p.showProps, d.showProps),
		};
	} catch {
		return DEFAULT_PREFS;
	}
}

let current: StudioPrefs | null = null;
const listeners = new Set<() => void>();

function snapshot(): StudioPrefs {
	if (current === null) current = read();
	return current;
}

export function getPrefs(): StudioPrefs {
	return snapshot();
}

export function setPrefs(patch: Partial<StudioPrefs>): void {
	current = { ...snapshot(), ...patch };
	try {
		window.localStorage.setItem(KEY, JSON.stringify(current));
	} catch {
		// Storage unavailable (private mode): keep the values in memory.
	}
	for (const listener of listeners) listener();
}

/** Restores every display preference except the welcome hint and remembered tabs. */
export function resetPrefs(): void {
	const { welcomeDismissed, pickerKind, clipTab, viewTab } = snapshot();
	setPrefs({
		...DEFAULT_PREFS,
		welcomeDismissed,
		pickerKind,
		clipTab,
		viewTab,
	});
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key !== KEY) return;
		current = read();
		listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

export function usePrefs(): StudioPrefs {
	return useSyncExternalStore(subscribe, snapshot, () => DEFAULT_PREFS);
}
