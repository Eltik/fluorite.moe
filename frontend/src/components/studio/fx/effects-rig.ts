/**
 * Plays the particle effects a clip brings out (see `lib/fx/effect` for
 * what a clip lists and `lib/fx/sim` for the simulation): loads each
 * effect file once, hangs an instance on its mount per clip that plays it,
 * and steps it to the clip's time.
 *
 * An effect's data is in the game's left-handed space, so each instance
 * sits under a group mirrored in X; particles that stay in the scene are
 * drawn under one such group at the model's root.
 */
import {
	type Bone,
	Box3,
	BufferAttribute,
	BufferGeometry,
	ClampToEdgeWrapping,
	DynamicDrawUsage,
	Euler,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	LinearFilter,
	Matrix4,
	Mesh,
	MirroredRepeatWrapping,
	Object3D,
	Quaternion,
	RepeatWrapping,
	type ShaderMaterial,
	Skeleton,
	SkinnedMesh,
	SRGBColorSpace,
	type Texture,
} from "three";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { fetchBytes } from "@/components/studio/bytes";
import {
	type DrawMode,
	effectMaterial,
	type MaterialTextures,
	refreshMaterial,
} from "@/components/studio/fx/material";
import { EFFECT_LAYER, markHelper } from "@/components/studio/helpers";
import {
	type EffectAnim,
	type EffectClip,
	eachClipAt,
	ownMaterial,
	restoreMaterial,
	sampleTrack,
	setProperty,
} from "@/lib/fx/anim";
import { reach } from "@/lib/fx/curves";
import {
	EFFECT_SHADER,
	type EffectDoc,
	type EffectLogic,
	type EffectMaterial,
	type EffectNode,
	type EffectNodeMesh,
	effectClock,
	effectTime,
	type FxPlay,
	materialParams,
	parseEffect,
	texturesWithoutMips,
	textureWraps,
} from "@/lib/fx/effect";
import { EffectSim, ParticleSim, type SystemDoc } from "@/lib/fx/sim";
import {
	buildTrails,
	type TrailBuffers,
	trailBuffers,
	trailInWorld,
} from "@/lib/fx/trails";

let loader: GLTFLoader | null = null;
function getLoader(): GLTFLoader {
	if (!loader) {
		loader = new GLTFLoader();
		loader.setMeshoptDecoder(MeshoptDecoder);
	}
	return loader;
}

// Unity's wrap modes; three has no mirror-once, which mirrored comes closest to.
const WRAPS = [
	RepeatWrapping,
	ClampToEdgeWrapping,
	MirroredRepeatWrapping,
	MirroredRepeatWrapping,
];

/** One loaded effect file: what instances share. */
export interface Template {
	doc: EffectDoc;
	/** Per GLB texture index, and `<index>:srgb` for its colour copy. */
	textures: Map<string, Texture>;
	meshes: Map<number, BufferGeometry>;
	/** Stretches of those meshes, one for each submesh a renderer draws apart. */
	views: Map<string, BufferGeometry>;
}

/** Sets a texture to wrap as the game's does and to be read at the sizes it has. */
export function readAsTheGameDoes(
	texture: Texture,
	wrap: [number, number] | undefined,
	mips: boolean,
): void {
	const [u, v] = wrap ?? [0, 0];
	texture.wrapS = WRAPS[u] ?? RepeatWrapping;
	texture.wrapT = WRAPS[v] ?? RepeatWrapping;
	if (!mips) {
		texture.generateMipmaps = false;
		texture.minFilter = LinearFilter;
	}
}

/**
 * Every texture an effect's materials name, set to be read as the game
 * reads it, by its index in the file: as stored, and under `<index>:srgb`
 * as a colour.
 */
export async function effectTextures(
	doc: EffectDoc,
	load: (index: number) => Promise<Texture | null>,
): Promise<Map<string, Texture>> {
	const textures = new Map<string, Texture>();
	const wraps = textureWraps(doc);
	const flat = texturesWithoutMips(doc);
	const wanted = new Set<number>();
	for (const material of doc.materials) {
		for (const slot of Object.values(material.textures)) {
			if (slot.texture !== null) wanted.add(slot.texture);
		}
	}
	await Promise.all(
		[...wanted].map(async (index) => {
			const texture = await load(index);
			if (!texture) return;
			readAsTheGameDoes(texture, wraps.get(index), !flat.has(index));
			textures.set(`${index}`, texture);
			const colour = texture.clone();
			colour.colorSpace = SRGBColorSpace;
			textures.set(`${index}:srgb`, colour);
		}),
	);
	return textures;
}

async function loadTemplate(
	url: string,
	signal: AbortSignal,
): Promise<Template | null> {
	const buf = await fetchBytes(url, { signal, onProgress: () => {} });
	const gltf = await getLoader().parseAsync(buf, "");
	const doc = parseEffect(gltf.parser.json);
	if (!doc) return null;
	const textures = await effectTextures(doc, (index) =>
		// One picture that cannot be read costs the systems drawn with it.
		gltf.parser.getDependency("texture", index).catch(() => null),
	);
	const meshes = new Map<number, BufferGeometry>();
	gltf.scene.traverse((node) => {
		// The loader drops the colon of `mesh:<i>` from the name it gives.
		const match = /^mesh:?(\d+)$/.exec(node.name);
		if (!match) return;
		node.traverse((child) => {
			const mesh = child as Mesh;
			if (mesh.isMesh && !meshes.has(Number(match[1]))) {
				meshes.set(Number(match[1]), mesh.geometry);
			}
		});
	});
	return { doc, textures, meshes, views: new Map() };
}

function disposeTemplate(template: Template): void {
	for (const texture of template.textures.values()) texture.dispose();
	for (const geometry of template.views.values()) geometry.dispose();
	for (const geometry of template.meshes.values()) geometry.dispose();
}

