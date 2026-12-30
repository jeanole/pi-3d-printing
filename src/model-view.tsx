// A model's view: the live 3D view on the build plate (pins on it), and beside it the parameters (shared: a slider
// moved here moves for everyone), presets, the slice and the pins; a Source tab with the OpenSCAD text everyone edits
// at once. The preview is fetched in chunks after each render.

import { Button, IconButton, Text } from "@earendil-works/elanor-react";
import {
	CloseIcon,
	ErrorLine,
	RefreshIcon,
	TextEditor,
	type ThingViewProps,
	useAction,
	useCollabText,
	useErrorText,
	useMessages,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelKind, ModelTarget, ParamDef, Pin, ProjectPrinter, WorkshopId } from "./contract.ts";
import { ModelSource, PreviewAbove, WorkshopKind } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./printing.module.css";
import { DEFAULT_PLATE, ModelViewer, type Picked, type Preview } from "./viewer.ts";

export const MODEL_READ = ["params", "values", "render", "slice", "target", "pins", "presets"] as const;

const PRINTERS_READ = ["printers"] as const;

/** The printers the model may slice for, and the one it slices for. */
type PrinterChoice = {
	/** The 3D Printers thing: the model's target's, else the nearest one (its project's). */
	readonly workshop: string | undefined;
	readonly printers: readonly ProjectPrinter[];
	readonly selected: ProjectPrinter | undefined;
};

/** The project's printers as seen from `workspace`, and the one `target` names (else the first owned one). */
function usePrinterChoice(workspace: Props["workspace"], target: ModelTarget): PrinterChoice {
	const found = useThings(workspace, { kind: WorkshopKind });
	const rows = found.kind === "ready" ? found.rows : [];
	const workshop = target.workshop || rows[rows.length - 1]?.thing;
	const hold = useThing(WorkshopKind, workspace, workshop as WorkshopId | undefined, PRINTERS_READ);
	const printers = hold.kind === "ready" ? hold.held.data.printers : [];
	const selected = printers.find((p) => p.id === target.printer) ?? printers.find((p) => p.owned) ?? printers[0];
	return { workshop, printers, selected };
}

type Props = ThingViewProps<typeof ModelKind, typeof MODEL_READ>;

export function ModelScreen(props: Props) {
	const { t } = useMessages(messages);
	const [tab, setTab] = useState<"model" | "source">("model");
	const { render } = props.held.data;
	return (
		<div className={styles.model}>
			<div className={styles.bar}>
				<div className={styles.tabs} role="tablist">
					<button type="button" role="tab" aria-selected={tab === "model"} onClick={() => setTab("model")}>
						{t("model")}
					</button>
					<button type="button" role="tab" aria-selected={tab === "source"} onClick={() => setTab("source")}>
						{t("code")}
					</button>
				</div>
				<RenderStatus render={render} />
			</div>
			<div className={styles.modelBody} hidden={tab !== "model"}>
				<ModelPane {...props} />
			</div>
			{tab === "source" ? <SourcePane {...props} /> : null}
		</div>
	);
}

function RenderStatus({ render }: { readonly render: Props["held"]["data"]["render"] }) {
	const { t } = useMessages(messages);
	if (render.status === "none") return <Text className={styles.muted}>{t("notRendered")}</Text>;
	if (render.status === "rendering") return <Text className={styles.muted}>{t("rendering")}</Text>;
	if (render.status === "failed") return <Text className={styles.bad}>{t("renderFailed")}</Text>;
	const [x = 0, y = 0, z = 0] = render.size.map((n) => Math.round(n * 10) / 10);
	return (
		<Text className={styles.muted}>
			{t("size", x, y, z)} · {t("colors", render.palette.length)}
			{render.fits ? "" : ` · ${t("tooBig")}`}
		</Text>
	);
}

