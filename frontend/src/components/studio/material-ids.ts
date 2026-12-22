/**
 * Flat identification colours for the Parts surface view: every material of
 * a model gets its own colour, far enough from the others to be told apart
 * in a screenshot (the parity harness reads them back to score per material).
 */

const LEVELS = [20, 64, 108, 152, 196, 240];

/** Every colour on the level grid except the greys, which a backdrop could match. */
const COLORS: [number, number, number][] = [];
for (const b of LEVELS) {
	for (const g of LEVELS) {
		for (const r of LEVELS) {
			if (r !== g || g !== b) COLORS.push([r, g, b]);
		}
	}
}

/** Distinct colours available; a model with more materials reuses them. */
export const ID_COLOR_COUNT = COLORS.length;

/** The `index`-th identification colour, sRGB 0–255. */
export function idColor(index: number): [number, number, number] {
	const i = Number.isFinite(index) ? Math.abs(Math.trunc(index)) : 0;
	return COLORS[i % ID_COLOR_COUNT];
}

export function idHex(index: number): string {
	return `#${idColor(index)
		.map((c) => c.toString(16).padStart(2, "0"))
		.join("")}`;
}

/**
 * Material name → identification colour, assigned in name order. Names in
 * `later` are numbered after all of `names` and in the order given, so
 * appending to them never changes a colour already handed out.
 */
export function materialIds(
	names: Iterable<string>,
	later: Iterable<string> = [],
): Map<string, string> {
	const first = [...new Set(names)].sort();
	const taken = new Set(first);
	const rest = [...new Set(later)].filter((name) => !taken.has(name));
	return new Map([...first, ...rest].map((name, i) => [name, idHex(i)]));
}

/**
 * The same legend keyed by colour. Materials that share a colour (past
 * `ID_COLOR_COUNT` of them) are listed together, so none goes missing.
 */
export function legendByColor(
	ids: Map<string, string>,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, hex] of ids) {
		const label = name || "(unnamed)";
		out[hex] = out[hex] ? `${out[hex]} + ${label}` : label;
	}
	return out;
}