export function materialTextures(
	template: Template,
	material: EffectMaterial,
): MaterialTextures {
	const params = materialParams(material);
	const pick = (slot: string, colour: boolean) => {
		const entry = material.textures[slot];
		if (!entry || entry.texture === null) return null;
		const texture = template.textures.get(
			colour ? `${entry.texture}:srgb` : `${entry.texture}`,
		);
		if (!texture) return null;
		const st: [number, number, number, number] = [
			entry.scale?.x ?? 1,
			entry.scale?.y ?? 1,
			entry.offset?.x ?? 0,
			entry.offset?.y ?? 0,
		];
		return { texture, st };
	};
	const main = pick("_MainTex", true);
	const disturb = params.samples.find((s) => s.use === "disturb");
	const blend = params.samples.find((s) => s.use === "blend");
	const dissolve = params.samples.find((s) => s.use === "dissolve");
	return {
		blend: blend && params.blendTint ? pick(blend.slot, true) : null,
		dissolve: dissolve && params.dissolve ? pick(dissolve.slot, false) : null,
		offset: params.offset ? pick("_OffsetTex", false) : null,
		offsetMask: params.offset?.mask ? pick("_OffsetMaskTex", false) : null,
		main: main?.texture ?? null,
		mainST: main?.st ?? [1, 1, 0, 0],
		disturb: disturb ? pick(disturb.slot, false) : null,
		masks: params.samples
			.filter((s) => s.use === "mask")
			// The game stores masks as colours, so one that multiplies the
			// layer's colour is decoded. A mask used only for its brightness
			// reads the stored number: decoded, a mid grey is a fifth, and its
			// fades draw far fainter than the reference renders.
			.map((s) => pick(s.slot, !s.asAlpha)),
	};
}

/**
 * Whether a material can draw. Only the one effect shader is rebuilt here:
 * another's settings mean other things. A main texture without pixels
 * would draw a slab.
 */
function drawable(
	material: EffectMaterial | undefined,
): material is EffectMaterial {
	if (!material || material.shader !== EFFECT_SHADER) return false;
	const main = material.textures._MainTex;
	return !main?.name || main.texture !== null;
}

const QUAD_POSITIONS = new Float32Array([
	-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0,
]);
const QUAD_UVS = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const QUAD_INDEX = [0, 1, 2, 0, 2, 3];

interface Draw {
	sim: ParticleSim;
	/** The emitter's node in the instance's tree, and its number in the file. */
	node: Object3D;
	index: number;
	/**
	 * Where the emitter stands for a system sized by its own node's scale
	 * alone: the node's place and turn, without the scale of what it hangs
	 * from. Null when the whole tree's scale counts, and the node itself is
	 * where it stands.
	 */
	frame: Object3D | null;
	/** Whether its renderer is on, in the file and now; a clip can switch it. */
	on: boolean;
	enabled: boolean;
	particles: Mesh<InstancedBufferGeometry, ShaderMaterial> | null;
	trail: Mesh<BufferGeometry, ShaderMaterial> | null;
	trailData: TrailBuffers | null;
}

/** Draw order among effects: the material's queue, then the renderer's order. */
function renderOrder(material: EffectMaterial, system: SystemDoc): number {
	const queue = material.queue > 0 ? material.queue : 3000;
	return 100 + (queue - 3000) / 100 + (system.renderer?.m_SortingOrder ?? 0);
}

function particleMesh(
	template: Template,
	sim: ParticleSim,
	system: SystemDoc,
): Mesh<InstancedBufferGeometry, ShaderMaterial> | null {
	const renderer = system.renderer;
	const index = renderer?.materials?.[0];
	if (!renderer || renderer.m_RenderMode === 5 || typeof index !== "number") {
		return null;
	}
	const material = template.doc.materials[index];
	if (!drawable(material)) return null;
	const mode = Math.min(Math.max(renderer.m_RenderMode, 0), 4) as DrawMode;
	const geometry = new InstancedBufferGeometry();
	let source: BufferGeometry | undefined;
	if (mode === 4) {
		const mesh = renderer.meshes?.find((m) => typeof m === "number");
		source = typeof mesh === "number" ? template.meshes.get(mesh) : undefined;
		if (!source) return null;
		geometry.setIndex(source.index);
		for (const name of ["position", "uv", "uv1", "color", "normal"]) {
			const attribute = source.getAttribute(name);
			if (attribute) geometry.setAttribute(name, attribute);
		}
	} else {
		geometry.setIndex(QUAD_INDEX);
		geometry.setAttribute("position", new BufferAttribute(QUAD_POSITIONS, 3));
		geometry.setAttribute("uv", new BufferAttribute(QUAD_UVS, 2));
	}
	const instanced = (name: string, array: Float32Array, size: number) => {
		const attribute = new InstancedBufferAttribute(array, size);
		attribute.setUsage(DynamicDrawUsage);
		geometry.setAttribute(name, attribute);
	};
	instanced("iPos", sim.pos, 3);
	instanced("iSize", sim.size, 3);
	instanced("iRot", sim.rot, 3);
	instanced("iColor", sim.color, 4);
	instanced("iVel", sim.velocity, 3);
	instanced("iFrame", sim.frame, 1);
	instanced("iCustom", sim.custom, 4);
	geometry.instanceCount = 0;
	const uv = system.UVModule;
	const pivot = renderer.m_Pivot;
	const drawn = new Mesh(
		geometry,
		effectMaterial(
			materialParams(material),
			materialTextures(template, material),
			{
				mode,
				localAligned: mode === 0 && renderer.m_RenderAlignment === 2,
				// "View" and "Facing": a mesh set so turns with the camera.
				viewAligned:
					mode === 4 &&
					(renderer.m_RenderAlignment === 0 ||
						renderer.m_RenderAlignment === 3),
				tiles: uv
					? [Math.max(1, uv.tilesX | 0), Math.max(1, uv.tilesY | 0)]
					: [1, 1],
				lengthScale: renderer.m_LengthScale ?? 1,
				velocityScale: renderer.m_VelocityScale ?? 0,
				pivot: pivot ? [pivot.x, pivot.y, pivot.z] : [0, 0, 0],
				vertexColors: Boolean(source?.getAttribute("color")),
				secondUv: Boolean(source?.getAttribute("uv1")),
				normals: mode === 4 && Boolean(source?.getAttribute("normal")),
			},
		),
	);
	drawn.renderOrder = renderOrder(material, system);
	return drawn;
}