/** The 3D view and the side panel. */
function ModelPane({ held, workspace }: Props) {
	const { t } = useMessages(messages);
	const { render, pins, target } = held.data;
	const choice = usePrinterChoice(workspace, target);
	const volume = choice.selected?.volume;
	const [above, setAbove] = usePreference(PreviewAbove);
	const layout = useAction(held);
	const host = useRef<HTMLDivElement>(null);
	const labels = useRef<HTMLDivElement>(null);
	const viewer = useRef<ModelViewer | undefined>(undefined);
	// Depend on the stable call, not the action object: pending changes when the fetch starts.
	const { overlap, error: previewError } = useAction(held);
	const [received, setReceived] = useState(0);
	const [attempt, setAttempt] = useState(0);
	const [picking, setPicking] = useState(false);
	const [picked, setPicked] = useState<Picked | undefined>(undefined);
	const [shownRevision, setShownRevision] = useState(-1);

	useEffect(() => {
		if (host.current === null || labels.current === null) return;
		const made = new ModelViewer(host.current, labels.current);
		viewer.current = made;
		return () => {
			made.dispose();
			viewer.current = undefined;
		};
	}, []);

	// The plate of the printer it slices for.
	useEffect(() => {
		const [x, y, z] = volume ?? [];
		viewer.current?.setPlate(x !== undefined && y !== undefined && z !== undefined ? { x, y, z } : DEFAULT_PLATE);
	}, [volume]);

	useEffect(() => {
		const v = viewer.current;
		if (v === undefined) return;
		v.picking = picking;
		v.onPick = (one) => setPicked(one);
	}, [picking]);

	// The newest preview, after each render that made one.
	const read = held.can.read;
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt retries a failed transfer of the same revision.
	useEffect(() => {
		if (read === undefined || render.chunks === 0 || render.revision === shownRevision) return;
		let stale = false;
		setReceived(0);
		void overlap(async (ctx) => {
			let data = "";

			for (let index = 0; index < render.chunks; index++) {
				const chunk = await read.preview({ index }, ctx);
				if (stale || chunk.revision !== render.revision) return;
				setReceived(index + 1);
				data += chunk.data;
			}
			if (stale) return;
			viewer.current?.setPreview(JSON.parse(data) as Preview);
			setShownRevision(render.revision);
		});
		return () => {
			stale = true;
		};
	}, [read, render.chunks, render.revision, shownRevision, overlap, attempt]);

	const loading =
		read !== undefined && render.status === "ok" && render.chunks > 0 && shownRevision !== render.revision;
	const progress =
		render.status === "rendering"
			? t("rendering")
			: loading
				? t("loadingPreview")
				: held.data.slice.status === "slicing"
					? t("slicing")
					: undefined;
	const numbered = useMemo(() => pins.map((pin, index) => ({ pin, label: String(index + 1) })), [pins]);
	// Pins scale with the model: drawn again once a preview is shown.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `shownRevision` redraws them at the new model's size.
	useEffect(() => {
		viewer.current?.setPins(numbered.map(({ pin, label }) => ({ id: pin.id, at: pin.at, label, done: pin.done })));
	}, [numbered, shownRevision]);

	return (
		<div className={styles.split} data-layout={above ? "above" : "left"}>
			<div className={styles.stage}>
				<div className={styles.canvas} ref={host} data-picking={picking ? "true" : "false"} />
				<div className={styles.labels} ref={labels} />
				{loading && previewError ? (
					<div className={styles.failure}>
						{previewError}{" "}
						<Button density="compact" onClick={() => setAttempt((n) => n + 1)}>
							{t("retryPreview")}
						</Button>
					</div>
				) : progress && render.status !== "failed" ? (
					<div className={styles.modelProgress}>
						<span>
							{progress}
							{loading ? ` ${Math.floor((received * 100) / render.chunks)}%` : null}
						</span>
						<progress
							aria-label={progress}
							max={loading ? render.chunks : 1}
							value={loading ? received : undefined}
						/>
					</div>
				) : null}
				<div className={styles.stageTools}>
					<div className={styles.layoutToggle}>
						<Button
							density="compact"
							hierarchy="secondary"
							pending={layout.pending}
							onClick={() => void layout.run((ctx) => setAbove(!above, ctx))}
						>
							{above ? t("previewLeft") : t("previewAbove")}
						</Button>
					</div>
					{held.can.tune !== undefined ? (
						<Button
							density="compact"
							hierarchy={picking ? "primary" : "secondary"}
							onClick={() => {
								setPicking(!picking);
								setPicked(undefined);
							}}
						>
							{t("pinMode")}
						</Button>
					) : null}
					<IconButton aria-label={t("resetView")} onClick={() => viewer.current?.resetView()}>
						<RefreshIcon />
					</IconButton>
				</div>
				{picking && picked === undefined ? <div className={styles.hint}>{t("pinHint")}</div> : null}
				{picked !== undefined ? (
					<PinForm
						held={held}
						picked={picked}
						onDone={() => {
							setPicked(undefined);
							setPicking(false);
						}}
					/>
				) : null}
				{render.status === "failed" ? (
					<div className={styles.failure}>
						<strong>{t("renderFailed")}</strong>
						<pre>{render.error}</pre>
					</div>
				) : null}
			</div>
			<aside className={styles.side}>
				<ErrorLine text={layout.error} />
				<Parameters held={held} />
				<Slice held={held} choice={choice} />
				<Pins held={held} numbered={numbered} />
				<Presets held={held} />
				<Notes held={held} />
			</aside>
		</div>
	);
}

