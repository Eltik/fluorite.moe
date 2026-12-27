/**
 * Draws the scene into a buffer of linear numbers and shows that buffer
 * through the display curve, in place of drawing straight to the canvas.
 * The game blends in linear numbers: light an effect adds, a layer that
 * covers by half, a shadow. A canvas holds display numbers, where the same
 * factors give another picture (a faint light on a light backdrop comes out
 * several times too strong). Every material draws as it does to the canvas,
 * its tone mapping included; only the encoding moves to the end.
 *
 * So what is laid over with an alpha is laid over in linear numbers too,
 * which is the game's way, and lighter for a dark layer than the same alpha
 * on display numbers. Shadows whose strength was set against display
 * numbers are given the strength that shows the same (`keepsDisplayShade`,
 * the ground shadow's `uLinear`); the floor disc and the grid are left as
 * they come out, and edges are smoothed in linear numbers.
 */
import { useFrame, useThree } from "@react-three/fiber";
import * as React from "react";
import {
	type Camera,
	HalfFloatType,
	LinearSRGBColorSpace,
	type Material,
	Mesh,
	NoBlending,
	type Object3D,
	OrthographicCamera,
	PlaneGeometry,
	type Scene,
	ShaderMaterial,
	Vector2,
	type WebGLRenderer,
	WebGLRenderTarget,
} from "three";

/** As many samples as the canvas takes for its own antialiasing. */
const SAMPLES = 4;