function trailMesh(
	template: Template,
	system: SystemDoc,
	data: TrailBuffers,
): Mesh<BufferGeometry, ShaderMaterial> | null {
	const index = system.renderer?.materials?.[1];
	if (typeof index !== "number") return null;
	const material = template.doc.materials[index];
	if (!drawable(material)) return null;
	const geometry = new BufferGeometry();
	const dynamic = (name: string, array: Float32Array, size: number) => {
		const attribute = new BufferAttribute(array, size);
		attribute.setUsage(DynamicDrawUsage);
		geometry.setAttribute(name, attribute);
	};
	dynamic("position", data.position, 3);
	dynamic("aTangent", data.tangent, 3);
	dynamic("aSide", data.side, 1);
	dynamic("aColor", data.color, 4);
	dynamic("uv", data.uv, 2);
	const indices = new BufferAttribute(data.index, 1);
	indices.setUsage(DynamicDrawUsage);
	geometry.setIndex(indices);
	geometry.setDrawRange(0, 0);
	const drawn = new Mesh(
		geometry,
		effectMaterial(
			materialParams(material),
			materialTextures(template, material),
			{
				mode: 5,
				localAligned: false,
				tiles: [1, 1],
				lengthScale: 1,
				velocityScale: 0,
				pivot: [0, 0, 0],
				vertexColors: false,
				secondUv: false,
			},
		),
	);
	drawn.renderOrder = renderOrder(material, system);
	return drawn;
}

/** One material of a renderer and the stretch of its mesh's indices it draws. */
export interface MaterialRun {
	material: number;
	start: number;
	/** Infinity for the whole mesh. */
	count: number;
}

/**
 * What each of a renderer's materials draws, as the engine has it: they go
 * to the mesh's submeshes one by one, a material past the last submesh draws
 * that one again, and a submesh with no material is not drawn. `parts` is
 * how many indices each submesh has. A file from before it was written has
 * none, and its mesh may be several submeshes run together: only the first
 * material is drawn, over all of it.
 */
export function materialRuns(
	materials: (number | null)[],
	parts: number[] | undefined,
): MaterialRun[] {
	if (!parts || parts.length === 0) {
		const first = materials.find((m) => typeof m === "number");
		return typeof first === "number"
			? [{ material: first, start: 0, count: Number.POSITIVE_INFINITY }]
			: [];
	}
	const sizes = parts.length > 1 ? parts : null;
	const starts: number[] = [];
	let at = 0;
	for (const size of sizes ?? []) {
		starts.push(at);
		at += size;
	}
	const runs: MaterialRun[] = [];
	materials.forEach((material, k) => {
		if (typeof material !== "number") return;
		if (!sizes) {
			runs.push({ material, start: 0, count: Number.POSITIVE_INFINITY });
			return;
		}
		const part = Math.min(k, sizes.length - 1);
		if (sizes[part] > 0) {
			runs.push({ material, start: starts[part], count: sizes[part] });
		}
	});
	return runs;
}

/** A stretch of a mesh's indices as a geometry of its own, on the same buffers. */
function stretch(
	template: Template,
	mesh: number,
	whole: BufferGeometry,
	run: MaterialRun,
): BufferGeometry {
	if (!Number.isFinite(run.count)) return whole;
	const key = `${mesh}:${run.start}:${run.count}`;
	const kept = template.views.get(key);
	if (kept) return kept;
	const view = new BufferGeometry();
	for (const [name, attribute] of Object.entries(whole.attributes)) {
		view.setAttribute(name, attribute);
	}
	view.setIndex(whole.index);
	view.setDrawRange(run.start, run.count);
	template.views.set(key, view);
	return view;
}

/**
 * What an effect node's renderer draws: one mesh for each of its materials
 * that can be drawn. A skinned one is bound to `bones`, the objects of the
 * effect's nodes.
 */
function nodeMeshes(
	template: Template,
	node: EffectNode,
	bones: Object3D[],
): { drawn: Mesh<BufferGeometry, ShaderMaterial>; material: number }[] {
	const whole = node.mesh ? template.meshes.get(node.mesh.mesh) : undefined;
	if (!node.mesh || !whole) return [];
	const skin = node.mesh.skin;
	if (skin && !whole.getAttribute("skinIndex")) return [];
	const made: {
		drawn: Mesh<BufferGeometry, ShaderMaterial>;
		material: number;
	}[] = [];
	// Several sizes that do not add up to the mesh are not this mesh's. One
	// size places nothing, so it is not held to that.
	const indices = whole.index?.count ?? whole.getAttribute("position").count;
	const parts = node.mesh.parts;
	const fits =
		parts?.length === 1 || parts?.reduce((sum, n) => sum + n, 0) === indices;
	for (const run of materialRuns(
		node.mesh.materials,
		fits ? parts : undefined,
	)) {
		const drawn = runMesh(template, node.mesh, whole, run, bones);
		if (drawn) made.push({ drawn, material: run.material });
	}
	return made;
}