function PinForm({
	held,
	picked,
	onDone,
}: {
	readonly held: Props["held"];
	readonly picked: Picked;
	readonly onDone: () => void;
}) {
	const { t } = useMessages(messages);
	const [text, setText] = useState("");
	const action = useAction(held);
	const tune = held.can.tune;
	const send = () => {
		if (tune === undefined || text.trim() === "") return;
		void action.run(async (ctx) => {
			await tune.pin({ at: [...picked.at], color: picked.color, text: text.trim() }, ctx);
			onDone();
		});
	};
	return (
		<div className={styles.pinForm} style={{ left: Math.max(8, picked.x - 120), top: picked.y + 12 }}>
			<textarea
				// biome-ignore lint/a11y/noAutofocus: the form opens on a click to write in it
				autoFocus
				placeholder={t("pinText")}
				value={text}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.shiftKey) {
						event.preventDefault();
						send();
					}
					if (event.key === "Escape") onDone();
				}}
			/>
			<div className={styles.row}>
				<Button density="compact" hierarchy="tertiary" onClick={onDone}>
					{t("cancel")}
				</Button>
				<Button density="compact" pending={action.pending} disabled={text.trim() === ""} onClick={send}>
					{t("pinSend")}
				</Button>
			</div>
			<ErrorLine text={action.error} />
		</div>
	);
}

/** The value a parameter shows: its set value, else its initial one. */
function shownValue(def: ParamDef, values: Readonly<Record<string, unknown>>): unknown {
	return Object.hasOwn(values, def.name) ? values[def.name] : def.initial;
}

function Parameters({ held }: { readonly held: Props["held"] }) {
	const { t } = useMessages(messages);
	const { params, values } = held.data;
	const tune = held.can.tune;
	const action = useAction(held);
	const set = (name: string, value: unknown) => {
		if (tune === undefined) return;
		void action.overlap((ctx) => tune.setValues({ values: { [name]: value as never } }, ctx));
	};
	const groups = useMemo(() => {
		const out = new Map<string, ParamDef[]>();
		for (const def of params) {
			const group = def.group ?? "";
			out.set(group, [...(out.get(group) ?? []), def]);
		}
		return [...out.entries()];
	}, [params]);
	return (
		<section className={styles.section}>
			<div className={styles.sectionHead}>
				<h3>{t("parameters")}</h3>
				{tune !== undefined && Object.keys(values).length > 0 ? (
					<Button
						density="compact"
						hierarchy="tertiary"
						onClick={() => void action.overlap((ctx) => tune.setValues({ values: {}, reset: true }, ctx))}
					>
						{t("resetAll")}
					</Button>
				) : null}
			</div>
			{params.length === 0 ? <Text className={styles.muted}>{t("noParameters")}</Text> : null}
			{groups.map(([group, defs]) => (
				<div key={group} className={styles.group}>
					{group !== "" && groups.length > 1 ? <div className={styles.groupName}>{group}</div> : null}
					{defs.map((def) => (
						<Param
							key={def.name}
							def={def}
							value={shownValue(def, values)}
							changed={Object.hasOwn(values, def.name)}
							disabled={tune === undefined}
							onSet={(value) => set(def.name, value)}
							onReset={() => set(def.name, null)}
						/>
					))}
				</div>
			))}
			<ErrorLine text={action.error} />
		</section>
	);
}

