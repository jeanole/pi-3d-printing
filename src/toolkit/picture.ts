// Pictures of a mesh, drawn here (OpenSCAD's WebAssembly build has no OpenGL): perspective from one of the named sides,
// fitted to the picture, flat shaded in the triangles' colors with outlines at creases and silhouettes, drawn at twice
// the size and scaled down. Answers a PNG.

import { crc32, deflateSync } from "node:zlib";
import { bboxOf, hexToRgb, type Mesh } from "./mesh.ts";

/** The sides a picture is taken from, as OpenSCAD's `--camera` viewport rotations (degrees about X and Z). */
export const VIEWS = {
	iso: [55, 25],
	front: [90, 0],
	back: [90, 180],
	left: [90, 270],
	right: [90, 90],
	top: [0, 0],
	bottom: [180, 0],
} as const satisfies Record<string, readonly [number, number]>;

export type View = keyof typeof VIEWS;

const SCALE = 2;
const FOV = (22.5 * Math.PI) / 180;
const MARGIN = 0.08;
/** Where the light comes from, in view space (x right, y away from the viewer, z up): above, left, in front. */
const LIGHT = normalize([-0.45, -0.75, 0.6]);
const BACKGROUND_TOP = [0xf4, 0xf5, 0xf7];
const BACKGROUND_BOTTOM = [0xd9, 0xdd, 0xe3];
const OUTLINE = [0x33, 0x36, 0x3b];

function normalize(v: readonly number[]): [number, number, number] {
	const l = Math.hypot(v[0] as number, v[1] as number, v[2] as number) || 1;
	return [(v[0] as number) / l, (v[1] as number) / l, (v[2] as number) / l];
}

