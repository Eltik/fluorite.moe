/**
 * Studio parity harness: photographs one character on our Studio and on
 * Warfarin Studio in the same state (menu idle loop, paused at one clip time,
 * interface hidden, white then black backdrop) and scores the difference.
 *
 *   bun run parity                          # capture both sides, then diff
 *   bun run parity capture --only ours      # re-shoot our side only
 *   bun run parity diff                     # re-score the shots on disk
 *
 * Options: --id chr_0035_liino  --kind operators  --t 0
 *          --clip <stem>       our clip, when it is not the menu's idle loop
 *          --moment <id>       a moment of our menu (special1, relax, …), played
 *                              as the menu plays it; with --only ours
 *          --files <dir>       a local models folder: files in it replace the
 *                              published ones of the same path on our page
 *          --ours http://localhost:3000  --out /tmp/studio-parity
 *          --max-delta-e <n>   exit 1 when the whole-figure mean ΔE is above n
 *          --model <file.glb>  serve this local model to our page in place of the
 *                              published one, to test an export before it ships
 *          --scale <1|2>       device pixels per CSS pixel on both sides; 2 scores
 *                              small parts (eyes) on four times the pixels
 *          --backdrop <#rrggbb|stage-light|stage-dark>
 *                              shoot our page once more on this colour or
 *                              stage, as ours-backdrop.png: light that adds to
 *                              what is behind it reads on a mid grey as on
 *                              neither white nor black. With a stage,
 *                              Warfarin's side is shot on its matching stage
 *                              too, as theirs-backdrop.png
 *          --tweak <file.js>   run this script in our page before each shot, to
 *                              try a change without rebuilding (dev builds expose
 *                              the character as window.__studioModel)
 *
 * Exit codes: 0 fine, 1 over the --max-delta-e budget, 2 the two sides are not
 * comparable (different clip time, pose or framing), 3 the capture or the diff
 * itself failed.
 *
 * Needs Google Chrome installed (it is driven headless with the real GPU).
 */
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { PNG } from "pngjs";
import {
	isModelRequest,
	listedSeconds,
	modelFilePath,
	type Options,
	parseArgs,
	type ShotState,
	type Side,
	stagePairMismatch,
	stateMismatch,
	stoppedAtEnd,
	TIME_TOLERANCE,
	type TransportTime,
	theirStage,
	wrappedAround,
} from "./args";
import { compare, heatmap, type Image, sideBySide } from "./diff";

const VIEWPORT = { width: 1280, height: 720 };
const BACKDROPS = ["white", "black"] as const;
type Backdrop = (typeof BACKDROPS)[number];
const shotPath = (
	o: Options,
	side: Side,
	backdrop: Backdrop | "parts" | "backdrop",
): string => join(o.out, o.id, `${side}-${backdrop}.png`);

const legendPath = (o: Options): string => join(o.out, o.id, "legend.json");
const statePath = (o: Options, side: Side): string =>
	join(o.out, o.id, `${side}-state.json`);

function readState(o: Options, side: Side): ShotState | null {
	const path = statePath(o, side);
	return existsSync(path)
		? (JSON.parse(readFileSync(path, "utf8")) as ShotState)
		: null;
}

function writeState(o: Options, side: Side, state: ShotState): void {
	writeFileSync(statePath(o, side), `${JSON.stringify(state, null, "\t")}\n`);
}

/**
 * Below this silhouette overlap the two sides are not in the same pose or
 * framing and the colour numbers mean nothing.
 */
const MIN_OVERLAP = 0.9;

/** Where the Studio keeps its display preferences. */
const PREFS_KEY = "fluorite.studio";

/** Everything but the canvas and what contains it, so only the render is shot. */
const HIDE_INTERFACE = `
html.parity-shot body *:not(canvas):not(:has(canvas)) { visibility: hidden !important; }
html.parity-shot canvas { opacity: 1 !important; }
`;

