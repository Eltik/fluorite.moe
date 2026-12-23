import { describe, expect, test } from "bun:test";
import { Group } from "three";
import type { LoadedModel } from "@/components/studio/load-model";
import { PropsRig } from "@/components/studio/props-rig";

/** A rig over a model without props, its effects swapped for a recorder. */
function rigged() {
	const rig = new PropsRig({
		content: new Group(),
		charscreen: null,
	} as unknown as LoadedModel);
	const steps: { time: number; sampled: boolean; pose: string }[] = [];
	const inner = rig as unknown as {
		effects: unknown;
		restep: boolean;
	};
	inner.effects = {
		warnings: [],
		update: (
			_clip: string | null,
			time: number,
			_on: boolean,
			sample: unknown,
			pose: string,
		) => {
			steps.push({ time, sampled: sample !== null, pose });
			return true;
		},
		dispose: () => {},
	};
	return { rig, steps, inner };
}

describe("props rig, stepping the effects", () => {
	test("a time already shown is not stepped again", () => {
		const { rig, steps } = rigged();
		rig.setSampler(() => {}, "inplace");
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(rig.update("clip", null, 1)).toBe(false);
		expect(steps).toHaveLength(1);
	});

	test("root motion switched at a time held still steps the effects again, with the new pose", () => {
		const { rig, steps } = rigged();
		rig.setSampler(() => {}, "inplace");
		rig.update("clip", null, 1);
		rig.setSampler(() => {}, "travel");
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(rig.update("clip", null, 1)).toBe(false);
		expect(steps.map((s) => s.pose.split("|")[0])).toEqual([
			"inplace",
			"travel",
		]);
	});

	test("a sampler that comes or goes at a time held still steps the effects again", () => {
		const { rig, steps } = rigged();
		rig.setSampler(null, "inplace");
		rig.update("clip", null, 1);
		rig.setSampler(() => {}, "inplace");
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(steps.map((s) => s.sampled)).toEqual([false, true]);
	});

	test("effects that arrive while the clip is held still are stepped once", () => {
		const { rig, steps, inner } = rigged();
		rig.update("clip", null, 1);
		inner.restep = true;
		expect(rig.update("clip", null, 1)).toBe(true);
		expect(rig.update("clip", null, 1)).toBe(false);
		expect(steps).toHaveLength(2);
	});

	test("a state under the same clip is another pose to the effects", () => {
		const { rig, steps } = rigged();
		rig.update("clip", null, 1, "a");
		rig.update("clip", null, 1, "b");
		expect(steps[0].pose).not.toBe(steps[1].pose);
	});
});
