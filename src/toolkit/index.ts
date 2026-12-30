// The toolkit: OpenSCAD source in; the preview, the Bambu Studio project, pictures and slices out. All in Node:
// OpenSCAD runs from its WebAssembly build, Bambu Studio from its command line. Each command answers `ok` and its
// fields, or `ok: false` and why (with OpenSCAD's echo, warnings and log when they help).

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bboxOf, MAX_FILAMENTS, type Mesh, type PaletteEntry, paletteOf, read3mf, readStl } from "./mesh.ts";
import { defines, type LogLines, logLines, type ParamDefs, paramDefs, runOpenscad } from "./openscad.ts";
import { drawPicture, VIEWS, type View } from "./picture.ts";
import { type Box, type PlateMesh, solidRegions, writePreview, writeProject } from "./project.ts";
import { Fail, settle, slice, type Target, type Tray } from "./studio.ts";

export { listMachines, type Machine, machineFor, machineNamed } from "./profiles.ts";
export type { Target, Tray } from "./studio.ts";

/** A build volume in mm: x, y, z. */
export type Volume = readonly [number, number, number];

/** What the toolkit answers: `ok` and the command's fields, or `ok: false` and why. */
export type ToolkitAnswer = { readonly ok: boolean; readonly error?: string; readonly [key: string]: unknown };

