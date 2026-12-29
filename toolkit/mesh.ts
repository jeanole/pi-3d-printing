// Triangle meshes with a color per triangle: read from a 3MF (OpenSCAD's export, or a file from elsewhere) or an STL,
// their colors by surface area, their bounds.

import { readZip } from "./zip.ts";

/** Flat vertex coordinates (x, y, z, ...), flat triangle corners (indices into the vertices), a color per triangle. */
export type Mesh = { readonly verts: number[]; readonly tris: number[]; readonly colors: string[] };

/** A color of a mesh and the surface it covers (mm²). */
export type PaletteEntry = { readonly color: string; readonly area: number };

export const MAX_FILAMENTS = 9;

const DEFAULT_COLOR = "#F9D72C";

/** The tags of XML `text`, in order: name without its prefix, attributes, closing or not. Enough for 3MF models. */
function* tags(
	text: string,
): Generator<{ name: string; attrs: Record<string, string>; close: boolean; empty: boolean }> {
	const tag = /<(\/?)(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
	const attr = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
	for (let m = tag.exec(text); m; m = tag.exec(text)) {
		const attrs: Record<string, string> = {};
		const body = m[3] ?? "";
		if (body) {
			attr.lastIndex = 0;
			for (let a = attr.exec(body); a; a = attr.exec(body)) attrs[a[1] as string] = a[2] ?? a[3] ?? "";
		}
		yield { name: m[2] as string, attrs, close: m[1] === "/", empty: m[4] === "/" };
	}
}

/** Every mesh object of a 3MF as one mesh, each triangle in its display color. */
export function read3mf(data: Buffer): Mesh {
	const verts: number[] = [];
	const tris: number[] = [];
	const colors: string[] = [];
	for (const [name, contents] of readZip(data)) {
		if (!name.toLowerCase().endsWith(".model")) continue;
		const groups = new Map<string, string[]>();
		let group: string[] | null = null;
		let objectPid: string | undefined;
		let objectIndex: string | undefined;
		let base = 0;
		for (const t of tags(contents.toString("utf8"))) {
			switch (t.name) {
				case "basematerials":
				case "colorgroup":
					if (t.close) group = null;
					else if (!t.empty) {
						group = [];
						groups.set(t.attrs.id ?? "", group);
					}
					break;
				case "base":
				case "color":
					if (group && !t.close) {
						group.push((t.attrs.displaycolor || t.attrs.color || "#C0C0C0").slice(0, 7).toUpperCase());
					}
					break;
				case "object":
					if (!t.close) {
						objectPid = t.attrs.pid;
						objectIndex = t.attrs.pindex;
					}
					break;
				case "vertices":
					if (!t.close) base = verts.length / 3;
					break;
				case "vertex":
					verts.push(Number(t.attrs.x), Number(t.attrs.y), Number(t.attrs.z));
					break;
				case "triangle": {
					const pid = t.attrs.pid ?? objectPid;
					const index = t.attrs.p1 ?? objectIndex;
					const list = pid === undefined ? undefined : groups.get(pid);
					const i = index === undefined ? -1 : Number(index);
					colors.push(list && i >= 0 && i < list.length ? (list[i] as string) : DEFAULT_COLOR);
					tris.push(Number(t.attrs.v1) + base, Number(t.attrs.v2) + base, Number(t.attrs.v3) + base);
					break;
				}
			}
		}
	}
	return { verts, tris, colors };
}

/** An STL (binary or ASCII) as a mesh, its corners joined where they are the same point. */
export function readStl(data: Buffer): Mesh {
	const verts: number[] = [];
	const tris: number[] = [];
	const ids = new Map<string, number>();
	const corner = (x: number, y: number, z: number) => {
		const key = `${x},${y},${z}`;
		let id = ids.get(key);
		if (id === undefined) {
			id = verts.length / 3;
			ids.set(key, id);
			verts.push(x, y, z);
		}
		tris.push(id);
	};
	const head = data.toString("latin1", 0, Math.min(1000, data.length));
	const count = data.length >= 84 ? data.readUInt32LE(80) : 0;
	if (head.startsWith("solid") && head.includes("facet") && data.length !== 84 + count * 50) {
		const points = [...data.toString("latin1").matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)];
		for (let i = 0; i + 2 < points.length; i += 3) {
			for (let k = 0; k < 3; k++) {
				const p = points[i + k] as RegExpMatchArray;
				corner(Number(p[1]), Number(p[2]), Number(p[3]));
			}
		}
	} else {
		for (let i = 0; i < count; i++) {
			const at = 84 + i * 50 + 12;
			for (let k = 0; k < 3; k++) {
				corner(data.readFloatLE(at + k * 12), data.readFloatLE(at + k * 12 + 4), data.readFloatLE(at + k * 12 + 8));
			}
		}
	}
	return { verts, tris, colors: new Array<string>(tris.length / 3).fill("#C0C0C0") };
}

