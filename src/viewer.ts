// The 3D view of a model: three.js on a canvas, Z up, the build plate of the printer it slices for with a 10 mm grid, the
// model's colors as meshes, pins as markers with their numbers. Imperative: the view component makes one and feeds it.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

/** A build volume in mm. */
export type Plate = { readonly x: number; readonly y: number; readonly z: number };

/** The plate shown while the model has no printer: the H3C's. */
export const DEFAULT_PLATE: Plate = { x: 330, y: 320, z: 325 };

/** One color of the preview, as the server sends it (base64 little-endian float32 positions and uint32 indices). */
export type PreviewPart = {
	readonly name: string;
	readonly color: string;
	readonly filament: number;
	readonly positions: string;
	readonly indices: string;
};

export type Preview = { readonly size: readonly number[]; readonly parts: readonly PreviewPart[] };

export type ShownPin = {
	readonly id: string;
	readonly at: readonly number[];
	readonly label: string;
	readonly done: boolean;
};

export type Picked = {
	readonly at: [number, number, number];
	readonly color: string;
	readonly x: number;
	readonly y: number;
};

function decode(base64: string): ArrayBuffer {
	const text = atob(base64);
	const bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
	return bytes.buffer;
}

export class ModelViewer {
	readonly #host: HTMLElement;
	readonly #renderer: THREE.WebGLRenderer;
	readonly #scene = new THREE.Scene();
	readonly #camera: THREE.PerspectiveCamera;
	readonly #controls: OrbitControls;
	readonly #model = new THREE.Group();
	readonly #pins = new THREE.Group();
	readonly #labels: HTMLElement;
	#plateGroup: THREE.Object3D;
	#plateSize: Plate = DEFAULT_PLATE;
	readonly #resize: ResizeObserver;
	#pinLabels = new Map<string, HTMLButtonElement>();
	#frame = 0;
	#fitted = false;
	#down: { x: number; y: number } | undefined;
	#size: readonly number[] = [0, 0, 0];
	onPick: ((picked: Picked) => void) | undefined;
	onPinClick: ((id: string) => void) | undefined;
	picking = false;

