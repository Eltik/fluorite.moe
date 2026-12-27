import { describe, expect, test } from "bun:test";
import {
	ClampToEdgeWrapping,
	LinearFilter,
	LinearMipmapLinearFilter,
	RepeatWrapping,
	Texture,
} from "three";
import {
	effectTextures,
	materialTextures,
	readAsTheGameDoes,
	type Template,
} from "@/components/studio/fx/effects-rig";
import {
	type DrawOptions,
	effectMaterial,
	type MaterialTextures,
	refreshMaterial,
} from "@/components/studio/fx/material";
import { propParams, texturesOf } from "@/components/studio/fx/prop-material";
import {
	type EffectDoc,
	type EffectMaterial,
	materialParams,
	texturesWithoutMips,
} from "@/lib/fx/effect";

const slot = (texture: number, mips?: boolean) => ({
	name: `T_${texture}`,
	texture,
	scale: { x: 1, y: 0.1 },
	offset: { x: 0, y: 0 },
	wrap: [0, 1] as [number, number],
	mips,
});

/** The settings of the game's waveform strip (`M_fx_liino_relax_line_901`). */
function strip(over: Partial<EffectMaterial> = {}): EffectMaterial {
	return {
		name: "strip",
		shader: "HGRP/Effect/VFXBaseV2",
		keywords: ["_USE_VERTOFFSET", "_USE_VERTOFFSETMASK"],
		queue: 3000,
		floats: {
			_UseVertexOffset: 1,
			_UseVertexOffsetMask: 1,
			_OffsetIntensity: 0.07,
			_OffsetMaskPower: 4.65,
			_OffsetSwitchDir: 2,
			_Bi_Offset: 0,
		},
		colors: {
			_OffsetDir: [0, 0, 0, 0],
			_OffsetSpeed: [-0.05, 0.1, 0, 0],
			_OffsetMaskSpeed: [0, 0.5, 0, 0],
		},
		textures: { _OffsetTex: slot(25), _OffsetMaskTex: slot(24) },
		...over,
	};
}

const draw = (mode: DrawOptions["mode"]): DrawOptions => ({
	mode,
	localAligned: false,
	tiles: [1, 1],
	lengthScale: 1,
	velocityScale: 0,
	pivot: [0, 0, 0],
	vertexColors: false,
	secondUv: false,
});

function textures(m: EffectMaterial): MaterialTextures {
	const params = materialParams(m);
	const of = (name: string) => {
		const entry = m.textures[name];
		return entry
			? {
					texture: new Texture(),
					st: [
						entry.scale?.x ?? 1,
						entry.scale?.y ?? 1,
						entry.offset?.x ?? 0,
						entry.offset?.y ?? 0,
					] as [number, number, number, number],
				}
			: null;
	};
	return {
		main: null,
		mainST: [1, 1, 0, 0],
		disturb: null,
		masks: [],
		blend: null,
		dissolve: null,
		offset: params.offset ? of("_OffsetTex") : null,
		offsetMask: params.offset?.mask ? of("_OffsetMaskTex") : null,
	};
}

