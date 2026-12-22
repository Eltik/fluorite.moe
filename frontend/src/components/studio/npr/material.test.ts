import { describe, expect, test } from "bun:test";
import { DataTexture, MeshStandardMaterial, type Vector2 } from "three";
import type { MaterialExtras } from "@/components/studio/npr/extras";
import {
	createNprMaterial,
	STOCKING_COVER,
} from "@/components/studio/npr/material";

/** A loaded game material: extras in userData, resolved data textures beside them. */
function gameMaterial(
	floats: Record<string, number>,
	slots: string[],
): MeshStandardMaterial {
	const material = new MeshStandardMaterial();
	const textures = Object.fromEntries(
		slots.map((slot, i) => [slot, { name: slot, texture: i }]),
	);
	material.userData = {
		shader: "HGRP/CharacterNPR",
		floats,
		textures,
		nprTextures: Object.fromEntries(
			slots.map((slot) => [slot, new DataTexture(new Uint8Array(4), 1, 1)]),
		),
	};
	return material;
}

const build = (source: MeshStandardMaterial, kind: "cloth" | "hair") =>
	createNprMaterial(source, kind, source.userData as MaterialExtras, null);

describe("createNprMaterial", () => {
	test("shades stockings when the mask is embedded", () => {
		const source = gameMaterial(
			{ _SilkStockings: 1, _SilkStockingsMinAffect: 0.05 },
			["_SilkStockingsMask"],
		);
		const material = build(source, "cloth");
		expect(material.defines.STOCKINGS).toBe("");
		expect(material.uniforms.uStockMask.value).toBe(
			source.userData.nprTextures._SilkStockingsMask,
		);
		const affect = material.uniforms.uStockAffect.value as Vector2;
		expect(affect.x).toBe(STOCKING_COVER);
		expect(affect.y).toBeGreaterThanOrEqual(affect.x);
	});

	test("leaves stockings alone on a model exported without the mask", () => {
		const material = build(gameMaterial({ _SilkStockings: 1 }, []), "cloth");
		expect(material.defines.STOCKINGS).toBeUndefined();
	});

	test("ignores a mask on a material that is not a stocking", () => {
		const material = build(gameMaterial({}, ["_SilkStockingsMask"]), "cloth");
		expect(material.defines.STOCKINGS).toBeUndefined();
	});

	test("reads the hair shine from the split normal map, streaked by the line map", () => {
		const floats = { _UseSpecRampMap: 1, _UseSpecBumpMap: 1, _UseLineMap: 1 };
		const full = build(
			gameMaterial(floats, ["_SpecRampMap", "_SplitNormalMap", "_LineMap"]),
			"hair",
		);
		expect(full.defines.HAIR_BAND).toBe("");
		expect(full.defines.HAIR_LINE).toBe("");
		const noLine = build(
			gameMaterial(floats, ["_SpecRampMap", "_SplitNormalMap"]),
			"hair",
		);
		expect(noLine.defines.HAIR_BAND).toBe("");
		expect(noLine.defines.HAIR_LINE).toBeUndefined();
	});

	test("keeps the old hair shine on a model exported without the hair maps", () => {
		const material = build(
			gameMaterial({ _UseSpecRampMap: 1, _UseSpecBumpMap: 1 }, [
				"_SpecRampMap",
			]),
			"hair",
		);
		expect(material.defines.HAIR_BAND).toBeUndefined();
		expect(material.defines.USE_SPEC_RAMP).toBe("");
	});
});