const COLOR = /^#[0-9a-fA-F]{6}$/;

function Param({
	def,
	value,
	changed,
	disabled,
	onSet,
	onReset,
}: {
	readonly def: ParamDef;
	readonly value: unknown;
	readonly changed: boolean;
	readonly disabled: boolean;
	readonly onSet: (value: unknown) => void;
	readonly onReset: () => void;
}) {
	const { t } = useMessages(messages);
	const label = def.caption ?? def.name.replaceAll("_", " ");
	const [draft, setDraft] = useState<unknown>(undefined);
	// A value from elsewhere (another person, the agent) replaces what this one was dragging only once it lets go.
	const shown = draft ?? value;
	let control: React.ReactNode;
	if (def.options !== undefined && def.options.length > 0) {
		const options = def.options;
		control = (
			<select
				disabled={disabled}
				value={String(options.findIndex((o) => o.value === shown))}
				onChange={(event) => onSet(options[Number(event.target.value)]?.value)}
			>
				{options.map((o, i) => (
					<option key={String(i)} value={String(i)}>
						{o.name}
					</option>
				))}
			</select>
		);
	} else if (def.type === "boolean") {
		control = (
			<label className={styles.toggle}>
				<input
					type="checkbox"
					disabled={disabled}
					checked={shown === true}
					onChange={(event) => onSet(event.target.checked)}
				/>
				<span>{shown === true ? t("on") : t("off")}</span>
			</label>
		);
	} else if (def.type === "number" && def.min !== undefined && def.max !== undefined) {
		const commit = () => {
			if (draft !== undefined) {
				onSet(draft);
				setDraft(undefined);
			}
		};
		control = (
			<div className={styles.slider}>
				<input
					type="range"
					disabled={disabled}
					min={def.min}
					max={def.max}
					step={def.step ?? "any"}
					value={Number(shown)}
					onChange={(event) => setDraft(Number(event.target.value))}
					onPointerUp={commit}
					onKeyUp={commit}
					onBlur={commit}
				/>
				<NumberBox value={Number(shown)} step={def.step} disabled={disabled} onSet={onSet} />
			</div>
		);
	} else if (def.type === "number") {
		control = <NumberBox value={Number(shown)} step={def.step} disabled={disabled} onSet={onSet} />;
	} else if (typeof shown === "string" && (COLOR.test(shown) || COLOR.test(String(def.initial)))) {
		control = (
			<div className={styles.colorRow}>
				<input
					type="color"
					disabled={disabled}
					value={shown}
					onChange={(event) => setDraft(event.target.value)}
					onBlur={() => {
						if (draft !== undefined) {
							onSet(draft);
							setDraft(undefined);
						}
					}}
				/>
				<code>{shown}</code>
				{draft !== undefined ? (
					<Button
						density="compact"
						onClick={() => {
							onSet(draft);
							setDraft(undefined);
						}}
					>
						OK
					</Button>
				) : null}
			</div>
		);
	} else if (Array.isArray(def.initial)) {
		control = (
			<TextBox
				value={JSON.stringify(shown)}
				disabled={disabled}
				onSet={(text) => {
					try {
						onSet(JSON.parse(text));
					} catch {}
				}}
			/>
		);
	} else {
		control = <TextBox value={String(shown ?? "")} disabled={disabled} onSet={onSet} />;
	}
	return (
		<div className={styles.param} data-changed={changed ? "true" : "false"}>
			<div className={styles.paramHead}>
				<span title={def.name}>{label}</span>
				{changed && !disabled ? (
					<button type="button" className={styles.reset} onClick={onReset} title={t("reset")}>
						{t("reset")}
					</button>
				) : null}
			</div>
			{control}
		</div>
	);
}

