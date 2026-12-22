import { describe, expect, test } from "bun:test";
import {
	Bone,
	BufferGeometry,
	Float32BufferAttribute,
	MeshStandardMaterial,
	ShaderMaterial,
	Skeleton,
	SkinnedMesh,
	Uint16BufferAttribute,
} from "three";
import { createNprOutline } from "@/components/studio/npr/outline";

function skinnedTriangle(material: MeshStandardMaterial): SkinnedMesh {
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
		"skinIndex",
		new Uint16BufferAttribute(new Array(12).fill(0), 4),
	);
	geometry.setAttribute(
		"skinWeight",
		new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4),
	);
	const mesh = new SkinnedMesh(geometry, material);
	const bone = new Bone();
	mesh.add(bone);
	mesh.bind(new Skeleton([bone]));
	return mesh;
}

function gameMaterial(floats: Record<string, number>): MeshStandardMaterial {
	const material = new MeshStandardMaterial();
	material.userData = { shader: "HGRP/CharacterNPR", floats };
	return material;
}

describe("createNprOutline", () => {
	test("builds a hull from the loaded material after the mesh was reshaded", () => {
		const source = gameMaterial({ _EnableOutline: 1, _OutlineWidth: 0.4 });
		const mesh = skinnedTriangle(source);
		// What shading does first: the mesh now carries a variant without the
		// game's flags. The hull must still come from the loaded material.
		mesh.material = new ShaderMaterial();
		const hull = createNprOutline(mesh, [source]);
		expect(hull).not.toBeNull();
		const material = hull?.material as ShaderMaterial;
		expect(material.uniforms.uOutlineWidth.value).toBe(0.4);
		expect(hull?.geometry.attributes.smoothNormal).toBeDefined();
		expect(hull?.userData.studioOutline).toBe(true);
	});

	test("builds nothing when no material asks for an outline", () => {
		const source = gameMaterial({ _EnableOutline: 0 });
		expect(createNprOutline(skinnedTriangle(source), [source])).toBeNull();
	});

	test("skips transparent materials", () => {
		const source = gameMaterial({ _EnableOutline: 1 });
		source.transparent = true;
		expect(createNprOutline(skinnedTriangle(source), [source])).toBeNull();
	});
});
