import { describe, expect, test } from "bun:test";
import { BoxGeometry, Mesh, MeshStandardMaterial } from "three";
import { casts } from "@/components/studio/npr/self-shadow";

function meshOf(textures: Record<string, unknown>, transparent = false): Mesh {
	const material = new MeshStandardMaterial({ transparent });
	material.userData = {
		shader: "HGRP/CharacterNPR",
		floats: {},
		colors: {},
		textures,
	};
	return new Mesh(new BoxGeometry(), material);
}

describe("casts", () => {
	test("an opaque character material casts a shadow", () => {
		expect(casts(meshOf({}))).toBe(true);
	});

	test("a transparent one does not", () => {
		expect(casts(meshOf({}, true))).toBe(false);
	});

	test("a fur card does not: its quads would shade the body under them", () => {
		const card = meshOf({ _ExtraAlphaMask: { name: "mask", texture: 0 } });
		expect(casts(card)).toBe(false);
	});
});
