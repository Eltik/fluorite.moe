/**
 * Studio parity harness: photographs one character on our Studio and on
 * Warfarin Studio in the same state (overview idle, paused at one clip time,
 * interface hidden, white then black backdrop) and scores the difference.
 *
 *   bun run parity                          # capture both sides, then diff
 *   bun run parity capture --only ours      # re-shoot our side only
 *   bun run parity diff                     # re-score the shots on disk
 *
 * Options: --id chr_0035_liino  --kind operators  --t 0
 *          --clip <stem>       our clip, when it is not the menu's idle loop
 *          --ours http://localhost:3000  --out /tmp/studio-parity
 *          --max-delta-e <n>   exit 1 when the whole-figure mean ΔE is above n
 *          --tweak <file.js>   run this script in our page before each shot, to
 *                              try a change without rebuilding (dev builds expose
 *                              the model as window.__studioModel)
 *
 * Needs Google Chrome installed (it is driven headless with the real GPU).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { PNG } from "pngjs";
import { compare, heatmap, type Image, sideBySide } from "./diff";

const VIEWPORT = { width: 1280, height: 720 };
const BACKDROPS = ["white", "black"] as const;
type Backdrop = (typeof BACKDROPS)[number];
type Side = "ours" | "theirs";

interface Options {
	command: "run" | "capture" | "diff";
	id: string;
	kind: string;
	clip: string | null;
	time: number;
	ours: string;
	out: string;
	only: Side | null;
	maxDeltaE: number | null;
	tweak: string | null;
}

function parseArgs(argv: string[]): Options {
	const flags = new Map<string, string>();
	let command: Options["command"] = "run";
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith("--")) {
			const value = argv[++i];
			if (value === undefined) throw new Error(`${arg} needs a value`);
			flags.set(arg.slice(2), value);
		} else if (arg === "run" || arg === "capture" || arg === "diff") {
			command = arg;
		} else {
			throw new Error(`unknown argument ${arg}`);
		}
	}
	const id = flags.get("id") ?? "chr_0035_liino";
	const only = flags.get("only");
	if (only !== undefined && only !== "ours" && only !== "theirs") {
		throw new Error("--only takes ours or theirs");
	}
	const time = Number(flags.get("t") ?? 0);
	if (!Number.isFinite(time) || time < 0) throw new Error("--t is a time ≥ 0");
	const max = flags.get("max-delta-e");
	return {
		command,
		id,
		kind: flags.get("kind") ?? "operators",
		clip: flags.get("clip") ?? null,
		time,
		ours: (flags.get("ours") ?? "http://localhost:3000").replace(/\/$/, ""),
		out: flags.get("out") ?? "/tmp/studio-parity",
		only: only ?? null,
		maxDeltaE: max === undefined ? null : Number(max),
		tweak: flags.get("tweak") ?? null,
	};
}

const shotPath = (
	o: Options,
	side: Side,
	backdrop: Backdrop | "parts",
): string => join(o.out, o.id, `${side}-${backdrop}.png`);

const legendPath = (o: Options): string => join(o.out, o.id, "legend.json");
const statePath = (o: Options): string => join(o.out, o.id, "ours-state.json");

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
	// The last pass is the Parts surface view: one flat colour per material.
	for (const pass of [...BACKDROPS, "parts"] as const) {
		const query = new URLSearchParams({
			shot: String(o.time),
			bg: pass === "parts" ? "white" : pass,
		});
		if (o.clip) query.set("clip", o.clip);
		if (pass === "parts") {
			await page.evaluate(
				(key) => localStorage.setItem(key, '{"surface":"material"}'),
				PREFS_KEY,
			);
		}
		await page.goto(`${o.ours}/studio/${o.kind}/${o.id}?${query}`);
		await page.addStyleTag({ content: HIDE_INTERFACE });
		await page.waitForSelector('html[data-studio-shot="ready"]', {
			timeout: 120_000,
		});
		if (tweak && pass !== "parts") await page.evaluate(tweak);
		// Textures decode and shaders compile for a few frames after the pose lands.
		await page.waitForTimeout(1500);
		await shoot(page, shotPath(o, "ours", pass));
		if (pass === "parts") {
			const shot = await page.evaluate(() => ({
				...document.documentElement.dataset,
			}));
			writeFileSync(legendPath(o), `${shot.studioShotLegend ?? "{}"}\n`);
			writeFileSync(
				statePath(o),
				`${JSON.stringify({ clip: shot.studioShotClip, camera: shot.studioShotCamera })}\n`,
			);
			console.log(
				`ours: clip ${shot.studioShotClip || "(none)"}, ${shot.studioShotCamera} camera`,
			);
			if (shot.studioShotCamera !== "game") {
				console.warn(
					"ours: this character has no game camera, so the framing is our default",
				);
			}
		}
	}
}

/** `m:ss.s / m:ss.s` on Warfarin's transport bar, in seconds. */
async function transportTimes(
	page: Page,
): Promise<{ at: number; total: number } | null> {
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

async function captureTheirs(page: Page, o: Options): Promise<void> {
	await page.goto(`https://studio.warfarin.wiki/char?id=${o.id}`);
	await page.addStyleTag({ content: HIDE_INTERFACE });
	// Welcome and changelog notices, one after the other.
	const ok = page.getByRole("button", { name: "OK", exact: true });
	await ok.first().waitFor({ timeout: 60_000 });
	for (let i = 0; i < 5 && (await ok.count()) > 0; i++) {
		await ok.first().click();
		await page.waitForTimeout(600);
	}
	// The page opens on the overview's entrance and falls into its idle loop.
	// The idle is reached once the clip length changes from the entrance's, or,
	// for a character with no entrance, once the clip wraps around.
	const deadline = Date.now() + 120_000;
	let entrance: number | null = null;
	let last = -1;
	let now = { at: 0, total: 0 };
	let idle = false;
	while (!idle && Date.now() < deadline) {
		await page.waitForTimeout(250);
		const read = await transportTimes(page);
		if (!read || read.total === 0) continue;
		now = read;
		if (entrance === null) entrance = read.total;
		idle = read.total !== entrance || read.at < last - 0.2;
		last = read.at;
	}
	if (!idle) {
		throw new Error(
			`Warfarin: still on the ${now.total}s opening clip after two minutes`,
		);
	}
	await page.getByRole("button", { name: "Pause", exact: true }).click();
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
		{ time: o.time, total: now.total },
	);
	await page.waitForTimeout(500);
	const landed = await transportTimes(page);
	if (!landed || Math.abs(landed.at - o.time) > 0.06) {
		console.warn(
			`Warfarin: asked for ${o.time}s, the transport bar shows ${landed?.at}s`,
		);
	}
	await page.getByRole("button", { name: "Backgrounds", exact: true }).click();
	for (const backdrop of BACKDROPS) {
		const label = backdrop === "white" ? "White" : "Black";
		await page.getByRole("radio", { name: label, exact: true }).click();
		await page.waitForTimeout(800);
		await shoot(page, shotPath(o, "theirs", backdrop));
	}
}

