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
import type { MaterialExtras } from "@/components/studio/npr/extras";
import {
	BAKED_NORMAL,
	bakedOutlineNormals,
	createNprOutline,
	wantsOutline,
} from "@/components/studio/npr/outline";
import { NPR_FRAGMENT } from "@/components/studio/npr/shaders";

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

/** A triangle facing +Z with tangent +X: bitangent is +Y times handedness. */
function withBaked(
	mesh: SkinnedMesh,
	baked: number[],
	handedness = 1,
): SkinnedMesh {
	const tangents = [0, 1, 2].flatMap(() => [1, 0, 0, handedness]);
	mesh.geometry.setAttribute(
		"tangent",
		new Float32BufferAttribute(tangents, 4),
	);
	mesh.geometry.setAttribute(
		BAKED_NORMAL,
		new Float32BufferAttribute(baked, 2),
	);
	return mesh;
}

describe("wantsOutline", () => {
	const card = (floats: Record<string, number>) => {
		const material = gameMaterial({ _EnableOutline: 1, ...floats });
		material.alphaTest = 0.5;
		material.userData.textures = {
			_ExtraAlphaMask: { name: "mask", texture: 0 },
		};
		return material;
	};

	test("a fur card gets no hull: it would draw the cards as whole quads", () => {
		const source = card({ _EnableAlphaTest: 1 });
		expect(wantsOutline(source, source.userData as MaterialExtras)).toBe(false);
		expect(createNprOutline(skinnedTriangle(source), [source])).toBeNull();
	});

	test("the same mask on a material that does not alpha test keeps its hull", () => {
		const source = card({ _EnableAlphaTest: 0 });
		expect(wantsOutline(source, source.userData as MaterialExtras)).toBe(true);
	});
});

describe("baked outline normals", () => {
	const flags = { _EnableOutline: 1, _OutlineAverageNormal: 1 };

	test("decode from tangent space, with the handedness on the bitangent", () => {
		const mesh = withBaked(
			skinnedTriangle(gameMaterial(flags)),
			[0, 0, 0.6, 0, 0, 0.6],
			-1,
		);
		const out = bakedOutlineNormals(mesh.geometry) as Float32Array;
		expect(Array.from(out.slice(0, 3))).toEqual([0, 0, 1]);
		expect(out[3]).toBeCloseTo(0.6, 6);
		expect(out[4]).toBeCloseTo(0, 6);
		expect(out[5]).toBeCloseTo(0.8, 6);
		expect(out[6]).toBeCloseTo(0, 6);
		expect(out[7]).toBeCloseTo(-0.6, 6);
		expect(out[8]).toBeCloseTo(0.8, 6);
	});

	test("coincident vertices that decode apart share their averaged mesh normal", () => {
		const mesh = skinnedTriangle(gameMaterial(flags));
		const geometry = mesh.geometry;
		// Vertices 0 and 1 sit on one point, as across a mirrored UV seam:
		// same baked value, opposite handedness, so they decode to opposite
		// sides of the tangent.
		geometry.setAttribute(
			"position",
			new Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 1, 0], 3),
		);
		geometry.setAttribute(
			"tangent",
			new Float32BufferAttribute([1, 0, 0, 1, 1, 0, 0, -1, 1, 0, 0, 1], 4),
		);
		geometry.setAttribute(
			BAKED_NORMAL,
			new Float32BufferAttribute([0, 0.6, 0, 0.6, 0, 0.6], 2),
		);
		const out = bakedOutlineNormals(geometry) as Float32Array;
		expect(Array.from(out.slice(0, 3))).toEqual([0, 0, 1]);
		expect(Array.from(out.slice(3, 6))).toEqual([0, 0, 1]);
		// The lone vertex keeps what the game baked.
		expect(out[7]).toBeCloseTo(0.6, 6);
		expect(out[8]).toBeCloseTo(0.8, 6);
	});

	test("coincident vertices that decode alike keep the baked normal", () => {
		const mesh = withBaked(
			skinnedTriangle(gameMaterial(flags)),
			[0.6, 0, 0.6, 0, 0, 0],
		);
		mesh.geometry.setAttribute(
			"position",
			new Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 1, 0], 3),
		);
		const out = bakedOutlineNormals(mesh.geometry) as Float32Array;
		expect(out[0]).toBeCloseTo(0.6, 6);
		expect(out[3]).toBeCloseTo(0.6, 6);
	});

	test("the hull extrudes along them when the material asks for averaged normals", () => {
		const source = gameMaterial(flags);
		const mesh = withBaked(skinnedTriangle(source), [0.6, 0, 0.6, 0, 0.6, 0]);
		const hull = createNprOutline(mesh, [source]);
		const smooth = hull?.geometry.attributes.smoothNormal;
		expect(smooth?.getX(0)).toBeCloseTo(0.6, 6);
		expect(smooth?.getZ(0)).toBeCloseTo(0.8, 6);
	});

	test("a material without the flag keeps position-averaged normals: the channel holds other data", () => {
		const source = gameMaterial({ _EnableOutline: 1 });
		const mesh = withBaked(skinnedTriangle(source), [0.6, 0, 0.6, 0, 0.6, 0]);
		const hull = createNprOutline(mesh, [source]);
		expect(hull?.geometry.attributes.smoothNormal.getX(0)).toBe(0);
		expect(hull?.geometry.attributes.smoothNormal.getZ(0)).toBe(1);
	});

	test("a model exported without tangents falls back to averaged normals", () => {
		const source = gameMaterial(flags);
		const mesh = skinnedTriangle(source);
		mesh.geometry.setAttribute(
			BAKED_NORMAL,
			new Float32BufferAttribute([0.6, 0, 0.6, 0, 0.6, 0], 2),
		);
		expect(bakedOutlineNormals(mesh.geometry)).toBeNull();
		const hull = createNprOutline(mesh, [source]);
		expect(hull?.geometry.attributes.smoothNormal.getZ(0)).toBe(1);
	});
});

describe("hair shadow", () => {
	test("hair has a single shadow tone; cloth keeps its deeper one", () => {
		const at = NPR_FRAGMENT.indexOf("vec3 c = shadowCol;");
		expect(at).toBeGreaterThan(0);
		const guard = NPR_FRAGMENT.lastIndexOf("#if", at);
		expect(NPR_FRAGMENT.slice(guard, at)).toContain("#ifdef NPR_HAIR");
		const rest = NPR_FRAGMENT.slice(at, NPR_FRAGMENT.indexOf("#endif", at));
		expect(rest).toContain("#else");
		expect(rest).toContain("deepShadow(shadowCol)");
	});

	test("a cast shadow puts out the hair's highlight band", () => {
		const at = NPR_FRAGMENT.indexOf("texture2D(uSpecRamp, vec2(NdotH, 0.5))");
		expect(at).toBeGreaterThan(0);
		const added = NPR_FRAGMENT.slice(at, NPR_FRAGMENT.indexOf("#endif", at));
		expect(added).toMatch(/color \+= band .*\* sh \*/);
	});
});