export function hexToRgb(hex: string): [number, number, number] {
	const h = hex.replace(/^#/, "");
	return [Number.parseInt(h.slice(0, 2), 16), Number.parseInt(h.slice(2, 4), 16), Number.parseInt(h.slice(4, 6), 16)];
}

/** The area of triangle `t` of `mesh`. */
export function triArea(verts: readonly number[], tris: readonly number[], t: number): number {
	const a = (tris[t * 3] as number) * 3;
	const b = (tris[t * 3 + 1] as number) * 3;
	const c = (tris[t * 3 + 2] as number) * 3;
	const v = verts as number[];
	const ux = (v[b] as number) - (v[a] as number);
	const uy = (v[b + 1] as number) - (v[a + 1] as number);
	const uz = (v[b + 2] as number) - (v[a + 2] as number);
	const wx = (v[c] as number) - (v[a] as number);
	const wy = (v[c + 1] as number) - (v[a + 1] as number);
	const wz = (v[c + 2] as number) - (v[a + 2] as number);
	const x = uy * wz - uz * wy;
	const y = uz * wx - ux * wz;
	const z = ux * wy - uy * wx;
	return Math.sqrt(x * x + y * y + z * z) / 2;
}

/**
 * The colors by surface area, largest first, at most `limit`; every other color maps to the nearest kept one (its
 * area added to that one's).
 */
export function paletteOf(
	mesh: Mesh,
	limit = MAX_FILAMENTS,
): { palette: PaletteEntry[]; mapping: Map<string, string> } {
	const area = new Map<string, number>();
	for (let t = 0; t < mesh.colors.length; t++) {
		const c = mesh.colors[t] as string;
		area.set(c, (area.get(c) ?? 0) + triArea(mesh.verts, mesh.tris, t));
	}
	const order = [...area.keys()].sort((a, b) => (area.get(b) as number) - (area.get(a) as number));
	const kept = order.slice(0, limit);
	const mapping = new Map(kept.map((c) => [c, c]));
	for (const c of order.slice(limit)) {
		const [r, g, b] = hexToRgb(c);
		let near = kept[0] as string;
		let best = Number.POSITIVE_INFINITY;
		for (const k of kept) {
			const [kr, kg, kb] = hexToRgb(k);
			const d = (kr - r) ** 2 + (kg - g) ** 2 + (kb - b) ** 2;
			if (d < best) {
				best = d;
				near = k;
			}
		}
		mapping.set(c, near);
		area.set(near, (area.get(near) as number) + (area.get(c) as number));
	}
	return { palette: kept.map((c) => ({ color: c, area: Math.round((area.get(c) as number) * 10) / 10 })), mapping };
}

/** The corners of the box around `verts`. */
export function bboxOf(verts: readonly number[]): { lo: [number, number, number]; hi: [number, number, number] } {
	if (verts.length === 0) return { lo: [0, 0, 0], hi: [0, 0, 0] };
	const lo: [number, number, number] = [Infinity, Infinity, Infinity];
	const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
	for (let i = 0; i < verts.length; i += 3) {
		for (let k = 0; k < 3; k++) {
			const v = verts[i + k] as number;
			if (v < lo[k]) lo[k] = v;
			if (v > hi[k]) hi[k] = v;
		}
	}
	return { lo, hi };
}