function runMesh(
	template: Template,
	mesh: EffectNodeMesh,
	whole: BufferGeometry,
	run: MaterialRun,
	bones: Object3D[],
): Mesh<BufferGeometry, ShaderMaterial> | null {
	const material = template.doc.materials[run.material];
	if (!drawable(material)) return null;
	const skin = mesh.skin;
	const geometry = stretch(template, mesh.mesh, whole, run);
	const drawn = new (skin ? SkinnedMesh : Mesh)(
		geometry,
		effectMaterial(
			materialParams(material),
			materialTextures(template, material),
			{
				mode: 6,
				localAligned: false,
				tiles: [1, 1],
				lengthScale: 1,
				velocityScale: 0,
				pivot: [0, 0, 0],
				vertexColors: Boolean(geometry.getAttribute("color")),
				secondUv: Boolean(geometry.getAttribute("uv1")),
				normals: Boolean(geometry.getAttribute("normal")),
			},
		),
	);
	if (skin && drawn instanceof SkinnedMesh) {
		const inverses = skin.joints.map((_, k) =>
			new Matrix4().fromArray(skin.inverse, k * 16),
		);
		// The bind poses are in the bones' own space: the mesh's node has no say.
		drawn.bind(
			new Skeleton(skin.joints.map((j) => bones[j]) as Bone[], inverses),
			new Matrix4(),
		);
	}
	const queue = material.queue > 0 ? material.queue : 3000;
	drawn.renderOrder = 100 + (queue - 3000) / 100;
	return drawn;
}

/** A material a clip changes: the drawn one and the settings it is rebuilt from. */
interface Skin {
	shader: ShaderMaterial;
	settings: EffectMaterial;
	/** The settings as the file has them. */
	rest: EffectMaterial;
	/** What the clips wrote this time, and what the shader was last brought up to. */
	wrote: number[];
	sent: number[];
}

/** A node a clip can move or hide, as the file has it. */
interface Rest {
	node: Object3D;
	t: [number, number, number];
	r: [number, number, number, number];
	s: [number, number, number];
	visible: boolean;
}

const PARTICLE_ATTRIBUTES = [
	"iPos",
	"iSize",
	"iRot",
	"iColor",
	"iVel",
	"iFrame",
	"iCustom",
];
const TRAIL_ATTRIBUTES = ["position", "aTangent", "aSide", "aColor", "uv"];

/** Sends only the first `items` items of a buffer to the GPU. */
function upload(attribute: BufferAttribute, items: number): void {
	if (items <= 0) return;
	attribute.clearUpdateRanges();
	attribute.addUpdateRange(0, items * attribute.itemSize);
	attribute.needsUpdate = true;
}

/**
 * Poses the model at each of the given clip times and calls back, so an
 * effect can learn where its emitters were before the time it is asked for.
 */
export type PoseSampler = (
	times: number[],
	visit: (time: number) => void,
) => void;

/** Emitter positions are kept this many times a second of the clip. */
export const PATH_RATE = 30;

const sampled = [0, 0, 0, 0];
const scratch = new Matrix4();
const inverse = new Matrix4();
const turn = new Quaternion();
const upright = new Quaternion();
const within = new Matrix4();

/**
 * Stands `frame`, a child of `holder`, where `node` stands under it: at the
 * node's place, turned as the nodes down to it turn, at the node's own
 * scale. What the node hangs from still moves it (a parent scaled to nothing
 * draws it onto itself) but no longer sizes what the frame carries.
 */
export function standAlone(
	frame: Object3D,
	node: Object3D,
	holder: Object3D,
): void {
	node.updateWorldMatrix(true, false);
	within.copy(holder.matrixWorld).invert();
	frame.position.setFromMatrixPosition(node.matrixWorld).applyMatrix4(within);
	frame.quaternion.identity();
	for (let o: Object3D | null = node; o && o !== holder; o = o.parent) {
		frame.quaternion.premultiply(o.quaternion);
	}
	frame.scale.copy(node.scale);
}

/** One effect on its mount, for one clip. */
class Instance {
	readonly play: FxPlay;
	readonly mount: Object3D;
	private readonly content: Object3D;
	/** Mirrored group on the mount: everything inside is in the game's space. */
	readonly holder = new Group();
	/** Particles that stay in the scene, under the rig's mirrored root. */
	readonly loose = new Group();
	private readonly draws: Draw[] = [];
	private readonly template: Template;
	private readonly nodes: Object3D[];
	/** The plain meshes, each with the index of the node that carries it. */
	private readonly rests: Rest[] = [];
	/** A plain mesh, its node, and whether the file has its renderer on. */
	private readonly meshes: [
		Mesh<BufferGeometry, ShaderMaterial>,
		number,
		boolean,
	][] = [];
	private readonly anims: EffectAnim[];
	/** Per node, the materials on it that a clip changes. */
	private readonly skins = new Map<number, Skin[]>();
	private readonly sim: EffectSim;
	private readonly logic: EffectLogic | null;
	/**
	 * Whether what the effect shows depends on where its emitters were on
	 * the way, not only on where they are: particles or trails left in the
	 * scene, emission by distance, systems feeding each other, and whatever
	 * pulls along the scene's axes (gravity, a world-space force or velocity)
	 * on particles that ride a turning emitter.
	 */
	private readonly pathed: boolean;
	/** Where the effect is at the time last begun; null when it is not there. */
	private at: { time: number; until: number | null } | null = null;
	private started = 0;
	/** Where each emitter stands at the pose shown: sixteen numbers per draw. */
	private readonly live: Float32Array;
	private readonly liveOf: Float32Array[];
	private readonly between: Float32Array[];
	/**
	 * Where each emitter stood, per `PATH_RATE` tick of the clip's time. A
	 * tick is recorded once and holds until the rig is told that the clip
	 * poses the model differently (see `forget`).
	 */
	private readonly path = new Map<number, Float32Array>();

