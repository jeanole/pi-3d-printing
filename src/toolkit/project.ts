// What a render makes from a mesh: the page's preview (one part per color) and a Bambu Studio project (one painted
// mesh per plate; optionally parts with 100% infill and a wood grain modifier).

import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { bboxOf, type Mesh, type PaletteEntry } from "./mesh.ts";
import { writeZip } from "./zip.ts";

/** The bed the render's project lays its plates out on until a printer is picked (settling places them on its bed). */
const PLATE = [330, 320] as const;

/** A part of the preview as the render reports it (the preview's file has its positions and indices too). */
export type PreviewPart = {
	readonly name: string;
	readonly color: string;
	readonly filament: number;
	readonly triangles: number;
	readonly area: number;
};

/** A plate of a project: its mesh, its solid regions, its wood grain modifier. */
export type PlateMesh = { readonly mesh: Mesh; readonly regions: readonly Box[]; readonly grain: Mesh | null };

/** A box on the plate, [xmin, ymin, xmax, ymax]. */
export type Box = readonly [number, number, number, number];

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/** `n` with 6 significant digits, as Python's `%.6g` (without its padded exponent). */
const g6 = (n: number) => String(Number(n.toPrecision(6)));

const b64 = (a: Float32Array | Uint32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("base64");

/** Writes the page's preview to `file`: per color its positions (centered in XY, standing on z=0) and indices. */
export async function writePreview(
	mesh: Mesh,
	mapping: ReadonlyMap<string, string>,
	palette: readonly PaletteEntry[],
	file: string,
): Promise<PreviewPart[]> {
	const { lo, hi } = bboxOf(mesh.verts);
	const cx = (lo[0] + hi[0]) / 2;
	const cy = (lo[1] + hi[1]) / 2;
	const z0 = lo[2];
	const index = new Map(palette.map((p, i) => [p.color, i]));
	const groups = palette.map(() => ({ pos: [] as number[], idx: [] as number[], remap: new Map<number, number>() }));
	for (let t = 0; t < mesh.colors.length; t++) {
		const g = groups[index.get(mapping.get(mesh.colors[t] as string) as string) as number];
		if (!g) continue;
		for (let k = 0; k < 3; k++) {
			const vi = mesh.tris[t * 3 + k] as number;
			let j = g.remap.get(vi);
			if (j === undefined) {
				j = g.remap.size;
				g.remap.set(vi, j);
				g.pos.push(
					(mesh.verts[vi * 3] as number) - cx,
					(mesh.verts[vi * 3 + 1] as number) - cy,
					(mesh.verts[vi * 3 + 2] as number) - z0,
				);
			}
			g.idx.push(j);
		}
	}
	const parts = palette.map((p, i) => {
		const g = groups[i] as (typeof groups)[number];
		return {
			name: `Color ${i + 1}`,
			color: p.color,
			filament: i + 1,
			triangles: g.idx.length / 3,
			area: p.area,
			positions: b64(Float32Array.from(g.pos)),
			indices: b64(Uint32Array.from(g.idx)),
		};
	});
	const size = [0, 1, 2].map((k) => Math.round(((hi[k] as number) - (lo[k] as number)) * 100) / 100);
	await writeFile(file, JSON.stringify({ size, parts }));
	return parts.map(({ positions: _p, indices: _i, ...rest }) => rest);
}

/** Bambu Studio's paint code (TriangleSelector's serialization) of a whole triangle in filament `n` (1-based). */
function paintCode(n: number): string {
	return n < 3 ? (n << 2).toString(16).toUpperCase() : `${(n - 3).toString(16).toUpperCase()}C`;
}

/** Takes the `"pi:solid", [xmin, ymin, xmax, ymax]` lines out of `echo`: the boxes of detached pieces with 100% infill. */
export function solidRegions(echo: string[]): Box[] {
	const regions: Box[] = [];
	const messages: string[] = [];
	for (const line of echo) {
		if (!line.startsWith('"pi:solid", ')) {
			messages.push(line);
			continue;
		}
		const box: unknown = JSON.parse(line.slice(line.indexOf(", ") + 2));
		if (
			!Array.isArray(box) ||
			box.length !== 4 ||
			!box.every((n) => typeof n === "number" && Number.isFinite(n)) ||
			!(box[0] < box[2] && box[1] < box[3])
		) {
			throw new Error("pi:solid needs [xmin,ymin,xmax,ymax]");
		}
		regions.push(box as unknown as Box);
	}
	if (regions.length) {
		messages.push(`100% zig-zag infill: ${regions.length} solid region(s)`);
		echo.splice(0, echo.length, ...messages);
	}
	return regions;
}

type Volume = { solid: boolean; verts: number[]; tris: number[]; colors: string[] | null };

/** One ordinary volume, plus one per solid region; reindexed, not moved (every volume keeps the plate's origin). */
function projectMeshes(mesh: Mesh, regions: readonly Box[]): Volume[] {
	if (!regions.length) return [{ solid: false, verts: mesh.verts, tris: mesh.tris, colors: mesh.colors }];
	const groups: number[] = [];
	for (let i = 0; i < mesh.verts.length; i += 3) {
		const x = mesh.verts[i] as number;
		const y = mesh.verts[i + 1] as number;
		const k = regions.findIndex(([l, b, r, t]) => l <= x && x <= r && b <= y && y <= t);
		groups.push(k + 1);
	}
	const buckets = [...regions, null].map(() => ({
		remap: new Map<number, number>(),
		verts: [] as number[],
		tris: [] as number[],
		colors: [] as string[],
	}));
	for (let t = 0; t < mesh.colors.length; t++) {
		const corners = [mesh.tris[t * 3], mesh.tris[t * 3 + 1], mesh.tris[t * 3 + 2]] as number[];
		const k = groups[corners[0] as number] as number;
		if (k !== groups[corners[1] as number] || k !== groups[corners[2] as number]) {
			throw new Error("pi:solid boundary crosses a mesh; select whole detached pieces");
		}
		const b = buckets[k] as (typeof buckets)[number];
		for (const v of corners) {
			let j = b.remap.get(v);
			if (j === undefined) {
				j = b.verts.length / 3;
				b.remap.set(v, j);
				b.verts.push(mesh.verts[v * 3] as number, mesh.verts[v * 3 + 1] as number, mesh.verts[v * 3 + 2] as number);
			}
			b.tris.push(j);
		}
		b.colors.push(mesh.colors[t] as string);
	}
	const volumes: Volume[] = [];
	buckets.forEach((b, k) => {
		if (b.tris.length) volumes.push({ solid: k !== 0, verts: b.verts, tris: b.tris, colors: b.colors });
		else if (k) throw new Error("pi:solid region contains no pieces");
	});
	return volumes;
}

const HEAD =
	'<?xml version="1.0" encoding="UTF-8"?>\n' +
	'<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ' +
	'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" ' +
	'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n';

/** A plate's object file, its components and its parts' settings. */
function plateModel(
	plate: PlateMesh,
	mapping: ReadonlyMap<string, string>,
	palette: readonly PaletteEntry[],
	name: string,
	offset: number,
	file: string,
): { model: string; components: string[]; parts: string } {
	const { lo, hi } = bboxOf(plate.mesh.verts);
	const cx = (lo[0] + hi[0]) / 2;
	const cy = (lo[1] + hi[1]) / 2;
	const z0 = lo[2];
	const index = new Map(palette.map((p, i) => [p.color, i + 1]));
	const filament = (color: string) => index.get(mapping.get(color) as string) as number;
	const safe = xml(name);
	const volumes = projectMeshes(plate.mesh, plate.regions);
	if (plate.grain) volumes.push({ solid: false, verts: plate.grain.verts, tris: plate.grain.tris, colors: null });
	const meshes: string[] = [];
	const components: string[] = [];
	const parts: string[] = [];
	let solidNumber = 0;
	volumes.forEach((v, i) => {
		const modifier = v.colors === null;
		// Id 2 is the enclosing assembly's.
		const pid = offset + (i ? i + 2 : 1);
		if (v.solid) solidNumber++;
		const label = modifier ? "Wood grain - 135 degrees" : v.solid ? `Solid ${solidNumber} (100%)` : safe;
		const extruder = v.solid && v.colors ? filament(v.colors[0] as string) : 1;
		const vs: string[] = [];
		for (let k = 0; k < v.verts.length; k += 3) {
			vs.push(
				`     <vertex x="${g6((v.verts[k] as number) - cx)}" y="${g6((v.verts[k + 1] as number) - cy)}" z="${g6((v.verts[k + 2] as number) - z0)}"/>`,
			);
		}
		const rows: string[] = [];
		for (let t = 0; t < v.tris.length / 3; t++) {
			const n = v.colors ? filament(v.colors[t] as string) : extruder;
			const paint = n === extruder ? "" : ` paint_color="${paintCode(n)}"`;
			rows.push(
				`     <triangle v1="${v.tris[t * 3]}" v2="${v.tris[t * 3 + 1]}" v3="${v.tris[t * 3 + 2]}"${paint}/>`,
			);
		}
		meshes.push(
			`  <object id="${pid}" p:UUID="${randomUUID()}" type="model">\n   <mesh>\n    <vertices>\n${vs.join("\n")}\n    </vertices>\n` +
				`    <triangles>\n${rows.join("\n")}\n    </triangles>\n   </mesh>\n  </object>\n`,
		);
		components.push(
			`    <component p:path="/${file}" objectid="${pid}" p:UUID="${randomUUID()}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n`,
		);
		let config = modifier
			? '      <metadata key="infill_direction" value="135"/>\n'
			: v.solid
				? '      <metadata key="sparse_infill_density" value="100%"/>\n' +
					'      <metadata key="sparse_infill_pattern" value="zig-zag"/>\n'
				: "";
		if (!modifier) config += `      <metadata key="extruder" value="${extruder}"/>\n`;
		parts.push(
			`    <part id="${pid}" subtype="${modifier ? "modifier_part" : "normal_part"}">\n` +
				`      <metadata key="name" value="${label}"/>\n` +
				'      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>\n' +
				`${config}    </part>\n`,
		);
	});
	const model = `${HEAD} <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n${meshes.join("")} </resources>\n <build/>\n</model>\n`;
	return { model, components, parts: parts.join("") };
}

/** Writes a Bambu Studio project to `file`: one plate per entry of `plates`, laid out as Bambu Studio lays out beds. */
export async function writeProject(
	plates: readonly PlateMesh[],
	mapping: ReadonlyMap<string, string>,
	palette: readonly PaletteEntry[],
	file: string,
	name: string,
): Promise<void> {
	const objects: string[] = [];
	const items: string[] = [];
	const configs: string[] = [];
	const beds: string[] = [];
	const files: [string, string][] = [];
	const links: string[] = [];
	const cols = Math.ceil(Math.sqrt(plates.length));
	const safe = xml(name);
	const single = plates.length === 1;
	// Bambu Studio resolves volume ids across the whole archive, not per model file.
	let offset = 0;
	plates.forEach((plate, i) => {
		const n = i + 1;
		const oid = offset + 2;
		const title = single ? name : `${name} - Plate ${n}`;
		const label = single ? safe : `Plate ${n}`;
		const filename = `3D/Objects/object_${n}.model`;
		const { model, components, parts } = plateModel(plate, mapping, palette, title, offset, filename);
		offset += components.length + 1;
		files.push([filename, model]);
		links.push(
			` <Relationship Target="/${filename}" Id="rel-${n}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n`,
		);
		objects.push(
			`  <object id="${oid}" p:UUID="${randomUUID()}" type="model">\n   <components>\n${components.join("")}   </components>\n  </object>\n`,
		);
		// Bambu Studio lays out its beds in a square grid with 20% gaps.
		const px = PLATE[0] * (0.5 + 1.2 * (i % cols));
		const py = PLATE[1] * (0.5 - 1.2 * Math.floor(i / cols));
		items.push(
			`  <item objectid="${oid}" p:UUID="${randomUUID()}" transform="1 0 0 0 1 0 0 0 1 ${px} ${py} 0" printable="1"/>\n`,
		);
		configs.push(
			`  <object id="${oid}">\n    <metadata key="name" value="${label}"/>\n    <metadata key="extruder" value="1"/>\n` +
				(plate.grain
					? '    <metadata key="top_surface_pattern" value="alignedrectilinear"/>\n' +
						'    <metadata key="infill_direction" value="45"/>\n'
					: "") +
				parts +
				"  </object>\n",
		);
		beds.push(
			`  <plate>\n    <metadata key="plater_id" value="${n}"/>\n    <metadata key="plater_name" value="${single ? "" : label}"/>\n` +
				'    <metadata key="locked" value="false"/>\n    <model_instance>\n' +
				`      <metadata key="object_id" value="${oid}"/>\n      <metadata key="instance_id" value="0"/>\n` +
				`      <metadata key="identify_id" value="${n}"/>\n    </model_instance>\n  </plate>\n`,
		);
	});
	const rootModel =
		`${HEAD} <metadata name="Application">BambuStudio-02.09.02.65</metadata>\n` +
		' <metadata name="BambuStudio:3mfVersion">1</metadata>\n' +
		` <metadata name="Title">${safe}</metadata>\n <resources>\n${objects.join("")}` +
		` </resources>\n <build p:UUID="${randomUUID()}">\n${items.join("")} </build>\n</model>\n`;
	const modelSettings = `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${configs.join("")}${beds.join("")}</config>\n`;
	const contentTypes =
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n' +
		' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n' +
		' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n' +
		' <Default Extension="png" ContentType="image/png"/>\n' +
		' <Default Extension="config" ContentType="text/xml"/>\n</Types>\n';
	const rels =
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n' +
		' <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n' +
		"</Relationships>\n";
	const modelRels =
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n' +
		`${links.join("")}</Relationships>\n`;
	const zip = writeZip([
		["[Content_Types].xml", contentTypes],
		["_rels/.rels", rels],
		["3D/3dmodel.model", rootModel],
		["3D/_rels/3dmodel.model.rels", modelRels],
		...files,
		["Metadata/model_settings.config", modelSettings],
	]);
	await writeAtomic(file, zip);
}

/** Writes `data` to `file` through a temporary file beside it. */
export async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
	const tmp = `${file}.tmp`;
	await writeFile(tmp, data);
	await rename(tmp, file);
}