describe("a material that pushes its vertices", () => {
	test("reads how far, which way, how fast and what holds it back", () => {
		expect(materialParams(strip()).offset).toEqual({
			alongNormal: true,
			dir: [0, 0, 0],
			amount: 0.07,
			bothWays: false,
			speed: [-0.05, 0.1],
			mask: { power: 4.65, speed: [0, 0.5] },
		});
	});

	test("pushes along its own direction when the switch is not the normal's, both ways when it says so", () => {
		const m = strip();
		m.floats._OffsetSwitchDir = 0;
		m.floats._Bi_Offset = 1;
		m.colors._OffsetDir = [0, 0.04, 0, 0];
		const offset = materialParams(m).offset;
		expect(offset?.alongNormal).toBe(false);
		expect(offset?.dir).toEqual([0, 0.04, 0]);
		expect(offset?.bothWays).toBe(true);
	});

	test("with its switch off it is built to push by nothing, so a clip can turn it on", () => {
		const m = strip();
		m.floats._UseVertexOffset = 0;
		expect(materialParams(m).offset?.amount).toBe(0);
		const material = effectMaterial(materialParams(m), textures(m), draw(4));
		expect(material.defines).toHaveProperty("FX_OFFSET");
		expect(material.uniforms.uOffsetAmount.value.x).toBe(0);
		m.floats._UseVertexOffset = 1;
		refreshMaterial(material, materialParams(m), textures(m));
		expect(material.uniforms.uOffsetAmount.value.x).toBe(0.07);
		m.floats._UseVertexOffset = 0;
		refreshMaterial(material, materialParams(m), textures(m));
		expect(material.uniforms.uOffsetAmount.value.x).toBe(0);
	});

	test("does not push without the keyword or without the texture", () => {
		expect(
			materialParams(strip({ keywords: ["_USE_VERTOFFSETMASK"] })).offset,
		).toBeNull();
		expect(
			materialParams(strip({ textures: { _OffsetMaskTex: slot(24) } })).offset,
		).toBeNull();
	});

	test("with the mask's switch off the mask is built in and holds nothing back, so a clip can turn it on", () => {
		const m = strip();
		m.floats._UseVertexOffsetMask = 0;
		expect(materialParams(m).offset?.mask?.power).toBe(0);
		const material = effectMaterial(materialParams(m), textures(m), draw(6));
		expect(material.defines).toHaveProperty("FX_OFFSET_MASK");
		expect(material.uniforms.uOffsetMaskPower.value).toBe(0);
		m.floats._UseVertexOffsetMask = 1;
		refreshMaterial(material, materialParams(m), textures(m));
		expect(material.uniforms.uOffsetMaskPower.value).toBe(4.65);
	});

	test("a prop's own direction is turned over with its mesh, a normal's push is not", () => {
		const m = strip();
		m.floats._OffsetSwitchDir = 0;
		m.colors._OffsetDir = [0.04, 0.02, -0.01, 0];
		expect(materialParams(m).offset?.dir).toEqual([0.04, 0.02, -0.01]);
		expect(propParams(m)?.offset?.dir).toEqual([-0.04, 0.02, -0.01]);
		expect(propParams(strip())?.offset?.alongNormal).toBe(true);
		expect(propParams(strip({ keywords: [] }))?.offset).toBeNull();
	});

	test("only meshes are pushed: no billboard of any kind and no trail", () => {
		const m = strip();
		for (const mode of [0, 1, 2, 3, 5] as const) {
			const material = effectMaterial(
				materialParams(m),
				textures(m),
				draw(mode),
			);
			expect(material.defines).not.toHaveProperty("FX_OFFSET");
		}
	});

	test("is not held back without the mask's keyword or texture", () => {
		expect(
			materialParams(strip({ keywords: ["_USE_VERTOFFSET"] })).offset?.mask,
		).toBeNull();
		expect(
			materialParams(strip({ textures: { _OffsetTex: slot(25) } })).offset
				?.mask,
		).toBeNull();
	});

	test("a mesh, a particle's or a node's, is drawn pushed; a billboard is not", () => {
		const m = strip();
		for (const mode of [4, 6] as const) {
			const material = effectMaterial(
				materialParams(m),
				textures(m),
				draw(mode),
			);
			expect(material.defines).toHaveProperty("FX_OFFSET");
			expect(material.defines).toHaveProperty("FX_OFFSET_MASK");
			const u = material.uniforms;
			expect(u.uOffsetAmount.value.toArray()).toEqual([0.07, 0]);
			expect(u.uOffsetDir.value.toArray()).toEqual([0, 0, 0, 1]);
			expect(u.uOffsetSpeed.value.toArray()).toEqual([-0.05, 0.1]);
			expect(u.uOffsetST.value.toArray()).toEqual([1, 0.1, 0, 0]);
			expect(u.uOffsetMaskPower.value).toBe(4.65);
			expect(u.uOffsetMaskSpeed.value.toArray()).toEqual([0, 0.5]);
		}
		const billboard = effectMaterial(materialParams(m), textures(m), draw(0));
		expect(billboard.defines).not.toHaveProperty("FX_OFFSET");
	});

	test("a material without the push is built without it", () => {
		const m = strip({ keywords: [] });
		const material = effectMaterial(materialParams(m), textures(m), draw(4));
		expect(material.defines).not.toHaveProperty("FX_OFFSET");
		expect(material.uniforms.uOffset).toBeUndefined();
	});

	test("a particle's mesh is pushed in its own units, before the particle's size and turn", () => {
		const m = strip();
		const { vertexShader } = effectMaterial(
			materialParams(m),
			textures(m),
			draw(4),
		);
		const push = vertexShader.indexOf("p += pushed(vUv, normal);");
		const sized = vertexShader.indexOf("p *= iSize;");
		expect(push).toBeGreaterThan(0);
		expect(sized).toBeGreaterThan(push);
		// From zero to the amount, or about the middle when it goes both ways;
		// the mask's power thins it; the normal or the material's own way.
		expect(vertexShader).toContain(
			"by = mix(by, by * 2.0 - 1.0, uOffsetAmount.y) * uOffsetAmount.x;",
		);
		expect(vertexShader).toContain("uOffsetMaskPower);");
		expect(vertexShader).toContain(
			"return mix(uOffsetDir.xyz, along, uOffsetDir.w) * by;",
		);
	});

	test("a node's mesh is pushed where it stands, before its bones move it", () => {
		const m = strip();
		const { vertexShader } = effectMaterial(
			materialParams(m),
			textures(m),
			draw(6),
		);
		const push = vertexShader.indexOf(
			"transformed += pushed(gameUv(uv), normal);",
		);
		expect(push).toBeGreaterThan(0);
		expect(vertexShader.indexOf("#include <skinbase_vertex>")).toBeGreaterThan(
			push,
		);
	});

	test("the push reads both textures with the game's V, scrolled by time, and the mask by its power", () => {
		const m = strip();
		const { vertexShader } = effectMaterial(
			materialParams(m),
			textures(m),
			draw(4),
		);
		for (const line of [
			"vec2 c = at * uOffsetST.xy + uOffsetST.zw + uOffsetSpeed * uTime;",
			"float by = texture2D(uOffset, vec2(c.x, 1.0 - c.y)).r;",
			"vec2 m = at * uOffsetMaskST.xy + uOffsetMaskST.zw + uOffsetMaskSpeed * uTime;",
			"by *= pow(max(texture2D(uOffsetMask, vec2(m.x, 1.0 - m.y)).r, 1e-4), uOffsetMaskPower);",
		]) {
			expect(vertexShader).toContain(line);
		}
	});

	test("the rig and a prop hand the material both textures by their slots", () => {
		const m = strip();
		const offset = new Texture();
		const mask = new Texture();
		const template = {
			textures: new Map([
				["25", offset],
				["24", mask],
			]),
		} as unknown as Template;
		const rig = materialTextures(template, m);
		expect(rig.offset?.texture).toBe(offset);
		expect(rig.offset?.st).toEqual([1, 0.1, 0, 0]);
		expect(rig.offsetMask?.texture).toBe(mask);
		const still = strip({ keywords: [] });
		expect(materialTextures(template, still).offset).toBeNull();
		expect(materialTextures(template, still).offsetMask).toBeNull();

		const prop = texturesOf(m, materialParams(m), {
			_OffsetTex: offset,
			_OffsetMaskTex: mask,
		});
		expect(prop.offset?.texture).toBe(offset);
		expect(prop.offsetMask?.texture).toBe(mask);
		expect(texturesOf(still, materialParams(still), {}).offset).toBeNull();
	});

	test("a clip that changes how far it pushes is followed", () => {
		const m = strip();
		const material = effectMaterial(materialParams(m), textures(m), draw(4));
		m.floats._OffsetIntensity = 0.5;
		m.floats._OffsetMaskPower = 2;
		m.floats._Bi_Offset = 1;
		refreshMaterial(material, materialParams(m), textures(m));
		m.floats._OffsetSwitchDir = 0;
		m.colors._OffsetDir = [0, 0.2, 0, 0];
		m.colors._OffsetSpeed = [1, 2, 0, 0];
		m.colors._OffsetMaskSpeed = [3, 4, 0, 0];
		refreshMaterial(material, materialParams(m), textures(m));
		const u = material.uniforms;
		expect(u.uOffsetAmount.value.toArray()).toEqual([0.5, 1]);
		expect(u.uOffsetMaskPower.value).toBe(2);
		expect(u.uOffsetDir.value.toArray()).toEqual([0, 0.2, 0, 0]);
		expect(u.uOffsetSpeed.value.toArray()).toEqual([1, 2]);
		expect(u.uOffsetMaskSpeed.value.toArray()).toEqual([3, 4]);
	});
});

