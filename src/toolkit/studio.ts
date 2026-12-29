// Bambu Studio's part, through its command line: the H3C's settings put into a project (each color on the loaded
// filament nearest to it), and slicing it (time, layers, grams per filament, the sliced 3MF).

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { hexToRgb, MAX_FILAMENTS } from "./mesh.ts";
import { writeAtomic } from "./project.ts";
import { readZip, writeZip } from "./zip.ts";

const STUDIO = process.env.PRINTING_STUDIO ?? "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio";
const PROFILES = process.env.PRINTING_PROFILES ?? "/Applications/BambuStudio.app/Contents/Resources/profiles/BBL";
const MACHINE = process.env.PRINTING_MACHINE ?? "Bambu Lab H3C 0.4 nozzle";
const PROCESS = process.env.PRINTING_PROCESS ?? "0.20mm Standard @BBL H3C";
const PRINTER_SUFFIX = "@BBL H3C";
const DEFAULT_FILAMENT = `Bambu PLA Basic ${PRINTER_SUFFIX}`;
const BED = "Textured PEI Plate";

/** A filament slot of the printer, as the printer's status reports it. */
export type Tray = {
	readonly color?: string;
	readonly profile?: string;
	readonly slot?: unknown;
	readonly material?: unknown;
};

/** The filament a color of the model prints with. */
export type Chosen = {
	profile: string;
	slot: unknown;
	material: unknown;
	trayColor: string | null;
	color: string;
	filament: number;
	grams?: number | null;
	meters?: number | null;
};

/** A failure with what to answer besides its message (a log, a file). */
export class Fail extends Error {
	readonly more: Record<string, unknown>;
	constructor(message: string, more: Record<string, unknown> = {}) {
		super(message);
		this.more = more;
	}
}

type Profile = Record<string, unknown>;

const indexes = new Map<string, Promise<Map<string, Profile>>>();

/** Bambu Studio's profiles of `kind` (machine, process, filament) by name, read once. */
function indexProfiles(kind: string): Promise<Map<string, Profile>> {
	let found = indexes.get(kind);
	if (!found) {
		found = (async () => {
			const dir = path.join(PROFILES, kind);
			const names = (await readdir(dir, { recursive: true })).filter((n) => n.endsWith(".json")).sort();
			const index = new Map<string, Profile>();
			for (const name of names) {
				try {
					const d = JSON.parse(await readFile(path.join(dir, name), "utf8")) as Profile;
					if (typeof d.name === "string") index.set(d.name, d);
				} catch {}
			}
			return index;
		})();
		found.catch(() => indexes.delete(kind));
		indexes.set(kind, found);
	}
	return found;
}

/** Profile `name` with what it inherits. */
function resolve(index: Map<string, Profile>, name: string): Profile {
	const d = index.get(name);
	if (!d) throw new Error(`Bambu Studio has no profile "${name}"`);
	const base = typeof d.inherits === "string" && d.inherits ? resolve(index, d.inherits) : {};
	const merged: Profile = { ...base, ...d };
	delete merged.inherits;
	return merged;
}

function colorDistance(a: string, b: string): number {
	const x = hexToRgb(a);
	const y = hexToRgb(b);
	return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/** The loaded tray nearest in color (its material's H3C profile), or PLA Basic in that color. */
function pickFilament(
	index: Map<string, Profile>,
	color: string,
	trays: readonly Tray[],
): Omit<Chosen, "color" | "filament"> {
	let best: { d: number; t: Tray } | null = null;
	for (const t of trays) {
		if (!t.color) continue;
		const d = colorDistance(color, t.color);
		if (!best || d < best.d) best = { d, t };
	}
	if (best && best.d < 120) {
		const t = best.t;
		let profile: string | null = null;
		if (t.profile) {
			// The printer's profiles inherit their filament id from a base profile.
			for (const name of index.keys()) {
				if (name.endsWith(PRINTER_SUFFIX) && resolve(index, name).filament_id === t.profile) {
					profile = name;
					break;
				}
			}
		}
		return {
			profile: profile ?? DEFAULT_FILAMENT,
			slot: t.slot ?? null,
			material: t.material ?? null,
			trayColor: t.color ?? null,
		};
	}
	return { profile: DEFAULT_FILAMENT, slot: null, material: "PLA", trayColor: null };
}

/** A 20 mm cube as a binary STL: what Bambu Studio slices to write out the settings it would use. */
function cubeStl(): Buffer {
	const v = [
		[0, 0, 0],
		[20, 0, 0],
		[20, 20, 0],
		[0, 20, 0],
		[0, 0, 20],
		[20, 0, 20],
		[20, 20, 20],
		[0, 20, 20],
	];
	const f = [
		[0, 2, 1],
		[0, 3, 2],
		[4, 5, 6],
		[4, 6, 7],
		[0, 1, 5],
		[0, 5, 4],
		[1, 2, 6],
		[1, 6, 5],
		[2, 3, 7],
		[2, 7, 6],
		[3, 0, 4],
		[3, 4, 7],
	];
	const out = Buffer.alloc(84 + f.length * 50);
	out.writeUInt32LE(f.length, 80);
	f.forEach((t, i) => {
		t.forEach((corner, k) => {
			(v[corner] as number[]).forEach((c, j) => {
				out.writeFloatLE(c, 84 + i * 50 + 12 + k * 12 + j * 4);
			});
		});
	});
	return out;
}

/** Runs Bambu Studio's command line; answers its output. */
function studio(args: readonly string[], timeoutMs: number): Promise<string> {
	return new Promise((done) => {
		execFile(STUDIO, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
			done(`${stdout ?? ""}${stderr ?? ""}${error && !stdout && !stderr ? error.message : ""}`);
		});
	});
}