async function shoot(page: Page, path: string): Promise<void> {
	await page.evaluate(() =>
		document.documentElement.classList.add("parity-shot"),
	);
	await page.waitForTimeout(400);
	await page.screenshot({ path });
	await page.evaluate(() =>
		document.documentElement.classList.remove("parity-shot"),
	);
}

async function captureOurs(page: Page, o: Options): Promise<void> {
	const tweak = o.tweak ? readFileSync(o.tweak, "utf8") : null;
	// A shader that does not compile draws nothing and says so only here.
	page.on("console", (message) => {
		if (message.type() === "error") {
			console.warn(`ours console: ${message.text().slice(0, 600)}`);
		}
	});
	page.on("pageerror", (error) => {
		console.warn(`ours page error: ${error.message.slice(0, 600)}`);
	});
	let served = 0;
	if (o.model) {
		const body = readFileSync(o.model);
		await page.route(
			(url) => isModelRequest(url.href, o.id),
			(route) => {
				served += 1;
				return route.fulfill({
					body,
					contentType: "model/gltf-binary",
					headers: { "access-control-allow-origin": "*" },
				});
			},
		);
	}
	let local = 0;
	if (o.files) {
		const root = o.files;
		if (!existsSync(root) || !statSync(root).isDirectory()) {
			throw new Error(`ours: --files ${root} is not a folder`);
		}
		await page.route(
			(url) => modelFilePath(url.href) !== null,
			(route) => {
				// Registered last, so asked first: --model keeps the character.
				if (o.model && isModelRequest(route.request().url(), o.id)) {
					return route.fallback();
				}
				const rest = modelFilePath(route.request().url());
				const file = rest ? join(root, rest) : null;
				if (!file || !existsSync(file) || !statSync(file).isFile()) {
					return route.fallback();
				}
				local += 1;
				return route.fulfill({
					body: readFileSync(file),
					contentType: file.endsWith(".json")
						? "application/json"
						: "model/gltf-binary",
					headers: { "access-control-allow-origin": "*" },
				});
			},
		);
	}
	// One left by an earlier run would pass for this run's, also when this
	// run fails before it gets to its own.
	rmSync(shotPath(o, "ours", "backdrop"), { force: true });
	// The last pass is the Parts surface view: one flat colour per material.
	const passes = [
		...BACKDROPS,
		...(o.backdrop ? (["backdrop"] as const) : []),
		"parts",
	] as const;
	for (const pass of passes) {
		const query = new URLSearchParams({
			shot: String(o.time),
			bg:
				pass === "parts"
					? "white"
					: pass === "backdrop"
						? (o.backdrop ?? "white")
						: pass,
		});
		if (o.clip) query.set("clip", o.clip);
		if (o.moment) query.set("moment", o.moment);
		if (pass === "parts") {
			await page.evaluate(
				(key) => localStorage.setItem(key, '{"surface":"material"}'),
				PREFS_KEY,
			);
		}
		await page.goto(`${o.ours}/studio/${o.kind}/${o.id}?${query}`);
		await page.waitForSelector("html[data-studio-shot]", { timeout: 120_000 });
		const shot = await page.evaluate(() => ({
			...document.documentElement.dataset,
		}));
		if (shot.studioShot !== "ready") {
			throw new Error(
				o.moment
					? `ours: the Studio could not play the menu moment ${o.moment} for the shot (the menu may not have it)`
					: "ours: the Studio could not load the clip for the shot",
			);
		}
		if (o.moment && shot.studioShotMoment !== o.moment) {
			throw new Error(
				`ours: asked for the menu moment ${o.moment}, the Studio played ${shot.studioShotMoment || "none"}`,
			);
		}
		if (shot.studioShotProps && shot.studioShotProps !== "ready") {
			throw new Error(
				`ours: the weapon and props did not load (${shot.studioShotProps}), the shot would be of a model without them`,
			);
		}
		if (o.model && served === 0) {
			throw new Error(
				"ours: the page never asked for the model --model replaces",
			);
		}
		if (o.files && local === 0) {
			console.warn(
				"ours: the page asked for no file that --files holds, so this is the published character",
			);
		}
		if (tweak && pass !== "parts") {
			await page.evaluate(tweak);
			// A paused page draws on demand: without this the shot is the frame
			// from before the tweak.
			await page.evaluate(() =>
				(
					window as unknown as { __studioRedraw?: () => void }
				).__studioRedraw?.(),
			);
		}
		// Textures decode and shaders compile for a few frames after the pose lands.
		await page.waitForTimeout(1500);
		await shoot(page, shotPath(o, "ours", pass));
		if (pass !== "parts") continue;
		writeFileSync(legendPath(o), `${shot.studioShotLegend ?? "{}"}\n`);
		const camera = shot.studioShotCamera === "game" ? "game" : "fallback";
		writeState(o, "ours", {
			time: o.time,
			landed: null,
			clip: shot.studioShotClip || null,
			asked: o.clip !== null,
			moment: shot.studioShotMoment || null,
			camera,
			tweak: o.tweak,
			model: o.model,
			files: o.files,
			scale: o.scale,
			backdrop: o.backdrop,
			capturedAt: new Date().toISOString(),
		});
		console.log(
			`ours: clip ${shot.studioShotClip || "(none)"}, ${camera} camera`,
		);
		if (camera !== "game") {
			console.warn(
				"ours: this character has no game camera, so the framing is our default",
			);
		}
	}
}