function NumberBox({
	value,
	step,
	disabled,
	onSet,
}: {
	readonly value: number;
	readonly step: number | undefined;
	readonly disabled: boolean;
	readonly onSet: (value: unknown) => void;
}) {
	const [text, setText] = useState<string | undefined>(undefined);
	const commit = () => {
		if (text === undefined) return;
		const n = Number(text);
		if (text.trim() !== "" && Number.isFinite(n)) onSet(n);
		setText(undefined);
	};
	return (
		<input
			className={styles.number}
			type="number"
			disabled={disabled}
			step={step ?? "any"}
			value={text ?? String(Math.round(value * 1000) / 1000)}
			onChange={(event) => setText(event.target.value)}
			onBlur={commit}
			onKeyDown={(event) => {
				if (event.key === "Enter") commit();
			}}
		/>
	);
}

function TextBox({
	value,
	disabled,
	onSet,
}: {
	readonly value: string;
	readonly disabled: boolean;
	readonly onSet: (value: string) => void;
}) {
	const [text, setText] = useState<string | undefined>(undefined);
	const commit = () => {
		if (text !== undefined && text !== value) onSet(text);
		setText(undefined);
	};
	return (
		<input
			className={styles.text}
			type="text"
			disabled={disabled}
			value={text ?? value}
			onChange={(event) => setText(event.target.value)}
			onBlur={commit}
			onKeyDown={(event) => {
				if (event.key === "Enter") commit();
			}}
		/>
	);
}

