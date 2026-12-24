import { describe, expect, test } from "bun:test";
import { resolveBackground } from "@/components/studio/presets";

describe("resolveBackground", () => {
	test("a backdrop of one colour names it, for the canvas to be cleared to", () => {
		expect(resolveBackground("black", "auto", "#2b2540", false).flat).toBe(
			"#000000",
		);
		expect(resolveBackground("white", "auto", "#2b2540", true).flat).toBe(
			"#ffffff",
		);
		expect(resolveBackground(undefined, "grey", "#2b2540", false).flat).toBe(
			"#7f7f86",
		);
		expect(resolveBackground(undefined, "custom", "#2b2540", false).flat).toBe(
			"#2b2540",
		);
		// A colour in the address wins over the saved choice.
		const picked = resolveBackground("#c8c8c8", "stage-dark", "#2b2540", true);
		expect(picked.flat).toBe("#c8c8c8");
		expect(picked.css).toBe("#c8c8c8");
		expect(picked.stage).toBe(false);
		expect(picked.behind).toBe("#c8c8c8");
	});

	test("a stage is drawn in the canvas and names no colour", () => {
		for (const dark of [false, true]) {
			const stage = resolveBackground(undefined, "auto", "#2b2540", dark);
			expect(stage.stage).toBe(true);
			expect(stage.flat).toBeUndefined();
			expect(stage.id).toBe(dark ? "stage-dark" : "stage-light");
			// Its middle stands for it where light is weighted against it.
			expect(stage.behind).toBe(dark ? "#3d3d3d" : "#d4d4d4");
		}
		expect(
			resolveBackground("stage-light", "black", "#2b2540", true).flat,
		).toBeUndefined();
	});
});