/** `m:ss.s / m:ss.s` on Warfarin's transport bar, in seconds. */
async function transportTimes(page: Page): Promise<TransportTime | null> {
	const text = await page.evaluate(() => {
		for (const el of document.querySelectorAll("span")) {
			const t = el.textContent ?? "";
			if (/^\s*\d+:\d\d\.\d\s*\/\s*\d+:\d\d\.\d\s*$/.test(t)) return t;
		}
		return null;
	});
	if (!text) return null;
	const [at, total] = text.split("/").map((part) => {
		const [m, s] = part.trim().split(":");
		return Number(m) * 60 + Number(s);
	});
	return { at, total };
}

/** Passes of Warfarin's idle loop to see before it is paused. */
const IDLE_WRAPS = 2;

/** How many times a seek on Warfarin's transport bar is sent before giving up. */
const SEEK_ATTEMPTS = 3;

/** Moves Warfarin's paused transport bar to `time` and returns where it landed. */
async function seek(
	page: Page,
	time: number,
	total: number,
): Promise<TransportTime> {
	// A seek sent while the page is still acting on the pause is dropped (seen
	// when the pause lands as a short idle wraps), so it is sent until it takes.
	let landed: TransportTime | null = null;
	for (let attempt = 0; attempt < SEEK_ATTEMPTS; attempt++) {
		await page.waitForTimeout(300);
		await page.evaluate(
			({ time, total }) => {
				const seek = document.querySelector<HTMLInputElement>(
					'input[aria-label="Seek"]',
				);
				if (!seek) throw new Error("no seek slider");
				const min = Number(seek.min || 0);
				const max = Number(seek.max || 100);
				const value = min + (max - min) * Math.min(time / total, 1);
				const setter = Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)?.set;
				setter?.call(seek, String(value));
				seek.dispatchEvent(new Event("input", { bubbles: true }));
				seek.dispatchEvent(new Event("change", { bubbles: true }));
			},
			{ time, total },
		);
		await page.waitForTimeout(500);
		landed = await transportTimes(page);
		if (landed && Math.abs(landed.at - time) <= TIME_TOLERANCE) break;
	}
	if (!landed || Math.abs(landed.at - time) > TIME_TOLERANCE) {
		throw new Error(
			`Warfarin: asked for ${time}s, the transport bar shows ${landed?.at}s after ${SEEK_ATTEMPTS} seeks`,
		);
	}
	return landed;
}

/**
 * Plays the clip Warfarin's full animation list names `clip` and returns
 * its length as the transport bar shows it.
 */
