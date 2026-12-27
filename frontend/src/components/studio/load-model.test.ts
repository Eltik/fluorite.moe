import { describe, expect, test } from "bun:test";
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from "three";
import { detectZUp } from "@/components/studio/load-model";

function box(width: number, height: number, depth: number): Group {
	const group = new Group();
	group.add(
		new Mesh(new BoxGeometry(width, height, depth), new MeshBasicMaterial()),
	);
	return group;
}

describe("detectZUp", () => {
	test("a static model deeper than it is tall stands along Z", () => {
		expect(detectZUp(box(1, 1, 2))).toBe(true);
		expect(detectZUp(box(1, 2, 1))).toBe(false);
	});

	test("a rigged model is never turned, however deep it is", () => {
		expect(detectZUp(box(1, 1, 2), true)).toBe(false);
	});

	test("an empty model is left as it is", () => {
		expect(detectZUp(new Group())).toBe(false);
	});
});
