import { describe, expect, test } from "bun:test";
import {
	Bone,
	BufferGeometry,
	DataTexture,
	Float32BufferAttribute,
	Group,
	type Mesh,
	MeshBasicMaterial,
	MeshStandardMaterial,
	type ShaderMaterial,
	Skeleton,
	SkinnedMesh,
	Uint16BufferAttribute,
} from "three";
import { idHex } from "@/components/studio/material-ids";
import {
	applyShading,
	markProp,
	materialLegend,
	type ShadingLook,
	shotLegend,
} from "@/components/studio/shading";

function character(names: string[]): { root: Group; meshes: SkinnedMesh[] } {
	const root = new Group();
	const meshes = names.map((name) => {
		const geometry = new BufferGeometry();
		geometry.setAttribute(
			"position",
			new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3),
		);
		geometry.setAttribute(
			"normal",
			new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
		);
		geometry.setAttribute(
			"uv",
			new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2),
		);
		geometry.setAttribute(
			"skinIndex",
			new Uint16BufferAttribute(new Array(12).fill(0), 4),
		);
		geometry.setAttribute(
			"skinWeight",
			new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4),
		);
		const material = new MeshStandardMaterial({ name });
		material.userData = {
			shader: "HGRP/CharacterNPR",
			floats: { _EnableOutline: 1, _OutlineWidth: 0.4 },
		};
		const mesh = new SkinnedMesh(geometry, material);
		const bone = new Bone();
		mesh.add(bone);
		mesh.bind(new Skeleton([bone]));
		root.add(mesh);
		return mesh;
	});
	return { root, meshes };
}

const look = (over: Partial<ShadingLook> = {}): ShadingLook =>
	({
		shading: "toon",
		surface: "shaded",
		wireframe: false,
		outlines: true,
		...over,
	}) as ShadingLook;

const hulls = (mesh: Mesh) =>
	mesh.children.filter((c) => c.userData.studioOutline === true);

describe("applyShading", () => {
	test("draws an outline hull for a game material in the toon look", () => {
		const { root, meshes } = character(["body"]);
		applyShading(root, look());
		// The mesh now carries the toon variant; the hull still has to come
		// from the loaded material's flags.
		expect(meshes[0].material).not.toBeInstanceOf(MeshStandardMaterial);
		expect(hulls(meshes[0])).toHaveLength(1);
		expect(hulls(meshes[0])[0].visible).toBe(true);
	});

	test("hides the hull in the Parts view and brings it back", () => {
		const { root, meshes } = character(["body"]);
		applyShading(root, look());
		applyShading(root, look({ surface: "material" }));
		expect(hulls(meshes[0]).every((h) => !h.visible)).toBe(true);
		applyShading(root, look());
		expect(hulls(meshes[0])[0].visible).toBe(true);
	});

	test("paints each material its legend colour in the Parts view", () => {
		const { root, meshes } = character(["cloth", "body"]);
		applyShading(root, look({ surface: "material" }));
		const legend = materialLegend(root);
		expect(legend.get("body")).toBe(idHex(0));
		expect(legend.get("cloth")).toBe(idHex(1));
		for (const [i, name] of ["cloth", "body"].entries()) {
			const flat = meshes[i].material as MeshBasicMaterial;
			expect(flat).toBeInstanceOf(MeshBasicMaterial);
			expect(`#${flat.color.getHexString()}`).toBe(legend.get(name) as string);
		}
		// The legend still reads the loaded names once the view is applied.
		expect(shotLegend(root)).toEqual({
			[idHex(0)]: "body",
			[idHex(1)]: "cloth",
		});
	});

	test("a weapon that arrives after the Parts view is keyed after the character", () => {
		const { root, meshes } = character(["cloth", "body"]);
		applyShading(root, look({ surface: "material" }));
		const weapon = character(["b_weapon"]);
		root.add(weapon.root);
		markProp(weapon.root, root);
		applyShading(weapon.root, look({ surface: "material" }));
		// "b_weapon" sorts ahead of "body" by name, yet the character keeps its colours
		// and the weapon takes the next free one instead of sharing body's.
		const key = {
			[idHex(0)]: "body",
			[idHex(1)]: "cloth",
			[idHex(2)]: "b_weapon",
		};
		expect(shotLegend(root)).toEqual(key);
		const flat = weapon.meshes[0].material as MeshBasicMaterial;
		expect(`#${flat.color.getHexString()}`).toBe(idHex(2));
		// A second prop whose name sorts ahead of the first takes the next
		// colour; the first keeps the one it is painted with.
		const charm = character(["a_charm"]);
		root.add(charm.root);
		markProp(charm.root, root);
		applyShading(charm.root, look({ surface: "material" }));
		Object.assign(key, { [idHex(3)]: "a_charm" });
		expect(shotLegend(root)).toEqual(key);
		// Painting the character again changes nothing.
		applyShading(root, look({ surface: "material" }));
		expect(shotLegend(root)).toEqual(key);
		const body = meshes[1].material as MeshBasicMaterial;
		expect(`#${body.color.getHexString()}`).toBe(idHex(0));
	});

	test("the key reports the colours on the meshes, not a fresh numbering", () => {
		const { root } = character(["cloth", "body"]);
		applyShading(root, look({ surface: "material" }));
		// An unmarked, unpainted arrival would renumber a fresh key.
		root.add(character(["a_weapon"]).root);
		expect(shotLegend(root)).toEqual({
			[idHex(0)]: "body",
			[idHex(1)]: "cloth",
		});
	});
});

describe("fur cards", () => {
	const card = (withSecondUvs: boolean) => {
		const { root, meshes } = character(["card"]);
		const material = meshes[0].material as MeshStandardMaterial;
		material.alphaTest = 0.5;
		material.userData.floats = { _EnableAlphaTest: 1 };
		material.userData.textures = {
			_ExtraAlphaMask: { name: "mask", texture: 0 },
		};
		material.userData.nprTextures = {
			_ExtraAlphaMask: new DataTexture(new Uint8Array(4), 1, 1),
		};
		if (withSecondUvs) {
			meshes[0].geometry.setAttribute(
				"uv1",
				new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2),
			);
		}
		applyShading(root, look());
		return meshes[0];
	};

	test("are cut from their mask when the mesh has a second UV set", () => {
		const shaded = card(true).material as ShaderMaterial;
		expect(shaded.defines.EXTRA_ALPHA).toBeDefined();
	});

	test("stay whole without one, rather than read a single texel", () => {
		const shaded = card(false).material as ShaderMaterial;
		expect(shaded.defines.EXTRA_ALPHA).toBeUndefined();
	});

	test("get no outline hull", () => {
		expect(hulls(card(true))).toHaveLength(0);
	});
});