const plateCount = (zip: Map<string, Buffer>) =>
	(
		zip
			.get("Metadata/model_settings.config")
			?.toString("utf8")
			.match(/<plate>/g) ?? []
	).length;

/**
 * Writes `ready`: `project` with the H3C machine, process and filament settings (each color on the loaded filament
 * nearest to it) in its `Metadata/project_settings.config`, so Bambu Studio opens it as a whole project rather than
 * geometry only. Answers the filaments chosen. `prof` is the folder for the profiles handed to Bambu Studio.
 */
async function settleInto(project: string, ready: string, trays: readonly Tray[], prof: string): Promise<Chosen[]> {
	const preview = JSON.parse(await readFile(path.join(path.dirname(project), "preview.json"), "utf8")) as {
		parts: { color: string; filament: number }[];
	};
	const palette = preview.parts.slice(0, MAX_FILAMENTS).map((p) => ({ color: p.color, filament: p.filament }));
	const [machines, processes, filaments] = await Promise.all([
		indexProfiles("machine"),
		indexProfiles("process"),
		indexProfiles("filament"),
	]);
	await mkdir(prof, { recursive: true });
	const m = resolve(machines, MACHINE);
	const p = resolve(processes, PROCESS);
	p.curr_bed_type = BED;
	m.from = "system";
	p.from = "system";
	await writeFile(path.join(prof, "machine.json"), JSON.stringify(m));
	await writeFile(path.join(prof, "process.json"), JSON.stringify(p));
	const chosen: Chosen[] = [];
	const files: string[] = [];
	for (const e of [...palette].sort((a, b) => a.filament - b.filament)) {
		const pick = pickFilament(filaments, e.color, trays);
		const f = resolve(filaments, pick.profile);
		f.filament_colour = [e.color];
		f.from = "system";
		const file = path.join(prof, `filament${e.filament}.json`);
		await writeFile(file, JSON.stringify(f));
		files.push(file);
		chosen.push({ ...pick, color: e.color, filament: e.filament });
	}
	const tmp = await mkdtemp(path.join(tmpdir(), "pi-printing-"));
	try {
		await writeFile(path.join(tmp, "cube.stl"), cubeStl());
		const log = await studio(
			[
				"--allow-mix-temp",
				"--load-settings",
				`${prof}/machine.json;${prof}/process.json`,
				"--load-filaments",
				files.join(";"),
				"--slice",
				"0",
				"--outputdir",
				tmp,
				"--export-3mf",
				"template.3mf",
				path.join(tmp, "cube.stl"),
			],
			600_000,
		);
		const template = await readFile(path.join(tmp, "template.3mf")).catch(() => {
			throw new Fail("Bambu Studio could not prepare the H3C settings", { log: log.slice(-3000) });
		});
		const settings = JSON.parse(
			(readZip(template).get("Metadata/project_settings.config") as Buffer).toString("utf8"),
		) as Record<string, unknown>;
		settings.curr_bed_type = BED;
		const source = readZip(await readFile(project));
		const count = plateCount(source);
		for (const key of ["wipe_tower_x", "wipe_tower_y"]) {
			const value = settings[key];
			if (count > 1 && Array.isArray(value) && value.length) settings[key] = new Array(count).fill(value[0]);
		}
		const entries: [string, string | Buffer][] = [...source].filter(
			([name]) => name !== "Metadata/project_settings.config",
		);
		entries.push(["Metadata/project_settings.config", JSON.stringify(settings, null, 1)]);
		await writeAtomic(ready, writeZip(entries));
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
	return chosen;
}

/** The project with the H3C settings and filaments in it, unsliced (what Bambu Studio opens as a whole project). */
export async function settle(project: string, ready: string, trays: readonly Tray[]) {
	await mkdir(path.dirname(ready), { recursive: true });
	const prof = await mkdtemp(path.join(tmpdir(), "pi-printing-profiles-"));
	try {
		const chosen = await settleInto(project, ready, trays, prof);
		return { project: ready, filaments: chosen };
	} finally {
		await rm(prof, { recursive: true, force: true });
	}
}

/** Slices the project with the H3C profiles in `out`: time, layers, grams per filament, the sliced 3MF. */
export async function slice(project: string, out: string, trays: readonly Tray[]) {
	await rm(out, { recursive: true, force: true });
	await mkdir(out, { recursive: true });
	const ready = path.join(out, "project_h3c.3mf");
	const chosen = await settleInto(project, ready, trays, path.join(out, "profiles"));
	const sliced = path.join(out, "sliced");
	await mkdir(sliced);
	const log = await studio(
		["--allow-mix-temp", "--slice", "0", "--outputdir", sliced, "--export-3mf", "sliced.gcode.3mf", ready],
		1_800_000,
	);
	await writeFile(path.join(sliced, "log.txt"), log);
	let result: { return_code?: number; error_string?: string } = {};
	try {
		result = JSON.parse(await readFile(path.join(sliced, "result.json"), "utf8"));
	} catch {}
	const gcodes = (await readdir(sliced)).filter((n) => /^plate_.*\.gcode$/.test(n)).sort();
	if ((result.return_code ?? -1) !== 0 || !gcodes.length) {
		throw new Fail(`Slicing failed: ${result.error_string || "no G-code"}`, {
			log: log.slice(-3000),
			project: ready,
		});
	}
	const count = plateCount(readZip(await readFile(ready)));
	if (gcodes.length !== count) {
		throw new Fail(`Expected ${count} plates, but Bambu Studio sliced ${gcodes.length}`, { project: ready });
	}
	const grams: number[] = [];
	const meters: number[] = [];
	let layers = 0;
	const times: (string | null)[] = [];
	for (const gcode of gcodes) {
		const head = (await readFile(path.join(sliced, gcode))).subarray(0, 200_000).toString("utf8");
		const find = (pattern: RegExp) => pattern.exec(head)?.[1]?.trim() ?? null;
		for (const [values, unit] of [
			[grams, "weight \\[g\\]"],
			[meters, "length \\[mm\\]"],
		] as const) {
			const row = find(new RegExp(`; total filament ${unit} : (.*)`)) ?? "";
			row.split(",").forEach((value, i) => {
				if (!value.trim()) return;
				while (values.length <= i) values.push(0);
				values[i] = (values[i] as number) + Number(value);
			});
		}
		layers += Number(find(/; total layer number: (\d+)/) ?? 0);
		times.push(find(/; total estimated time: (.*)/) ?? find(/model printing time: ([^;]*)/));
	}
	let time = times[0] ?? null;
	if (times.length > 1) {
		const units: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
		let secs = 0;
		for (const t of times)
			for (const m of (t ?? "").matchAll(/(\d+)\s*([dhms])/g)) secs += Number(m[1]) * (units[m[2] as string] ?? 0);
		time =
			secs && times.every(Boolean)
				? `${Math.floor(secs / 3600)}h ${Math.floor(secs / 60) % 60}m ${secs % 60}s`
				: null;
	}
	for (const c of chosen) {
		const i = c.filament - 1;
		c.grams = i < grams.length ? Math.round((grams[i] as number) * 100) / 100 : null;
		c.meters = i < meters.length ? Math.round(((meters[i] as number) / 1000) * 100) / 100 : null;
	}
	const used = chosen.filter((c) => c.grams);
	return {
		time,
		layers: layers || null,
		grams: grams.length ? Math.round(grams.reduce((a, b) => a + b, 0) * 100) / 100 : null,
		filaments: used.length ? used : chosen,
		project: ready,
		gcode3mf: path.join(sliced, "sliced.gcode.3mf"),
		warnings: (log.match(/\[warning\][^\n]*/gi) ?? []).slice(0, 10),
	};
}