async function answer(run: () => Promise<Record<string, unknown>>): Promise<ToolkitAnswer> {
	try {
		return { ok: true, ...(await run()) };
	} catch (error) {
		if (error instanceof Fail) return { ok: false, error: error.message, ...error.more };
		return { ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
	}
}

/** The values among `values` that `defs` declares. */
function applied(values: Readonly<Record<string, unknown>>, defs: ParamDefs): Record<string, unknown> {
	const known = new Set(defs.parameters.map((p) => p.name));
	return Object.fromEntries(Object.entries(values).filter(([k]) => known.has(k)));
}

type Plate = { mesh: Mesh; info: LogLines; grain: Mesh | null };

/** What a render's mesh was made from (the source and the values), to know when a picture can use it. */
const meshKey = (source: string, values: Readonly<Record<string, unknown>>) =>
	createHash("sha256").update(source).update("\0").update(JSON.stringify(values)).digest("hex");

const RAW = "raw.3mf";
const RAW_KEY = "raw.key";

/** Renders `scad` (a file's name in `cwd`) with `values` into a 3MF at `raw`: its mesh, log and wood grain mask. */
async function renderPlate(
	scad: string,
	cwd: string,
	source: string,
	values: Record<string, unknown>,
	raw: string,
	defs: ParamDefs,
): Promise<Plate> {
	await rm(raw, { force: true });
	const run = await runOpenscad(
		["--backend=manifold", "-O", "export-3mf/color-mode=model", "-o", raw, ...defines(values), scad],
		cwd,
		source,
	);
	const info = logLines(run.log);
	const data = await readFile(raw).catch(() => null);
	if (run.code !== 0 || !data) {
		throw new Fail(`OpenSCAD failed${info.errors[0] ? `: ${info.errors[0]}` : ""}`, {
			params: defs,
			log: run.log.slice(-4000),
			...info,
		});
	}
	const mesh = read3mf(data);
	if (!mesh.tris.length) throw new Fail("The model is empty: OpenSCAD made no 3D geometry", { params: defs, ...info });
	let grain: Mesh | null = null;
	const marker = info.echo.indexOf('"pi:grain"');
	if (marker >= 0) {
		info.echo.splice(marker, 1);
		// Same coordinate frame as the normal mesh; never in the preview or the palette.
		const tmp = await mkdtemp(path.join(tmpdir(), "pi-printing-grain-"));
		try {
			const mask = path.join(tmp, "grain.stl");
			const run = await runOpenscad(
				[
					"--backend=manifold",
					"--export-format",
					"binstl",
					"-o",
					mask,
					...defines(values),
					"-D",
					"pi_grain_mask=true",
					scad,
				],
				cwd,
				source,
			);
			const stl = await readFile(mask).catch(() => null);
			if (run.code !== 0 || !stl)
				throw new Fail("Missing grain modifier", { params: defs, log: run.log.slice(-2500) });
			grain = readStl(stl);
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
		info.echo.push("Satin grain: inspect 45/135 degree paths in Bambu Studio after slicing.");
	}
	return { mesh, info, grain };
}

/** The render's answer: the preview and project written into `out`, the size, palette and messages. */
async function finish(
	mesh: Mesh,
	out: string,
	name: string,
	defs: ParamDefs,
	info: LogLines,
	grain: Mesh | null,
	volume: Volume,
	plates?: PlateMesh[],
	combined?: PaletteEntry[],
): Promise<Record<string, unknown>> {
	let palette: PaletteEntry[];
	let mapping: Map<string, string>;
	if (combined) {
		palette = combined;
		mapping = new Map(combined.map((c) => [c.color, c.color]));
	} else ({ palette, mapping } = paletteOf(mesh));
	// Multi-plate assemblies can have more display colors than a single print. Both palettes are sorted by area, so
	// the first MAX_FILAMENTS stay the project's palette, in its order (its paint codes and materials).
	let display = palette;
	let displayMapping = mapping;
	const preview = info.echo.indexOf('"pi:preview"');
	if (preview >= 0) {
		info.echo.splice(preview, 1);
		if (mapping.size > MAX_FILAMENTS) {
			({ palette: display, mapping: displayMapping } = paletteOf(mesh, Math.min(64, mapping.size)));
		}
	}
	const parts = await writePreview(mesh, displayMapping, display, path.join(out, "preview.json"));
	await writeProject(
		plates ?? [{ mesh, regions: solidRegions(info.echo), grain }],
		mapping,
		palette,
		path.join(out, "project.3mf"),
		name,
	);
	const { lo, hi } = bboxOf(mesh.verts);
	const size = [0, 1, 2].map((k) => Math.round(((hi[k] as number) - (lo[k] as number)) * 100) / 100) as number[];
	let fits = size.every((s, k) => s <= (volume[k] as number));
	if (plates) {
		for (const p of plates) {
			const b = bboxOf(p.mesh.verts);
			fits &&= [0, 1, 2].every((k) => (b.hi[k] as number) - (b.lo[k] as number) <= (volume[k] as number) + 0.001);
		}
	}
	const warnings = [...info.warnings];
	if (!fits && plates) warnings.unshift("One or more plates exceed the build volume");
	else if (!fits) {
		warnings.unshift(
			`The model (${size[0]} x ${size[1]} x ${size[2]} mm) is larger than the build plate (${volume[0]} x ${volume[1]} x ${volume[2]} mm)`,
		);
	}
	return { params: defs, size, fits, palette: parts, triangles: mesh.tris.length / 3, echo: info.echo, warnings };
}

/**
 * Renders `scad` with `values` into `out`: the customizer parameters (`params.json`), the preview split by color
 * (`preview.json`) and a Bambu Studio project (`project.3mf`). A model that echoes `"pi:plates", key, count, current`
 * gets every plate rendered (with `key` set to each) into one project; the preview shows the current one.
 */
export function render(
	scadPath: string,
	values: Readonly<Record<string, unknown>>,
	outPath: string,
	name: string | undefined,
	volume: Volume,
) {
	const scadFile = path.resolve(scadPath);
	const out = path.resolve(outPath);
	return answer(async () => {
		const cwd = path.dirname(scadFile);
		const scad = path.basename(scadFile);
		const source = await readFile(scadFile, "utf8");
		await mkdir(out, { recursive: true });
		const defs = await paramDefs(scad, cwd, source);
		await writeFile(path.join(out, "params.json"), JSON.stringify(defs));
		const shown = applied(values, defs);
		const title = name || path.parse(scad).name;
		await rm(path.join(out, RAW_KEY), { force: true });
		const selected = await renderPlate(scad, cwd, source, shown, path.join(out, RAW), defs);
		await writeFile(path.join(out, RAW_KEY), meshKey(source, values));
		const { mesh, info, grain } = selected;
		const marker = info.echo.find((e) => e.startsWith('"pi:plates", '));
		if (!marker) return finish(mesh, out, title, defs, info, grain, volume);
		const [, key, count, current] = JSON.parse(`[${marker}]`) as [string, unknown, unknown, unknown];
		const known = new Set(defs.parameters.map((p) => p.name));
		if (
			typeof key !== "string" ||
			!known.has(key) ||
			!Number.isInteger(count) ||
			!Number.isInteger(current) ||
			!(1 <= (current as number) && (current as number) <= (count as number) && (count as number) <= 16)
		) {
			throw new Fail("Invalid pi:plates selector, count or index", { params: defs });
		}
		const total = count as number;
		for (const param of defs.parameters)
			if (param.name === key) Object.assign(param, { min: 1, max: total, step: 1 });
		await writeFile(path.join(out, "params.json"), JSON.stringify(defs));
		info.echo.splice(info.echo.indexOf(marker), 1);
		info.echo.unshift(`Preview ${current}/${total}. Bambu Studio project includes all ${total} plates.`);
		const plates: PlateMesh[] = [];
		const colors = new Map<string, PaletteEntry>();
		const work = await mkdtemp(path.join(tmpdir(), "pi-printing-plates-"));
		try {
			for (let n = 1; n <= total; n++) {
				let plate: Plate;
				if (n === current) plate = selected;
				else {
					plate = await renderPlate(scad, cwd, source, { ...shown, [key]: n }, path.join(work, `${n}.3mf`), defs);
					if (!plate.info.echo.includes(`"pi:plates", "${key}", ${total}, ${n}`)) {
						throw new Fail(`Plate ${n} did not confirm the requested index`, { params: defs });
					}
					info.warnings.push(...plate.info.warnings.map((w) => `Plate ${n}: ${w}`));
				}
				for (const color of paletteOf(plate.mesh, MAX_FILAMENTS + 1).palette) {
					if (!colors.has(color.color)) colors.set(color.color, color);
				}
				if (colors.size > MAX_FILAMENTS)
					throw new Fail("Combined project exceeds the nine filament limit", { params: defs });
				const regions: Box[] = solidRegions(plate.info.echo);
				plates.push({ mesh: plate.mesh, regions, grain: plate.grain });
			}
		} finally {
			await rm(work, { recursive: true, force: true });
		}
		return finish(mesh, out, title, defs, info, grain, volume, plates, [...colors.values()]);
	});
}

/** The mesh the render in `rendered` made, when it was made from `source` and `values`. */
async function renderedMesh(
	rendered: string,
	source: string,
	values: Readonly<Record<string, unknown>>,
): Promise<Mesh | null> {
	try {
		const key = await readFile(path.join(rendered, RAW_KEY), "utf8");
		if (key !== meshKey(source, values)) return null;
		const mesh = read3mf(await readFile(path.join(rendered, RAW)));
		// Still the same render once read (a render starting meanwhile takes the key away first).
		const still = await readFile(path.join(rendered, RAW_KEY), "utf8").catch(() => "");
		return still === key && mesh.tris.length ? mesh : null;
	} catch {
		return null;
	}
}

/**
 * A picture of `scad` with `values` from `view` (a PNG at `png`, `width` × `height`): of the mesh the render in
 * `rendered` made when that was of the same source and values, else of one rendered now.
 */
export function picture(
	scadPath: string,
	values: Readonly<Record<string, unknown>>,
	pngPath: string,
	view: string,
	rendered?: string,
	width = 900,
	height = 700,
) {
	const scadFile = path.resolve(scadPath);
	const png = path.resolve(pngPath);
	return answer(async () => {
		const cwd = path.dirname(scadFile);
		const scad = path.basename(scadFile);
		const source = await readFile(scadFile, "utf8");
		await mkdir(path.dirname(png), { recursive: true });
		const side = (view in VIEWS ? view : "iso") as View;
		const known = rendered ? await renderedMesh(path.resolve(rendered), source, values) : null;
		if (known) {
			await writeFile(png, drawPicture(known, side, width, height));
			return { png, reused: true };
		}
		const defs = await paramDefs(scad, cwd, source);
		const tmp = await mkdtemp(path.join(tmpdir(), "pi-printing-picture-"));
		try {
			const raw = path.join(tmp, "model.3mf");
			const run = await runOpenscad(
				[
					"--backend=manifold",
					"-O",
					"export-3mf/color-mode=model",
					"-o",
					raw,
					...defines(applied(values, defs)),
					scad,
				],
				cwd,
				source,
			);
			const data = await readFile(raw).catch(() => null);
			const info = logLines(run.log);
			if (run.code !== 0 || !data) {
				throw new Fail("OpenSCAD could not draw the model", { log: run.log.slice(-3000), ...info });
			}
			const mesh = read3mf(data);
			if (!mesh.tris.length) throw new Fail("The model is empty: OpenSCAD made no 3D geometry", info);
			await writeFile(png, drawPicture(mesh, side, width, height));
			return { png };
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
	});
}

/** The project with `target`'s settings and the loaded filaments in it, unsliced, at `ready`. */
export function settleProject(project: string, ready: string, target: Target, trays: readonly Tray[]) {
	return answer(() => settle(path.resolve(project), path.resolve(ready), target, trays));
}

/** Slices the project in Bambu Studio into `out`. */
export function sliceProject(project: string, out: string, target: Target, trays: readonly Tray[]) {
	return answer(() => slice(path.resolve(project), path.resolve(out), target, trays));
}