async function playTheirClip(
	page: Page,
	clip: string,
	idle: number,
): Promise<number> {
	await page.getByRole("button", { name: "Animations", exact: true }).click();
	await page.getByText("All animations", { exact: true }).click();
	await page.getByPlaceholder("Search animations...").fill(clip);
	await page.waitForTimeout(1200);
	// The search matches parts of names: `relax_sp_01` finds its `ui_` copy too.
	const labels = await page.evaluate(() =>
		[...document.querySelectorAll("button")].map((b) =>
			(b.textContent ?? "").trim(),
		),
	);
	const label = labels.find((text) => text.split(/\s+/)[0] === clip);
	if (!label) {
		throw new Error(
			`Warfarin: no animation named ${clip} in its list (found: ${labels.filter((t) => t.includes(clip)).join(", ") || "none"})`,
		);
	}
	// The bar is the only sign of which clip plays, and it shows a length.
	const listed = listedSeconds(label);
	if (listed === null) {
		throw new Error(
			`Warfarin: the list gives no length for ${clip} ("${label}"), so the clip cannot be told from the one before it`,
		);
	}
	if (Math.abs(listed - idle) <= 0.3) {
		throw new Error(
			`Warfarin: ${clip} is ${listed}s long and the idle loop ${idle}s: the transport bar cannot tell them apart`,
		);
	}
	await page.getByRole("button", { name: label, exact: true }).first().click();
	// The clip is fetched before it plays; until then the bar shows the last one.
	// The clip before it fades out under the first pass, and a pause would
	// freeze that blend (see the idle loop below): the still waits for the
	// clip to come round again.
	const deadline = Date.now() + 120_000 + listed * 1000;
	let total: number | null = null;
	let before: TransportTime | null = null;
	while (Date.now() < deadline) {
		await page.waitForTimeout(250);
		const read = await transportTimes(page);
		if (!read || read.total === 0) continue;
		// The list rounds a length up where the bar cuts it off (17.2 s, 0:17.1).
		if (Math.abs(read.total - listed) > 0.15) {
			before = null;
			continue;
		}
		// A clip that does not loop stops on its last frame, as played out
		// as one that has come round.
		if (wrappedAround(before, read) || stoppedAtEnd(before, read)) {
			total = read.total;
			break;
		}
		before = read;
	}
	if (total === null) {
		throw new Error(
			`Warfarin: ${clip} did not play through once within ${Math.round(120 + listed)} seconds`,
		);
	}
	await page.getByRole("button", { name: "Animations", exact: true }).click();
	return total;
}