async function capture(o: Options): Promise<void> {
	mkdirSync(join(o.out, o.id), { recursive: true });
	const browser = await chromium.launch({
		channel: "chrome",
		headless: true,
		args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"],
	});
	try {
		for (const side of ["theirs", "ours"] as const) {
			if (o.only && o.only !== side) continue;
			// A fresh profile per side: default settings, no saved preferences.
			const context = await browser.newContext({
				viewport: VIEWPORT,
				deviceScaleFactor: 1,
				colorScheme: "light",
			});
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
	const [refWhite, refBlack, oursWhite, oursBlack] = (
		[
			["theirs", "white"],
			["theirs", "black"],
			["ours", "white"],
			["ours", "black"],
		] as const
	).map(([side, backdrop]) => readPng(shotPath(o, side, backdrop)));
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
	);
	const heat = heatmap(refWhite, delta);
	writePng(join(dir, "aligned.png"), aligned);
	writePng(join(dir, "heat.png"), heat);
	writePng(join(dir, "side.png"), sideBySide([refWhite, aligned, heat]));
	writeFileSync(
		join(dir, "report.json"),
		`${JSON.stringify(
			{
				id: o.id,
				ours: existsSync(statePath(o))
					? JSON.parse(readFileSync(statePath(o), "utf8"))
					: null,
				time: o.time,
				viewport: VIEWPORT,
				capturedAt: new Date().toISOString(),
				...report,
			},
			null,
			"\t",
		)}\n`,
	);
	const a = report.alignment;
	console.log(
		`\n${o.id} @ ${o.time}s\nalignment: scale ${a.scale}, shift (${a.tx}, ${a.ty}) px, silhouette overlap ${a.iou}\n`,
	);
	console.table(
		Object.fromEntries(
			report.regions.map((r) => [
				r.name,
				{
					pixels: r.pixels,
					"mean ΔE": r.meanDeltaE,
					"ΔE>10": `${(r.visiblyDifferent * 100).toFixed(1)}%`,
					"lightness (ours−theirs)": r.lightnessBias,
					"chroma (ours−theirs)": r.chromaBias,
				},
			]),
		),
	);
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

const options = parseArgs(process.argv.slice(2));
if (options.command !== "diff") await capture(options);
process.exit(options.command === "capture" ? 0 : diff(options));
