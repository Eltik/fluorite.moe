/**
 * Loads the default weapon and the props of a model (character-screen deco
 * and the attachments its clips bring out), hangs them on their mount nodes,
 * shades them like the character and drives their visibility from the clip
 * time (see `lib/props` for the rules).
 */
import {
	type AnimationAction,
	type AnimationClip,
	AnimationMixer,
	type Group,
	Matrix3,
	type Mesh,
	type Object3D,
	type ShaderMaterial,
	Vector3,
} from "three";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { fetchBytes } from "@/components/studio/bytes";
import { fetchClip } from "@/components/studio/clip-library";
import {
	EffectsRig,
	type PoseSampler,
} from "@/components/studio/fx/effects-rig";
import {
	dressEffectMeshes,
	setPropEffectTime,
	setPropEffectTint,
} from "@/components/studio/fx/prop-material";
import {
	disposeObject,
	type LoadedModel,
	resolveDataTextures,
} from "@/components/studio/load-model";
import {
	applyShading,
	disposeShading,
	markProp,
	type ShadingLook,
} from "@/components/studio/shading";
import { modelFileUrl } from "@/lib/api";
import type { ClipSource } from "@/lib/clips";
import {
	type DecoItem,
	type DecoOwnClip,
	decoClip,
	decoClipFiles,
	decoFree,
	decoGate,
	decoShown,
	decoTint,
	decoVisibility,
	leftBehind,
	nodeName,
	ownClipTime,
	propClockStep,
	type WeaponInfo,
	weaponVisible,
} from "@/lib/props";

// ------------------------------------------------------------- GLBs

let loader: GLTFLoader | null = null;
function getLoader(): GLTFLoader {
	if (!loader) {
		loader = new GLTFLoader();
		loader.setMeshoptDecoder(MeshoptDecoder);
	}
	return loader;
}

const LOD_NAME = /_lod([1-9]\d*)(?:$|[^0-9])/i;

/** Hides the LOD levels, which never draw. */
function hideLods(root: Object3D): void {
	root.traverse((node) => {
		const mesh = node as Mesh;
		if (!mesh.isMesh) return;
		mesh.frustumCulled = false;
		if (LOD_NAME.test(mesh.name)) mesh.visible = false;
	});
}

interface PropScene {
	scene: Group;
	/** The effect-shader materials of its meshes, which draw with time. */
	effects: ShaderMaterial[];
}

async function loadPropGlb(
	url: string,
	signal: AbortSignal,
): Promise<PropScene> {
	const buf = await fetchBytes(url, { signal, onProgress: () => {} });
	const gltf = await getLoader().parseAsync(buf, "");
	await resolveDataTextures(gltf);
	if (signal.aborted) {
		disposeObject(gltf.scene);
		throw new DOMException("Aborted", "AbortError");
	}
	hideLods(gltf.scene);
	return { scene: gltf.scene, effects: dressEffectMeshes(gltf.scene) };
}

// ------------------------------------------------------------- rig

interface MountedWeapon {
	root: Object3D;
}

interface MountedDeco {
	item: DecoItem;
	root: Object3D;
	/** Objects to toggle per visibility node path. */
	targets: Map<string, Object3D[]>;
	/** The visibility each object had after loading (LODs and what cannot draw are hidden). */
	baseline: Map<Object3D, boolean>;
	effects: ShaderMaterial[];
	/** The prop's own clips by index path, and what plays them. */
	clips: Map<string, AnimationClip>;
	mixer: AnimationMixer | null;
	playing: AnimationAction | null;
	/** Seconds into the clip it plays, on its own clock. */
	clock: number;
	/** Where it sits on its mount. */
	home: Vector3;
}

export type Look = ShadingLook;

/**
 * The default weapon and deco props of one model: loaded once, attached to
 * their mount nodes, shaded like the character and shown or hidden per clip
 * time. Dispose before the model goes away.
 */
