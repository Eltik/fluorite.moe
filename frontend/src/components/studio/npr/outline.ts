/**
 * Inverted-hull outlines for NPR meshes: a BackSide SkinnedMesh sharing the
 * geometry and skeleton, extruded along normals averaged across coincident
 * vertices, with a width that is constant on screen (see OUTLINE_VERTEX).
 */
import {
	BackSide,
	type BufferAttribute,
	type BufferGeometry,
	Color,
	Float32BufferAttribute,
	type Material,
	type MeshStandardMaterial,
	ShaderMaterial,
	SkinnedMesh,
	type Texture,
} from "three";
import {
	dataTextureOf,
	extrasOf,
	flagOf,
	floatOf,
	isFurCard,
	type MaterialExtras,
} from "@/components/studio/npr/extras";
import { rigUniforms } from "@/components/studio/npr/rig";
import {
	OUTLINE_FRAGMENT,
	OUTLINE_VERTEX,
} from "@/components/studio/npr/shaders";
import { placeholderTexture } from "@/components/studio/npr/textures";

export const SMOOTH_NORMAL = "smoothNormal";

/** The exporter's name for the game's baked outline normals, as three loads it. */
export const BAKED_NORMAL = "_outline_normal";

/**
 * The game's own outline normals: a tangent-space direction (x along the
 * tangent, y along the bitangent, z rebuilt) baked per vertex. Null when the
 * model was exported without them or without tangents.
 */
export function bakedOutlineNormals(
	geometry: BufferGeometry,
): Float32Array | null {
	const baked = geometry.attributes[BAKED_NORMAL] as
		| BufferAttribute
		| undefined;
	const nrm = geometry.attributes.normal as BufferAttribute | undefined;
	const tan = geometry.attributes.tangent as BufferAttribute | undefined;
	if (!baked || !nrm || !tan || tan.itemSize < 4) return null;
	const out = new Float32Array(nrm.count * 3);
	for (let i = 0; i < nrm.count; i++) {
		const nx = nrm.getX(i);
		const ny = nrm.getY(i);
		const nz = nrm.getZ(i);
		const tx = tan.getX(i);
		const ty = tan.getY(i);
		const tz = tan.getZ(i);
		const w = tan.getW(i);
		const x = baked.getX(i);
		const y = baked.getY(i);
		const z = Math.sqrt(Math.max(1 - x * x - y * y, 0));
		// Bitangent = (normal × tangent) · handedness.
		const bx = (ny * tz - nz * ty) * w;
		const by = (nz * tx - nx * tz) * w;
		const bz = (nx * ty - ny * tx) * w;
		const ox = tx * x + bx * y + nx * z;
		const oy = ty * x + by * y + ny * z;
		const oz = tz * x + bz * y + nz * z;
		const len = Math.hypot(ox, oy, oz);
		const ok = len > 1e-6;
		out[i * 3] = ok ? ox / len : nx;
		out[i * 3 + 1] = ok ? oy / len : ny;
		out[i * 3 + 2] = ok ? oz / len : nz;
	}
	closeSeams(geometry, out);
	return out;
}

/** Coincident vertices whose outline normals differ by more than ~10°. */
const SEAM_AGREEMENT = 0.985;

function positionKeys(pos: BufferAttribute): string[] {
	const keys = new Array<string>(pos.count);
	for (let i = 0; i < pos.count; i++) {
		keys[i] =
			`${Math.round(pos.getX(i) * 1e5)},${Math.round(pos.getY(i) * 1e5)},${Math.round(pos.getZ(i) * 1e5)}`;
	}
	return keys;
}

/**
 * Vertices that share a position must extrude the same way or the hull
 * cracks. The baked normals usually agree there, but not always: the
 * exporter rebuilds tangents from UVs and their handedness can differ from
 * the game's across a mirrored seam, and a vertex baked as (0, 0) falls back
 * to its own hard-edge normal. Where a group disagrees it takes the average
 * of its mesh normals instead.
 */
function closeSeams(geometry: BufferGeometry, out: Float32Array): void {
	const pos = geometry.attributes.position as BufferAttribute | undefined;
	const nrm = geometry.attributes.normal as BufferAttribute | undefined;
	if (!pos || !nrm) return;
	const groups = new Map<string, number[]>();
	positionKeys(pos).forEach((key, i) => {
		const group = groups.get(key);
		if (group) group.push(i);
		else groups.set(key, [i]);
	});
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const first = group[0] * 3;
		const agree = group.every((i) => {
			const at = i * 3;
			return (
				out[at] * out[first] +
					out[at + 1] * out[first + 1] +
					out[at + 2] * out[first + 2] >=
				SEAM_AGREEMENT
			);
		});
		if (agree) continue;
		let x = 0;
		let y = 0;
		let z = 0;
		for (const i of group) {
			x += nrm.getX(i);
			y += nrm.getY(i);
			z += nrm.getZ(i);
		}
		const len = Math.hypot(x, y, z);
		if (len <= 1e-6) continue;
		for (const i of group) {
			out[i * 3] = x / len;
			out[i * 3 + 1] = y / len;
			out[i * 3 + 2] = z / len;
		}
	}
}

/**
 * Adds the outline's extrusion normals to a geometry once: the game's baked
 * ones when `baked` asks for them and the model has them, else normals
 * averaged across coincident vertices (positions matched at 1e-5).
 */
