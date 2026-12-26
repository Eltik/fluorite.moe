/** Command-line arguments of the parity harness, free of I/O so they can be tested. */

export type Side = "ours" | "theirs";

export interface Options {
	command: "run" | "capture" | "diff";
	id: string;
	kind: string;
	/** Our clip stem; null plays the menu's idle loop. */
	clip: string | null;
	/**
	 * A moment of our character menu (`special1`, `relax`, …): its state is
	 * played as the menu plays it, where props are read by state.
	 */
	moment: string | null;
	/**
	 * The clip Warfarin's side plays in place of its idle loop, by the name
	 * its animation list gives it (`relax_sp_01`, `ui_relax_sp_01`).
	 */
	theirsClip: string | null;
	time: number;
	ours: string;
	out: string;
	only: Side | null;
	maxDeltaE: number | null;
	tweak: string | null;
	/** A local GLB served to our page in place of the character's rigged model. */
	model: string | null;
	/**
	 * A local models folder: any published model file that also exists here
	 * is served from here instead.
	 */
	files: string | null;
	/** Device pixels per CSS pixel of both shots: 2 scores small parts on four times the pixels. */
	scale: number;
	/**
	 * A colour, or one of the Studio's two stages, our page is shot on once
	 * more, as `ours-backdrop.png`: light that adds to what is behind it
	 * shows on a mid grey as on neither white nor black, so the pair cannot
	 * stand in for it; and a stage is drawn in the canvas, where the page's
	 * own colour is behind it.
	 */
	backdrop: string | null;
}

const FLAGS = [
	"id",
	"kind",
	"clip",
	"moment",
	"theirs-clip",
	"t",
	"ours",
	"out",
	"only",
	"max-delta-e",
	"tweak",
	"model",
	"files",
	"scale",
	"backdrop",
] as const;
type Flag = (typeof FLAGS)[number];

// Our canvas caps its pixel ratio at 2, so a 3x shot of it would be upscaled.
const SCALES: readonly number[] = [1, 2];
const STAGES: readonly string[] = ["stage-light", "stage-dark"];

/** The stage on Warfarin's Backgrounds panel that one of ours answers to. */
export function theirStage(backdrop: string | null): string | null {
	if (backdrop === "stage-light") return "Light menu";
	if (backdrop === "stage-dark") return "Dark menu";
	return null;
}

const COMMANDS = ["run", "capture", "diff"] as const;

function number(flag: string, value: string | undefined): number | null {
	if (value === undefined) return null;
	const n = Number(value);
	if (value.trim() === "" || !Number.isFinite(n) || n < 0) {
		throw new Error(`--${flag} takes a number ≥ 0, got "${value}"`);
	}
	return n;
}

