// The 3D Printing plugin on the server: the workshop (forwarding to the one printer, `printer.ts`) and the model: its
// source (a shared text), its values, its render and slice (the toolkit, `toolkit/printing.py`, in the model's folder),
// its pins (each also sent to the session's agent) and presets.
//
// Renders of one model run one at a time; a render asked for while one runs waits for it and then runs once for every
// caller that waited, with the source and values as they are then.

import { execFile } from "node:child_process";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	arr,
	type Ctx,
	callerKeyOf,
	defineFacet,
	invalid,
	obj,
	type PiRoamPrincipal,
	type Self,
	until,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import { Gives, ServerRuntime, thingServer, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import {
	type ModelId,
	ModelInput,
	ModelKind,
	ModelSource,
	ParamDef,
	ParamValues,
	Pin,
	PREVIEW_CHUNK,
	Presets,
	PreviewAbove,
	RenderInfo,
	SliceInfo,
	STARTER_SOURCE,
	WorkshopKind,
} from "./contract.ts";
import { ensureDir, modelDir, toolkit } from "./paths.ts";
import { sendPin } from "./pin-send.ts";
import { printingPlugin } from "./plugin.ts";
import { Printer, servePrinter } from "./printer.ts";

void ModelInput;

const EMPTY_RENDER: RenderInfo = {
	revision: 0,
	status: "none",
	error: "",
	size: [],
	fits: true,
	palette: [],
	triangles: 0,
	warnings: [],
	echo: [],
	chunks: 0,
	at: 0 as RenderInfo["at"],
	took: 0,
};

const EMPTY_SLICE: SliceInfo = {
	status: "none",
	error: "",
	revision: 0,
	time: "",
	layers: 0,
	grams: 0,
	filaments: [],
	warnings: [],
	at: 0 as SliceInfo["at"],
};

/** A model's parameters, render and slice: written by the server only. */
const Made = printingPlugin.thingValue(ModelKind, "made", {
	version: 1,
	schema: obj({ params: arr(ParamDef), render: RenderInfo, slice: SliceInfo }),
	empty: { params: [], render: EMPTY_RENDER, slice: EMPTY_SLICE },
});

/** A model's parameter values. */
const Values = printingPlugin.thingValue(ModelKind, "values", { version: 1, schema: ParamValues, empty: {} });

/** A model's pins. */
const Pins = printingPlugin.thingValue(ModelKind, "pins", { version: 1, schema: arr(Pin), empty: [] });

/** A model's presets. */
const PresetsValue = printingPlugin.thingValue(ModelKind, "presets", { version: 1, schema: Presets, empty: {} });

/** Every model's source. */
const Source = printingPlugin.textServer(ModelKind, ModelSource, { maxLength: 1_000_000 });

/** Renders running or waiting, by model. */
const queues = new Map<string, { running: Promise<RenderInfo>; next: Promise<RenderInfo> | undefined }>();

/** Runs `job` for `thing` after the render running now, once for every caller waiting meanwhile. */
function queued(thing: string, job: () => Promise<RenderInfo>): Promise<RenderInfo> {
	const queue = queues.get(thing);
	if (queue === undefined) {
		const running = job().finally(() => {
			const now = queues.get(thing);
			if (now?.running === running) {
				if (now.next === undefined) queues.delete(thing);
			}
		});
		queues.set(thing, { running, next: undefined });
		return running;
	}
	if (queue.next !== undefined) return queue.next;
	const next = queue.running
		.catch(() => undefined)
		.then(() => {
			const now = queues.get(thing);
			if (now !== undefined) {
				now.running = next;
				now.next = undefined;
			}
			return job();
		})
		.finally(() => {
			const now = queues.get(thing);
			if (now?.running === next && now.next === undefined) queues.delete(thing);
		});
	queue.next = next;
	return next;
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [PreviewAbove]);
	servePrinter(host);

	thingServer(host, WorkshopKind, {
		implement: ({ self }) => {
			const printer = self.get(Printer, {});
			return {
				printer: () => printer.config,
				status: () => printer.status,
				discover: (args, ctx) => printer.discover(args, ctx),
				configure: (args, ctx) => printer.configure(args, ctx),
				refresh: (ctx) => printer.refresh(ctx),
				snapshot: (args, ctx) => printer.snapshot(args, ctx),
				setLight: (args, ctx) => printer.setLight(args, ctx),
			};
		},
	});

	thingServer(host, ModelKind, {
		values: [Made, Values, Pins, PresetsValue],
		texts: [Source],
		implement: ({ thing, workspace, caller, self }) => {
			const made = Made.at(self, thing);
			const values = Values.at(self, thing);
			const pins = Pins.at(self, thing);
			const presets = PresetsValue.at(self, thing);
			const text = Source.at(self, thing, caller);
			const dir = modelDir(thing);
			const given = self.get(Gives, { workspace, callerKey: callerKeyOf(caller) }).answers;
			const place = self.get(WorkspaceKindOf, { workspace }).kind;
			const runtime = self.registry(ServerRuntime);

			const render = (ctx: Ctx<PiRoamPrincipal>) =>
				queued(thing, async () => {
					const started = Date.now();
					const source = (await text.read(ctx)).text;
					const shown = await until(values.value, () => true, ctx);
					await ensureDir(dir);
					await writeFile(path.join(dir, "model.scad"), source);
					await made.update((m) => ({ ...m, render: { ...m.render, status: "rendering" } }), ctx);
					const answer = await toolkit("render", [
						"--scad",
						path.join(dir, "model.scad"),
						"--values",
						JSON.stringify(shown),
						"--out",
						path.join(dir, "render"),
						"--name",
						"model",
					]);
					let chunks = 0;
					if (answer.ok) {
						const preview = await readFile(path.join(dir, "render", "preview.json"), "utf8");
						chunks = Math.ceil(preview.length / PREVIEW_CHUNK);
						previews.set(thing, preview);
					}
					const params = (answer.params as { parameters?: ParamDef[] } | undefined)?.parameters;
					let info: RenderInfo = EMPTY_RENDER;
					await made.update((m) => {
						info = {
							revision: m.render.revision + 1,
							status: answer.ok ? "ok" : "failed",
							error: answer.ok ? "" : String(answer.error ?? "failed"),
							size: answer.ok ? (answer.size as number[]) : m.render.size,
							fits: answer.ok ? Boolean(answer.fits) : m.render.fits,
							palette: answer.ok ? (answer.palette as RenderInfo["palette"]) : m.render.palette,
							triangles: answer.ok ? Number(answer.triangles) : m.render.triangles,
							warnings: strings(answer.warnings),
							echo: strings(answer.echo),
							chunks: answer.ok ? chunks : m.render.chunks,
							at: Date.now() as RenderInfo["at"],
							took: Date.now() - started,
						};
						return {
							params: params !== undefined ? params.map(cleanDef) : m.params,
							render: info,
							slice: m.slice.status === "ok" ? { ...m.slice, status: "stale" } : m.slice,
						};
					}, ctx);
					return info;
				});

			const loadedTrays = async (ctx: Ctx<PiRoamPrincipal>): Promise<unknown[]> => {
				try {
					const printer = await ctx.get(Printer, {});
					const trays = (await until(printer.status, () => true, ctx)).trays;
					printer.release();
					return trays;
				} catch {
					return [];
				}
			};

			// The project Bambu Studio should open: the sliced one when the slice is current, otherwise the render with
			// the H3C settings and the loaded filaments put in (a bare render loads as "geometry data only").
			const studioProject = async (ctx: Ctx<PiRoamPrincipal>): Promise<string> => {
				const m = await until(made.value, () => true, ctx);
				if (m.slice.status === "ok" && m.slice.revision === m.render.revision) {
					return path.join(dir, "slice", "project_h3c.3mf");
				}
				const plain = path.join(dir, "render", "project.3mf");
				await stat(plain).catch(() => {
					throw invalid("args", "printing: render the model first");
				});
				const settled = path.join(dir, "open", "project_h3c.3mf");
				const answer = await toolkit("settle", [
					"--project",
					plain,
					"--out",
					settled,
					"--trays",
					JSON.stringify(await loadedTrays(ctx)),
				]);
				if (!answer.ok) {
					await ensureDir(path.dirname(settled));
					await copyFile(plain, settled);
				}
				return settled;
			};

			const slice = async (ctx: Ctx<PiRoamPrincipal>): Promise<SliceInfo> => {
				const now = await until(made.value, () => true, ctx);
				if (now.render.status !== "ok") throw invalid("args", "printing: render the model first");
				const revision = now.render.revision;
				await made.update((m) => ({ ...m, slice: { ...m.slice, status: "slicing", error: "" } }), ctx);
				const trays = await loadedTrays(ctx);
				const answer = await toolkit("slice", [
					"--project",
					path.join(dir, "render", "project.3mf"),
					"--out",
					path.join(dir, "slice"),
					"--trays",
					JSON.stringify(trays),
				]);
				const info: SliceInfo = answer.ok
					? {
							status: "ok",
							error: "",
							revision,
							time: String(answer.time ?? ""),
							layers: Number(answer.layers ?? 0),
							grams: Number(answer.grams ?? 0),
							filaments: ((answer.filaments as Record<string, unknown>[]) ?? []).map((f) => ({
								filament: Number(f.filament ?? 0),
								color: String(f.color ?? ""),
								profile: String(f.profile ?? ""),
								slot: String(f.slot ?? ""),
								material: String(f.material ?? ""),
								grams: Number(f.grams ?? 0),
								meters: Number(f.meters ?? 0),
							})),
							warnings: strings(answer.warnings),
							at: Date.now() as SliceInfo["at"],
						}
					: {
							...EMPTY_SLICE,
							status: "failed",
							error: String(answer.error ?? "failed"),
							revision,
							at: Date.now() as SliceInfo["at"],
						};
				await made.update((m) => ({ ...m, slice: info }), ctx);
				return info;
			};

			return {
				...text.members,
				params: () => self.derive([made.value], ([m]) => m.params),
				render: () => self.derive([made.value], ([m]) => m.render),
				slice: () => self.derive([made.value], ([m]) => m.slice),
				values: () => values.value,
				pins: () => pins.value,
				presets: () => presets.value,
				preview: async ({ index }, ctx) => {
					const m = await until(made.value, () => true, ctx);
					let preview = previews.get(thing);
					if (preview === undefined) {
						try {
							preview = await readFile(path.join(dir, "render", "preview.json"), "utf8");
							previews.set(thing, preview);
						} catch {
							throw invalid("args", "printing: no preview yet");
						}
					}
					return {
						revision: m.render.revision,
						data: preview.slice(index * PREVIEW_CHUNK, (index + 1) * PREVIEW_CHUNK),
					};
				},
				setValues: async ({ values: changes, reset }, ctx) => {
					await values.update((current) => {
						const next: Record<string, unknown> = reset === true ? {} : { ...current };
						for (const [key, value] of Object.entries(changes)) {
							if (value === null) delete next[key];
							else next[key] = value;
						}
						return next as typeof current;
					}, ctx);
					await render(ctx);
					return null;
				},
				preset: async ({ name, load, remove }, ctx) => {
					if (remove === true) {
						await presets.update((all) => {
							const next = { ...all };
							delete next[name];
							return next;
						}, ctx);
						return null;
					}
					if (load === true) {
						const all = await until(presets.value, () => true, ctx);
						const saved = all[name];
						if (saved === undefined) throw invalid("args", `printing: no preset ${name}`);
						await values.update(() => ({ ...saved }), ctx);
						await render(ctx);
						return null;
					}
					const current = await until(values.value, () => true, ctx);
					await presets.update((all) => ({ ...all, [name]: { ...current } }), ctx);
					return null;
				},
				pin: async ({ at, color, text: said }, ctx) => {
					const principal = ctx.principal;
					const pin: Pin = {
						id: uuidv7(),
						at,
						color,
						text: said,
						by: caller,
						name: principal?.kind === "person" ? principal.name : "Pi",
						when: Date.now() as Pin["when"],
						done: false,
					};
					await pins.update((all) => [...all, pin], ctx);
					if (principal?.kind === "person") {
						try {
							await sendPin(
								{ host: runtime.value.host, workspace, model: thing as ModelId, given, place },
								pin,
								ctx,
							);
						} catch {
							// Not in a session, or no Send there: the pin stays on the model.
						}
					}
					return pin.id;
				},
				pinDone: async ({ id, done, remove }, ctx) => {
					await pins.update(
						(all) =>
							remove === true
								? all.filter((p) => p.id !== id)
								: all.map((p) => (p.id === id ? { ...p, done } : p)),
						ctx,
					);
					return null;
				},
				sliceNow: (_args, ctx) => slice(ctx),
				renderNow: (_args, ctx) => render(ctx),
				replace: async ({ edits }, ctx) => {
					await text.replace(edits, ctx);
					return render(ctx);
				},
				writeSource: async ({ source }, ctx) => {
					await text.setText(source, ctx);
					return render(ctx);
				},
				readSource: async (_args, ctx) => (await text.read(ctx)).text,
				importFile: async ({ path: file }, ctx) => {
					const ext = path.extname(file).toLowerCase();
					if (ext !== ".stl" && ext !== ".3mf") throw invalid("args", "printing: import an .stl or .3mf file");
					await stat(file);
					await ensureDir(dir);
					const name = `imported${ext}`;
					await copyFile(file, path.join(dir, name));
					await text.setText(importSource(name, ext), ctx);
					return render(ctx);
				},
				picture: async ({ view }, ctx) => {
					const shown = await until(values.value, () => true, ctx);
					const source = (await text.read(ctx)).text;
					await ensureDir(dir);
					await writeFile(path.join(dir, "model.scad"), source);
					const png = path.join(dir, `view-${view ?? "iso"}.png`);
					const answer = await toolkit("picture", [
						"--scad",
						path.join(dir, "model.scad"),
						"--values",
						JSON.stringify(shown),
						"--out",
						png,
						"--view",
						view ?? "iso",
					]);
					if (!answer.ok) throw invalid("args", `printing: ${String(answer.error ?? "no picture")}`);
					return { data: (await readFile(png)).toString("base64"), mimeType: "image/png" };
				},
				download: async ({ file, index }, ctx) => {
					const m = await until(made.value, () => true, ctx);
					const current = m.slice.status === "ok" && m.slice.revision === m.render.revision;
					if (file === "sliced" && !current) throw invalid("args", "printing: slice the model first");
					// The unsliced project is settled once, on the first chunk; the later chunks read the same file.
					const source =
						file === "sliced"
							? path.join(dir, "slice", "sliced", "sliced.gcode.3mf")
							: current
								? path.join(dir, "slice", "project_h3c.3mf")
								: index === 0
									? await studioProject(ctx)
									: path.join(dir, "open", "project_h3c.3mf");
					const bytes = await readFile(source).catch(() => {
						throw invalid("args", "printing: render the model first");
					});
					const data = bytes.toString("base64");
					const answers = await until(given, () => true, ctx);
					const named = Object.hasOwn(answers, thing) ? answers[thing]?.name : undefined;
					const base = (named || "model").replace(/[\\/:*?"<>|]+/g, "-").trim() || "model";
					return {
						name: file === "sliced" ? `${base}.gcode.3mf` : `${base}.3mf`,
						chunks: Math.max(1, Math.ceil(data.length / PREVIEW_CHUNK)),
						data: data.slice(index * PREVIEW_CHUNK, (index + 1) * PREVIEW_CHUNK),
					};
				},
				files: async () => ({
					folder: dir,
					scad: path.join(dir, "model.scad"),
					project: path.join(dir, "render", "project.3mf"),
					sliced: path.join(dir, "slice", "project_h3c.3mf"),
				}),
				openInStudio: async (_args, ctx) => {
					const project = await studioProject(ctx);
					await new Promise<void>((resolve, reject) =>
						execFile("open", ["-a", "BambuStudio", project], (error) => (error ? reject(error) : resolve())),
					);
					return null;
				},
			};
		},
		making: async ({ thing, input }, ctx) => {
			await Source.start(thing, input.source ?? STARTER_SOURCE, ctx);
		},
	});
});

/** The newest preview of each model, as its JSON text (read again from its file after a restart). */
const previews = new Map<string, string>();

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.map((one) => String(one)).slice(0, 50) : [];
}

/** A parameter as the contract keeps it: only the fields it knows. */
function cleanDef(def: ParamDef): ParamDef {
	const out: ParamDef = { name: def.name, type: def.type, initial: def.initial };
	if (def.caption !== undefined) out.caption = def.caption;
	if (def.group !== undefined) out.group = def.group;
	if (def.min !== undefined) out.min = def.min;
	if (def.max !== undefined) out.max = def.max;
	if (def.step !== undefined) out.step = def.step;
	if (def.options !== undefined) out.options = def.options;
	return out;
}

/** The source of an imported mesh: shown as it is, scaled and turned by parameters. */
function importSource(name: string, _ext: string): string {
	return `// Imported from ${name}. Scale and turn it here; ask Pi to change it.
/* [Size] */
// Scale in percent
scale_percent = 100; // [10:1:400]
/* [Turn] */
// Turn around Z in degrees
turn = 0; // [0:15:345]
// Lay it on its side
on_side = false;

/* [Colors] */
model_color = "#C0C0C0"; // color

color(model_color)
  rotate([on_side ? 90 : 0, 0, turn])
    scale(scale_percent / 100)
      import("${name}");
`;
}

export type { Self };
