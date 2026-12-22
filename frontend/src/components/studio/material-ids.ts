/**
 * Flat identification colours for the Materials surface view: every material
 * of a model gets its own colour, far enough from the others to be told apart
 * in a screenshot (the parity harness reads them back to score per material).
 */

const LEVELS = [32, 96, 160, 224];

/** The `index`-th identification colour, sRGB 0–255. Greys are skipped. */
export function idColor(index: number): [number, number, number] {
	let k = 0;
	for (let seen = -1; ; k++) {
		const r = k % 4;
		const g = (k >> 2) % 4;
		const b = (k >> 4) % 4;
		if (r === g && g === b) continue;
		seen += 1;
		if (seen === index % ID_COLOR_COUNT) {
			return [LEVELS[r], LEVELS[g], LEVELS[b]];
		}
	}
}

/** Distinct colours available; a model with more materials reuses them. */
export const ID_COLOR_COUNT = 60;

export function idHex(index: number): string {
	return `#${idColor(index)
		.map((c) => c.toString(16).padStart(2, "0"))
		.join("")}`;
}

/** Material name → identification colour, assigned in name order. */
export function materialIds(names: Iterable<string>): Map<string, string> {
	const sorted = [...new Set(names)].sort();
	return new Map(sorted.map((name, i) => [name, idHex(i)]));
}
