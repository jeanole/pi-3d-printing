// The workshop's view: the printer's live status (state, job and progress, temperatures, the loaded filaments) and,
// for whoever may set it up, finding printers on the network and choosing one.

import { Button, Text } from "@earendil-works/elanor-react";
import { ErrorLine, type ThingViewProps, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import type { FoundPrinter, WorkshopKind } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./printing.module.css";

export const WORKSHOP_READ = ["printer", "status"] as const;

type Props = ThingViewProps<typeof WorkshopKind, typeof WORKSHOP_READ>;

export function WorkshopScreen({ held }: Props) {
	const { t } = useMessages(messages);
	const { printer, status } = held.data;
	const [setting, setSetting] = useState(false);
	const refresh = useAction(held);
	const lightAction = useAction(held);
	const read = held.can.read;
	const link = status.link === "online" ? t("online") : status.link === "connecting" ? t("connecting") : t("offline");
	const busy = status.state === "RUNNING" || status.state === "PREPARE" || status.state === "PAUSE";
	return (
		<div className={styles.workshop}>
			<div className={styles.printerHead}>
				<div>
					<h2>{printer.name !== "" ? printer.name : t("printer")}</h2>
					<Text className={styles.muted}>
						{printer.serial !== ""
							? `${printer.model ? `Bambu Lab ${printer.model} · ` : ""}${printer.host} · `
							: ""}
						<span className={styles.link} data-link={status.link}>
							{link}
						</span>
						{status.problem !== "" ? ` · ${status.problem}` : ""}
					</Text>
				</div>
				<div className={styles.row}>
					{read !== undefined ? (
						<Button
							density="compact"
							hierarchy="secondary"
							pending={refresh.pending}
							onClick={() => void refresh.run((ctx) => read.refresh(ctx))}
						>
							{t("refresh")}
						</Button>
					) : null}
					{held.can.light !== undefined && status.link === "online" ? (
						<Button
							density="compact"
							hierarchy={status.light ? "primary" : "secondary"}
							pending={lightAction.pending}
							onClick={() => {
								const light = held.can.light;
								if (light !== undefined)
									void lightAction.run((ctx) => light.setLight({ on: !status.light }, ctx));
							}}
						>
							{`${t("light")}: ${status.light ? t("on") : t("off")}`}
						</Button>
					) : null}
					{held.can.edit !== undefined ? (
						<Button density="compact" hierarchy="tertiary" onClick={() => setSetting(!setting)}>
							{t("setUp")}
						</Button>
					) : null}
				</div>
			</div>
			{printer.serial === "" ? <Text>{t("noPrinter")}</Text> : null}
			{setting || (printer.serial === "" && held.can.edit !== undefined) ? (
				<SetUp held={held} onDone={() => setSetting(false)} />
			) : null}
			{status.link === "online" && status.state !== "" ? (
				<section className={styles.job}>
					<div className={styles.jobHead}>
						<strong>{t("state", status.state)}</strong>
						{status.job !== "" ? <span>{status.job}</span> : null}
					</div>
					{busy || status.state === "FINISH" ? (
						<>
							<div className={styles.progress}>
								<div style={{ width: `${Math.max(0, Math.min(100, status.percent))}%` }} />
							</div>
							<Text className={styles.muted}>
								{t("progress", status.percent, status.layer, status.layers)}
								{busy && status.remaining > 0 ? ` · ${t("remaining", status.remaining)}` : ""}
							</Text>
						</>
					) : null}
					<div className={styles.temps}>
						<Temp label={t("nozzle")} now={status.nozzle} target={status.nozzleTarget} />
						<Temp label={t("bed")} now={status.bed} target={status.bedTarget} />
						{status.chamber > 0 ? <Temp label={t("chamber")} now={status.chamber} target={0} /> : null}
					</div>
				</section>
			) : null}
			{status.camera && read !== undefined ? <CameraView held={held} /> : null}
			{status.trays.length > 0 ? (
				<section>
					<h3>{t("filaments")}</h3>
					<ul className={styles.trays}>
						{status.trays.map((tray) => (
							<li key={tray.slot}>
								<span
									className={styles.traySwatch}
									style={{ background: tray.color || "transparent" }}
									data-empty={tray.color === "" ? "true" : "false"}
								/>
								<span className={styles.traySlot}>{tray.slot}</span>
								<span>{tray.material !== "" ? `${tray.name || tray.material}` : t("empty")}</span>
								{tray.remain >= 0 && tray.material !== "" ? (
									<span className={styles.muted}>{`${tray.remain}%`}</span>
								) : null}
							</li>
						))}
					</ul>
				</section>
			) : null}
			{status.alerts.length > 0 ? (
				<ul className={styles.notes}>
					{status.alerts.map((a) => (
						<li key={a}>{a}</li>
					))}
				</ul>
			) : null}
			<ErrorLine text={refresh.error ?? lightAction.error} />
		</div>
	);
}

function Temp({ label, now, target }: { readonly label: string; readonly now: number; readonly target: number }) {
	return (
		<div className={styles.temp}>
			<span className={styles.muted}>{label}</span>
			<strong>{`${Math.round(now)}°`}</strong>
			{target > 0 ? <span className={styles.muted}>{`/ ${Math.round(target)}°`}</span> : null}
		</div>
	);
}

function SetUp({ held, onDone }: { readonly held: Props["held"]; readonly onDone: () => void }) {
	const { t } = useMessages(messages);
	const edit = held.can.edit;
	const { printer } = held.data;
	const find = useAction(held);
	const save = useAction(held);
	const [found, setFound] = useState<readonly FoundPrinter[] | undefined>(undefined);
	const [host, setHost] = useState(printer.host);
	const [serial, setSerial] = useState(printer.serial);
	const [code, setCode] = useState("");
	if (edit === undefined) return null;
	return (
		<section className={styles.setup}>
			<div className={styles.row}>
				<Button
					density="compact"
					pending={find.pending}
					onClick={() =>
						void find.run(async (ctx) => {
							setFound(await edit.discover({}, ctx));
						})
					}
				>
					{find.pending ? t("finding") : t("find")}
				</Button>
			</div>
			{found !== undefined && found.length === 0 ? <Text className={styles.muted}>{t("noneFound")}</Text> : null}
			{found !== undefined && found.length > 0 ? (
				<ul className={styles.found}>
					{found.map((one) => (
						<li key={one.serial}>
							<span>
								<strong>{one.name}</strong> {`${one.model} · ${one.host}`}
								{one.studioCode ? ` · ${t("codeFromStudio")}` : ""}
							</span>
							<Button
								density="compact"
								hierarchy="secondary"
								onClick={() => {
									setHost(one.host);
									setSerial(one.serial);
								}}
							>
								{t("use")}
							</Button>
						</li>
					))}
				</ul>
			) : null}
			<label className={styles.field}>
				<span>{t("host")}</span>
				<input className={styles.text} value={host} onChange={(event) => setHost(event.target.value)} />
			</label>
			<label className={styles.field}>
				<span>{t("serial")}</span>
				<input className={styles.text} value={serial} onChange={(event) => setSerial(event.target.value)} />
			</label>
			<label className={styles.field}>
				<span>{t("accessCode")}</span>
				<input
					className={styles.text}
					type="password"
					value={code}
					placeholder={t("accessCodeHint")}
					onChange={(event) => setCode(event.target.value)}
				/>
			</label>
			<div className={styles.row}>
				<Button
					density="compact"
					pending={save.pending}
					disabled={host.trim() === "" || serial.trim() === ""}
					onClick={() =>
						void save.run(async (ctx) => {
							await edit.configure(
								code.trim() === ""
									? { host: host.trim(), serial: serial.trim() }
									: { host: host.trim(), serial: serial.trim(), accessCode: code.trim() },
								ctx,
							);
							onDone();
						})
					}
				>
					{t("save")}
				</Button>
				<Button density="compact" hierarchy="tertiary" onClick={onDone}>
					{t("cancel")}
				</Button>
			</div>
			<ErrorLine text={find.error ?? save.error} />
		</section>
	);
}

/** The printer's camera: a new picture as soon as the server has one (about two a second) while shown. */
function CameraView({ held }: { readonly held: Props["held"] }) {
	const { t } = useMessages(messages);
	const read = held.can.read;
	const pull = useAction(held);
	const [picture, setPicture] = useState<{ readonly src: string; readonly at: number } | undefined>(undefined);
	const [problem, setProblem] = useState("");
	useEffect(() => {
		if (read === undefined) return;
		let stopped = false;
		let after = 0;
		const loop = async () => {
			while (!stopped) {
				if (document.hidden) {
					await new Promise((resolve) => setTimeout(resolve, 1000));
					continue;
				}
				const result = await pull.overlap((ctx) => read.snapshot({ after }, ctx));
				if (stopped) return;
				if (result.kind === "done" && result.value.data !== "") {
					after = result.value.at;
					setPicture({ src: `data:${result.value.mimeType};base64,${result.value.data}`, at: result.value.at });
					setProblem("");
				} else {
					setProblem(result.kind === "done" ? result.value.problem : result.error);
					await new Promise((resolve) => setTimeout(resolve, 3000));
				}
			}
		};
		void loop();
		return () => {
			stopped = true;
		};
	}, [read, pull]);
	return (
		<section className={styles.camera}>
			<h3>{t("camera")}</h3>
			{picture !== undefined ? (
				<img src={picture.src} alt={t("camera")} />
			) : (
				<div className={styles.cameraEmpty}>{problem !== "" ? problem : t("cameraStarting")}</div>
			)}
		</section>
	);
}