/** Throws on anything it does not understand, so a typo never runs at defaults. */
export function parseArgs(argv: string[]): Options {
	const flags = new Map<Flag, string>();
	let command: Options["command"] | null = null;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith("--")) {
			const name = arg.slice(2) as Flag;
			if (!FLAGS.includes(name)) throw new Error(`unknown option ${arg}`);
			const value = argv[++i];
			if (value === undefined || value.startsWith("--")) {
				throw new Error(`${arg} needs a value`);
			}
			flags.set(name, value);
		} else if ((COMMANDS as readonly string[]).includes(arg)) {
			if (command) throw new Error(`two commands: ${command} and ${arg}`);
			command = arg as Options["command"];
		} else {
			throw new Error(`unknown argument ${arg}`);
		}
	}
	const only = flags.get("only");
	if (only !== undefined && only !== "ours" && only !== "theirs") {
		throw new Error("--only takes ours or theirs");
	}
	const scale = number("scale", flags.get("scale")) ?? 1;
	if (!SCALES.includes(scale)) {
		throw new Error(
			`--scale takes ${SCALES.join(", ")}, got "${flags.get("scale")}"`,
		);
	}
	const backdrop = flags.get("backdrop") ?? null;
	if (
		backdrop !== null &&
		!/^#[0-9a-f]{6}$/i.test(backdrop) &&
		!STAGES.includes(backdrop)
	) {
		throw new Error(
			`--backdrop takes a colour as #rrggbb or ${STAGES.join(", ")}, got "${backdrop}"`,
		);
	}
	if (backdrop !== null && only === "theirs" && !theirStage(backdrop)) {
		throw new Error(
			"--backdrop with a colour is a shot of ours: not with --only theirs",
		);
	}
	const resolved = command ?? "run";
	if (resolved === "capture" && flags.has("max-delta-e")) {
		throw new Error("--max-delta-e has no meaning for capture");
	}
	if (resolved === "diff") {
		for (const name of [
			"only",
			"tweak",
			"model",
			"files",
			"scale",
			"backdrop",
			"clip",
			"moment",
			"theirs-clip",
			"t",
			"ours",
			"kind",
		] as const) {
			if (flags.has(name)) {
				throw new Error(
					`--${name} has no meaning for diff: it scores the shots on disk`,
				);
			}
		}
	}
	if (flags.has("clip") && flags.has("moment")) {
		throw new Error("--clip and --moment name two things to play: give one");
	}
	const theirsClip = flags.get("theirs-clip") ?? null;
	if (theirsClip !== null && !/^[a-z0-9_]+$/.test(theirsClip)) {
		throw new Error(
			"--theirs-clip takes a clip as Warfarin's animation list names it (relax_sp_01)",
		);
	}
	if (theirsClip !== null && only === "ours") {
		throw new Error("--theirs-clip has no meaning with --only ours");
	}
	if (theirsClip !== null && only !== "theirs") {
		const clip = flags.get("clip");
		if (!clip || !sameClip(clip, theirsClip)) {
			throw new Error(
				`--theirs-clip ${theirsClip} needs --clip to name our copy of that clip (a_actor_<name>_${theirsClip})`,
			);
		}
	}
	if (flags.get("moment") === "") {
		throw new Error("--moment needs the id of a moment (special1, relax, …)");
	}
	if (flags.has("moment") && (only !== "ours" || resolved !== "capture")) {
		throw new Error(
			"--moment plays a moment of our menu: it needs capture --only ours, Warfarin is shot on its idle loop",
		);
	}
	return {
		command: resolved,
		id: flags.get("id") ?? "chr_0035_liino",
		kind: flags.get("kind") ?? "operators",
		clip: flags.get("clip") ?? null,
		moment: flags.get("moment") ?? null,
		theirsClip,
		time: number("t", flags.get("t")) ?? 0,
		ours: (flags.get("ours") ?? "http://localhost:3000").replace(/\/$/, ""),
		out: flags.get("out") ?? "/tmp/studio-parity",
		only: only ?? null,
		maxDeltaE: number("max-delta-e", flags.get("max-delta-e")),
		tweak: flags.get("tweak") ?? null,
		model: flags.get("model") ?? null,
		files: flags.get("files")?.replace(/\/$/, "") ?? null,
		scale,
		backdrop,
	};
}

/** What one side's shots on disk were taken of. */
export interface ShotState {
	time: number;
	/** The clip time the page reported after seeking, when it shows one. */
	landed: number | null;
	clip: string | null;
	/** The menu moment played in place of a clip; absent on older shots. */
	moment?: string | null;
	/** Whether the clip was asked for by name (ours), not the idle loop's. */
	asked?: boolean;
	camera: "game" | "fallback" | null;
	tweak: string | null;
	/** The local model file shot in place of the published one, if any. */
	model?: string | null;
	/** The local models folder served over the published files, if any. */
	files?: string | null;
	/** Device pixels per CSS pixel; absent on shots from before the option. */
	scale?: number;
	/**
	 * What this side's `-backdrop.png` was shot on, when there is one: ours a
	 * colour or a stage, Warfarin's the stage of ours it answers to.
	 */
	backdrop?: string | null;
	capturedAt: string;
}

/** Whether a request is for the rigged model of `id` (not one of its clips). */
export function isModelRequest(url: string, id: string): boolean {
	const path = new URL(url).pathname;
	return path.endsWith(`/${id}.glb`) && !path.includes("/clips/");
}

/**
 * The path below the models root that a request asks for, or null when it is
 * not for a model file.
 */
export function modelFilePath(url: string): string | null {
	let path: string;
	try {
		path = decodeURIComponent(new URL(url).pathname);
	} catch {
		return null;
	}
	const at = path.indexOf("/files/models/");
	if (at < 0) return null;
	const rest = path.slice(at + "/files/models/".length);
	// Joined onto a local folder: nothing that could step out of it.
	if (/[\\\0]/.test(rest)) return null;
	const parts = rest.split("/");
	return parts.every((part) => part && part !== "." && part !== "..")
		? rest
		: null;
}

/** Clip times this far apart still count as the same frame (seconds). */
export const TIME_TOLERANCE = 0.06;

/** A reading of Warfarin's transport bar: clip time and clip length, in seconds. */
export interface TransportTime {
	at: number;
	total: number;
}