export class PropsRig {
	readonly model: LoadedModel;
	readonly warnings: string[] = [];
	/** Told when a warning comes after loading: effects load and fail later. */
	onWarnings: ((warnings: string[]) => void) | null = null;
	private effectWarnings = 0;
	/** Settles once the effects are in (or failed to be); `load` does not wait for it. */
	effectsLoaded: Promise<void> = Promise.resolve();
	private poseKey = "";
	private readonly ownAhead = new Map<number, number>();
	private ownJumps = 0;
	private walkClip: string | null = null;
	private walkState: string | null = null;
	private weapons: MountedWeapon[] = [];
	private weaponEffects: ShaderMaterial[] = [];
	private decos: MountedDeco[] = [];
	private weaponOn = true;
	private propsOn = true;
	private lastClip: string | null | undefined;
	private lastState: string | null = null;
	private lastTime = Number.NaN;
	/** What the effects were last stepped with besides the clip and its time. */
	private lastPoseKey = "";
	private lastSampled = false;
	/** Set to step once more at a time already shown. */
	private restep = false;
	private lastWeaponVisible: boolean | null = null;
	private disposed = false;
	/** Every root the rig added to the model, for shading and disposal. */
	private roots: Object3D[] = [];
	private effects: EffectsRig | null = null;
	private sampler: PoseSampler | null = null;
	private travel: ((time: number) => Vector3 | null) | null = null;
	private travelling = false;
	private readonly placed = new Vector3();
	private readonly stepped = new Vector3();
	private readonly nowhere = new Vector3();
	private readonly intoFrame = new Matrix3();

	constructor(model: LoadedModel) {
		this.model = model;
	}

	get hasWeapon(): boolean {
		return this.weapons.length > 0;
	}

	get hasProps(): boolean {
		return this.decos.length > 0;
	}

	/** Loads and mounts everything. Resolves even when some files fail. */
	async load(signal: AbortSignal, look: Look): Promise<void> {
		const cs = this.model.charscreen;
		if (!cs) return;
		const jobs: Promise<void>[] = [];
		if (cs.weapon?.glb && cs.weapon.mounts.length) {
			const info = cs.weapon;
			jobs.push(
				loadPropGlb(modelFileUrl(info.glb as string), signal).then(
					({ scene, effects }) => {
						if (signal.aborted || this.disposed) {
							disposeObject(scene);
							return;
						}
						this.weaponEffects = effects;
						this.mountWeapon(scene, info, look);
					},
					(error: unknown) => {
						if (signal.aborted) throw error;
						this.warnings.push(`Weapon ${info.weapon} couldn't be loaded.`);
					},
				),
			);
		}
		if (cs.deco && cs.decoDir !== null) {
			const dir = cs.decoDir;
			for (const item of cs.deco.items) {
				if (!item.file) continue;
				const path = dir ? `${dir}/${item.file}` : item.file;
				const own = decoClipFiles(cs.deco, item);
				// Not through the shared clip cache: the rig holds these itself,
				// and dozens of them would push the character's clips out of it.
				let missed = false;
				const clips = Promise.all(
					own.map((file) =>
						fetchClip(modelFileUrl(dir ? `${dir}/${file}` : file)).then(
							(clip) => [file, clip] as const,
							() => {
								if (!missed) {
									this.warnings.push(
										`Some clips of prop ${item.prefab} couldn't be loaded.`,
									);
								}
								missed = true;
								return null;
							},
						),
					),
				);
				jobs.push(
					Promise.all([loadPropGlb(modelFileUrl(path), signal), clips]).then(
						([{ scene, effects }, loaded]) => {
							if (signal.aborted || this.disposed) {
								disposeObject(scene);
								return;
							}
							this.mountDeco(
								scene,
								item,
								look,
								new Map(loaded.filter((entry) => entry !== null)),
								effects,
							);
						},
						(error: unknown) => {
							if (signal.aborted) throw error;
							this.warnings.push(`Prop ${item.prefab} couldn't be loaded.`);
						},
					),
				);
			}
		}
		await Promise.all(jobs);
		// After the props: an effect can ride on one.
		if (cs.deco && cs.decoDir !== null && Object.keys(cs.deco.fx).length) {
			const dir = cs.decoDir;
			const effects = new EffectsRig(this.model.content);
			this.effects = effects;
			// Not waited for: the weapon and the props show without their effects.
			this.await(
				effects.load(
					cs.deco.fx,
					(file) => modelFileUrl(dir ? `${dir}/${file}` : file),
					(play) => {
						// Placed on a guess it would show in the wrong spot.
						if (play.unplaced) return null;
						if (play.on === null) return this.mountNode(play.mount);
						const prop = this.decos.find((d) => d.item.n === play.on)?.root;
						if (!prop || !play.mount) return prop ?? null;
						return prop.getObjectByName(play.mount) ?? null;
					},
					signal,
				),
			);
		}
	}