	constructor(
		template: Template,
		play: FxPlay,
		mount: Object3D,
		content: Object3D,
	) {
		this.play = play;
		this.mount = mount;
		this.content = content;
		this.logic = template.doc.logic ?? null;
		this.template = template;
		this.anims = template.doc.anims ?? [];
		this.holder.name = `fx:${template.doc.name}`;
		this.holder.scale.set(-1, 1, 1);
		this.holder.visible = false;
		this.loose.visible = false;
		const placed = new Group();
		const { pos, rot } = play.offset ?? { pos: null, rot: null };
		if (pos) placed.position.set(...pos);
		if (rot) {
			const rad = Math.PI / 180;
			// Unity turns about Z, then X, then Y.
			placed.setRotationFromEuler(
				new Euler(rot[0] * rad, rot[1] * rad, rot[2] * rad, "YXZ"),
			);
		}
		this.holder.add(placed);
		const nodes = template.doc.nodes.map((n) => {
			const node = new Object3D();
			node.name = n.name;
			node.position.set(...n.t);
			node.quaternion.set(...n.r);
			node.scale.set(...n.s);
			// Systems on a node that is off are not simulated; its meshes hide with it.
			node.visible = n.active !== false;
			return node;
		});
		this.nodes = nodes;
		const moved = new Set<number>();
		const switched = new Set<number>();
		const flipped = new Set<number>();
		for (const anim of this.anims) {
			for (const clip of [anim.start, anim.loop]) {
				for (const track of clip?.tracks ?? []) {
					if (track.prop === "active") switched.add(track.node);
					if (track.prop === "enabled") flipped.add(track.node);
					if (track.name === "" && track.prop !== "enabled") {
						moved.add(track.node);
					}
				}
			}
		}
		for (const i of moved) {
			const n = template.doc.nodes[i];
			if (!nodes[i]) continue;
			this.rests.push({
				node: nodes[i],
				t: [...n.t],
				r: [...n.r],
				s: [...n.s],
				visible: nodes[i].visible,
			});
		}
		// A node the file has off plays once a clip of the effect can turn it on.
		const playable = (index: number): boolean => {
			let at: number | null = index;
			for (let left = nodes.length; at !== null && left > 0; left--) {
				const n: EffectNode | undefined = template.doc.nodes[at];
				if (!n) return false;
				if (n.active === false && !switched.has(at)) return false;
				at = n.parent;
			}
			return true;
		};
		template.doc.nodes.forEach((n, i) => {
			(n.parent === null ? placed : (nodes[n.parent] ?? placed)).add(nodes[i]);
		});
		const systems = template.doc.systems;
		const fed = new Set<number>();
		for (const system of systems) {
			for (const sub of system.subEmitters ?? []) {
				if (typeof sub.system === "number") fed.add(sub.system);
			}
		}
		const sims = systems.map((system, i) =>
			playable(system.node) && nodes[system.node]
				? new ParticleSim(system, i)
				: null,
		);
		systems.forEach((system, i) => {
			const sim = sims[i];
			if (!sim) return;
			for (const sub of system.subEmitters ?? []) {
				const child = sub.system === null ? null : sims[sub.system];
				if (!child || child === sim) continue;
				child.isSub = true;
				sim.subs.push({
					sim: child,
					type: sub.type,
					probability: sub.emitProbability ?? 1,
				});
			}
		});
		let pathed = false;
		systems.forEach((system, i) => {
			const sim = sims[i];
			if (!sim) return;
			const node = nodes[system.node];
			let frame: Object3D | null = null;
			if (system.scalingMode === 1) {
				frame = new Object3D();
				frame.name = node.name;
				this.holder.add(frame);
			}
			const carrier = frame ?? node;
			const on = system.renderer?.m_Enabled !== false;
			// A renderer the file has off is built when a clip can turn it on.
			const shown = on || flipped.has(system.node);
			const particles = shown ? particleMesh(template, sim, system) : null;
			const trailData = shown && system.TrailModule ? trailBuffers(sim) : null;
			const trail = trailData ? trailMesh(template, system, trailData) : null;
			if (particles) (sim.world ? this.loose : carrier).add(particles);
			if (trail) (trailInWorld(sim) ? this.loose : carrier).add(trail);
			for (const mesh of [particles, trail]) {
				if (!mesh) continue;
				mesh.frustumCulled = false;
				// An empty box: nothing frames the view on an effect.
				mesh.geometry.boundingBox = new Box3();
				// Light, not a body: it casts nothing on the floor.
				mesh.layers.set(EFFECT_LAYER);
				markHelper(mesh);
			}
			pathed ||=
				sim.world ||
				trailInWorld(sim) ||
				sim.subs.length > 0 ||
				fed.has(i) ||
				reach(system.EmissionModule?.rateOverDistance) > 0 ||
				reach(system.InitialModule?.gravityModifier) > 0 ||
				system.ForceModule?.inWorldSpace === true ||
				system.VelocityModule?.inWorldSpace === true;
			this.draws.push({
				sim,
				node,
				index: system.node,
				frame,
				on,
				enabled: on,
				particles,
				trail,
				trailData,
			});
		});
		const changed = new Set<number>();
		for (const anim of this.anims) {
			for (const clip of [anim.start, anim.loop]) {
				for (const track of clip?.tracks ?? []) {
					if (track.name) changed.add(track.node);
				}
			}
		}
		const skin = (node: number, shader: ShaderMaterial, material: number) => {
			if (!changed.has(node)) return;
			const list = this.skins.get(node) ?? [];
			list.push({
				shader,
				settings: ownMaterial(template.doc.materials[material]),
				rest: template.doc.materials[material],
				wrote: [],
				sent: [],
			});
			this.skins.set(node, list);
		};
		template.doc.nodes.forEach((n, i) => {
			for (const { drawn, material } of nodeMeshes(template, n, nodes)) {
				drawn.visible = n.mesh?.enabled !== false;
				drawn.frustumCulled = false;
				// An empty box, as for particles: nothing frames the view on an effect.
				drawn.geometry.boundingBox = new Box3();
				drawn.layers.set(EFFECT_LAYER);
				markHelper(drawn);
				nodes[i].add(drawn);
				this.meshes.push([drawn, i, drawn.visible]);
				skin(i, drawn.material, material);
			}
		});
		systems.forEach((system, i) => {
			const drawn = this.draws.find((draw) => draw.sim === sims[i])?.particles;
			const material = system.renderer?.materials?.[0];
			if (drawn && typeof material === "number") {
				skin(system.node, drawn.material, material);
			}
			const trail = this.draws.find((draw) => draw.sim === sims[i])?.trail;
			const trailMaterial = system.renderer?.materials?.[1];
			if (trail && typeof trailMaterial === "number") {
				skin(system.node, trail.material, trailMaterial);
			}
		});
		this.pathed = pathed;
		this.sim = new EffectSim(this.draws.map((draw) => draw.sim));
		const n = this.draws.length;
		this.live = new Float32Array(n * 16);
		this.liveOf = this.draws.map((_, i) =>
			this.live.subarray(i * 16, i * 16 + 16),
		);
		this.between = this.draws.map(() => new Float32Array(16));
		mount.add(this.holder);
	}

