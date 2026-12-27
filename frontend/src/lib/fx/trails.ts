/**
 * The ribbons a particle system's trail module draws, as vertex buffers
 * for `components/studio/fx/effects-rig.ts`: one strip behind each particle,
 * or (ribbon mode) one strip through the particles in the order they were
 * born. Each point gives two vertices the shader pushes apart across the
 * view by `side`.
 */
import { evalMinMax, evalMinMaxGradient, type Vec4 } from "@/lib/fx/curves";
import type { Mat4, ParticleSim } from "@/lib/fx/sim";

export interface TrailBuffers {
	position: Float32Array;
	tangent: Float32Array;
	side: Float32Array;
	color: Float32Array;
	uv: Float32Array;
	index: Uint32Array;
	/** Ribbon mode: the particles, newest first. */
	order: Uint32Array;
	/** How many vertices the last build filled. */
	vertices: number;
}

/** Points a strip can hold: the kept trail points and the particle itself. */
function pointsPerStrip(sim: ParticleSim): number {
	return sim.doc.TrailModule?.mode === 1 ? sim.capacity : sim.trailPoints + 1;
}

export function trailBuffers(sim: ParticleSim): TrailBuffers {
	const ribbon = sim.doc.TrailModule?.mode === 1;
	const points = (ribbon ? 1 : sim.capacity) * pointsPerStrip(sim);
	return {
		position: new Float32Array(points * 6),
		tangent: new Float32Array(points * 6),
		side: new Float32Array(points * 2),
		color: new Float32Array(points * 8),
		uv: new Float32Array(points * 4),
		index: new Uint32Array(points * 6),
		order: new Uint32Array(ribbon ? sim.capacity : 0),
		vertices: 0,
	};
}

/** Whether the trail's points are in the scene rather than on the emitter. */
export function trailInWorld(sim: ParticleSim): boolean {
	return sim.world || sim.doc.TrailModule?.worldSpace === true;
}

/**
 * Fills `out` with the strips of `sim` as it stands, `emitter` being where
 * its emitter is (for a particle that rides the emitter and leaves its
 * trail in the scene). Returns how many indices to draw.
 */
export function buildTrails(
	sim: ParticleSim,
	out: TrailBuffers,
	emitter: Mat4,
): number {
	const trail = sim.doc.TrailModule;
	if (!trail) return 0;
	const lift = !sim.world && trail.worldSpace === true;
	const sized = trail.sizeAffectsWidth !== false;
	const inherit = trail.inheritParticleColor !== false;
	let vertex = 0;
	let index = 0;
	// One strip: `count` points read through `point`, which fills `p` with
	// x, y, z, how far along the strip (0 head, 1 tail) and the particle.
	const p = [0, 0, 0, 0, 0];
	const over: Vec4 = [1, 1, 1, 1];
	const along: Vec4 = [1, 1, 1, 1];
	const strip = (count: number, point: (j: number) => void) => {
		if (count < 2) return;
		const first = vertex;
		for (let j = 0; j < count; j++) {
			point(j);
			const x = p[0];
			const y = p[1];
			const z = p[2];
			const u = p[3];
			const i = p[4];
			const n = sim.age[i] / sim.life[i];
			const r = sim.rand[i * 4];
			const width =
				(trail.widthOverTrail ? evalMinMax(trail.widthOverTrail, u, r) : 1) *
				(sized ? sim.size[i * 3] : 1);
			evalMinMaxGradient(trail.colorOverLifetime, n, r, over);
			evalMinMaxGradient(trail.colorOverTrail, u, r, along);
			for (let side = 0; side < 2; side++) {
				const v = vertex++;
				out.position[v * 3] = x;
				out.position[v * 3 + 1] = y;
				out.position[v * 3 + 2] = z;
				out.side[v] = (side ? 0.5 : -0.5) * width;
				out.uv[v * 2] = u;
				out.uv[v * 2 + 1] = side;
				for (let c = 0; c < 4; c++) {
					out.color[v * 4 + c] =
						(inherit ? sim.color[i * 4 + c] : 1) * over[c] * along[c];
				}
			}
		}
		for (let j = 0; j < count; j++) {
			const a = first + j * 2;
			// The direction to the next point; the last keeps the one before.
			const from = j < count - 1 ? a : a - 2;
			for (let c = 0; c < 3; c++) {
				const d = out.position[(from + 2) * 3 + c] - out.position[from * 3 + c];
				out.tangent[a * 3 + c] = d;
				out.tangent[(a + 1) * 3 + c] = d;
			}
			if (j === count - 1) break;
			out.index[index++] = a;
			out.index[index++] = a + 1;
			out.index[index++] = a + 2;
			out.index[index++] = a + 1;
			out.index[index++] = a + 3;
			out.index[index++] = a + 2;
		}
	};
	const place = (x: number, y: number, z: number) => {
		if (lift) {
			const m = emitter;
			p[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
			p[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
			p[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
		} else {
			p[0] = x;
			p[1] = y;
			p[2] = z;
		}
	};

	if (trail.mode === 1) {
		const count = Math.min(sim.count, out.order.length);
		const order = out.order.subarray(0, count);
		for (let i = 0; i < count; i++) order[i] = i;
		order.sort((a, b) => sim.born[b] - sim.born[a]);
		strip(count, (j) => {
			const i = order[j];
			place(sim.pos[i * 3], sim.pos[i * 3 + 1], sim.pos[i * 3 + 2]);
			p[3] = count > 1 ? j / (count - 1) : 0;
			p[4] = i;
		});
		out.vertices = vertex;
		return index;
	}

	const ring = sim.trailPoints;
	const ratio = trail.ratio ?? 1;
	for (let i = 0; i < sim.count; i++) {
		// Only that share of the particles leaves a trail.
		if (ratio < 1 && sim.rand[i * 4 + 1] >= ratio) continue;
		const n = sim.age[i] / sim.life[i];
		const length = evalMinMax(trail.lifetime, n, sim.rand[i * 4]) * sim.life[i];
		if (!(length > 0)) continue;
		let kept = 0;
		while (kept < sim.trailCount[i]) {
			const at = (sim.trailHead[i] - kept + ring) % ring;
			const stamp = sim.trail[(i * ring + at) * 4 + 3];
			if (sim.time - stamp > length) break;
			kept++;
		}
		strip(kept + 1, (j) => {
			p[4] = i;
			if (j === 0) {
				place(sim.pos[i * 3], sim.pos[i * 3 + 1], sim.pos[i * 3 + 2]);
				p[3] = 0;
				return;
			}
			const at = (sim.trailHead[i] - (j - 1) + ring) % ring;
			const o = (i * ring + at) * 4;
			// Kept points are already where the trail lives.
			p[0] = sim.trail[o];
			p[1] = sim.trail[o + 1];
			p[2] = sim.trail[o + 2];
			p[3] = Math.min(1, (sim.time - sim.trail[o + 3]) / length);
		});
	}
	out.vertices = vertex;
	return index;
}
