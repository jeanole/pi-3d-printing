// The 3D Printing plugin on a session's worker: the agents' tools for models and the workshop. Each tool opens the
// thing it acts on for its call, as the agents, with the tick it needs (`getThingWith`).

import {
	agentKind,
	agentTool,
	arr,
	bool,
	defineFacet,
	type JsonObject,
	lit,
	num,
	obj,
	oneOf,
	opt,
	str,
	TextReplacement,
	Workspace,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { chord, type PromptSection, type ToolOutcome } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	type HeldThing,
	MAKER_NOTE,
	makeAsAgents,
	type SessionObjects,
	thingHarness,
	thingTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	ModelFiles,
	ModelId,
	ModelKind,
	ParamDef,
	ParamValues,
	Pin,
	PrinterProfile,
	ProjectPrinter,
	type RenderInfo,
	SliceInfo,
	WorkshopId,
	WorkshopKind,
} from "./contract.ts";

/** The 3D Printers thing nearest this session (its project's), as the harness last saw it: what models slice for. */
let nearest: string | undefined;

export default defineFacet((_host, self) => {
	thingTools(self, ModelKind, {
		description:
			"3D models for Bambu Lab printers: OpenSCAD source with parameters people tune with sliders, a live 3D view " +
			"everyone shares, pins people put on the model for you, slicing for one of the project's printers.",
		instructions: MODEL_INSTRUCTIONS,
		tools: ({ here }) => [
			make(here),
			read(),
			edit(),
			write(),
			set(),
			look(),
			slice(),
			pins(),
			pinDone(),
			importFile(),
			studio(),
		],
	});
	thingTools(self, WorkshopKind, {
		description:
			"A project's 3D printers: each a Bambu Studio printer profile, the printers this Pi owns with their live " +
			"status (job, progress, temperatures, the filaments loaded), others as profiles alone.",
		tools: ({ here }) => [makeWorkshop(here), status(), camera(), light(), profiles(), addPrinter(), removePrinter()],
	});
	thingHarness(self, WorkshopKind, (things) => {
		nearest = nearestOf(things)?.thing;
		return { prompt: [printerSection(things)] };
	});
	thingHarness(self, ModelKind, (things) => ({ prompt: [modelsSection(things)] }));
});

const OPEN = agentTool(Workspace.name, "open");
const MODEL_FROM = `\`model\` from ${agentTool(Workspace.name, "things")}({ kind: "${agentKind(ModelKind.name)}" }) or a make's answer`;

const MODEL_INSTRUCTIONS = [
	"A model is OpenSCAD source (mm, Z up). It is printed on one of the project's Bambu Lab printers (its 3D Printers " +
		"thing; the prompt lists them with their build volumes and loaded filaments), picked when slicing: keep it " +
		"within that printer's build volume. The server renders it with OpenSCAD's Manifold backend on every change and " +
		"shows it to everyone who has the model open in a live 3D view on that printer's build plate.",
	"Parameters are OpenSCAD's customizer variables: top-level assignments before the first module or geometry, with " +
		"`/* [Group] */` headings, a comment line above as the caption, and a range or choices after the value: " +
		'`width = 40; // [10:1:150]`, `style = "round"; // [round, square]`, `lid = true;`, `label = "Leo";`. ' +
		'A string whose value is a color, written `body_color = "#3A86FF"; // color`, shows a color picker. ' +
		"`/* [Hidden] */` hides what follows. People move these with sliders; give every model the parameters a person " +
		"would want to tune (sizes, counts, text, colors, on/off features), with sensible ranges, and keep geometry " +
		"derived from them.",
	'Colors: `color("#RRGGBB")` (or a color parameter) picks the filament: each distinct color becomes one of the ' +
		"printer's filaments (at most 9, and no more than its loaded filaments to print without changes; the slicer " +
		"matches each to the loaded filament nearest in color). The model is " +
		"printed as one solid with the other colors painted on its surface, so color the outside; inner geometry " +
		"prints in the largest color.",
	"Printability: lay flat faces on z = 0, avoid overhangs steeper than 45 degrees or add chamfers, walls at least " +
		"1.2 mm, text at least 1 mm deep and 6 mm tall, clearances of 0.3 mm for parts that move or fit together. " +
		"Several separate parts on one plate are fine: translate them apart.",
	"Text: `text()` uses Liberation Sans unless `font` names another (Liberation Serif and Mono, or a font installed " +
		'on the Pi\'s computer: `font = "Helvetica:style=Bold"`). Libraries in ~/Documents/OpenSCAD/libraries (BOSL2, ' +
		"say) can be included.",
	"Look at what you made with look (pictures from the sides you ask), and read it for the render's size, colors, " +
		"warnings and `echo()` output. A failed render says OpenSCAD's error.",
	"Pins: people click a point of the model and write a note; it comes to you as their message with a " +
		"`<model-pin>` block (its point in the preview's frame: mm, the model centered in x and y and standing on z = 0). " +
		"Change the model, then mark the pin done with pin_done.",
	"Meshes made elsewhere (a Python script, a downloaded STL or 3MF, a file a person uploaded): import puts the file " +
		"into the model's folder and makes the source show it, with scale and turn parameters. The model's folder " +
		'(read\'s `files.folder`) is yours too: put meshes there and `import("name.stl")` them from the source.',
	`Show a model to the people in the session with ${OPEN}({ thing: model }). Slice it with slice when people want to ` +
		"print, for the printer they print on (`printer`: its name or id; left out, the one the model was last sliced " +
		"for): it answers time and grams per filament; studio opens it in Bambu Studio on the Pi's computer, where a " +
		"person prints it.",
].join("\n\n");

