import { describe, expect, test } from "bun:test";
import {
	BoxGeometry,
	DataTexture,
	type Material,
	Mesh,
	MeshStandardMaterial,
	ShaderMaterial,
} from "three";
import { casts } from "@/components/studio/npr/self-shadow";

const CARD = { _ExtraAlphaMask: { name: "mask", texture: 0 } };

function gameMaterial(
	textures: Record<string, unknown>,
	options: { transparent?: boolean; alphaTest?: number } = {},
	floats: Record<string, number> = {},
): MeshStandardMaterial {
	const material = new MeshStandardMaterial(options);
	material.userData = {
		shader: "HGRP/CharacterNPR",
		floats,
		colors: {},
		textures,
		nprTextures: Object.fromEntries(
			Object.keys(textures).map((slot) => [
				slot,
				new DataTexture(new Uint8Array(4), 1, 1),
			]),
		),
	};
	return material;
}

const meshOf = (...materials: MeshStandardMaterial[]): Mesh =>
	new Mesh<BoxGeometry, Material | Material[]>(
		new BoxGeometry(),
		materials.length === 1 ? materials[0] : materials,
	);

describe("casts", () => {
	test("an opaque character material casts a shadow", () => {
		expect(casts(meshOf(gameMaterial({})))).toBe(true);
	});

	test("a transparent one does not", () => {
		expect(casts(meshOf(gameMaterial({}, { transparent: true })))).toBe(false);
	});

	test("a fur card does not: its quads would shade the body under them", () => {
		const card = gameMaterial(
			CARD,
			{ alphaTest: 0.5 },
			{ _EnableAlphaTest: 1 },
		);
		expect(casts(meshOf(card))).toBe(false);
	});

	test("a mask left on a material that does not alpha test changes nothing", () => {
		const solid = gameMaterial(
			CARD,
			{ alphaTest: 0.5 },
			{ _EnableAlphaTest: 0 },
		);
		expect(casts(meshOf(solid))).toBe(true);
		expect(casts(meshOf(gameMaterial(CARD)))).toBe(true);
	});

	test("the loaded material decides once the mesh wears its shaded variant", () => {
		const card = gameMaterial(
			CARD,
			{ alphaTest: 0.5 },
			{ _EnableAlphaTest: 1 },
		);
		const worn = meshOf(card);
		worn.userData.studioShading = { standard: card };
		worn.material = new ShaderMaterial();
		expect(casts(worn)).toBe(false);

		const solid = gameMaterial({});
		const shaded = meshOf(solid);
		shaded.userData.studioShading = { standard: solid };
		shaded.material = new ShaderMaterial();
		expect(casts(shaded)).toBe(true);
	});

	test("a mesh with a solid group beside its fur cards still casts", () => {
		const card = gameMaterial(
			CARD,
			{ alphaTest: 0.5 },
			{ _EnableAlphaTest: 1 },
		);
		expect(casts(meshOf(card, gameMaterial({})))).toBe(true);
	});
});