/** The display curve of sRGB for one channel, as the shader below has it. */
export function encodeChannel(linear: number): number {
	const v = Math.min(Math.max(linear, 0), 1);
	return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

/**
 * What the canvas takes for a pixel of the linear buffer. Both hold colour
 * already weighted by how much is covered, so the cover comes off before
 * the curve and goes back on after it: the edge of a figure over a clear
 * canvas keeps its colour. Light that sums past what the screen shows stops
 * channel by channel, as it does in a buffer of bytes. What a channel holds
 * above the cover is light added where little or nothing covers (a stage
 * whose dome has not loaded): it has no cover to take off and goes through
 * the curve as it is.
 */
export function encodePixel(
	rgba: readonly [number, number, number, number],
): [number, number, number, number] {
	const [r, g, b, a] = rgba;
	const channel = (c: number) => {
		const cover = Math.min(c, a);
		const covered = a > 0 ? encodeChannel(cover / a) * a : 0;
		return Math.min(covered + encodeChannel(c - cover), 1);
	};
	return [channel(r), channel(g), channel(b), a];
}

const showShader = {
	name: "StageLinearShow",
	uniforms: { tLinear: { value: null } },
	vertexShader: /* glsl */ `
		varying vec2 vUv;
		void main() {
			vUv = uv;
			gl_Position = vec4(position.xy, 0.0, 1.0);
		}
	`,
	fragmentShader: /* glsl */ `
		uniform sampler2D tLinear;
		varying vec2 vUv;
		vec3 encode(vec3 v) {
			v = clamp(v, 0.0, 1.0);
			return mix(
				v * 12.92,
				1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055,
				step(vec3(0.0031308), v)
			);
		}
		void main() {
			vec4 c = texture2D(tLinear, vUv);
			vec3 cover = min(c.rgb, vec3(c.a));
			vec3 rgb = encode(c.rgb - cover);
			if (c.a > 0.0) rgb += encode(cover / c.a) * c.a;
			gl_FragColor = vec4(min(rgb, vec3(1.0)), c.a);
		}
	`,
};

/**
 * The buffer the scene is drawn into. three draws into a target of its own
 * with tone mapping off and leaves it to a later pass, which would then
 * tone map what a material marks as not to be (the stage, the toon look).
 * A target flagged as the headset's is the one kind it draws into as it
 * does to the canvas, in the colour space the target names.
 */
export function linearTarget(): WebGLRenderTarget {
	const target = new WebGLRenderTarget(1, 1, {
		type: HalfFloatType,
		depthBuffer: true,
		stencilBuffer: true,
		samples: SAMPLES,
	});
	target.texture.colorSpace = LinearSRGBColorSpace;
	(target as { isXRRenderTarget?: boolean }).isXRRenderTarget = true;
	return target;
}

/** Whether the device can draw into a buffer of half floats. */
export function drawsLinear(gl: WebGLRenderer): boolean {
	return (
		gl.capabilities.isWebGL2 !== false &&
		(gl.extensions.has("EXT_color_buffer_float") ||
			gl.extensions.has("EXT_color_buffer_half_float"))
	);
}

/** The display curve's inverse for one channel. */
export function decodeChannel(display: number): number {
	const v = Math.min(Math.max(display, 0), 1);
	return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** Whether what `gl` draws now lands in linear numbers: any target but the canvas. */
export function drawsIntoLinear(gl: WebGLRenderer): boolean {
	return gl.getRenderTarget() !== null;
}

/** The power the display curve is near, for an alpha remade in a shader. */
const CURVE = 2.2;

/** The alpha that leaves as much of linear numbers as `alpha` leaves of display numbers. */
export function linearAlpha(alpha: number): number {
	return 1 - (1 - Math.min(Math.max(alpha, 0), 1)) ** CURVE;
}

/**
 * Makes a dark layer laid over with an alpha (a shadow) show as dark in a
 * linear buffer as it does on the canvas: its alpha is remade where it is
 * drawn into one. Right for black and near it; a light layer is left alone.
 */
export function keepsDisplayShade(material: Material): void {
	if (material.userData.displayShade) return;
	const linear = { value: 0 };
	material.userData.displayShade = linear;
	material.onBeforeCompile = (shader) => {
		shader.uniforms.uLinearShade = linear;
		shader.fragmentShader = `uniform float uLinearShade;\n${shader.fragmentShader.replace(
			"#include <opaque_fragment>",
			`#include <opaque_fragment>
	gl_FragColor.a = mix(gl_FragColor.a, 1.0 - pow(1.0 - clamp(gl_FragColor.a, 0.0, 1.0), ${CURVE.toFixed(1)}), uLinearShade);`,
		)}`;
	};
	material.customProgramCacheKey = () => "display-shade";
	material.onBeforeRender = (renderer) => {
		linear.value = drawsIntoLinear(renderer) ? 1 : 0;
	};
}

interface LinearFrame {
	render: (scene: Scene, camera: Camera) => void;
	compile: (object: Object3D, camera: Camera, scene: Scene) => Promise<unknown>;
	dispose: () => void;
}

export function linearFrame(gl: WebGLRenderer): LinearFrame {
	const target = linearTarget();
	const material = new ShaderMaterial({
		...showShader,
		uniforms: { tLinear: { value: target.texture } },
		blending: NoBlending,
		depthTest: false,
		depthWrite: false,
		toneMapped: false,
	});
	const quad = new Mesh(new PlaneGeometry(2, 2), material);
	quad.frustumCulled = false;
	const flat = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
	const buffer = new Vector2();
	return {
		render(scene, camera) {
			// Read as it is drawn: whatever resized the canvas, the two agree.
			gl.getDrawingBufferSize(buffer);
			const width = Math.max(buffer.x, 1);
			const height = Math.max(buffer.y, 1);
			if (target.width !== width || target.height !== height) {
				target.setSize(width, height);
			}
			// The counts the stats panel reads are the scene's, not the quad's.
			const counts = gl.info.autoReset;
			gl.info.autoReset = false;
			gl.info.reset();
			gl.setRenderTarget(target);
			gl.render(scene, camera);
			gl.setRenderTarget(null);
			gl.render(quad, flat);
			gl.info.autoReset = counts;
		},
		compile(object, camera, scene) {
			// A program is keyed by where it writes to, as it is asked for.
			const bound = gl.getRenderTarget();
			gl.setRenderTarget(target);
			try {
				return gl.compileAsync(object, camera, scene);
			} finally {
				gl.setRenderTarget(bound);
			}
		},
		dispose() {
			target.dispose();
			material.dispose();
			quad.geometry.dispose();
		},
	};
}

const frames = new WeakMap<WebGLRenderer, LinearFrame>();
const drawers = new WeakMap<WebGLRenderer, () => void>();

/**
 * Hands the stage's frames to `draw` (a pass chain of its own, such as
 * bloom), or back with null, so a saved picture is drawn as the stage is.
 */
export function drawStageWith(
	gl: WebGLRenderer,
	draw: (() => void) | null,
): void {
	if (draw) drawers.set(gl, draw);
	else drawers.delete(gl);
}

/**
 * Draws one frame to the canvas the way the stage draws them: by the pass
 * chain that has taken them over, through the linear buffer when the stage
 * has one, straight to the canvas otherwise.
 */
export function renderStage(
	gl: WebGLRenderer,
	scene: Scene,
	camera: Camera,
): void {
	const draw = drawers.get(gl);
	const frame = frames.get(gl);
	if (draw) draw();
	else if (frame) frame.render(scene, camera);
	else gl.render(scene, camera);
}

/**
 * Compiles what `object` draws with ahead of its first frame, for where the
 * stage draws to: programs made for the canvas would be made again, in the
 * frame, for the linear buffer.
 */
export function compileStage(
	gl: WebGLRenderer,
	object: Object3D,
	camera: Camera,
	scene: Scene,
): Promise<unknown> {
	const frame = frames.get(gl);
	return frame
		? frame.compile(object, camera, scene)
		: gl.compileAsync(object, camera, scene);
}

export function LinearCanvas({ enabled }: { enabled: boolean }): null {
	const gl = useThree((s) => s.gl);
	const scene = useThree((s) => s.scene);
	const camera = useThree((s) => s.camera);
	const invalidate = useThree((s) => s.invalidate);

	const frame = React.useMemo(
		() => (enabled && drawsLinear(gl) ? linearFrame(gl) : null),
		[enabled, gl],
	);

	React.useEffect(() => {
		if (!frame) return;
		frames.set(gl, frame);
		invalidate();
		return () => {
			frames.delete(gl);
			frame.dispose();
			invalidate();
		};
	}, [frame, gl, invalidate]);

	// A positive priority takes over rendering from r3f while enabled.
	useFrame(
		() => {
			frame?.render(scene, camera);
		},
		frame ? 1 : 0,
	);

	return null;
}