	/** Writes where every emitter stands at the pose the model is in. */
	private stand(root: Object3D, into: Float32Array): void {
		if (!this.play.turns) this.keepUpright();
		inverse.copy(root.matrixWorld).invert();
		this.draws.forEach((draw, i) => {
			if (draw.frame) standAlone(draw.frame, draw.node, this.holder);
			const stands = draw.frame ?? draw.node;
			stands.updateWorldMatrix(true, false);
			scratch.multiplyMatrices(inverse, stands.matrixWorld);
			into.set(scratch.elements, i * 16);
		});
	}

	/** Whether a node and everything it hangs from in the effect is on. */
	private shows(node: Object3D): boolean {
		for (let o: Object3D | null = node; o && o !== this.holder; o = o.parent) {
			if (!o.visible) return false;
		}
		return true;
	}

	/** Keeps the scene's orientation whatever the mount does. */
	private keepUpright(): void {
		this.mount.getWorldQuaternion(turn).invert();
		this.holder.quaternion.copy(
			turn.multiply(this.content.getWorldQuaternion(upright)),
		);
	}

	/** Drops what was learnt of the emitters' path and starts the effect over. */
	forget(): void {
		this.path.clear();
		this.sim.restart();
	}

	/** Whether it is in the scene at the time last begun. */
	get showing(): boolean {
		return this.holder.visible;
	}

	/** The systems, for tests. */
	get sims(): ParticleSim[] {
		return this.draws.map((draw) => draw.sim);
	}

	/** Whether the emitters' place at clip tick `tick` is still to be recorded. */
	lacks(tick: number): boolean {
		return !this.path.has(tick);
	}

	/**
	 * Puts the effect's own nodes and materials where its clips have them
	 * `time` seconds after it started.
	 */
	private animate(time: number, materials = true): void {
		for (const entry of this.meshes) entry[0].visible = entry[2];
		if (this.anims.length === 0) return;
		this.posing = materials;
		// From the rest pose every time: what shows at a time must not depend
		// on the times shown before it.
		for (const rest of this.rests) {
			rest.node.position.set(rest.t[0], rest.t[1], rest.t[2]);
			rest.node.quaternion.set(rest.r[0], rest.r[1], rest.r[2], rest.r[3]);
			rest.node.scale.set(rest.s[0], rest.s[1], rest.s[2]);
			rest.node.visible = rest.visible;
		}
		for (const draw of this.draws) draw.enabled = draw.on;
		if (materials) {
			for (const list of this.skins.values()) {
				for (const skin of list) {
					restoreMaterial(skin.settings, skin.rest);
					skin.wrote.length = 0;
				}
			}
		}
		for (const anim of this.anims) eachClipAt(anim, time, this.pose);
		if (!materials) return;
		for (const list of this.skins.values()) {
			for (const skin of list) {
				const { wrote, sent } = skin;
				let same = wrote.length === sent.length;
				for (let k = 0; same && k < wrote.length; k++) {
					same = wrote[k] === sent[k];
				}
				if (same) continue;
				sent.length = wrote.length;
				for (let k = 0; k < wrote.length; k++) sent[k] = wrote[k];
				refreshMaterial(
					skin.shader,
					materialParams(skin.settings),
					materialTextures(this.template, skin.settings),
				);
			}
		}
	}

	/** Whether the clip being laid changes materials too, not only nodes. */
	private posing = true;

	/** Lays one clip, at `time` of it, over the nodes and materials. */
	private pose = (clip: EffectClip, time: number): void => {
		for (const track of clip.tracks) {
			const node = this.nodes[track.node];
			if (!node) continue;
			sampleTrack(track, clip, time, sampled);
			switch (track.prop) {
				case "t":
					node.position.set(sampled[0], sampled[1], sampled[2]);
					break;
				case "r":
					node.quaternion.set(sampled[0], sampled[1], sampled[2], sampled[3]);
					break;
				case "s":
					node.scale.set(sampled[0], sampled[1], sampled[2]);
					break;
				case "active":
					node.visible = sampled[0] > 0.5;
					break;
				case "enabled":
					for (const entry of this.meshes) {
						if (entry[1] === track.node) entry[0].visible = sampled[0] > 0.5;
					}
					for (const draw of this.draws) {
						if (draw.index === track.node) draw.enabled = sampled[0] > 0.5;
					}
					break;
				default:
					if (!this.posing) break;
					for (const skin of this.skins.get(track.node) ?? []) {
						if (setProperty(skin.settings, track, sampled[0])) {
							skin.wrote.push(sampled[0]);
						}
					}
			}
		}
	};

	/** Records where every emitter stands, the model being posed at `tick`. */
	record(tick: number, root: Object3D): void {
		// The effect's own clips move its emitters too; where they stand is all
		// that is kept, so the materials are left alone.
		this.animate(Math.max(0, tick / PATH_RATE - this.started), false);
		const at = new Float32Array(this.draws.length * 16);
		this.stand(root, at);
		this.path.set(tick, at);
	}

