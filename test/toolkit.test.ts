// The toolkit's own code, without OpenSCAD or Bambu Studio: zip files, meshes, palettes, projects and pictures.

import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { bboxOf, type Mesh, paletteOf, read3mf, readStl } from "../src/toolkit/mesh.ts";
import { drawPicture } from "../src/toolkit/picture.ts";
import { solidRegions, writePreview, writeProject } from "../src/toolkit/project.ts";
import { readZip, writeZip } from "../src/toolkit/zip.ts";

/** A 10 mm cube at the origin, its bottom half red and its top half blue (by triangle). */
function cube(offset = 0): Mesh {
	const verts: number[] = [];
	for (const [x, y, z] of [
		[0, 0, 0],
		[10, 0, 0],
		[10, 10, 0],
		[0, 10, 0],
		[0, 0, 10],
		[10, 0, 10],
		[10, 10, 10],
		[0, 10, 10],
	] as const) {
		verts.push(x + offset, y, z);
	}
	const tris = [
		0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
	];
	const colors = Array.from({ length: 12 }, (_, i) => (i < 6 ? "#FF0000" : "#0000FF"));
	return { verts, tris, colors };
}

test("a zip written reads back, entries in order", () => {
	const entries: [string, string][] = [
		["[Content_Types].xml", "<Types/>"],
		["3D/3dmodel.model", "x".repeat(10_000)],
	];
	const read = readZip(writeZip(entries));
	assert.deepEqual(
		[...read].map(([name, data]) => [name, data.toString("utf8")]),
		entries,
	);
});

test("a 3MF's triangles take their base material's color", () => {
	const model = `<?xml version="1.0"?>
<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
 <resources>
  <basematerials id="1"><base name="a" displaycolor="#ff0000FF"/><base name="b" displaycolor="#00FF00FF"/></basematerials>
  <object id="2" type="model" pid="1" pindex="0"><mesh>
   <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
   <triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="2" v3="1" pid="1" p1="1"/></triangles>
  </mesh></object>
 </resources>
</model>`;
	const mesh = read3mf(writeZip([["3D/3dmodel.model", model]]));
	assert.deepEqual(mesh.verts, [0, 0, 0, 1, 0, 0, 0, 1, 0]);
	assert.deepEqual(mesh.tris, [0, 1, 2, 0, 2, 1]);
	assert.deepEqual(mesh.colors, ["#FF0000", "#00FF00"]);
});

test("a binary STL's shared corners are joined", () => {
	const data = Buffer.alloc(84 + 2 * 50);
	data.writeUInt32LE(2, 80);
	const corners = [
		[0, 0, 0, 1, 0, 0, 0, 1, 0],
		[1, 0, 0, 1, 1, 0, 0, 1, 0],
	];
	corners.forEach((c, i) => {
		c.forEach((v, k) => {
			data.writeFloatLE(v, 84 + i * 50 + 12 + k * 4);
		});
	});
	const mesh = readStl(data);
	assert.equal(mesh.verts.length / 3, 4);
	assert.deepEqual(mesh.tris, [0, 1, 2, 1, 3, 2]);
});

test("the palette is by area, the rest mapped to the nearest color kept", () => {
	const mesh = cube();
	mesh.colors[0] = "#EE0000";
	const { palette, mapping } = paletteOf(mesh, 2);
	assert.deepEqual(
		palette.map((p) => p.color),
		["#0000FF", "#FF0000"],
	);
	assert.equal(mapping.get("#EE0000"), "#FF0000");
	assert.equal(
		palette.reduce((a, p) => a + p.area, 0),
		600,
	);
	assert.deepEqual(bboxOf(mesh.verts), { lo: [0, 0, 0], hi: [10, 10, 10] });
});

test("pi:solid boxes come out of the echo and must be whole pieces", () => {
	const echo = ['"pi:solid", [-1, -1, 11, 11]', '"hello"'];
	assert.deepEqual(solidRegions(echo), [[-1, -1, 11, 11]]);
	assert.deepEqual(echo, ['"hello"', "100% zig-zag infill: 1 solid region(s)"]);
	assert.throws(() => solidRegions(['"pi:solid", [1, 1, 0, 0]']), /pi:solid needs/);
});

test("a project paints the other colors on one mesh and gives solid pieces parts of their own", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "printing-test-"));
	const a = cube();
	const b = cube(20);
	const mesh: Mesh = {
		verts: [...a.verts, ...b.verts],
		tris: [...a.tris, ...b.tris.map((v) => v + 8)],
		colors: [...a.colors, ...b.colors],
	};
	const { palette, mapping } = paletteOf(mesh);
	const parts = await writePreview(mesh, mapping, palette, path.join(dir, "preview.json"));
	assert.deepEqual(
		parts.map((p) => [p.color, p.filament, p.triangles]),
		[
			["#FF0000", 1, 12],
			["#0000FF", 2, 12],
		],
	);
	const file = path.join(dir, "project.3mf");
	await writeProject([{ mesh, regions: [[19, -1, 31, 11]], grain: null }], mapping, palette, file, "Two <cubes>");
	const zip = readZip(await readFile(file));
	const objects = zip.get("3D/Objects/object_1.model")?.toString("utf8") ?? "";
	const settings = zip.get("Metadata/model_settings.config")?.toString("utf8") ?? "";
	assert.equal((objects.match(/paint_color="8"/g) ?? []).length, 12);
	assert.match(settings, /Solid 1 \(100%\)/);
	assert.match(settings, /value="Two &lt;cubes>"/);
	assert.equal((settings.match(/<plate>/g) ?? []).length, 1);
});

test("a picture is a PNG of the asked size", () => {
	const png = drawPicture(cube(), "iso", 120, 90);
	assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
	assert.equal(png.readUInt32BE(16), 120);
	assert.equal(png.readUInt32BE(20), 90);
});
