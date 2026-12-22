import { describe, expect, test } from "bun:test";
import {
	ID_COLOR_COUNT,
	idColor,
	idHex,
	materialIds,
} from "@/components/studio/material-ids";

describe("material ids", () => {
	test("every colour is distinct, far from the others and never grey", () => {
		const colors = Array.from({ length: ID_COLOR_COUNT }, (_, i) => idColor(i));
		for (let i = 0; i < colors.length; i++) {
			const [r, g, b] = colors[i];
			expect(r === g && g === b).toBe(false);
			for (let j = i + 1; j < colors.length; j++) {
				const d = Math.max(
					Math.abs(r - colors[j][0]),
					Math.abs(g - colors[j][1]),
					Math.abs(b - colors[j][2]),
				);
				expect(d).toBeGreaterThanOrEqual(64);
			}
		}
	});

	test("wraps around past the last colour", () => {
		expect(idColor(ID_COLOR_COUNT)).toEqual(idColor(0));
	});

	test("assigns by name order, whatever order the names arrive in", () => {
		const a = materialIds(["hair", "body", "face", "body"]);
		const b = materialIds(["face", "hair", "body"]);
		expect([...a]).toEqual([...b]);
		expect(a.get("body")).toBe(idHex(0));
		expect(a.get("hair")).toBe(idHex(2));
		expect(a.get("body")).toMatch(/^#[0-9a-f]{6}$/);
	});
});