	/** Not waited for by `load`; a clip held still meanwhile is stepped again after. */
	private await(loading: Promise<void>): void {
		this.effectsLoaded = loading.finally(() => {
			this.restep = true;
		});
	}

	/** Passes on what the effects have warned of since last asked. */
	private relayEffectWarnings(): void {
		const said = this.effects?.warnings;
		if (!said || said.length === this.effectWarnings) return;
		this.warnings.push(...said.slice(this.effectWarnings));
		this.effectWarnings = said.length;
		this.onWarnings?.(this.warnings);
	}

	private mountNode(name: string): Object3D | null {
		if (!name) return this.model.content;
		return this.model.content.getObjectByName(name) ?? null;
	}

	private attach(root: Object3D, node: Object3D, scale: number, look: Look) {
		root.scale.setScalar(scale);
		node.add(root);
		this.roots.push(root);
		markProp(root, this.model.content);
		applyShading(root, look);
	}

	private mountWeapon(scene: Group, info: WeaponInfo, look: Look): void {
		const mounts = info.mounts
			.map((m) => ({
				node: this.mountNode(m.node),
				scale: m.scale,
				name: m.node,
			}))
			.filter((m) => {
				if (!m.node) this.warnings.push(`Weapon mount ${m.name} is missing.`);
				return Boolean(m.node);
			});
		if (!mounts.length) {
			disposeObject(scene);
			return;
		}
		// Clone before shading: clones share geometry and materials, and the
		// shading cache on each mesh must not be copied (userData is
		// serialised by `clone`).
		const roots = mounts.map((_, i) => (i === 0 ? scene : scene.clone(true)));
		mounts.forEach((m, i) => {
			const root = roots[i];
			root.name = `weapon:${info.weapon}:${m.name}`;
			root.visible = false;
			this.attach(root, m.node as Object3D, m.scale, look);
			this.weapons.push({ root });
		});
		this.lastClip = undefined;
	}

	private mountDeco(
		scene: Group,
		item: DecoItem,
		look: Look,
		clips: Map<string, AnimationClip>,
		effects: ShaderMaterial[] = [],
	): void {
		const node = this.mountNode(item.mount);
		if (!node) {
			this.warnings.push(`Prop mount ${item.mount} is missing.`);
			disposeObject(scene);
			return;
		}
		scene.name = `deco:${item.prefab}`;
		scene.visible = false;
		const baseline = new Map<Object3D, boolean>();
		scene.traverse((o) => baseline.set(o, o.visible));
		this.attach(scene, node, 1, look);
		this.decos.push({
			item,
			root: scene,
			targets: new Map(),
			baseline,
			effects,
			clips,
			mixer: clips.size ? new AnimationMixer(scene) : null,
			playing: null,
			clock: 0,
			home: scene.position.clone(),
		});
		this.lastClip = undefined;
	}

	/**
	 * Objects a visibility path controls: the named node's subtree, plus
	 * every mesh of the same names elsewhere in the prop (the exporter puts
	 * skinned meshes at the scene root, outside the Unity hierarchy).
	 */
	private targetsFor(deco: MountedDeco, path: string): Object3D[] {
		const cached = deco.targets.get(path);
		if (cached) return cached;
		const name = nodeName(path);
		const named = deco.root.getObjectByName(name);
		const names = new Set<string>();
		named?.traverse((o) => {
			if (o.name) names.add(o.name);
		});
		const out: Object3D[] = [];
		if (named) out.push(named);
		else out.push(deco.root);
		deco.root.traverse((o) => {
			if (o !== named && (o as Mesh).isMesh && names.has(o.name)) out.push(o);
		});
		deco.targets.set(path, out);
		return out;
	}

	/**
	 * Gives the rig a way to pose the character at other times of its clip,
	 * for effects that trail behind what moves.
	 */
	setSampler(sampler: PoseSampler | null, poseKey = ""): void {
		this.sampler = sampler;
		this.poseKey = poseKey;
	}

	/**
	 * Tells the rig how far the game carries the character over the ground by
	 * a time of its clip (a step in world space), and whether the character
	 * is shown travelling: a prop that lets go of it is left behind by that.
	 */
	setTravel(
		travel: ((time: number) => Vector3 | null) | null,
		travelling: boolean,
	): void {
		// A clip held still is stepped again: where such a prop stands has changed.
		if (travel !== this.travel || travelling !== this.travelling) {
			this.restep = true;
		}
		this.travel = travel;
		this.travelling = travelling;
	}