async function captureTheirs(page: Page, o: Options): Promise<void> {
	// What an earlier run left would pass for this run's, also when this run
	// fails before it gets to its own: its stage shot, and the state that
	// vouches for shots this run may have half replaced.
	rmSync(shotPath(o, "theirs", "backdrop"), { force: true });
	rmSync(join(o.out, o.id, "theirs-state.json"), { force: true });
	await page.goto(`https://studio.warfarin.wiki/char?id=${o.id}`);
	// Welcome and changelog notices, one after the other, when there are any.
	const ok = page.getByRole("button", { name: "OK", exact: true });
	await ok
		.first()
		.waitFor({ timeout: 20_000 })
		.catch(() => {});
	for (let i = 0; i < 5 && (await ok.count()) > 0; i++) {
		await ok.first().click();
		await page.waitForTimeout(600);
	}
	// The page opens on the overview's entrance, sometimes more than one
	// clip of it, and falls into its idle loop: the first clip to wrap around.
	// The entrance is still fading out during the first pass of a short loop
	// (chr_0026_lastrite: a 2.5 s loop under a longer fade), and a pause would
	// freeze that blend, so the still waits for the loop to come round again.
	const deadline = Date.now() + 180_000;
	let before: TransportTime | null = null;
	let now: TransportTime = { at: 0, total: 0 };
	let wraps = 0;
	while (wraps < IDLE_WRAPS && Date.now() < deadline) {
		await page.waitForTimeout(250);
		const read = await transportTimes(page);
		if (!read || read.total === 0) continue;
		if (before && read.total !== before.total) wraps = 0;
		if (wrappedAround(before, read)) wraps++;
		now = read;
		before = read;
	}
	const idle = wraps >= IDLE_WRAPS;
	if (o.theirsClip) {
		if (!idle) {
			throw new Error(
				"Warfarin: no idle loop was seen before --theirs-clip could be picked",
			);
		}
		now = {
			at: 0,
			total: await playTheirClip(page, o.theirsClip, now.total),
		};
	} else if (!idle) {
		throw new Error(
			`Warfarin: no clip looped twice within three minutes (last seen ${now.at}s of ${now.total}s): the idle may be longer than that, or the page is paused`,
		);
	}
	if (o.time > now.total + TIME_TOLERANCE) {
		throw new Error(
			`Warfarin: ${o.theirsClip ?? "the idle loop"} is ${now.total}s long, --t ${o.time} is past its end`,
		);
	}
	// A clip that stopped at its end shows Play: there is nothing to pause.
	const pause = page.getByRole("button", { name: "Pause", exact: true });
	if ((await pause.count()) > 0) await pause.click();
	const landed = await seek(page, o.time, now.total);
	await page.getByRole("button", { name: "Backgrounds", exact: true }).click();
	for (const backdrop of BACKDROPS) {
		const label = backdrop === "white" ? "White" : "Black";
		await page.getByRole("radio", { name: label, exact: true }).click();
		await page.waitForTimeout(800);
		await shoot(page, shotPath(o, "theirs", backdrop));
	}
	// The state is written whether or not the stage shot comes off: the
	// white and black shots beside it are this run's already.
	let stage: string | null = null;
	try {
		const label = theirStage(o.backdrop);
		if (label) {
			await page.getByRole("radio", { name: label, exact: true }).click();
			await page.waitForTimeout(800);
			await shoot(page, shotPath(o, "theirs", "backdrop"));
			stage = o.backdrop;
		}
	} finally {
		writeState(o, "theirs", {
			time: o.time,
			landed: landed.at,
			clip: o.theirsClip,
			backdrop: stage,
			camera: null,
			tweak: null,
			scale: o.scale,
			capturedAt: new Date().toISOString(),
		});
	}
}

async function capture(o: Options): Promise<void> {
	mkdirSync(join(o.out, o.id), { recursive: true });
	const browser = await chromium.launch({
		channel: "chrome",
		headless: true,
		// The ANGLE flag picks the GPU backend on macOS and is ignored elsewhere.
		args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"],
	});
	try {
		for (const side of ["theirs", "ours"] as const) {
			if (o.only && o.only !== side) continue;
			// A fresh profile per side: default settings, no saved preferences.
			const context = await browser.newContext({
				viewport: VIEWPORT,
				deviceScaleFactor: o.scale,
				colorScheme: "light",
			});
			// As an init script the style survives reloads (a dev server may
			// reload the page once while it optimises dependencies).
			await context.addInitScript((css) => {
				const add = () => {
					const style = document.createElement("style");
					style.textContent = css;
					document.head.append(style);
				};
				if (document.head) add();
				else document.addEventListener("DOMContentLoaded", add);
			}, HIDE_INTERFACE);
			const page = await context.newPage();
			console.log(`capturing ${side}…`);
			await (side === "ours" ? captureOurs(page, o) : captureTheirs(page, o));
			await context.close();
		}
	} finally {
		await browser.close();
	}
}

function readPng(path: string): Image {
	const png = PNG.sync.read(readFileSync(path));
	return {
		width: png.width,
		height: png.height,
		data: new Uint8Array(png.data),
	};
}

function writePng(path: string, image: Image): void {
	const png = new PNG({ width: image.width, height: image.height });
	png.data = Buffer.from(image.data);
	writeFileSync(path, PNG.sync.write(png));
}

