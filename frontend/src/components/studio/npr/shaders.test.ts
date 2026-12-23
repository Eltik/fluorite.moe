import { describe, expect, test } from "bun:test";
import {
	GROUND_SHADOW_FRAGMENT,
	GROUND_SHADOW_VERTEX,
	NPR_FRAGMENT,
	NPR_VERTEX,
	OUTLINE_FRAGMENT,
	OUTLINE_VERTEX,
} from "@/components/studio/npr/shaders";

/**
 * Walks the preprocessor conditionals of a shader. Returns the first fault,
 * or null when every block opens, branches and closes in order.
 */
function conditionalFault(source: string): string | null {
	const open: { line: number; sawElse: boolean }[] = [];
	const lines = source.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const directive = /^\s*#\s*(ifdef|ifndef|if|elif|else|endif)\b/.exec(
			lines[i],
		)?.[1];
		if (!directive) continue;
		const top = open[open.length - 1];
		if (directive.startsWith("if")) {
			open.push({ line: i + 1, sawElse: false });
		} else if (!top) {
			return `#${directive} on line ${i + 1} has no open block`;
		} else if (directive === "endif") {
			open.pop();
		} else if (top.sawElse) {
			return `#${directive} on line ${i + 1} follows the #else of line ${top.line}'s block`;
		} else if (directive === "else") {
			top.sawElse = true;
		}
	}
	const left = open[open.length - 1];
	return left ? `block opened on line ${left.line} is never closed` : null;
}

describe("shader conditionals", () => {
	const shaders = {
		NPR_VERTEX,
		NPR_FRAGMENT,
		OUTLINE_VERTEX,
		OUTLINE_FRAGMENT,
		GROUND_SHADOW_VERTEX,
		GROUND_SHADOW_FRAGMENT,
	};

	for (const [name, source] of Object.entries(shaders)) {
		test(`${name} opens, branches and closes every block in order`, () => {
			expect(conditionalFault(source)).toBeNull();
		});
	}

	test("the walker reports an unclosed block, a stray branch and a branch after #else", () => {
		expect(conditionalFault("#ifdef A\nfloat a;")).toContain("never closed");
		expect(conditionalFault("float a;\n#endif")).toContain("no open block");
		expect(conditionalFault("#if 1\n#else\n#elif 2\n#endif")).toContain(
			"follows the #else",
		);
		expect(
			conditionalFault("#ifdef A\n#elif defined(B)\n#else\n#endif"),
		).toBeNull();
	});
});

describe("highlight saturation", () => {
	const calls = NPR_FRAGMENT.split("color = saturateHighlights(color);");

	test("ramp cloth and body skin get it as PBR cloth does; faces and hair do not", () => {
		expect(calls).toHaveLength(3);
		expect(calls[1].trimEnd().split("\n").pop()).toBe(
			"\t#if (defined(NPR_CLOTH) && !defined(PBR_CLOTH)) || (defined(NPR_SKIN) && !defined(FACE_SDF))",
		);
	});

	test("a channel pushed below zero reaches the tone curve unclamped", () => {
		const body = /vec3 saturateHighlights\(vec3 c\) \{([^}]+)\}/.exec(
			NPR_FRAGMENT,
		)?.[1];
		expect(body).toContain("return l + (c - l) * (s * s + 1.0);");
		expect(body).not.toMatch(/max\(|clamp\(l \+/);
		expect(calls[2]).toContain("gl_FragColor.rgb = nprToneMap(");
		expect(calls[2]).not.toMatch(/color = (max|clamp)\(color/);
	});
});