/** A render as the tools answer it. */
const RenderSummary = obj({
	status: str(),
	error: opt(str()),
	size: opt(str()),
	fits: opt(bool()),
	colors: opt(arr(str())),
	warnings: opt(arr(str())),
	echo: opt(arr(str())),
});

type Summary = {
	status: string;
	error?: string;
	size?: string;
	fits?: boolean;
	colors?: string[];
	warnings?: string[];
	echo?: string[];
};

function summary(render: RenderInfo): Summary {
	const out: Summary = { status: render.status };
	if (render.status === "failed") out.error = render.error;
	if (render.size.length === 3) out.size = `${render.size.map((n) => Math.round(n * 10) / 10).join(" x ")} mm`;
	if (render.status === "ok") {
		out.fits = render.fits;
		out.colors = render.palette.map((p) => p.color);
	}
	if (render.warnings.length > 0) out.warnings = render.warnings.slice(0, 20);
	if (render.echo.length > 0) out.echo = render.echo.slice(0, 20);
	return out;
}

function onModel({ model }: { readonly model: string }): JsonObject {
	return { model };
}

function madeModel(_args: object, outcome: ToolOutcome | undefined): JsonObject {
	const answer = outcome?.structuredOutput;
	const model = answer !== null && typeof answer === "object" && !Array.isArray(answer) ? answer.model : undefined;
	return typeof model === "string" ? { model } : {};
}

function make(here: SessionObjects["here"]) {
	return defineTool({
		name: "make",
		description:
			`Makes a model in your session, or in a place (${WORKSPACE_FROM}), from OpenSCAD \`source\` (a starter box ` +
			`with parameters when left out), and renders it. Read this namespace's instructions first ` +
			`(\`api("${agentKind(ModelKind.name)}")\`). Answers \`{ model, render }\`; show it with ${OPEN}. ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(WorkspaceId),
			name: str({ min: 1, max: 200 }),
			source: opt(str({ max: 1_000_000 })),
		}),
		structuredOutputSchema: obj({ model: ModelId, render: RenderSummary }),
		subject: madeModel,
		execute: async ({ workspace, name, source }, _api, context) => {
			const input = {
				...(source === undefined ? {} : { source }),
				...(nearest === undefined ? {} : { workshop: nearest }),
			};
			const model = await chord((ctx) => makeAsAgents(here, workspace, ModelKind, { name, input }, ctx), context);
			const render = await chord(
				async (ctx) => (await getThingWith(ModelKind, model, "code", ctx)).renderNow({}, ctx),
				context,
			);
			return answered({ model, render: summary(render) });
		},
	});
}

function read() {
	return defineTool({
		name: "read",
		subject: onModel,
		description:
			`Reads a model (${MODEL_FROM}): its OpenSCAD \`source\`, its parameters and their current \`values\` (only ` +
			"those set away from the source's initial values), the newest render, the newest slice, its open pins, its " +
			"preset names, and its files on This device.",
		parameters: obj({ model: ModelId }),
		structuredOutputSchema: obj({
			source: str(),
			params: arr(ParamDef),
			values: ParamValues,
			render: RenderSummary,
			slice: SliceInfo,
			pins: arr(Pin),
			presets: arr(str()),
			files: ModelFiles,
		}),
		replay: "safe",
		execute: async ({ model }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const ref = await getThingWith(ModelKind, model, "agent", ctx);
					const source = await ref.readSource({}, ctx);
					const files = await ref.files({}, ctx);
					return {
						source,
						params: ref.params.value,
						values: ref.values.value,
						render: summary(ref.render.value),
						slice: ref.slice.value,
						pins: ref.pins.value.filter((pin) => !pin.done),
						presets: Object.keys(ref.presets.value),
						files,
					};
				}, context),
			),
	});
}

