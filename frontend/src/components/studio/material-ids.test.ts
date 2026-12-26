import { describe, expect, test } from "bun:test";
import {
	ID_COLOR_COUNT,
	idColor,
	idHex,
	legendByColor,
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
				expect(d).toBeGreaterThanOrEqual(44);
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

	test("later names are numbered after the first, and never move them", () => {
		const alone = materialIds(["cloth", "body"]);
		const withProps = materialIds(
			["cloth", "body"],
			["z_weapon", "body", "a_charm"],
		);
		expect(withProps.get("body")).toBe(alone.get("body") as string);
		expect(withProps.get("cloth")).toBe(alone.get("cloth") as string);
		// In the order given, not by name: an earlier arrival keeps its colour.
		expect(withProps.get("z_weapon")).toBe(idHex(2));
		expect(withProps.get("a_charm")).toBe(idHex(3));
		expect(withProps.size).toBe(4);
	});

	test("survives a bad index", () => {
		expect(idColor(-1)).toEqual(idColor(1));
		expect(idColor(Number.NaN)).toEqual(idColor(0));
	});

	test("holds enough colours for a character and its props", () => {
		expect(ID_COLOR_COUNT).toBeGreaterThanOrEqual(200);
	});

	test("keys the legend by colour, naming unnamed and colliding materials", () => {
		const names = Array.from({ length: ID_COLOR_COUNT + 1 }, (_, i) =>
			i === 0 ? "" : `m${String(i).padStart(4, "0")}`,
		);
		const legend = legendByColor(materialIds(names));
		expect(Object.keys(legend)).toHaveLength(ID_COLOR_COUNT);
		// "" sorts first and the last name wraps onto its colour.
		expect(legend[idHex(0)]).toBe(
			`(unnamed) + m${String(ID_COLOR_COUNT).padStart(4, "0")}`,
		);
		expect(legend[idHex(1)]).toBe("m0001");
	});
});
