import { describe, expect, test } from "bun:test";
import {
	isModelRequest,
	listedSeconds,
	modelFilePath,
	parseArgs,
	type ShotState,
	sameClip,
	stagePairMismatch,
	stateMismatch,
	stoppedAtEnd,
	theirStage,
	wrappedAround,
} from "./args";

describe("parseArgs", () => {
	test("defaults to a full run of Liino's idle loop", () => {
		expect(parseArgs([])).toEqual({
			command: "run",
			id: "chr_0035_liino",
			kind: "operators",
			clip: null,
			moment: null,
			theirsClip: null,
			time: 0,
			ours: "http://localhost:3000",
			out: "/tmp/studio-parity",
			only: null,
			maxDeltaE: null,
			tweak: null,
			model: null,
			files: null,
			scale: 1,
			backdrop: null,
		});
	});

	test("takes a backdrop colour or stage for one more shot of ours, and nothing else", () => {
		expect(parseArgs(["capture", "--backdrop", "#B2b2b2"]).backdrop).toBe(
			"#B2b2b2",
		);
		expect(parseArgs(["capture", "--backdrop", "stage-light"]).backdrop).toBe(
			"stage-light",
		);
		expect(parseArgs(["capture", "--backdrop", "stage-dark"]).backdrop).toBe(
			"stage-dark",
		);
		expect(
			parseArgs(["capture", "--only", "theirs", "--backdrop", "stage-dark"])
				.backdrop,
		).toBe("stage-dark");
		expect(() =>
			parseArgs(["capture", "--only", "theirs", "--backdrop", "#b2b2b2"]),
		).toThrow(/ours/);
		expect(theirStage("stage-light")).toBe("Light menu");
		expect(theirStage("stage-dark")).toBe("Dark menu");
		expect(theirStage("#b2b2b2")).toBeNull();
		expect(theirStage(null)).toBeNull();
		expect(() => parseArgs(["--backdrop", "grey"])).toThrow(/#rrggbb/);
		expect(() => parseArgs(["--backdrop", "#fff"])).toThrow(/#rrggbb/);
		expect(() => parseArgs(["diff", "--backdrop", "#b2b2b2"])).toThrow(/diff/);
	});

	test("reads commands and options", () => {
		const o = parseArgs([
			"capture",
			"--only",
			"ours",
			"--t",
			"1.5",
			"--ours",
			"http://localhost:3187/",
			"--id",
			"chr_0004_pelica",
		]);
		expect(o.command).toBe("capture");
		expect(o.only).toBe("ours");
		expect(o.time).toBe(1.5);
		expect(o.ours).toBe("http://localhost:3187");
		expect(o.id).toBe("chr_0004_pelica");
		expect(parseArgs(["--max-delta-e", "3"]).maxDeltaE).toBe(3);
	});

	test("rejects misspelt options instead of running at defaults", () => {
		expect(() => parseArgs(["--time", "2"])).toThrow(/unknown option --time/);
		expect(() => parseArgs(["--max-deltae", "3"])).toThrow(/unknown option/);
		expect(() => parseArgs(["shoot"])).toThrow(/unknown argument/);
		expect(() => parseArgs(["capture", "diff"])).toThrow(/two commands/);
	});

	test("takes a menu moment for our side alone, and not beside a clip", () => {
		expect(
			parseArgs(["capture", "--only", "ours", "--moment", "special1"]).moment,
		).toBe("special1");
		// A run would score the moment against Warfarin's idle loop.
		expect(() => parseArgs(["--only", "ours", "--moment", "special1"])).toThrow(
			/capture --only ours/,
		);
		expect(() =>
			parseArgs(["capture", "--only", "ours", "--moment", ""]),
		).toThrow(/needs the id/);
		expect(() => parseArgs(["capture", "--moment", "special1"])).toThrow(
			/--only ours/,
		);
		expect(() =>
			parseArgs([
				"capture",
				"--only",
				"ours",
				"--moment",
				"special1",
				"--clip",
				"a",
			]),
		).toThrow(/give one/);
		expect(() => parseArgs(["diff", "--moment", "special1"])).toThrow(
			/no meaning for diff/,
		);
	});

	test("rejects a missing value, even when another option follows", () => {
		expect(() => parseArgs(["--clip", "--t", "2"])).toThrow(/--clip needs/);
		expect(() => parseArgs(["--id"])).toThrow(/--id needs/);
	});

	test("rejects numbers that are not numbers", () => {
		expect(() => parseArgs(["--max-delta-e", "abc"])).toThrow(/number/);
		expect(() => parseArgs(["--t", "-1"])).toThrow(/number/);
		expect(() => parseArgs(["--t", " "])).toThrow(/number/);
		expect(() => parseArgs(["--only", "both"])).toThrow(/ours or theirs/);
	});

	test("rejects options the command would ignore", () => {
		expect(() => parseArgs(["capture", "--max-delta-e", "3"])).toThrow(
			/no meaning for capture/,
		);
		expect(() => parseArgs(["diff", "--t", "2"])).toThrow(
			/no meaning for diff/,
		);
		expect(() => parseArgs(["diff", "--only", "ours"])).toThrow(/diff/);
		expect(parseArgs(["diff", "--out", "/x", "--id", "a"]).out).toBe("/x");
	});
});

describe("isModelRequest", () => {
	test("matches the rigged model and not its clips", () => {
		const id = "chr_0035_liino";
		expect(
			isModelRequest(`https://x.test/files/models/operator/${id}.glb`, id),
		).toBe(true);
		expect(
			isModelRequest(
				`https://x.test/files/models/clips/operator/${id}/${id}.glb`,
				id,
			),
		).toBe(false);
		expect(
			isModelRequest("https://x.test/files/models/operator/other.glb", id),
		).toBe(false);
		expect(parseArgs(["--model", "/tmp/a.glb"]).model).toBe("/tmp/a.glb");
	});

	test("finds the path of a model file request, and nothing else", () => {
		expect(
			modelFilePath(
				"https://x.test/files/models/charinfo/deco/chr_1/clips/1/a%20b.glb",
			),
		).toBe("charinfo/deco/chr_1/clips/1/a b.glb");
		expect(modelFilePath("https://x.test/api/catalog/operators")).toBeNull();
		expect(modelFilePath("https://x.test/files/models/")).toBeNull();
		// The URL parser folds plain and %2E dot segments itself; an encoded
		// slash, a backslash, an empty segment and a bad escape are ours.
		for (const rest of [
			"a%2F..%2F..%2Fsecret",
			"a%5C..%5Csecret",
			"/etc/passwd",
			"a/%00",
			"a/%E0%A4%A",
		]) {
			expect(modelFilePath(`https://x.test/files/models/${rest}`)).toBeNull();
		}
		expect(parseArgs(["--files", "/tmp/models/"]).files).toBe("/tmp/models");
		expect(() => parseArgs(["diff", "--files", "/tmp/m"])).toThrow(/diff/);
		expect(() => parseArgs(["diff", "--model", "/tmp/a.glb"])).toThrow(/diff/);
	});
});

describe("stateMismatch", () => {
	const shot = (over: Partial<ShotState> = {}): ShotState => ({
		time: 0,
		landed: 0,
		clip: null,
		camera: null,
		tweak: null,
		capturedAt: "2026-12-22T00:00:00.000Z",
		...over,
	});

	test("accepts two sides shot at the same time", () => {
		expect(stateMismatch(shot(), shot({ landed: null }))).toBeNull();
		expect(
			stateMismatch(
				shot({ time: 1, landed: 1 }),
				shot({ time: 1.05, landed: null }),
			),
		).toBeNull();
	});

	test("refuses a missing side", () => {
		expect(stateMismatch(null, shot())).toMatch(/Warfarin/);
		expect(stateMismatch(shot(), shot({ moment: "special1" }))).toMatch(
			/menu moment special1/,
		);
		expect(stateMismatch(shot(), shot({ moment: null }))).toBeNull();
		expect(stateMismatch(shot(), null)).toMatch(/our side/);
	});

	test("refuses a clip of ours against Warfarin's idle loop, and two different clips", () => {
		const ours = shot({ clip: "a_actor_liino_relax_sp_01", asked: true });
		expect(stateMismatch(shot(), ours)).toMatch(/pass --theirs-clip/);
		expect(stateMismatch(shot({ clip: "relax_sp_01" }), ours)).toBeNull();
		expect(stateMismatch(shot({ clip: "ui_relax_sp_01" }), ours)).toMatch(
			/Warfarin's side was shot on ui_relax_sp_01 and ours on a_actor_liino_relax_sp_01/,
		);
		expect(stateMismatch(shot({ clip: "relax_sp_01" }), shot())).toMatch(
			/ours on the idle loop/,
		);
		// Our idle shot names the idle clip it found: that is still the idle.
		expect(
			stateMismatch(shot(), shot({ clip: "a_actor_liino_ui_idle" })),
		).toBeNull();
	});

	test("refuses sides shot at different times", () => {
		expect(stateMismatch(shot(), shot({ time: 2, landed: 2 }))).toMatch(
			/0s and ours at 2s/,
		);
	});

	test("refuses a side whose seek landed elsewhere", () => {
		expect(stateMismatch(shot({ landed: 0.4 }), shot())).toMatch(
			/Warfarin's side was asked for 0s and landed on 0.4s/,
		);
	});
});

describe("--scale", () => {
	test("takes 1 or 2 and nothing else", () => {
		expect(parseArgs(["--scale", "2"]).scale).toBe(2);
		expect(() => parseArgs(["--scale", "1.5"])).toThrow(/--scale/);
		expect(() => parseArgs(["--scale", "3"])).toThrow(/--scale/);
		expect(() => parseArgs(["--scale", "0"])).toThrow(/--scale/);
		expect(() => parseArgs(["diff", "--scale", "2"])).toThrow(/diff/);
	});

	test("shots at different scales are not compared", () => {
		const shot = {
			time: 0,
			landed: null,
			clip: null,
			camera: null,
			tweak: null,
			capturedAt: "",
		};
		expect(stateMismatch({ ...shot, scale: 2 }, shot)).toMatch(/scale 2/);
		expect(
			stateMismatch({ ...shot, scale: 2 }, { ...shot, scale: 2 }),
		).toBeNull();
		// Shots from before the option count as scale 1.
		expect(stateMismatch(shot, { ...shot, scale: 1 })).toBeNull();
	});
});

describe("stoppedAtEnd", () => {
	test("a clip standing on its last frame twice running has stopped there", () => {
		expect(
			stoppedAtEnd({ at: 22.7, total: 22.7 }, { at: 22.7, total: 22.7 }),
		).toBe(true);
	});

	test("a clip still moving, standing elsewhere, or just changed has not", () => {
		expect(
			stoppedAtEnd({ at: 22.3, total: 22.7 }, { at: 22.7, total: 22.7 }),
		).toBe(false);
		expect(stoppedAtEnd({ at: 8, total: 22.7 }, { at: 8, total: 22.7 })).toBe(
			false,
		);
		expect(
			stoppedAtEnd({ at: 2.5, total: 2.5 }, { at: 22.7, total: 22.7 }),
		).toBe(false);
		expect(stoppedAtEnd(null, { at: 22.7, total: 22.7 })).toBe(false);
	});
});

describe("wrappedAround", () => {
	test("a looping clip wraps: same length, time back near the start", () => {
		expect(wrappedAround({ at: 5.9, total: 6 }, { at: 0.1, total: 6 })).toBe(
			true,
		);
	});

	test("a new clip is not a wrap, even though its time starts over", () => {
		expect(wrappedAround({ at: 2.4, total: 2.5 }, { at: 0.1, total: 6 })).toBe(
			false,
		);
	});

	test("a jump back from the middle of a clip is a restart, not a loop", () => {
		expect(wrappedAround({ at: 2.5, total: 6 }, { at: 0.1, total: 6 })).toBe(
			false,
		);
	});

	test("time moving forward, or a first reading, is not a wrap", () => {
		expect(wrappedAround({ at: 1, total: 6 }, { at: 1.25, total: 6 })).toBe(
			false,
		);
		expect(wrappedAround(null, { at: 0.1, total: 6 })).toBe(false);
	});

	test("a jitter backwards inside the tolerance is not a wrap", () => {
		expect(wrappedAround({ at: 1, total: 6 }, { at: 0.9, total: 6 })).toBe(
			false,
		);
	});
});

describe("Warfarin's clips", () => {
	test("are ours by the whole name after the character's", () => {
		expect(sameClip("a_actor_liino_relax_sp_01", "relax_sp_01")).toBe(true);
		expect(sameClip("A_actor_liino_ui_relax_sp_01", "ui_relax_sp_01")).toBe(
			true,
		);
		expect(sameClip("a_actor_liino_ui_relax_sp_01", "relax_sp_01")).toBe(false);
		expect(sameClip("a_actor_liino_relax_sp_01", "ui_relax_sp_01")).toBe(false);
		expect(sameClip("relax_sp_01", "relax_sp_01")).toBe(false);
	});

	test("show their length in the list", () => {
		expect(listedSeconds("ui_relax_sp_01 13.7 MB · 17.2 s")).toBe(17.2);
		expect(listedSeconds("relax_loop 0.3 MB · 4 s")).toBe(4);
		expect(listedSeconds("Overview 13.9 MB")).toBeNull();
	});

	test("are asked for with our copy of the clip", () => {
		const o = parseArgs([
			"--clip",
			"a_actor_liino_relax_sp_01",
			"--theirs-clip",
			"relax_sp_01",
			"--t",
			"5",
		]);
		expect(o.theirsClip).toBe("relax_sp_01");
		expect(
			parseArgs(["capture", "--only", "theirs", "--theirs-clip", "relax_sp_01"])
				.theirsClip,
		).toBe("relax_sp_01");
		expect(() => parseArgs(["--theirs-clip", "relax_sp_01"])).toThrow(
			/needs --clip/,
		);
		expect(() =>
			parseArgs([
				"--clip",
				"a_actor_liino_ui_relax_sp_01",
				"--theirs-clip",
				"relax_sp_01",
			]),
		).toThrow(/needs --clip/);
		expect(() =>
			parseArgs(["capture", "--only", "ours", "--theirs-clip", "relax_sp_01"]),
		).toThrow(/no meaning/);
		expect(() => parseArgs(["--theirs-clip", "Relax SP"])).toThrow(
			/animation list names it/,
		);
	});
});

describe("the two sides' stage shots", () => {
	const shot = (backdrop: string | null) => ({
		time: 1,
		landed: 1,
		clip: null,
		camera: null,
		tweak: null,
		backdrop,
		capturedAt: "",
	});

	test("are a pair on the same stage, or when neither side has one", () => {
		expect(
			stagePairMismatch(shot("stage-light"), shot("stage-light")),
		).toBeNull();
		expect(stagePairMismatch(shot(null), shot(null))).toBeNull();
		// A colour is a shot of ours alone.
		expect(stagePairMismatch(shot(null), shot("#b2b2b2"))).toBeNull();
		expect(stagePairMismatch(null, null)).toBeNull();
	});

	test("are not a pair on two stages, or when one side has none", () => {
		expect(stagePairMismatch(shot("stage-light"), shot("stage-dark"))).toMatch(
			/stage-light and ours on stage-dark/,
		);
		expect(stagePairMismatch(shot(null), shot("stage-dark"))).toMatch(
			/Warfarin's has none/,
		);
		expect(stagePairMismatch(shot("stage-light"), shot("#b2b2b2"))).toMatch(
			/ours has none/,
		);
	});
});