function Slice({ held, choice }: { readonly held: Props["held"]; readonly choice: PrinterChoice }) {
	const { t } = useMessages(messages);
	const { slice, render } = held.data;
	const tune = held.can.tune;
	const code = held.can.code;
	const action = useAction(held);
	const pick = useAction(held);
	const studio = useAction(held);
	const download = useAction(held);
	const downloadSliced = useAction(held);
	const stale = slice.status === "stale" || (slice.status === "ok" && slice.revision !== render.revision);
	const { workshop, printers, selected } = choice;
	const fits =
		selected === undefined ||
		selected.volume.length !== 3 ||
		render.size.length !== 3 ||
		render.size.every((s, k) => s <= (selected.volume[k] ?? Number.POSITIVE_INFINITY) + 0.001);
	return (
		<section className={styles.section}>
			<div className={styles.sectionHead}>
				<h3>{t("slice")}</h3>
				<div className={styles.row}>
					{tune !== undefined ? (
						<Button
							density="compact"
							pending={action.pending || slice.status === "slicing"}
							disabled={render.status !== "ok" || selected === undefined}
							onClick={() =>
								void action.run((ctx) =>
									tune.sliceNow(
										workshop !== undefined && selected !== undefined
											? { workshop, printer: selected.id }
											: {},
										ctx,
									),
								)
							}
						>
							{t("slice")}
						</Button>
					) : null}
					{tune !== undefined ? (
						<Button
							density="compact"
							hierarchy="secondary"
							pending={download.pending}
							disabled={render.status !== "ok"}
							onClick={() => void download.run((ctx) => save(tune, "project", ctx))}
						>
							{t("download")}
						</Button>
					) : null}
					{tune !== undefined && slice.status === "ok" && !stale ? (
						<Button
							density="compact"
							hierarchy="tertiary"
							pending={downloadSliced.pending}
							onClick={() => void downloadSliced.run((ctx) => save(tune, "sliced", ctx))}
						>
							{t("downloadSliced")}
						</Button>
					) : null}
					{code !== undefined ? (
						<Button
							density="compact"
							hierarchy="secondary"
							pending={studio.pending}
							disabled={render.status !== "ok"}
							onClick={() => void studio.run((ctx) => code.openInStudio({}, ctx))}
						>
							{t("openInStudio")}
						</Button>
					) : null}
				</div>
			</div>
			{printers.length > 0 ? (
				<label className={styles.printerPick}>
					<span>{t("sliceFor")}</span>
					<select
						className={styles.text}
						value={selected?.id ?? ""}
						disabled={tune === undefined || pick.pending}
						onChange={(event) => {
							const printer = event.target.value;
							if (tune !== undefined && workshop !== undefined)
								void pick.run((ctx) => tune.setTarget({ workshop, printer }, ctx));
						}}
					>
						{printers.map((p) => (
							<option key={p.id} value={p.id}>
								{`${p.name}${p.volume.length === 3 ? ` · ${p.volume.join(" × ")} mm` : ""}`}
							</option>
						))}
					</select>
				</label>
			) : (
				<Text className={styles.muted}>{t("noPrinters")}</Text>
			)}
			{selected !== undefined && render.status === "ok" && !fits ? (
				<Text className={styles.bad}>{t("tooBigFor", selected.name)}</Text>
			) : null}
			{slice.status === "slicing" ? <Text className={styles.muted}>{t("slicing")}</Text> : null}
			{slice.status === "failed" ? (
				<Text className={styles.bad}>{`${t("sliceFailed")}: ${slice.error}`}</Text>
			) : null}
			{(slice.status === "ok" || slice.status === "stale") && slice.time !== "" ? (
				<div className={stale ? styles.stale : undefined}>
					<div className={styles.sliceHead}>
						{t("sliceResult", slice.time, Math.round(slice.grams))}
						{slice.printer ? ` ${t("slicedFor", slice.printer)}` : ""}
					</div>
					{stale ? <Text className={styles.muted}>{t("sliceStale")}</Text> : null}
					<ul className={styles.filaments}>
						{slice.filaments.map((f) => (
							<li key={String(f.filament)}>
								<span className={styles.swatch} style={{ background: f.color }} />
								<span>{f.slot !== "" ? `${f.slot} · ${f.material}` : f.profile.replace(/ @.*$/, "")}</span>
								<span className={styles.grams}>{`${Math.round(f.grams * 10) / 10} g`}</span>
							</li>
						))}
					</ul>
					{slice.warnings.length > 0 ? (
						<ul className={styles.notes}>
							{slice.warnings.map((w) => (
								<li key={w}>{w}</li>
							))}
						</ul>
					) : null}
				</div>
			) : null}
			<ErrorLine text={action.error ?? pick.error ?? studio.error ?? download.error ?? downloadSliced.error} />
		</section>
	);
}

function Pins({
	held,
	numbered,
}: {
	readonly held: Props["held"];
	readonly numbered: readonly { readonly pin: Pin; readonly label: string }[];
}) {
	const { t } = useMessages(messages);
	const tune = held.can.tune;
	const action = useAction(held);
	if (numbered.length === 0) return null;
	return (
		<section className={styles.section}>
			<div className={styles.sectionHead}>
				<h3>{t("pins")}</h3>
			</div>
			<ul className={styles.pins}>
				{numbered.map(({ pin, label }) => (
					<li key={pin.id} data-done={pin.done ? "true" : "false"}>
						<span className={styles.pinNumber}>{label}</span>
						<div className={styles.pinText}>
							<div>{pin.text}</div>
							<div className={styles.muted}>{pin.name}</div>
						</div>
						{tune !== undefined ? (
							<div className={styles.pinActions}>
								<Button
									density="compact"
									hierarchy="tertiary"
									onClick={() =>
										void action.overlap((ctx) => tune.pinDone({ id: pin.id, done: !pin.done }, ctx))
									}
								>
									{pin.done ? t("reopen") : t("done")}
								</Button>
								<IconButton
									aria-label={t("remove")}
									onClick={() =>
										void action.overlap((ctx) =>
											tune.pinDone({ id: pin.id, done: pin.done, remove: true }, ctx),
										)
									}
								>
									<CloseIcon />
								</IconButton>
							</div>
						) : null}
					</li>
				))}
			</ul>
			<ErrorLine text={action.error} />
		</section>
	);
}