	/**
	 * Puts a prop where its mount has it, or, once it has let go of the
	 * character, where that left it. Returns whether it moved. Only a prop
	 * that hangs on the model itself is left behind: one on a bone would have
	 * to stop following the bone too, and stays on it.
	 */
	private place(deco: MountedDeco, free: number | null, time: number): boolean {
		const to = this.placed.copy(deco.home);
		const travel = this.travel;
		const frame = deco.root.parent;
		if (free !== null && travel && frame === this.model.content) {
			// The travel comes from outside: one that fails leaves the prop on its mount.
			try {
				if (travel(0)) {
					const step = leftBehind(
						(t) => (travel(t) ?? this.nowhere).toArray(),
						time,
						free,
						this.travelling,
					);
					frame.updateWorldMatrix(true, false);
					this.stepped
						.fromArray(step)
						.applyMatrix3(
							this.intoFrame.setFromMatrix4(frame.matrixWorld).invert(),
						);
					if (Number.isFinite(this.stepped.lengthSq())) to.add(this.stepped);
				}
			} catch (error) {
				console.warn("a prop could not be left where it let go", error);
			}
		}
		if (deco.root.position.equals(to)) return false;
		deco.root.position.copy(to);
		return true;
	}

	setEnabled(weapon: boolean, props: boolean): void {
		this.weaponOn = weapon;
		this.propsOn = props;
		this.lastClip = undefined;
	}

	setLook(look: Look): void {
		for (const root of this.roots) {
			applyShading(root, look);
		}
	}

	/**
	 * Applies the visibility for a clip time. Returns true when something
	 * changed (so the caller can request a frame).
	 */
	update(
		clip: string | null,
		source: ClipSource | null,
		time: number,
		state: string | null = null,
		duration = 0,
		loops = false,
	): boolean {
		if (this.disposed) return false;
		const sameClip = clip === this.lastClip && state === this.lastState;
		const sampled = this.sampler !== null;
		const sameWalk =
			this.poseKey === this.lastPoseKey && sampled === this.lastSampled;
		if (sameClip && time === this.lastTime && sameWalk && !this.restep) {
			return false;
		}
		this.restep = false;
		this.lastPoseKey = this.poseKey;
		this.lastSampled = sampled;
		// `lastClip` is unset after a remount or a toggle, not a change of clip.
		const step =
			this.lastClip === undefined
				? 0
				: propClockStep(sameClip ? this.lastTime : null, time, duration, loops);
		this.lastState = state;
		this.lastClip = clip;
		this.lastTime = time;
		let changed = false;
		const cs = this.model.charscreen;
		if (setPropEffectTime(this.weaponEffects, time)) changed = true;
		if (cs?.weapon && this.weapons.length) {
			const on = this.weaponOn && weaponVisible(cs.weapon, clip, source, time);
			if (on !== this.lastWeaponVisible) {
				this.lastWeaponVisible = on;
				for (const w of this.weapons) w.root.visible = on;
				changed = true;
			}
		}
		if (cs?.deco) {
			for (const deco of this.decos) {
				const vis = this.propsOn
					? decoVisibility(cs.deco, deco.item, clip, time, state)
					: {};
				const paths = Object.keys(vis);
				const own = this.propsOn
					? decoClip(cs.deco, deco.item, clip, state)
					: null;
				const gate = this.propsOn
					? decoGate(cs.deco, deco.item, clip, time, state)
					: null;
				const any = decoShown(vis, this.pose(deco, own, time, step), gate);
				const free = this.propsOn
					? decoFree(cs.deco, deco.item, clip, state)
					: null;
				if (this.place(deco, free, time) && any) changed = true;
				if (deco.root.visible !== any) {
					deco.root.visible = any;
					changed = true;
				}
				if (!any) continue;
				if (setPropEffectTime(deco.effects, time)) changed = true;
				if (
					setPropEffectTint(
						deco.effects,
						decoTint(cs.deco, deco.item, clip, time),
					)
				)
					changed = true;
				// Restore helper visibility, then apply the tracked nodes.
				for (const [o, v] of deco.baseline) {
					if (o !== deco.root && o.visible !== v) {
						o.visible = v;
						changed = true;
					}
				}
				for (const path of paths) {
					for (const o of this.targetsFor(deco, path)) {
						if (o === deco.root) continue;
						const v = vis[path] && (deco.baseline.get(o) ?? true);
						if (o.visible !== v) {
							o.visible = v;
							changed = true;
						}
					}
				}
			}
		}
		// After the props are posed and shown: effects ride on them.
		this.walkClip = clip;
		this.walkState = state;
		if (
			this.effects?.update(
				clip,
				time,
				this.propsOn,
				this.sampler ? this.walk : null,
				this.posedBy(clip, state, time),
			)
		) {
			changed = true;
		}
		this.relayEffectWarnings();
		return changed;
	}