function edit() {
	return defineTool({
		name: "edit",
		subject: onModel,
		description:
			`Edits the OpenSCAD source of a model (${MODEL_FROM}) with exact replacements \`{ old, new }\`, each \`old\` ` +
			"occurring exactly once, merged with whatever people type meanwhile; then renders. Answers the render.",
		parameters: obj({ model: ModelId, edits: arr(TextReplacement, { min: 1, max: 100 }) }),
		structuredOutputSchema: RenderSummary,
		execute: async ({ model, edits }, _api, context) =>
			answered(
				summary(
					await chord(
						async (ctx) => (await getThingWith(ModelKind, model, "code", ctx)).replace({ edits }, ctx),
						context,
					),
				),
			),
	});
}

function write() {
	return defineTool({
		name: "write",
		subject: onModel,
		description: `Writes the OpenSCAD source of a model (${MODEL_FROM}) whole, then renders. Answers the render.`,
		parameters: obj({ model: ModelId, source: str({ min: 1, max: 1_000_000 }) }),
		structuredOutputSchema: RenderSummary,
		execute: async ({ model, source }, _api, context) =>
			answered(
				summary(
					await chord(
						async (ctx) => (await getThingWith(ModelKind, model, "code", ctx)).writeSource({ source }, ctx),
						context,
					),
				),
			),
	});
}

function set() {
	return defineTool({
		name: "set",
		subject: onModel,
		description:
			`Sets parameter values of a model (${MODEL_FROM}) as people's sliders do (everyone sees them move): ` +
			"`values` by parameter name, `null` resets one; `reset: true` resets all others first. Renders; answers the render.",
		parameters: obj({ model: ModelId, values: ParamValues, reset: opt(bool()) }),
		structuredOutputSchema: RenderSummary,
		execute: async ({ model, values, reset }, _api, context) =>
			answered(
				summary(
					await chord(async (ctx) => {
						const ref = await getThingWith(ModelKind, model, "tune", ctx);
						await ref.setValues(reset === undefined ? { values } : { values, reset }, ctx);
						return ref.render.value;
					}, context),
				),
			),
	});
}

const ImagePart = obj({ type: lit("image"), data: str(), mimeType: str() });
const View = oneOf("iso", "front", "back", "left", "right", "top", "bottom");

function look() {
	return defineTool({
		name: "look",
		subject: onModel,
		description:
			`Pictures of a model (${MODEL_FROM}) with its current values (its render, shaded in its colors with outlines ` +
			"at edges): `views` among iso, " +
			"front, back, left, right, top, bottom (default iso; at most 4). Answers the pictures and the render's summary.",
		parameters: obj({ model: ModelId, views: opt(arr(View, { min: 1, max: 4 })) }),
		structuredOutputSchema: obj({ images: arr(ImagePart), render: RenderSummary }),
		replay: "safe",
		execute: async ({ model, views }, _api, context) => {
			const { images, render } = await chord(async (ctx) => {
				const ref = await getThingWith(ModelKind, model, "agent", ctx);
				const images = [];
				for (const view of views ?? ["iso" as const]) {
					const picture = await ref.picture({ view }, ctx);
					images.push({ type: "image" as const, data: picture.data, mimeType: picture.mimeType });
				}
				return { images, render: summary(ref.render.value) };
			}, context);
			return {
				output: [...images, { type: "text" as const, text: JSON.stringify(render) }],
				structuredOutput: { images, render },
			};
		},
	});
}

function slice() {
	return defineTool({
		name: "slice",
		subject: onModel,
		description:
			`Slices the newest render of a model (${MODEL_FROM}) in Bambu Studio for a printer of the project's 3D ` +
			"Printers (`printer`: its name or id; left out, the one the model was last sliced for, else the first owned " +
			"one) with its profiles, each color matched to its loaded filament nearest in color. Answers time, layers and " +
			"grams per filament; everyone sees it, and the model's view shows that printer's plate.",
		parameters: obj({ model: ModelId, printer: opt(str({ max: 200 })) }),
		structuredOutputSchema: SliceInfo,
		execute: async ({ model, printer }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const ref = await getThingWith(ModelKind, model, "tune", ctx);
					const known = ref.target.value.workshop;
					const workshop = known === "" ? nearest : undefined;
					return ref.sliceNow(
						{
							...(workshop === undefined ? {} : { workshop }),
							...(printer === undefined ? {} : { printer }),
						},
						ctx,
					);
				}, context),
			),
	});
}