function Presets({ held }: { readonly held: Props["held"] }) {
	const { t } = useMessages(messages);
	const { presets } = held.data;
	const tune = held.can.tune;
	const action = useAction(held);
	const [name, setName] = useState("");
	const names = Object.keys(presets);
	if (tune === undefined && names.length === 0) return null;
	return (
		<section className={styles.section}>
			<div className={styles.sectionHead}>
				<h3>{t("presets")}</h3>
			</div>
			<div className={styles.presets}>
				{names.map((preset) => (
					<span key={preset} className={styles.preset}>
						<button
							type="button"
							disabled={tune === undefined}
							onClick={() =>
								tune && void action.overlap((ctx) => tune.preset({ name: preset, load: true }, ctx))
							}
						>
							{preset}
						</button>
						{tune !== undefined ? (
							<button
								type="button"
								aria-label={t("remove")}
								onClick={() => void action.overlap((ctx) => tune.preset({ name: preset, remove: true }, ctx))}
							>
								×
							</button>
						) : null}
					</span>
				))}
			</div>
			{tune !== undefined ? (
				<div className={styles.row}>
					<input
						className={styles.text}
						placeholder={t("presetName")}
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					<Button
						density="compact"
						disabled={name.trim() === ""}
						onClick={() => {
							const saved = name.trim();
							setName("");
							void action.overlap((ctx) => tune.preset({ name: saved }, ctx));
						}}
					>
						{t("savePreset")}
					</Button>
				</div>
			) : null}
			<ErrorLine text={action.error} />
		</section>
	);
}

function Notes({ held }: { readonly held: Props["held"] }) {
	const { t } = useMessages(messages);
	const { render } = held.data;
	if (render.warnings.length === 0 && render.echo.length === 0) return null;
	return (
		<section className={styles.section}>
			{render.warnings.length > 0 ? (
				<>
					<h3>{t("warnings")}</h3>
					<ul className={styles.notes}>
						{render.warnings.map((w, i) => (
							<li key={String(i)}>{w}</li>
						))}
					</ul>
				</>
			) : null}
			{render.echo.length > 0 ? (
				<>
					<h3>{t("echo")}</h3>
					<ul className={styles.notes}>
						{render.echo.map((w, i) => (
							<li key={String(i)}>{w}</li>
						))}
					</ul>
				</>
			) : null}
		</section>
	);
}

/** The source tab: the shared OpenSCAD text, and Render. */
function SourcePane({ held }: Props) {
	const { t } = useMessages(messages);
	const text = useCollabText(ModelSource, held.can.read, held.can.code);
	const errorText = useErrorText();
	const action = useAction(held);
	const code = held.can.code;
	const { render } = held.data;
	return (
		<div className={styles.source}>
			<div className={styles.row}>
				{code !== undefined ? (
					<Button
						density="compact"
						pending={action.pending}
						onClick={() => void action.run((ctx) => code.renderNow({}, ctx))}
					>
						{t("render")}
					</Button>
				) : null}
				{render.status === "failed" ? <Text className={styles.bad}>{render.error}</Text> : null}
			</div>
			<div className={styles.editor}>
				{text.kind === "open" ? <TextEditor label={t("source")} language="plain" text={text} /> : null}
				{text.kind === "failed" ? <ErrorLine text={errorText(text.error)} /> : null}
			</div>
			<ErrorLine text={action.error} />
		</div>
	);
}

type Downloads = NonNullable<Props["held"]["can"]["tune"]>;

/** Fetches `file` in chunks and hands it to the browser as a download. */
async function save(
	tune: Downloads,
	file: "project" | "sliced",
	ctx: Parameters<Downloads["download"]>[1],
): Promise<void> {
	const first = await tune.download({ file, index: 0 }, ctx);
	let data = first.data;
	for (let index = 1; index < first.chunks; index++) data += (await tune.download({ file, index }, ctx)).data;
	const text = atob(data);
	const bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
	const url = URL.createObjectURL(new Blob([bytes], { type: "model/3mf" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = first.name;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