describe("a texture the game stores at one size", () => {
	const doc = (materials: EffectMaterial[]) =>
		({ materials }) as unknown as EffectDoc;

	test("is named by the file, and only when the file says so", () => {
		const m = strip({
			textures: {
				_MainTex: slot(22, false),
				_MaskTex: slot(23, true),
				_OffsetTex: slot(25),
			},
		});
		expect([...texturesWithoutMips(doc([m]))]).toEqual([22]);
		expect(texturesWithoutMips(doc([strip()])).size).toBe(0);
	});

	test("is read at that size, so a pattern tiled many times is not blurred to a fill", () => {
		const flat = new Texture();
		readAsTheGameDoes(flat, [0, 1], false);
		expect(flat.generateMipmaps).toBe(false);
		expect(flat.minFilter).toBe(LinearFilter);
		expect(flat.wrapS).toBe(RepeatWrapping);
		expect(flat.wrapT).toBe(ClampToEdgeWrapping);

		const mipped = new Texture();
		readAsTheGameDoes(mipped, undefined, true);
		expect(mipped.generateMipmaps).toBe(true);
		expect(mipped.minFilter).toBe(LinearMipmapLinearFilter);
		expect(mipped.wrapS).toBe(RepeatWrapping);
	});

	test("every texture of an effect is set so as it is loaded, the colour copy with it", async () => {
		const m = strip({
			textures: { _MainTex: slot(22, false), _MaskTex: slot(23, true) },
		});
		const asked: number[] = [];
		const loaded = await effectTextures(doc([m]), async (index) => {
			asked.push(index);
			return index === 23 ? null : new Texture();
		});
		expect(asked.sort()).toEqual([22, 23]);
		expect([...loaded.keys()].sort()).toEqual(["22", "22:srgb"]);
		for (const key of ["22", "22:srgb"]) {
			expect(loaded.get(key)?.generateMipmaps).toBe(false);
			expect(loaded.get(key)?.minFilter).toBe(LinearFilter);
			expect(loaded.get(key)?.wrapT).toBe(ClampToEdgeWrapping);
		}
		const kept = await effectTextures(
			doc([strip({ textures: { _MaskTex: slot(23, true) } })]),
			async () => new Texture(),
		);
		expect(kept.get("23")?.generateMipmaps).toBe(true);
	});
});