/** How close to its end a clip must have been for a jump back to count as a loop, in seconds. */
export const WRAP_TAIL = 0.6;

/**
 * Whether a clip that does not loop has stopped on its last frame: the bar
 * stands at the clip's end in two readings running. A looping clip passes
 * its end and is not read there twice.
 */
export function stoppedAtEnd(
	before: TransportTime | null,
	now: TransportTime,
): boolean {
	return (
		before !== null &&
		now.total === before.total &&
		now.at === before.at &&
		now.at >= now.total - 0.05
	);
}

/**
 * Whether the transport bar just wrapped around inside one clip. Only a
 * looping clip does that, and the idle is the only one that loops: the page
 * may play more than one clip before it (a different length is a new clip,
 * not a wrap). The time must have been near the clip's end, so an entrance
 * restarted midway, or seeked back, is not taken for a loop.
 */
export function wrappedAround(
	before: TransportTime | null,
	now: TransportTime,
): boolean {
	return (
		before !== null &&
		now.total === before.total &&
		before.at > before.total - WRAP_TAIL &&
		now.at < before.at - 0.2
	);
}

/**
 * Why two sides' shots cannot be compared, or null when they can: they must
 * both exist and show the same clip time.
 */
/**
 * Whether our clip stem (`a_actor_liino_ui_relax_sp_01`) is the clip
 * Warfarin lists under `theirs` (`ui_relax_sp_01`): the whole name after the
 * character's, so the plain clip is not taken for its `ui_` copy.
 */
export function sameClip(ours: string, theirs: string): boolean {
	const rest = ours.toLowerCase().match(/^a_actor_[a-z0-9]+_(.+)$/)?.[1];
	return rest === theirs.toLowerCase();
}

/** The seconds in the length Warfarin's animation list shows (`13.7 MB · 17.2 s`). */
export function listedSeconds(label: string): number | null {
	const seconds = label.match(/·\s*(\d+(?:\.\d+)?)\s*s\b/)?.[1];
	return seconds === undefined ? null : Number(seconds);
}

/**
 * What is wrong with reading the two sides' stage shots as a pair, or null:
 * the white and black shots are scored without them, so this is said and
 * does not stop a diff.
 */
export function stagePairMismatch(
	theirs: ShotState | null,
	ours: ShotState | null,
): string | null {
	const theirStageShot = theirs?.backdrop ?? null;
	const ourStageShot = theirStage(ours?.backdrop ?? null)
		? (ours?.backdrop ?? null)
		: null;
	if (theirStageShot === ourStageShot) return null;
	if (theirStageShot === null) {
		return `our side has a shot on ${ourStageShot} and Warfarin's has none`;
	}
	if (ourStageShot === null) {
		return `Warfarin's side has a shot on ${theirStageShot} and ours has none`;
	}
	return `Warfarin's side was shot on ${theirStageShot} and ours on ${ourStageShot}: the stage shots are not a pair`;
}

export function stateMismatch(
	theirs: ShotState | null,
	ours: ShotState | null,
): string | null {
	if (!theirs) return "there are no shots of Warfarin's side: run a capture";
	if (!ours) return "there are no shots of our side: run a capture";
	if (Math.abs(theirs.time - ours.time) > TIME_TOLERANCE) {
		return `Warfarin's side was shot at ${theirs.time}s and ours at ${ours.time}s`;
	}
	const theirClip = theirs.clip ?? null;
	// Our idle shot names the idle clip too; a clip asked for is another matter.
	if (theirClip === null && ours.asked && !ours.moment) {
		return `our side was shot on ${ours.clip} and Warfarin's on its idle loop: pass --theirs-clip`;
	}
	if (theirClip !== null && (!ours.clip || !sameClip(ours.clip, theirClip))) {
		return `Warfarin's side was shot on ${theirClip} and ours on ${ours.clip ?? "the idle loop"}`;
	}
	if (ours.moment) {
		return `our side was shot on the menu moment ${ours.moment} and Warfarin's on ${theirClip ?? "its idle loop"}`;
	}
	if ((theirs.scale ?? 1) !== (ours.scale ?? 1)) {
		return `Warfarin's side was shot at scale ${theirs.scale ?? 1} and ours at ${ours.scale ?? 1}`;
	}
	for (const [name, s] of [
		["Warfarin's", theirs],
		["our", ours],
	] as const) {
		if (s.landed !== null && Math.abs(s.landed - s.time) > TIME_TOLERANCE) {
			return `${name} side was asked for ${s.time}s and landed on ${s.landed}s`;
		}
	}
	return null;
}