	constructor(host: HTMLElement, labels: HTMLElement) {
		this.#host = host;
		this.#labels = labels;
		this.#renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
		this.#renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
		this.#renderer.outputColorSpace = THREE.SRGBColorSpace;
		host.appendChild(this.#renderer.domElement);
		this.#renderer.domElement.style.display = "block";
		this.#renderer.domElement.style.width = "100%";
		this.#renderer.domElement.style.height = "100%";
		this.#renderer.domElement.style.touchAction = "none";

		this.#camera = new THREE.PerspectiveCamera(40, 1, 1, 5000);
		this.#camera.up.set(0, 0, 1);
		this.#camera.position.set(220, -320, 240);
		this.#controls = new OrbitControls(this.#camera, this.#renderer.domElement);
		this.#controls.enableDamping = true;
		this.#controls.dampingFactor = 0.12;
		this.#controls.target.set(0, 0, 20);

		this.#scene.add(new THREE.HemisphereLight(0xffffff, 0x8890a0, 1.6));
		const sun = new THREE.DirectionalLight(0xffffff, 1.8);
		sun.position.set(200, -300, 500);
		this.#scene.add(sun);
		const back = new THREE.DirectionalLight(0xffffff, 0.6);
		back.position.set(-300, 250, 200);
		this.#scene.add(back);
		this.#plateGroup = this.#plate(DEFAULT_PLATE);
		this.#scene.add(this.#plateGroup);
		this.#scene.add(this.#model);
		this.#scene.add(this.#pins);

		const canvas = this.#renderer.domElement;
		canvas.addEventListener("pointerdown", this.#pointerDown);
		canvas.addEventListener("pointerup", this.#pointerUp);
		this.#resize = new ResizeObserver(() => this.#fit());
		this.#resize.observe(host);
		this.#fit();
		const loop = () => {
			this.#frame = requestAnimationFrame(loop);
			this.#controls.update();
			this.#renderer.render(this.#scene, this.#camera);
			this.#placeLabels();
		};
		loop();
	}

	dispose(): void {
		cancelAnimationFrame(this.#frame);
		this.#resize.disconnect();
		this.#controls.dispose();
		this.#clearModel();
		this.#renderer.dispose();
		this.#renderer.domElement.remove();
		for (const label of this.#pinLabels.values()) label.remove();
	}

	/** Shows `plate` as the build plate (and volume). */
	setPlate(plate: Plate): void {
		if (plate.x === this.#plateSize.x && plate.y === this.#plateSize.y && plate.z === this.#plateSize.z) return;
		this.#scene.remove(this.#plateGroup);
		this.#plateGroup.traverse((child) => {
			if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
				child.geometry.dispose();
				(child.material as THREE.Material).dispose();
			}
		});
		this.#plateGroup = this.#plate(plate);
		this.#scene.add(this.#plateGroup);
	}

	#plate(PLATE: Plate): THREE.Object3D {
		this.#plateSize = PLATE;
		const group = new THREE.Group();
		const base = new THREE.Mesh(
			new THREE.PlaneGeometry(PLATE.x, PLATE.y),
			new THREE.MeshStandardMaterial({ color: 0x2b2f36, roughness: 0.9, metalness: 0 }),
		);
		base.position.z = -0.05;
		group.add(base);
		const lines: number[] = [];
		for (let x = -PLATE.x / 2; x <= PLATE.x / 2 + 0.01; x += 10) lines.push(x, -PLATE.y / 2, 0, x, PLATE.y / 2, 0);
		for (let y = -PLATE.y / 2; y <= PLATE.y / 2 + 0.01; y += 10) lines.push(-PLATE.x / 2, y, 0, PLATE.x / 2, y, 0);
		const grid = new THREE.BufferGeometry();
		grid.setAttribute("position", new THREE.Float32BufferAttribute(lines, 3));
		group.add(new THREE.LineSegments(grid, new THREE.LineBasicMaterial({ color: 0x4a515c })));
		// The build volume's outline.
		const box = new THREE.BoxGeometry(PLATE.x, PLATE.y, PLATE.z);
		const edges = new THREE.LineSegments(
			new THREE.EdgesGeometry(box),
			new THREE.LineBasicMaterial({ color: 0x5c6673, transparent: true, opacity: 0.35 }),
		);
		edges.position.z = PLATE.z / 2;
		group.add(edges);
		// Front marker.
		const front = new THREE.Mesh(new THREE.PlaneGeometry(40, 4), new THREE.MeshBasicMaterial({ color: 0x8aa4c8 }));
		front.position.set(0, -PLATE.y / 2 + 4, 0.02);
		group.add(front);
		return group;
	}

	#clearModel(): void {
		for (const child of [...this.#model.children]) {
			this.#model.remove(child);
			if (child instanceof THREE.Mesh) {
				child.geometry.dispose();
				(child.material as THREE.Material).dispose();
			}
		}
	}

	setPreview(preview: Preview): void {
		this.#clearModel();
		for (const part of preview.parts) {
			const geometry = new THREE.BufferGeometry();
			geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(decode(part.positions)), 3));
			geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(decode(part.indices)), 1));
			geometry.computeBoundingSphere();
			const material = new THREE.MeshStandardMaterial({
				color: new THREE.Color(part.color),
				roughness: 0.55,
				metalness: 0.02,
				flatShading: true,
				side: THREE.DoubleSide,
			});
			const mesh = new THREE.Mesh(geometry, material);
			mesh.userData.color = part.color;
			this.#model.add(mesh);
		}
		this.#size = preview.size;
		if (!this.#fitted) {
			this.resetView();
			this.#fitted = true;
		}
	}

	resetView(): void {
		const [x = 40, y = 40, z = 20] = this.#size;
		const radius = Math.max(30, Math.hypot(x, y, z) / 2);
		this.#controls.target.set(0, 0, z / 2);
		const distance = (radius / Math.sin(((this.#camera.fov / 2) * Math.PI) / 180)) * 1.25;
		const direction = new THREE.Vector3(0.55, -0.8, 0.6).normalize();
		this.#camera.position.copy(direction.multiplyScalar(distance)).add(this.#controls.target);
		this.#camera.near = Math.max(0.5, distance / 100);
		this.#camera.far = distance * 50;
		this.#camera.updateProjectionMatrix();
	}

	setPins(pins: readonly ShownPin[]): void {
		for (const child of [...this.#pins.children]) {
			this.#pins.remove(child);
			if (child instanceof THREE.Mesh) child.geometry.dispose();
		}
		const keep = new Set<string>();
		const scale = Math.max(1, Math.max(...this.#size, 20) / 60);
		pins.forEach((pin) => {
			const marker = new THREE.Mesh(
				new THREE.SphereGeometry(1.4 * scale, 16, 12),
				new THREE.MeshBasicMaterial({ color: pin.done ? 0x7a828c : 0xff3b6b, depthTest: false }),
			);
			marker.renderOrder = 10;
			marker.position.set(pin.at[0] ?? 0, pin.at[1] ?? 0, pin.at[2] ?? 0);
			marker.userData.pin = pin.id;
			this.#pins.add(marker);
			keep.add(pin.id);
			let label = this.#pinLabels.get(pin.id);
			if (label === undefined) {
				label = document.createElement("button");
				label.type = "button";
				label.addEventListener("click", () => this.onPinClick?.(pin.id));
				this.#labels.appendChild(label);
				this.#pinLabels.set(pin.id, label);
			}
			label.textContent = pin.label;
			label.dataset.done = pin.done ? "true" : "false";
			label.dataset.pin = pin.id;
		});
		for (const [id, label] of this.#pinLabels) {
			if (!keep.has(id)) {
				label.remove();
				this.#pinLabels.delete(id);
			}
		}
	}

	#placeLabels(): void {
		const width = this.#host.clientWidth;
		const height = this.#host.clientHeight;
		const v = new THREE.Vector3();
		for (const child of this.#pins.children) {
			const label = this.#pinLabels.get(child.userData.pin as string);
			if (label === undefined) continue;
			v.copy(child.position).project(this.#camera);
			const hidden = v.z > 1;
			label.style.display = hidden ? "none" : "";
			label.style.transform = `translate(${((v.x + 1) / 2) * width + 8}px, ${((1 - v.y) / 2) * height - 10}px)`;
		}
	}

	#fit(): void {
		const width = Math.max(1, this.#host.clientWidth);
		const height = Math.max(1, this.#host.clientHeight);
		this.#renderer.setSize(width, height, false);
		this.#camera.aspect = width / height;
		// Frame by the shorter axis. OrbitControls keeps the person's zoom in
		// the camera distance, so switching layout preserves their viewpoint.
		this.#camera.zoom = Math.min(1, this.#camera.aspect);
		this.#camera.updateProjectionMatrix();
	}

	#pointerDown = (event: PointerEvent) => {
		this.#down = { x: event.clientX, y: event.clientY };
	};

	#pointerUp = (event: PointerEvent) => {
		const down = this.#down;
		this.#down = undefined;
		if (down === undefined || !this.picking) return;
		if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) return;
		const rect = this.#renderer.domElement.getBoundingClientRect();
		const pointer = new THREE.Vector2(
			((event.clientX - rect.left) / rect.width) * 2 - 1,
			-((event.clientY - rect.top) / rect.height) * 2 + 1,
		);
		const ray = new THREE.Raycaster();
		ray.setFromCamera(pointer, this.#camera);
		const hit = ray.intersectObjects(this.#model.children, false)[0];
		if (hit === undefined) return;
		const color = (hit.object.userData.color as string | undefined) ?? "";
		this.onPick?.({
			at: [hit.point.x, hit.point.y, hit.point.z],
			color,
			x: event.clientX - rect.left,
			y: event.clientY - rect.top,
		});
	};
}
