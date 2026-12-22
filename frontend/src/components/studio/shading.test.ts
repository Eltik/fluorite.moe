import { describe, expect, test } from "bun:test";
import {
	Bone,
	BufferGeometry,
	Float32BufferAttribute,
	Group,
	type Mesh,
	MeshBasicMaterial,
	MeshStandardMaterial,
	Skeleton,
	SkinnedMesh,
	Uint16BufferAttribute,
} from "three";
import { idHex } from "@/components/studio/material-ids";
import {
	applyShading,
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

	test("a weapon attached after the Parts view was painted does not shift its key", () => {
		const { root } = character(["cloth", "body"]);
		applyShading(root, look({ surface: "material" }));
		const weapon = character(["a_weapon"]);
		root.add(weapon.root);
		expect(shotLegend(root)).toEqual({
			[idHex(0)]: "body",
			[idHex(1)]: "cloth",
		});
		// Painting again takes the weapon in.
		applyShading(root, look({ surface: "material" }));
		expect(shotLegend(root)[idHex(0)]).toBe("a_weapon");
		// Leaving the view drops the stored key.
		applyShading(root, look());
		expect(root.userData.studioLegend).toBeUndefined();
	});
});