	/** Where emitter `index` stood at `clipTime`: between the two ticks around it. */
	private stood(index: number, clipTime: number): Float32Array {
		const at = clipTime * PATH_RATE;
		const tick = Math.floor(at);
		const a = this.path.get(tick);
		const b = this.path.get(tick + 1);
		if (!a || !b)
			return (
				(a ?? b)?.subarray(index * 16, index * 16 + 16) ?? this.liveOf[index]
			);
		const w = at - tick;
		const out = this.between[index];
		const o = index * 16;
		for (let k = 0; k < 16; k++) out[k] = a[o + k] + (b[o + k] - a[o + k]) * w;
		return out;
	}

	/**
	 * Shows or hides the effect for `time` of the clip. Returns the stretch
	 * of the clip, in ticks, over which the emitters' path is needed to step
	 * there; null when it is not shown or needs none.
	 */
	begin(time: number): [number, number] | null {
		const content = this.content;
		const window = effectTime(this.play.plays, time);
		this.at = window && effectClock(this.logic, window);
		let shown = this.at !== null;
		for (let o: Object3D | null = this.mount; shown && o; o = o.parent) {
			if (!o.visible) shown = false;
			if (o === content) break;
		}
		this.holder.visible = shown;
		this.loose.visible = shown;
		if (!window || !this.at || !shown) {
			this.at = null;
			return null;
		}
		// From the window's own numbers, not back from `time`: that would give
		// a start a hair different each frame, and a path read a hair off.
		this.started = this.play.plays[window.window][0] + (this.logic?.delay ?? 0);
		if (!this.pathed) return null;
		const from = this.started + this.sim.resumeTime(this.at.time);
		return [Math.floor(from * PATH_RATE), Math.floor(time * PATH_RATE) + 1];
	}

	/**
	 * Steps to the time last begun, the model standing in that time's pose;
	 * false when the effect does not show. `walked` says the path was
	 * recorded: without it every step sees the emitters where they are now.
	 */
	finish(root: Object3D, walked: boolean): boolean {
		const at = this.at;
		if (!at) return false;
		const started = this.started;
		this.animate(at.time);
		// Particles outlive the window; a mesh is taken away with the effect.
		const over = at.until !== null && at.time >= at.until;
		for (const [mesh] of this.meshes) {
			mesh.material.uniforms.uTime.value = at.time;
			if (over) mesh.visible = false;
		}
		this.stand(root, this.live);
		this.sim.advance(
			at.time,
			walked && this.pathed
				? (index, simTime) => this.stood(index, started + simTime)
				: (index) => this.liveOf[index],
			at.until,
		);
		this.draws.forEach((draw, i) => {
			if (draw.particles) {
				const geometry = draw.particles.geometry;
				geometry.instanceCount = draw.sim.count;
				for (const name of PARTICLE_ATTRIBUTES) {
					upload(
						geometry.getAttribute(name) as BufferAttribute,
						draw.sim.count,
					);
				}
				draw.particles.visible =
					draw.sim.count > 0 && draw.enabled && this.shows(draw.node);
				draw.particles.material.uniforms.uTime.value = at.time;
			}
			if (draw.trail && draw.trailData) {
				const count = buildTrails(draw.sim, draw.trailData, this.liveOf[i]);
				const geometry = draw.trail.geometry;
				geometry.setDrawRange(0, count);
				for (const name of TRAIL_ATTRIBUTES) {
					upload(
						geometry.getAttribute(name) as BufferAttribute,
						draw.trailData.vertices,
					);
				}
				if (geometry.index) upload(geometry.index, count);
				draw.trail.visible = count > 0 && draw.enabled && this.shows(draw.node);
				draw.trail.material.uniforms.uTime.value = at.time;
			}
		});
		return true;
	}

	hide(): void {
		this.holder.visible = false;
		this.loose.visible = false;
	}

	dispose(): void {
		this.holder.parent?.remove(this.holder);
		this.loose.parent?.remove(this.loose);
		for (const draw of this.draws) {
			for (const mesh of [draw.particles, draw.trail]) {
				if (!mesh) continue;
				mesh.geometry.dispose();
				mesh.material.dispose();
			}
		}
		// A plain mesh's geometry is the file's, shared by every instance.
		for (const [mesh] of this.meshes) {
			mesh.material.dispose();
			// A skinned one's skeleton is its own, with the texture three keeps for it.
			(mesh as unknown as SkinnedMesh).skeleton?.dispose();
		}
	}
}

/** One play of an effect by a clip, built when the clip first shows. */
interface Slot {
	template: Template;
	play: FxPlay;
	mount: Object3D;
	instance: Instance | null;
	failed: boolean;
}

/** The effects of one model's clips. Dispose before the model goes away. */
export class EffectsRig {
	/** Grows while playing too: an effect can fail when its clip first shows. */
	readonly warnings: string[] = [];
	private readonly content: Object3D;
	/** Mirrored root for particles that stay in the scene. */
	private readonly root = new Group();
	private templates: Template[] = [];
	private byClip = new Map<string, Slot[]>();
	private active: Slot[] = [];
	private pose: string | number = "";
	private walked = false;
	private disposed = false;

	constructor(content: Object3D) {
		this.content = content;
		this.root.name = "fx:scene";
		this.root.scale.set(-1, 1, 1);
		this.content.add(this.root);
	}