function diff(o: Options): number {
	const dir = join(o.out, o.id);
	const theirs = readState(o, "theirs");
	const ours = readState(o, "ours");
	const mismatch = stateMismatch(theirs, ours);
	if (mismatch || !theirs || !ours) {
		console.error(`FAIL: ${mismatch}; nothing was scored`);
		return 2;
	}
	const pair = stagePairMismatch(theirs, ours);
	if (pair) console.warn(`note: ${pair}`);
	const [refWhite, refBlack, oursWhite, oursBlack] = (
		[
			["theirs", "white"],
			["theirs", "black"],
			["ours", "white"],
			["ours", "black"],
		] as const
	).map(([side, backdrop]) => readPng(shotPath(o, side, backdrop)));
	// A state file that says one scale over shots taken at another would
	// pass the comparison above while measuring the rim at the wrong width.
	const scale = theirs.scale ?? 1;
	for (const [side, shot] of [
		["Warfarin's", refWhite],
		["our", oursWhite],
	] as const) {
		if (shot.width !== VIEWPORT.width * scale) {
			console.error(
				`FAIL: ${side} shots are ${shot.width} px wide, not ${VIEWPORT.width * scale} as scale ${scale} gives; nothing was scored`,
			);
			return 2;
		}
	}
	const parts = existsSync(legendPath(o))
		? {
				image: readPng(shotPath(o, "ours", "parts")),
				legend: JSON.parse(readFileSync(legendPath(o), "utf8")) as Record<
					string,
					string
				>,
			}
		: undefined;
	const { report, aligned, delta } = compare(
		refWhite,
		refBlack,
		oursWhite,
		oursBlack,
		parts,
		scale,
	);
	const heat = heatmap(refWhite, delta);
	writePng(join(dir, "aligned.png"), aligned);
	writePng(join(dir, "heat.png"), heat);
	writePng(join(dir, "side.png"), sideBySide([refWhite, aligned, heat]));
	writeFileSync(
		join(dir, "report.json"),
		`${JSON.stringify(
			{ id: o.id, viewport: VIEWPORT, theirs, ours, ...report },
			null,
			"\t",
		)}\n`,
	);
	const a = report.alignment;
	console.log(
		`\n${o.id} @ ${ours.time}s${ours.tweak ? `, tweak ${ours.tweak}` : ""}\nalignment: scale ${a.scale}, shift (${a.tx}, ${a.ty}) px, silhouette overlap ${a.iou}\n`,
	);
	const rows: Record<string, Record<string, string | number>> = {};
	for (const r of report.regions) {
		// A material may be named like a fixed region.
		const key =
			r.kind === "part" && r.name in rows ? `${r.name} (part)` : r.name;
		rows[key] = {
			pixels: r.pixels,
			"mean ΔE": r.meanDeltaE,
			"ΔE>10": `${(r.visiblyDifferent * 100).toFixed(1)}%`,
			"lightness (ours−theirs)": r.lightnessBias,
			"chroma (ours−theirs)": r.chromaBias,
		};
	}
	console.table(rows);
	console.log(`\nreport and images: ${dir}`);
	if (a.iou < MIN_OVERLAP) {
		console.error(
			`FAIL: the silhouettes overlap by ${a.iou}, under ${MIN_OVERLAP}: the two sides are not in the same pose or framing, so the numbers above are not a comparison`,
		);
		return 2;
	}
	const all = report.regions[0].meanDeltaE;
	if (o.maxDeltaE !== null && all > o.maxDeltaE) {
		console.error(`FAIL: mean ΔE ${all} is above ${o.maxDeltaE}`);
		return 1;
	}
	return 0;
}

async function main(): Promise<number> {
	let options: Options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error((error as Error).message);
		return 3;
	}
	try {
		if (options.command !== "diff") await capture(options);
		return options.command === "capture" ? 0 : diff(options);
	} catch (error) {
		console.error(`FAIL: ${(error as Error).message}`);
		return 3;
	}
}

process.exit(await main());
