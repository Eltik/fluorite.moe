import { describe, expect, test } from "bun:test";
import {
	isStudioKind,
	STUDIO_KINDS,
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