	/**
	 * What decides the model's pose at a time of the clip, besides the clip:
	 * the caller's own key (root motion) and how far each prop on a clock of
	 * its own runs from the clip's time, which a seek or a loop changes.
	 */
	private posedBy(
		clip: string | null,
		state: string | null,
		time: number,
	): string {
		const deco = this.model.charscreen?.deco;
		if (deco) {
			for (const prop of this.decos) {
				if (!prop.playing) continue;
				const own = decoClip(deco, prop.item, clip, state);
				if (!own || own.synced) continue;
				const ahead = prop.clock - time;
				const was = this.ownAhead.get(prop.item.n);
				// Frame to frame the two run together; only a jump counts.
				if (was === undefined || Math.abs(ahead - was) > 0.02) {
					this.ownAhead.set(prop.item.n, ahead);
					if (was !== undefined) this.ownJumps++;
				}
			}
		}
		return `${this.poseKey}|${state ?? ""}|${this.ownJumps}`;
	}

	/**
	 * The character's pose sampler, with the props posed along: an effect on
	 * a prop trails behind the prop's own motion too.
	 */
	private readonly walk: PoseSampler = (times, visit) => {
		const sampler = this.sampler;
		if (!sampler || !times.length) return;
		const deco = this.model.charscreen?.deco;
		const poseProps = (time: number) => {
			if (!deco) return;
			for (const prop of this.decos) {
				const own = decoClip(deco, prop.item, this.walkClip, this.walkState);
				const playing = own ? prop.clips.get(own.file) : undefined;
				if (!own || !playing || !prop.playing || !prop.mixer) continue;
				prop.playing.time = ownClipTime(
					own,
					prop.clock + (time - this.lastTime),
					time,
					playing.duration,
				);
				prop.mixer.update(0);
			}
			for (const prop of this.decos) {
				const free = decoFree(deco, prop.item, this.walkClip, this.walkState);
				if (free !== null) this.place(prop, free, time);
			}
		};
		try {
			sampler(times, (time) => {
				poseProps(time);
				visit(time);
			});
		} finally {
			poseProps(this.lastTime);
		}
	};

	/**
	 * Puts a prop in the pose of its own clip at the character's clip time,
	 * or back in its rest pose when it plays none. Returns whether it plays.
	 */
	private pose(
		deco: MountedDeco,
		own: DecoOwnClip | null,
		time: number,
		step: number,
	): boolean {
		const clip = own ? deco.clips.get(own.file) : undefined;
		if (!deco.mixer) return false;
		const next = clip ? deco.mixer.clipAction(clip) : null;
		if (next !== deco.playing) {
			// Stopping an action puts back what it moved.
			deco.playing?.stop();
			next?.play();
			deco.playing = next;
			// A clip starts in step with the character's.
			deco.clock = time;
		} else {
			deco.clock += step;
		}
		if (!next || !clip || !own) return false;
		next.time = ownClipTime(own, deco.clock, time, clip.duration);
		deco.mixer.update(0);
		return true;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.effects?.dispose();
		this.effects = null;
		for (const deco of this.decos) deco.mixer?.stopAllAction();
		for (const root of this.roots) {
			root.parent?.remove(root);
			disposeShading(root);
		}
		// Clones share resources with the first weapon; dispose once.
		const seen = new Set<Object3D>();
		for (const root of this.roots) {
			if (seen.has(root)) continue;
			seen.add(root);
			if (root === this.weapons[0]?.root || !root.name.startsWith("weapon:")) {
				disposeObject(root);
			}
		}
		this.roots = [];
		this.weapons = [];
		this.decos = [];
	}
}