	/**
	 * Loads the effects `table` lists per clip file and notes what each
	 * hangs on (`mountOf`). Resolves even when some files fail: an effect
	 * that cannot play costs a warning, never the model.
	 */
	async load(
		table: Record<string, FxPlay[]>,
		urlOf: (file: string) => string,
		mountOf: (play: FxPlay) => Object3D | null,
		signal: AbortSignal,
	): Promise<void> {
		const files = new Set<string>();
		for (const plays of Object.values(table)) {
			for (const play of plays) files.add(play.effect);
		}
		const loaded = new Map<string, Template>();
		let failed = 0;
		await Promise.all(
			[...files].map((file) =>
				loadTemplate(urlOf(file), signal).then(
					(template) => {
						if (template) loaded.set(file, template);
						else failed++;
					},
					() => {
						failed++;
					},
				),
			),
		);
		this.templates.push(...loaded.values());
		if (signal.aborted || this.disposed) {
			this.dispose();
			return;
		}
		if (failed) this.warnings.push(`${failed} effect(s) couldn't be loaded.`);
		let unmounted = 0;
		for (const [clip, plays] of Object.entries(table)) {
			for (const play of plays) {
				const template = loaded.get(play.effect);
				if (!template) continue;
				const mount = mountOf(play);
				if (!mount) {
					unmounted++;
					continue;
				}
				this.add(clip, template, play, mount);
			}
		}
		if (unmounted) {
			this.warnings.push(`${unmounted} effect(s) have nothing to ride on.`);
		}
	}

	/**
	 * Has `clip` play an effect on `mount`. Each window of the play is an
	 * instance of its own, as in the game: a later one starts the effect
	 * again while what the earlier one left still lives.
	 */
	add(clip: string, template: Template, play: FxPlay, mount: Object3D): void {
		let slots = this.byClip.get(clip);
		if (!slots) {
			slots = [];
			this.byClip.set(clip, slots);
		}
		for (const window of play.plays) {
			slots.push({
				template,
				play: { ...play, plays: [window] },
				mount,
				instance: null,
				failed: false,
			});
		}
	}

	/** The systems of each effect instance `clip` has built, for tests. */
	simsOf(clip: string): ParticleSim[][] {
		return (this.byClip.get(clip) ?? []).map(
			(slot) => slot.instance?.sims ?? [],
		);
	}

	/** The slot's instance, built on first use; null when it cannot be. */
	private instance(slot: Slot): Instance | null {
		if (slot.instance || slot.failed) return slot.instance;
		try {
			slot.instance = new Instance(
				slot.template,
				slot.play,
				slot.mount,
				this.content,
			);
			this.root.add(slot.instance.loose);
		} catch (error) {
			this.fail(slot, error);
		}
		return slot.instance;
	}

	private fail(slot: Slot, error: unknown): void {
		slot.failed = true;
		slot.instance?.dispose();
		slot.instance = null;
		console.warn(`effect ${slot.play.effect} cannot play`, error);
		const said = "Some effects couldn't be played.";
		if (!this.warnings.includes(said)) this.warnings.push(said);
	}

	/**
	 * Steps the effects of `clip` to `time`; true when any shows or stopped
	 * showing. `sample` poses the model at other times of the clip, for the
	 * path the emitters took; `pose` names everything besides the clip and
	 * the time that decides the pose (root motion, a prop on its own clock):
	 * when it changes, what was learnt of the path no longer holds.
	 */
	update(
		clip: string | null,
		time: number,
		enabled: boolean,
		sample: PoseSampler | null = null,
		pose: string | number = "",
	): boolean {
		if (this.disposed) return false;
		const next = (enabled && clip && this.byClip.get(clip)) || [];
		let changed = false;
		if (next !== this.active) {
			// A clip that left gives its buffers back; it is built again if it returns.
			for (const slot of this.active) {
				if (!slot.instance) continue;
				slot.instance.dispose();
				slot.instance = null;
				changed = true;
			}
			this.active = next;
		}
		if (!next.length || !Number.isFinite(time)) return changed;
		const walked = sample !== null;
		if (pose !== this.pose || walked !== this.walked) {
			this.pose = pose;
			this.walked = walked;
			for (const slot of next) slot.instance?.forget();
		}
		this.content.updateWorldMatrix(true, false);
		this.root.updateWorldMatrix(false, false);
		// One walk along the clip serves every effect that needs the path.
		const spans: [Slot, Instance, number, number][] = [];
		const ticks = new Set<number>();
		for (const slot of next) {
			try {
				// Built when its window is first reached, not with the clip.
				if (!slot.instance && !effectTime(slot.play.plays, time)) continue;
				const instance = this.instance(slot);
				const was = instance?.showing ?? false;
				const span = instance?.begin(time);
				if (was && !instance?.showing) changed = true;
				if (!instance || !span || !sample) continue;
				spans.push([slot, instance, span[0], span[1]]);
				for (let tick = span[0]; tick <= span[1]; tick++) {
					if (instance.lacks(tick)) ticks.add(tick);
				}
			} catch (error) {
				this.fail(slot, error);
				changed = true;
			}
		}
		if (sample && ticks.size) {
			const order = [...ticks].sort((a, b) => a - b);
			let at = 0;
			// A walk that breaks leaves what was learnt so far; the effects
			// then step with their emitters where they are, and the model lives.
			try {
				sample(
					order.map((tick) => tick / PATH_RATE),
					() => {
						const tick = order[at++];
						this.content.updateWorldMatrix(true, false);
						this.root.updateWorldMatrix(false, false);
						for (const [slot, instance, from, to] of spans) {
							if (slot.failed || tick < from || tick > to) continue;
							if (!instance.lacks(tick)) continue;
							// Thrown out of here it would leave the walk half done and
							// the model in the pose of some other time.
							try {
								instance.record(tick, this.root);
							} catch (error) {
								this.fail(slot, error);
								changed = true;
							}
						}
					},
				);
			} catch (error) {
				console.warn("the clip could not be walked for its effects", error);
			}
			this.content.updateWorldMatrix(true, false);
			this.root.updateWorldMatrix(false, false);
		}
		for (const slot of next) {
			try {
				if (slot.instance?.finish(this.root, walked)) changed = true;
			} catch (error) {
				this.fail(slot, error);
				changed = true;
			}
		}
		return changed;
	}

	dispose(): void {
		this.disposed = true;
		for (const slots of this.byClip.values()) {
			for (const slot of slots) slot.instance?.dispose();
		}
		this.byClip.clear();
		this.active = [];
		this.root.parent?.remove(this.root);
		for (const template of this.templates) disposeTemplate(template);
		this.templates = [];
	}
}
