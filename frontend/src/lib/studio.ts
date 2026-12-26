/**
 * Studio routing helpers shared with the rest of the app. Kept free of three /
 * r3f imports so catalog pages can link into the Studio without pulling the
 * 3D bundle.
 */
import type { CatalogKind } from "@/lib/api";

export const STUDIO_KINDS = [
	"operators",
	"enemies",
	"weapons",
	"npcs",
] as const satisfies readonly CatalogKind[];
export type StudioKind = (typeof STUDIO_KINDS)[number];

export const STUDIO_KIND_LABELS: Record<StudioKind, string> = {
	operators: "Operators",
	enemies: "Enemies",
	weapons: "Weapons",
	npcs: "NPCs",
};

export const STUDIO_KIND_SINGULAR: Record<StudioKind, string> = {
	operators: "Operator",
	enemies: "Enemy",
	weapons: "Weapon",
	npcs: "NPC",
};

export function isStudioKind(value: string | undefined): value is StudioKind {
	return (
		value !== undefined && (STUDIO_KINDS as readonly string[]).includes(value)
	);
}

export interface StudioSearch {
	/** Background id (`stage-light`, `black`, …) or a `#rrggbb` colour. */
	bg?: string;
	/** Animation clip name to select once the model is loaded. */
	clip?: string;
	/** With `shot`: the menu moment the still is taken of when no clip is named. */
	moment?: string;
	/** Clip time in seconds for a still frame from the game's camera, interface hidden. */
	shot?: string;
	/** Dev builds only: load this rigged GLB URL instead of the catalog model. */
	glb?: string;
	/** Dev builds only: JSON with a `CharacterVolume` (or `{ volume }`). */
	volume?: string;
	/** Dev builds only: a second GLB whose animation clips are added. */
	clips?: string;
}

/** Link options for opening an entity in the Studio: `<Link {...studioLink(k, id)} />`. */
export function studioLink(kind: StudioKind, id: string) {
	return {
		to: "/studio/$kind/$id",
		params: { kind, id },
	} as const;
}

/** `?shot=` as a clip time in seconds; null when absent or not a time. */
export function shotSeconds(value: string | undefined): number | null {
	if (value === undefined || value.trim() === "") return null;
	const t = Number(value);
	return Number.isFinite(t) && t >= 0 ? t : null;
}

export type PropsState = "loading" | "ready" | "failed";

/** Where a model's weapon and props stand, and which model that is about. */
export interface PropsStatus {
	model: object | null;
	state: PropsState;
}

/**
 * The props state for the model on show. A status about another model (the
 * one before a switch, or none yet) says nothing: its props still have to
 * start loading.
 */
export function propsStateFor(
	status: PropsStatus,
	model: object | null,
): PropsState {
	return status.model === model ? status.state : "loading";
}

/** Frames drawn after a still's pose is set before it counts as ready. */
export const SHOT_FRAMES = 3;
/** How long a still waits for the weapon and props before going without. */
export const SHOT_PROPS_TIMEOUT_MS = 30_000;

/**
 * One animation frame of a still's wait: the frames left to draw, 0 when the
 * still is ready. Frames only count once the weapon and props are in (or the
 * wait for them has run out), so a still never catches a model half dressed.
 */
export function shotFramesLeft(
	left: number,
	propsSettled: boolean,
	waitedMs: number,
): number {
	if (!propsSettled && waitedMs < SHOT_PROPS_TIMEOUT_MS) return left;
	return Math.max(left - 1, 0);
}