function pins() {
	return defineTool({
		name: "pins",
		subject: onModel,
		description: `Lists the pins of a model (${MODEL_FROM}), done ones too: who put each, where, and what it says.`,
		parameters: obj({ model: ModelId }),
		structuredOutputSchema: obj({ pins: arr(Pin) }),
		replay: "safe",
		execute: async ({ model }, _api, context) =>
			answered({
				pins: await chord(async (ctx) => (await getThingWith(ModelKind, model, "read", ctx)).pins.value, context),
			}),
	});
}

function pinDone() {
	return defineTool({
		name: "pin-done",
		subject: onModel,
		description: `Marks a pin of a model (${MODEL_FROM}) done (or not: \`done: false\`), or removes it (\`remove: true\`).`,
		parameters: obj({ model: ModelId, id: str(), done: opt(bool()), remove: opt(bool()) }),
		structuredOutputSchema: obj({ ok: bool() }),
		execute: async ({ model, id, done, remove }, _api, context) => {
			await chord(
				async (ctx) =>
					(await getThingWith(ModelKind, model, "tune", ctx)).pinDone(
						remove === undefined ? { id, done: done ?? true } : { id, done: done ?? true, remove },
						ctx,
					),
				context,
			);
			return answered({ ok: true });
		},
	});
}

function importFile() {
	return defineTool({
		name: "import",
		subject: onModel,
		description:
			`Imports a mesh file on This device (\`path\`: an .stl or .3mf, such as a file a person uploaded) into a ` +
			`model (${MODEL_FROM}): copied into its folder, the source replaced by one that shows it with scale and turn ` +
			"parameters. Renders; answers the render.",
		parameters: obj({ model: ModelId, path: str({ min: 1, max: 4096 }) }),
		structuredOutputSchema: RenderSummary,
		execute: async ({ model, path }, _api, context) =>
			answered(
				summary(
					await chord(
						async (ctx) => (await getThingWith(ModelKind, model, "agent", ctx)).importFile({ path }, ctx),
						context,
					),
				),
			),
	});
}

function studio() {
	return defineTool({
		name: "studio",
		subject: onModel,
		description:
			`Opens a model (${MODEL_FROM}) in Bambu Studio on the Pi's computer: its sliced project when the slice is ` +
			"current, else the render's. A person prints it from there.",
		parameters: obj({ model: ModelId }),
		structuredOutputSchema: obj({ ok: bool() }),
		execute: async ({ model }, _api, context) => {
			await chord(async (ctx) => (await getThingWith(ModelKind, model, "code", ctx)).openInStudio({}, ctx), context);
			return answered({ ok: true });
		},
	});
}

const WORKSHOP_FROM = `\`workshop\` from ${agentTool(Workspace.name, "things")}({ kind: "${agentKind(WorkshopKind.name)}" }) or a make's answer`;

function makeWorkshop(here: SessionObjects["here"]) {
	return defineTool({
		name: "make",
		description:
			`Makes a 3D Printers thing (a project's printers) in your session, or in a place (${WORKSPACE_FROM}): one per ` +
			`project is enough. It starts with the printers this Pi owns. Answers \`{ workshop }\`; show it with ${OPEN}. ` +
			MAKER_NOTE,
		parameters: obj({ workspace: opt(WorkspaceId), name: str({ min: 1, max: 200 }) }),
		structuredOutputSchema: obj({ workshop: WorkshopId }),
		execute: async ({ workspace, name }, _api, context) =>
			answered({
				workshop: await chord(
					(ctx) => makeAsAgents(here, workspace, WorkshopKind, { name, input: {} }, ctx),
					context,
				),
			}),
	});
}

function status() {
	return defineTool({
		name: "status",
		description:
			`The printers of a 3D Printers thing (${WORKSHOP_FROM}): each one's profile and build volume, and for one this ` +
			"Pi owns its live status: state, job, progress, temperatures, the filaments loaded in its slots (color, " +
			"material, percent left), alerts.",
		parameters: obj({ workshop: WorkshopId }),
		structuredOutputSchema: obj({ printers: arr(ProjectPrinter) }),
		replay: "safe",
		execute: async ({ workshop }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const ref = await getThingWith(WorkshopKind, workshop, "read", ctx);
					return { printers: ref.printers.value };
				}, context),
			),
	});
}