export function ensureSmoothNormals(
	geometry: BufferGeometry,
	baked = false,
): void {
	if (geometry.attributes[SMOOTH_NORMAL]) return;
	const fromGame = baked ? bakedOutlineNormals(geometry) : null;
	if (fromGame) {
		geometry.setAttribute(
			SMOOTH_NORMAL,
			new Float32BufferAttribute(fromGame, 3),
		);
		return;
	}
	const pos = geometry.attributes.position as BufferAttribute | undefined;
	const nrm = geometry.attributes.normal as BufferAttribute | undefined;
	if (!pos || !nrm) return;
	const count = pos.count;
	const sums = new Map<string, [number, number, number]>();
	const keys = new Array<string>(count);
	for (let i = 0; i < count; i++) {
		const key = `${Math.round(pos.getX(i) * 1e5)},${Math.round(pos.getY(i) * 1e5)},${Math.round(pos.getZ(i) * 1e5)}`;
		keys[i] = key;
		const s = sums.get(key);
		if (s) {
			s[0] += nrm.getX(i);
			s[1] += nrm.getY(i);
			s[2] += nrm.getZ(i);
		} else {
			sums.set(key, [nrm.getX(i), nrm.getY(i), nrm.getZ(i)]);
		}
	}
	const out = new Float32Array(count * 3);
	for (let i = 0; i < count; i++) {
		const s = sums.get(keys[i]) as [number, number, number];
		const len = Math.hypot(s[0], s[1], s[2]);
		if (len > 1e-6) {
			out[i * 3] = s[0] / len;
			out[i * 3 + 1] = s[1] / len;
			out[i * 3 + 2] = s[2] / len;
		} else {
			out[i * 3] = nrm.getX(i);
			out[i * 3 + 1] = nrm.getY(i);
			out[i * 3 + 2] = nrm.getZ(i);
		}
	}
	geometry.setAttribute(SMOOTH_NORMAL, new Float32BufferAttribute(out, 3));
}

/**
 * Whether a material asks for an outline hull. Fur cards never get one: the
 * hull tests the base map alone and would draw the cards as whole quads.
 */
export function wantsOutline(
	source: Material,
	extras: MaterialExtras,
): boolean {
	return (
		flagOf(extras, "_EnableOutline") &&
		!source.transparent &&
		!isFurCard(source, extras)
	);
}

function outlineMaterial(source: Material, extras: MaterialExtras): Material {
	const s = source as MeshStandardMaterial;
	const map: Texture | null = s.map ?? null;
	const mask = flagOf(extras, "_EnableOutlineMask")
		? dataTextureOf(source, "_OutlineMask")
		: null;
	const defines: Record<string, string> = {};
	if (map) defines.HAS_MAP = "";
	if (s.alphaTest > 0) defines.ALPHA_TEST = "";
	if (mask) defines.OUTLINE_MASK = "";
	const material = new ShaderMaterial({
		name: `${source.name || "material"} (outline)`,
		vertexShader: OUTLINE_VERTEX,
		fragmentShader: OUTLINE_FRAGMENT,
		defines,
		uniforms: {
			uMap: { value: map ?? placeholderTexture() },
			uBaseColor: { value: s.color?.clone() ?? new Color(1, 1, 1) },
			uOpacity: { value: s.opacity ?? 1 },
			uAlphaTest: { value: s.alphaTest },
			uOutlineWidth: { value: floatOf(extras, "_OutlineWidth", 0.5) },
			uOutlineScale: rigUniforms.uOutlineScale,
			uOutlineOffsetZ: { value: floatOf(extras, "_OutlineOffsetZ", 0) },
			uOutlineMask: { value: mask ?? placeholderTexture() },
			uOutlineBrightness: {
				value: floatOf(extras, "_OutlineColorBrightness", 0.5),
			},
			uOutlineSaturation: {
				value: floatOf(extras, "_OutlineColorSaturation", 1),
			},
		},
		side: BackSide,
	});
	return material;
}

/**
 * Builds the hull for a skinned NPR mesh, or null when no material wants
 * one. `sources` are the mesh's materials as loaded: the ones on the mesh
 * may already be shading variants, which no longer carry the game's flags.
 * Multi-material meshes get a hull material per group; groups whose
 * material opts out are drawn fully transparent via `visible: false`.
 */
export function createNprOutline(
	mesh: SkinnedMesh,
	sources: Material[],
): SkinnedMesh | null {
	const materials = sources.map((m) => {
		const extras = extrasOf(m);
		return extras && wantsOutline(m, extras)
			? outlineMaterial(m, extras)
			: null;
	});
	if (!materials.some(Boolean)) return null;
	const baked = sources.some((m) => {
		const extras = extrasOf(m);
		if (!extras || !wantsOutline(m, extras)) return false;
		return flagOf(extras, "_OutlineAverageNormal");
	});
	ensureSmoothNormals(mesh.geometry, baked);
	const resolved = materials.map((m) => {
		if (m) return m;
		const hidden = new ShaderMaterial({ visible: false });
		return hidden;
	});
	const hull = new SkinnedMesh(
		mesh.geometry,
		Array.isArray(mesh.material) ? resolved : resolved[0],
	);
	hull.bindMode = mesh.bindMode;
	hull.bind(mesh.skeleton, mesh.bindMatrix);
	hull.name = "outline";
	hull.frustumCulled = false;
	hull.raycast = () => {};
	hull.userData.studioOutline = true;
	hull.matrixAutoUpdate = false;
	hull.renderOrder = mesh.renderOrder;
	return hull;
}
