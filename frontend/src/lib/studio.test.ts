import { describe, expect, test } from "bun:test";
import {
	isStudioKind,
	propsStateFor,
	SHOT_FRAMES,
	SHOT_PROPS_TIMEOUT_MS,
	STUDIO_KINDS,
	shotFramesLeft,
	shotSeconds,
	studioLink,
} from "@/lib/studio";

describe("studio", () => {
	test("isStudioKind", () => {
		for (const k of STUDIO_KINDS) expect(isStudioKind(k)).toBe(true);
		expect(isStudioKind("items")).toBe(false);
		expect(isStudioKind(undefined)).toBe(false);
	});
	test("studioLink", () => {
		expect(studioLink("operators", "x")).toEqual({
			to: "/studio/$kind/$id",
			params: { kind: "operators", id: "x" },
		});
	});
});

describe("shotSeconds", () => {
	test("reads a clip time", () => {
		expect(shotSeconds("0")).toBe(0);
		expect(shotSeconds("1.25")).toBe(1.25);
	});

	test("is off when absent, empty, negative or not a number", () => {
		expect(shotSeconds(undefined)).toBeNull();
		expect(shotSeconds("")).toBeNull();
		expect(shotSeconds(" ")).toBeNull();
		expect(shotSeconds("-1")).toBeNull();
		expect(shotSeconds("soon")).toBeNull();
		expect(shotSeconds("Infinity")).toBeNull();
	});
});

describe("shotFramesLeft", () => {
	test("counts frames down to ready once the props are in", () => {
		let left = SHOT_FRAMES;
		for (let i = 0; i < SHOT_FRAMES; i++) left = shotFramesLeft(left, true, 0);
		expect(left).toBe(0);
		expect(shotFramesLeft(0, true, 0)).toBe(0);
	});

	test("holds while the weapon and props are still loading", () => {
		expect(shotFramesLeft(SHOT_FRAMES, false, 0)).toBe(SHOT_FRAMES);
		expect(shotFramesLeft(1, false, SHOT_PROPS_TIMEOUT_MS - 1)).toBe(1);
	});

	test("goes without them once the wait has run out", () => {
		expect(shotFramesLeft(1, false, SHOT_PROPS_TIMEOUT_MS)).toBe(0);
	});
});

describe("propsStateFor", () => {
	const model = {};

	test("reports the state of the model on show", () => {
		expect(propsStateFor({ model, state: "ready" }, model)).toBe("ready");
		expect(propsStateFor({ model, state: "failed" }, model)).toBe("failed");
	});

	test("a status left by another model means this one has yet to load", () => {
		expect(propsStateFor({ model: {}, state: "ready" }, model)).toBe("loading");
		expect(propsStateFor({ model: null, state: "ready" }, model)).toBe(
			"loading",
		);
	});
});