/** An owned printer of a project, by its name or id (left out: the first owned one). */
const WhichPrinter = opt(str({ max: 200 }));

function camera() {
	return defineTool({
		name: "camera",
		description:
			`A picture from the camera of a printer this Pi owns (\`printer\`: its name or id, left out the first owned ` +
			`one) of a 3D Printers thing (${WORKSHOP_FROM}), taken now: look at a print (its first layer, spaghetti, ` +
			"whether the plate is empty). Needs LAN Only Liveview on the printer.",
		parameters: obj({ workshop: WorkshopId, printer: WhichPrinter }),
		structuredOutputSchema: obj({ image: opt(ImagePart), at: num(), problem: str() }),
		replay: "safe",
		execute: async ({ workshop, printer }, _api, context) => {
			const frame = await chord(
				async (ctx) =>
					(await getThingWith(WorkshopKind, workshop, "read", ctx)).snapshot(
						printer === undefined ? {} : { printer },
						ctx,
					),
				context,
			);
			if (frame.data === "") return answered({ at: 0, problem: frame.problem });
			const image = { type: "image" as const, data: frame.data, mimeType: frame.mimeType };
			const json = { at: frame.at, problem: "" };
			return {
				output: [image, { type: "text" as const, text: JSON.stringify(json) }],
				structuredOutput: { image, ...json },
			};
		},
	});
}

function light() {
	return defineTool({
		name: "light",
		description:
			`Turns the chamber light of a printer this Pi owns (\`printer\`: its name or id, left out the first owned one) ` +
			`of a 3D Printers thing (${WORKSHOP_FROM}) on or off.`,
		parameters: obj({ workshop: WorkshopId, printer: WhichPrinter, on: bool() }),
		structuredOutputSchema: obj({ on: bool() }),
		execute: async ({ workshop, printer, on }, _api, context) => {
			await chord(
				async (ctx) =>
					(await getThingWith(WorkshopKind, workshop, "light", ctx)).setLight(
						printer === undefined ? { on } : { printer, on },
						ctx,
					),
				context,
			);
			return answered({ on });
		},
	});
}

function profiles() {
	return defineTool({
		name: "profiles",
		description:
			`The printer profiles Bambu Studio offers, for add_printer (\`workshop\`: a 3D Printers thing, ${WORKSHOP_FROM}): ` +
			"each a model with a nozzle (`Bambu Lab A1 0.4 nozzle`), its build volume and its print profiles. `model` " +
			"narrows them to the models containing it (`A1`).",
		parameters: obj({ workshop: WorkshopId, model: opt(str({ max: 100 })) }),
		structuredOutputSchema: obj({ profiles: arr(PrinterProfile) }),
		replay: "safe",
		execute: async ({ workshop, model }, _api, context) => {
			const all = await chord(
				async (ctx) => (await getThingWith(WorkshopKind, workshop, "read", ctx)).profiles({}, ctx),
				context,
			);
			const wanted = model?.toLowerCase();
			return answered({
				profiles: wanted === undefined ? all : all.filter((p) => p.model.toLowerCase().includes(wanted)),
			});
		},
	});
}

function addPrinter() {
	return defineTool({
		name: "add-printer",
		description:
			`Adds a printer to a 3D Printers thing (${WORKSHOP_FROM}): one this Pi owns by its \`serial\` (from status of ` +
			"another project, or found on the network: a new one needs its `host` and, unless Bambu Studio knows it, its " +
			"`accessCode`), or a printer elsewhere as a profile alone (`machine`, from profiles). `name` is what people " +
			"call it. Answers its id.",
		parameters: obj({
			workshop: WorkshopId,
			name: opt(str({ max: 200 })),
			machine: opt(str({ max: 200 })),
			serial: opt(str({ max: 64 })),
			host: opt(str({ max: 200 })),
			accessCode: opt(str({ max: 64 })),
		}),
		structuredOutputSchema: obj({ printer: str() }),
		execute: async ({ workshop, ...args }, _api, context) =>
			answered({
				printer: await chord(
					async (ctx) => (await getThingWith(WorkshopKind, workshop, "edit", ctx)).addPrinter(args, ctx),
					context,
				),
			}),
	});
}