/** A PNG of `mesh` from `view`, `width` × `height` pixels. */
export function drawPicture(mesh: Mesh, view: View, width: number, height: number): Buffer {
	const W = width * SCALE;
	const H = height * SCALE;
	const [vx, vz] = VIEWS[view] ?? VIEWS.iso;
	// OpenSCAD's camera: the eye on -Y looking at +Y, Z up; the model turned by (90 - vx) about X after -vz about Z.
	const ax = ((90 - vx) * Math.PI) / 180;
	const az = (-vz * Math.PI) / 180;
	const [cax, sax, caz, saz] = [Math.cos(ax), Math.sin(ax), Math.cos(az), Math.sin(az)];
	const { lo, hi } = bboxOf(mesh.verts);
	const center = [0, 1, 2].map((k) => ((lo[k] as number) + (hi[k] as number)) / 2) as [number, number, number];
	const n = mesh.verts.length / 3;
	// View space: x right, y away from the viewer, z up.
	const view3 = new Float64Array(n * 3);
	let radius = 0;
	for (let i = 0; i < n; i++) {
		const x = (mesh.verts[i * 3] as number) - center[0];
		const y = (mesh.verts[i * 3 + 1] as number) - center[1];
		const z = (mesh.verts[i * 3 + 2] as number) - center[2];
		const x1 = x * caz - y * saz;
		const y1 = x * saz + y * caz;
		view3[i * 3] = x1;
		view3[i * 3 + 1] = y1 * cax - z * sax;
		view3[i * 3 + 2] = y1 * sax + z * cax;
		radius = Math.max(radius, Math.hypot(x, y, z));
	}
	const distance = (radius || 1) / Math.sin(FOV / 2);
	// Perspective onto the image plane, then fitted: scaled and moved so the projected model fills the picture.
	const px = new Float64Array(n);
	const py = new Float64Array(n);
	const inv = new Float64Array(n);
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < n; i++) {
		const w = 1 / (distance + (view3[i * 3 + 1] as number));
		inv[i] = w;
		px[i] = (view3[i * 3] as number) * w;
		py[i] = -(view3[i * 3 + 2] as number) * w;
		minX = Math.min(minX, px[i] as number);
		maxX = Math.max(maxX, px[i] as number);
		minY = Math.min(minY, py[i] as number);
		maxY = Math.max(maxY, py[i] as number);
	}
	const span = Math.max((maxX - minX) / W, (maxY - minY) / H) || 1;
	const fit = (1 - 2 * MARGIN) / span;
	for (let i = 0; i < n; i++) {
		px[i] = W / 2 + ((px[i] as number) - (minX + maxX) / 2) * fit;
		py[i] = H / 2 + ((py[i] as number) - (minY + maxY) / 2) * fit;
	}

	const depth = new Float32Array(W * H); // 1 / distance: larger is nearer; 0 is nothing
	const face = new Int32Array(W * H).fill(-1);
	const color = new Uint8Array(W * H * 3);
	const normals = new Float32Array((mesh.tris.length / 3) * 3);
	const rgbOf = new Map<string, [number, number, number]>();
	for (let t = 0; t < mesh.tris.length / 3; t++) {
		const a = mesh.tris[t * 3] as number;
		const b = mesh.tris[t * 3 + 1] as number;
		const c = mesh.tris[t * 3 + 2] as number;
		const ux = (view3[b * 3] as number) - (view3[a * 3] as number);
		const uy = (view3[b * 3 + 1] as number) - (view3[a * 3 + 1] as number);
		const uz = (view3[b * 3 + 2] as number) - (view3[a * 3 + 2] as number);
		const wx = (view3[c * 3] as number) - (view3[a * 3] as number);
		const wy = (view3[c * 3 + 1] as number) - (view3[a * 3 + 1] as number);
		const wz = (view3[c * 3 + 2] as number) - (view3[a * 3 + 2] as number);
		let [nx, ny, nz] = normalize([uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx]);
		// Seen from behind (an open mesh): lit as its front.
		if (ny > 0) [nx, ny, nz] = [-nx, -ny, -nz];
		normals[t * 3] = nx;
		normals[t * 3 + 1] = ny;
		normals[t * 3 + 2] = nz;
		const hex = mesh.colors[t] as string;
		let rgb = rgbOf.get(hex);
		if (!rgb) {
			rgb = hexToRgb(hex);
			rgbOf.set(hex, rgb);
		}
		const diffuse = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
		const facing = Math.max(0, -ny);
		const shade = 0.32 + 0.58 * diffuse + 0.12 * facing;
		const r = Math.min(255, rgb[0] * shade);
		const g = Math.min(255, rgb[1] * shade);
		const bl = Math.min(255, rgb[2] * shade);

		const x0 = px[a] as number;
		const y0 = py[a] as number;
		const x1 = px[b] as number;
		const y1 = py[b] as number;
		const x2 = px[c] as number;
		const y2 = py[c] as number;
		const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
		if (area === 0) continue;
		const left = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
		const right = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
		const top = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
		const bottom = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
		const z0 = inv[a] as number;
		const z1 = inv[b] as number;
		const z2 = inv[c] as number;
		for (let y = top; y <= bottom; y++) {
			const sy = y + 0.5;
			for (let x = left; x <= right; x++) {
				const sx = x + 0.5;
				const e0 = ((x2 - x1) * (sy - y1) - (y2 - y1) * (sx - x1)) / area;
				const e1 = ((x0 - x2) * (sy - y2) - (y0 - y2) * (sx - x2)) / area;
				const e2 = 1 - e0 - e1;
				if (e0 < 0 || e1 < 0 || e2 < 0) continue;
				const z = e0 * z0 + e1 * z1 + e2 * z2;
				const p = y * W + x;
				if (z <= (depth[p] as number)) continue;
				depth[p] = z;
				face[p] = t;
				color[p * 3] = r;
				color[p * 3 + 1] = g;
				color[p * 3 + 2] = bl;
			}
		}
	}

	// Outlines: where the model meets the background, where depth jumps (one part in front of another), at creases.
	const crease = Math.cos((35 * Math.PI) / 180);
	const jump = (z: number) => z * 0.004;
	const edge = new Uint8Array(W * H);
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			const p = y * W + x;
			const f = face[p] as number;
			for (const q of [x + 1 < W ? p + 1 : -1, y + 1 < H ? p + W : -1]) {
				if (q < 0) continue;
				const g = face[q] as number;
				if (f === g) continue;
				let line = false;
				if (f < 0 || g < 0) line = true;
				else {
					const zf = depth[p] as number;
					const zg = depth[q] as number;
					if (Math.abs(zf - zg) > jump(Math.max(zf, zg))) line = true;
					else {
						const dot =
							(normals[f * 3] as number) * (normals[g * 3] as number) +
							(normals[f * 3 + 1] as number) * (normals[g * 3 + 1] as number) +
							(normals[f * 3 + 2] as number) * (normals[g * 3 + 2] as number);
						if (dot < crease) line = true;
					}
				}
				if (line) {
					// On the nearer side, so silhouettes stay on the model.
					const near = f < 0 ? q : g < 0 ? p : (depth[p] as number) >= (depth[q] as number) ? p : q;
					edge[near] = 1;
				}
			}
		}
	}

	// Scaled down: each pixel the mean of its SCALE × SCALE samples.
	const rows = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y++) {
		const row = y * (width * 3 + 1);
		rows[row] = 0;
		const t = y / Math.max(1, height - 1);
		const bg = [0, 1, 2].map(
			(k) => (BACKGROUND_TOP[k] as number) * (1 - t) + (BACKGROUND_BOTTOM[k] as number) * t,
		) as number[];
		for (let x = 0; x < width; x++) {
			let r = 0;
			let g = 0;
			let b = 0;
			for (let dy = 0; dy < SCALE; dy++) {
				for (let dx = 0; dx < SCALE; dx++) {
					const p = (y * SCALE + dy) * W + x * SCALE + dx;
					if (edge[p]) {
						r += OUTLINE[0] as number;
						g += OUTLINE[1] as number;
						b += OUTLINE[2] as number;
					} else if ((face[p] as number) < 0) {
						r += bg[0] as number;
						g += bg[1] as number;
						b += bg[2] as number;
					} else {
						r += color[p * 3] as number;
						g += color[p * 3 + 1] as number;
						b += color[p * 3 + 2] as number;
					}
				}
			}
			const s = SCALE * SCALE;
			rows[row + 1 + x * 3] = Math.round(r / s);
			rows[row + 2 + x * 3] = Math.round(g / s);
			rows[row + 3 + x * 3] = Math.round(b / s);
		}
	}
	return png(width, height, rows);
}

/** A PNG of 8-bit RGB `rows`, each led by its filter byte. */
function png(width: number, height: number, rows: Buffer): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(data.length, 0);
		head.write(type, 4, "latin1");
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
		return Buffer.concat([head, data, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
