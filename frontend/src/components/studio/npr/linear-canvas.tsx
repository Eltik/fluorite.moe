/**
 * Draws the scene into a buffer of linear numbers and shows that buffer
 * through the display curve, in place of drawing straight to the canvas.
 * The game blends in linear numbers: light an effect adds, a layer that
 * covers by half, a shadow. A canvas holds display numbers, where the same
 * factors give another picture (a faint light on a light backdrop comes out
 * several times too strong). Every material draws as it does to the canvas,
 * its tone mapping included; only the encoding moves to the end.
 */
import { useFrame, useThree } from "@react-three/fiber";
import * as React from "react";
import {
	type Camera,
	HalfFloatType,
	LinearSRGBColorSpace,
	Mesh,
	NoBlending,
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
 * already weighted by how much is covered, so the weight comes off before
 * the curve and goes back on after it: the edge of a figure over a clear
 * canvas keeps its colour. Light added over a clear pixel has no cover to
 * take off, and is weighted by its own greatest channel.
 */
export function encodePixel(
	rgba: readonly [number, number, number, number],
): [number, number, number, number] {
	const [r, g, b, a] = rgba;
	const weight = Math.max(a, r, g, b);
	if (weight <= 0) return [0, 0, 0, a];
	return [
		encodeChannel(r / weight) * weight,
		encodeChannel(g / weight) * weight,
		encodeChannel(b / weight) * weight,
		a,
	];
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
			float weight = max(c.a, max(c.r, max(c.g, c.b)));
			vec3 rgb = weight > 0.0 ? encode(c.rgb / weight) * weight : vec3(0.0);
			gl_FragColor = vec4(rgb, c.a);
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

interface LinearFrame {
	render: (scene: Scene, camera: Camera) => void;
	setSize: (width: number, height: number) => void;
	dispose: () => void;
}

function linearFrame(gl: WebGLRenderer): LinearFrame {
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
	return {
		render(scene, camera) {
			gl.setRenderTarget(target);
			gl.render(scene, camera);
			gl.setRenderTarget(null);
			gl.render(quad, flat);
		},
		setSize(width, height) {
			target.setSize(Math.max(width, 1), Math.max(height, 1));
		},
		dispose() {
			target.dispose();
			material.dispose();
			quad.geometry.dispose();
		},
	};
}

const frames = new WeakMap<WebGLRenderer, LinearFrame>();

/**
 * Draws one frame to the canvas the way the stage draws them: through the
 * linear buffer when the stage has one, straight to the canvas otherwise.
 */
export function renderStage(
	gl: WebGLRenderer,
	scene: Scene,
	camera: Camera,
): void {
	const frame = frames.get(gl);
	if (frame) frame.render(scene, camera);
	else gl.render(scene, camera);
}

export function LinearCanvas({ enabled }: { enabled: boolean }): null {
	const gl = useThree((s) => s.gl);
	const scene = useThree((s) => s.scene);
	const camera = useThree((s) => s.camera);
	const size = useThree((s) => s.size);
	const dpr = useThree((s) => s.viewport.dpr);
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

	// `size` and `dpr` are what change the drawing buffer; its own size is read.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	React.useEffect(() => {
		if (!frame) return;
		const buffer = gl.getDrawingBufferSize(new Vector2());
		frame.setSize(buffer.x, buffer.y);
		invalidate();
	}, [frame, gl, size, dpr, invalidate]);

	// A positive priority takes over rendering from r3f while enabled.
	useFrame(
		() => {
			frame?.render(scene, camera);
		},
		frame ? 1 : 0,
	);

	return null;
}