function removePrinter() {
	return defineTool({
		name: "remove-printer",
		description: `Removes a printer (\`printer\`: its id) from a 3D Printers thing (${WORKSHOP_FROM}).`,
		parameters: obj({ workshop: WorkshopId, printer: str() }),
		structuredOutputSchema: obj({ ok: bool() }),
		execute: async ({ workshop, printer }, _api, context) => {
			await chord(
				async (ctx) =>
					(await getThingWith(WorkshopKind, workshop, "edit", ctx)).removePrinter({ id: printer }, ctx),
				context,
			);
			return answered({ ok: true });
		},
	});
}

/** The nearest of `things` (its project's, before those of places farther up). */
function nearestOf<T extends { readonly depth: number }>(things: readonly T[]): T | undefined {
	return [...things].sort((a, b) => a.depth - b.depth)[0];
}

/** A printer as the prompt says it. */
function printerLine(p: ProjectPrinter): string {
	const volume = p.volume.length === 3 ? ` ${p.volume.join(" x ")} mm` : "";
	const head = `- ${p.id} "${p.name}" (${p.machine || "no profile"}${volume})`;
	if (!p.owned) return `${head}: a profile alone (printed elsewhere: no status or filaments).`;
	const s = p.status;
	const state =
		s.link !== "online"
			? `offline${s.problem ? ` (${s.problem})` : ""}`
			: `${s.state || "unknown"}${s.job ? `: ${s.job}` : ""}${s.state === "RUNNING" ? ` ${s.percent}%, ${s.remaining} min left` : ""}`;
	const loaded = s.trays.filter((t) => t.material !== "");
	const filaments =
		loaded.length > 0
			? ` Loaded filaments (prefer these colors): ${loaded
					.map((t) => `${t.slot} ${t.color} ${t.name || t.material}${t.remain >= 0 ? ` ${t.remain}%` : ""}`)
					.join("; ")}.`
			: "";
	return `${head}: owned, ${state}; light ${s.light ? "on" : "off"}; camera ${s.camera ? "on" : "off"}.${filaments}`;
}

/** What a session that can reach 3D Printers is for, and the project's printers now. */
function printerSection(things: readonly HeldThing<typeof WorkshopKind>[]): PromptSection {
	return {
		key: "printing",
		render: () =>
			safely(() => {
				const found = nearestOf(things);
				if (found === undefined) return undefined;
				const { thing, ref } = found;
				const read = withTicks(ref, "read");
				const lines = [
					"This place is a 3D printing workshop: people (often a parent and a child) design things with you and print " +
						"them on their Bambu Lab printers. Each session is one thing being made. Work in 3D Models " +
						`(${agentKind(ModelKind.name)}: read \`api("${agentKind(ModelKind.name)}")\` before your first model): make ` +
						`one, show it beside the conversation with ${OPEN}, give it parameters people tune with sliders, look at it ` +
						"after every change, slice it for the printer they print on when they want to print, open it in Bambu " +
						"Studio for them to press Print. Keep explanations short and friendly; suggest what to tune. Never send " +
						"print commands: printing is a person's step in Bambu Studio.",
					`The project's printers are the 3D Printers thing ${thing} (${agentKind(WorkshopKind.name)}: status, camera, ` +
						"light, add_printer):",
				];
				const printers = read?.printers.value ?? [];
				if (printers.length === 0) lines.push("- none yet: add one with add_printer.");
				for (const p of printers) lines.push(printerLine(p));
				return lines.join("\n");
			}),
	};
}

/** The models of this session: what they are and the pins still open on them. */
function modelsSection(things: readonly HeldThing<typeof ModelKind>[]): PromptSection {
	return {
		key: "printing-models",
		render: () =>
			safely(() => {
				const own = things.filter((one) => one.depth === 0);
				if (own.length === 0) return undefined;
				const lines = own.map(({ thing, ref }) => {
					const read = withTicks(ref, "read");
					const render = read?.render.value;
					const open = read?.pins.value.filter((pin) => !pin.done).length ?? 0;
					const size =
						render !== undefined && render.size.length === 3
							? ` ${render.size.map((n) => Math.round(n)).join("x")} mm`
							: "";
					return `- ${thing} "${ref.name.value}": ${render?.status ?? "unknown"}${size}${open > 0 ? `, ${open} open pin(s)` : ""}`;
				});
				return ["3D models in this session:", ...lines].join("\n");
			}),
	};
}

/** `render` answered, or nothing when a value isn't there yet (a member not loaded reads as a throw). */
function safely(render: () => string | undefined): string | undefined {
	try {
		return render();
	} catch {
		return undefined;
	}
}
