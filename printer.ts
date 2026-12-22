// The printer on the server: one per Pi (`Printer`, a local object), talking to a Bambu Lab printer on the local
// network over its MQTT (TLS, port 8883, user `bblp`, the LAN access code), which reports its status and takes a
// `pushall` asking for all of it. Status only: a printer in cloud mode takes no control commands from here, and none
// are sent. The access code is read from Bambu Studio's settings on this computer (it keeps one per printer it saw),
// unless one was typed in. The setup is kept in a small file of the plugin's folder in the user's data.
//
// Printers announce themselves by SSDP-like broadcasts on UDP 2021; `discover` listens for a few seconds.

import dgram from "node:dgram";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
	arr,
	bool as boolSchema,
	type FacetHost,
	method,
	num as numSchema,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
} from "@earendil-works/pi-roam/v1";
import { Camera } from "./camera.ts";
import { CameraFrame, FoundPrinter, PrinterConfig, PrinterStatus, type Tray } from "./contract.ts";
import { MqttClient } from "./mqtt.ts";
import { DATA_DIR, ensureDir } from "./paths.ts";
import { printingPlugin } from "./plugin.ts";

/** The one printer of this Pi: its setup, its live status, and the ways to find and set one up. */
export const Printer = printingPlugin.local("printer", {
	version: 1,
	params: {},
	members: {
		config: PrinterConfig,
		status: PrinterStatus,
		discover: method(obj({}), arr(FoundPrinter)),
		configure: method(obj({ host: str(), serial: str(), accessCode: opt(str()) })),
		refresh: method(),
		snapshot: method(obj({ after: opt(numSchema()) }), CameraFrame),
		setLight: method(obj({ on: boolSchema() })),
	},
});

/** What is kept on disk. */
type Saved = { host: string; serial: string; name: string; model: string; accessCode?: string };

const SAVED = path.join(DATA_DIR, "printer.json");
const STUDIO_CONF = path.join(homedir(), "Library", "Application Support", "BambuStudio", "BambuStudio.conf");

export const OFFLINE: PrinterStatus = {
	link: "offline",
	problem: "",
	state: "",
	job: "",
	percent: 0,
	layer: 0,
	layers: 0,
	remaining: 0,
	nozzle: 0,
	nozzleTarget: 0,
	bed: 0,
	bedTarget: 0,
	chamber: 0,
	trays: [],
	light: false,
	camera: false,
	alerts: [],
	updatedAt: 0 as PrinterStatus["updatedAt"],
};

const NO_CONFIG: PrinterConfig = { host: "", serial: "", name: "", model: "", code: "none" };

/** Bambu Studio's access codes by serial, read now (it rewrites the file as it runs). */
export async function studioCodes(): Promise<Record<string, string>> {
	try {
		const text = await readFile(STUDIO_CONF, "utf8");
		const json = JSON.parse(text.split("# MD5")[0] ?? "{}") as Record<string, unknown>;
		const codes: Record<string, string> = {};
		for (const key of ["access_code", "user_access_code"]) {
			const map = json[key];
			if (map !== null && typeof map === "object") {
				for (const [serial, code] of Object.entries(map))
					if (typeof code === "string" && code !== "") codes[serial] = code;
			}
		}
		return codes;
	} catch {
		return {};
	}
}

/** Listens for printers' broadcasts for `ms`. */
export function listen(ms: number): Promise<{ host: string; serial: string; name: string; model: string }[]> {
	return new Promise((resolve) => {
		const found = new Map<string, { host: string; serial: string; name: string; model: string }>();
		const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
		const done = () => {
			try {
				socket.close();
			} catch {}
			resolve([...found.values()]);
		};
		socket.on("error", done);
		socket.on("message", (data, info) => {
			const text = data.toString("utf8");
			const header = (name: string) => new RegExp(`^${name}:\\s*(.*)$`, "im").exec(text)?.[1]?.trim() ?? "";
			const serial = header("USN");
			if (serial === "" || found.has(serial)) return;
			found.set(serial, {
				host: header("Location") || info.address,
				serial,
				name: header("DevName.bambu.com") || serial,
				model: modelName(header("DevModel.bambu.com")),
			});
		});
		socket.bind(2021, () => setTimeout(done, ms));
	});
}

/** Bambu's model codes as people know them. */
function modelName(code: string): string {
	const names: Record<string, string> = {
		N10: "H3C",
		O1C: "H2C",
		O1D: "H2D",
		O1S: "H2S",
		BL_P001: "X1C",
		C11: "P1P",
		C12: "P1S",
		N1: "A1 mini",
		N2S: "A1",
	};
	return names[code] ?? code;
}

/** Serves `Printer` on `host`. */
export function servePrinter(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Printer, (_params, self) => {
		const config = self.writable<PrinterConfig>(NO_CONFIG);
		const status = self.writable<PrinterStatus>(OFFLINE);
		let saved: Saved | undefined;
		let client: MqttClient | undefined;
		let raw: Record<string, unknown> = {};
		let ended = false;
		let flush: ReturnType<typeof setTimeout> | undefined;
		const camera = new Camera();
		let code = "";

		const publish = () => {
			if (flush !== undefined) return;
			flush = setTimeout(() => {
				flush = undefined;
				if (ended) return;
				status.set(statusOf(raw, status.value));
				const ipcam = isObject(raw.ipcam) ? raw.ipcam : undefined;
				const url = text(ipcam?.rtsp_url);
				camera.set(url.startsWith("rtsp") ? url.replace("://", `://bblp:${encodeURIComponent(code)}@`) : "");
			}, 250);
		};

		const disconnect = () => {
			client?.end();
			client = undefined;
			raw = {};
		};

		const connect = async () => {
			disconnect();
			if (saved === undefined || ended) return;
			const codes = await studioCodes();
			code = saved.accessCode || codes[saved.serial] || "";
			config.set({
				host: saved.host,
				serial: saved.serial,
				name: saved.name,
				model: saved.model,
				code: saved.accessCode ? "typed" : code ? "studio" : "none",
			});
			if (!code) {
				status.set({ ...OFFLINE, problem: "No access code for this printer" });
				return;
			}
			status.set({ ...status.value, link: "connecting", problem: "" });
			const serial = saved.serial;
			const c = new MqttClient({
				host: saved.host,
				port: 8883,
				username: "bblp",
				password: code,
				clientId: `pi-printing-${Math.random().toString(36).slice(2, 10)}`,
			});
			client = c;
			c.subscribe(`device/${serial}/report`);
			c.on("connect", () => {
				c.publish(
					`device/${serial}/request`,
					JSON.stringify({ pushing: { sequence_id: "0", command: "pushall" } }),
				);
				status.set({ ...status.value, link: "online", problem: "" });
			});
			c.on("message", (_topic: string, payload: Buffer) => {
				try {
					const message = JSON.parse(payload.toString("utf8")) as { print?: Record<string, unknown> };
					if (message.print === undefined) return;
					raw = merge(raw, message.print);
					publish();
				} catch {}
			});
			c.on("error", (error: Error) => {
				status.set({ ...status.value, link: "offline", problem: error.message });
			});
			c.on("close", () => {
				if (client === c && status.value.link !== "offline") status.set({ ...status.value, link: "offline" });
			});
		};

		const setUp = async (next: Saved) => {
			saved = next;
			await ensureDir(DATA_DIR);
			await writeFile(SAVED, JSON.stringify(next, null, 2), { mode: 0o600 });
			await connect();
		};

		const init = async () => {
			try {
				saved = JSON.parse(await readFile(SAVED, "utf8")) as Saved;
			} catch {
				// Nothing set up: the first printer that answers with an access code Bambu Studio knows.
				const codes = await studioCodes();
				const found = (await listen(6_000)).find((one) => codes[one.serial] !== undefined);
				if (found !== undefined && !ended) {
					saved = { host: found.host, serial: found.serial, name: found.name, model: found.model };
					await ensureDir(DATA_DIR);
					await writeFile(SAVED, JSON.stringify(saved, null, 2), { mode: 0o600 });
				}
			}
			await connect();
		};
		self.open(
			async () => {
				void init();
				return null;
			},
			() => {
				ended = true;
				camera.stop();
				if (flush !== undefined) clearTimeout(flush);
				disconnect();
			},
		);

		return {
			config: self.derive([config], ([value]) => value),
			status: self.derive([status], ([value]) => value),
			discover: async () => {
				const codes = await studioCodes();
				return (await listen(6_000)).map((one) => ({ ...one, studioCode: codes[one.serial] !== undefined }));
			},
			configure: async ({ host, serial, accessCode }) => {
				const found = (await listen(3_000)).find((one) => one.serial === serial);
				await setUp({
					host,
					serial,
					name: found?.name ?? saved?.name ?? serial,
					model: found?.model ?? saved?.model ?? "",
					...(accessCode ? { accessCode } : {}),
				});
				return null;
			},
			setLight: async ({ on }) => {
				if (client === undefined || saved === undefined || !client.connected)
					throw new Error("the printer is offline");
				const command = {
					system: {
						sequence_id: String(Date.now()),
						command: "ledctrl",
						led_node: "chamber_light",
						led_mode: on ? "on" : "off",
						led_on_time: 500,
						led_off_time: 500,
						loop_times: 0,
						interval_time: 0,
					},
				};
				client.publish(`device/${saved.serial}/request`, JSON.stringify(command));
				raw = merge(raw, { lights_report: [{ node: "chamber_light", mode: on ? "on" : "off" }] });
				status.set({ ...status.value, light: on });
				return null;
			},
			snapshot: async ({ after }) => {
				const frame = await camera.frame(after ?? 0);
				if (frame === undefined) {
					const problem = status.value.camera
						? camera.problem || "no picture yet"
						: "the printer streams no camera: turn on LAN Only Liveview";
					return { data: "", mimeType: "image/jpeg", at: 0, problem };
				}
				return { data: frame.jpeg.toString("base64"), mimeType: "image/jpeg", at: frame.at, problem: "" };
			},
			refresh: async () => {
				if (client === undefined || saved === undefined) {
					await connect();
					return null;
				}
				client.publish(
					`device/${saved.serial}/request`,
					JSON.stringify({ pushing: { sequence_id: String(Date.now()), command: "pushall" } }),
				);
				return null;
			},
		};
	});
}

/** `next` merged into `base`: objects deeply, anything else replaced. */
function merge(base: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(next)) {
		const before = out[key];
		out[key] = isObject(value) && isObject(before) ? merge(before, value) : value;
	}
	return out;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown): number {
	const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN;
	return Number.isFinite(n) ? n : 0;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** The status people see, from the printer's merged report. */
function statusOf(raw: Record<string, unknown>, before: PrinterStatus): PrinterStatus {
	const trays: Tray[] = [];
	const ams = isObject(raw.ams) ? raw.ams : undefined;
	const units = Array.isArray(ams?.ams) ? (ams.ams as unknown[]) : [];
	units.forEach((unit, unitIndex) => {
		if (!isObject(unit)) return;
		const letter = String.fromCharCode(65 + unitIndex);
		const slots = Array.isArray(unit.tray) ? (unit.tray as unknown[]) : [];
		for (const tray of slots) {
			if (!isObject(tray)) continue;
			trays.push(trayOf(tray, `${letter}${num(tray.id) + 1}`));
		}
	});
	const external = raw.vt_tray;
	if (isObject(external) && text(external.tray_type) !== "") trays.push(trayOf(external, "Ext"));
	const hms = Array.isArray(raw.hms) ? (raw.hms as unknown[]) : [];
	const alerts = hms.flatMap((one) => {
		if (!isObject(one)) return [];
		const attr = num(one.attr) >>> 0;
		const code = num(one.code) >>> 0;
		const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
		const a = hex(attr);
		const c = hex(code);
		return [`HMS_${a.slice(0, 4)}_${a.slice(4)}_${c.slice(0, 4)}_${c.slice(4)}`];
	});
	return {
		link: before.link === "offline" ? "online" : before.link,
		problem: "",
		state: text(raw.gcode_state),
		job: text(raw.subtask_name),
		percent: num(raw.mc_percent),
		layer: num(raw.layer_num),
		layers: num(raw.total_layer_num),
		remaining: num(raw.mc_remaining_time),
		nozzle: round(num(raw.nozzle_temper)),
		nozzleTarget: round(num(raw.nozzle_target_temper)),
		bed: round(num(raw.bed_temper)),
		bedTarget: round(num(raw.bed_target_temper)),
		chamber: round(num(raw.chamber_temper)),
		trays,
		light: (Array.isArray(raw.lights_report) ? (raw.lights_report as unknown[]) : []).some(
			(one) => isObject(one) && one.node === "chamber_light" && one.mode === "on",
		),
		camera: text((isObject(raw.ipcam) ? raw.ipcam : {}).rtsp_url).startsWith("rtsp"),
		alerts,
		updatedAt: Date.now() as PrinterStatus["updatedAt"],
	};
}

function round(n: number): number {
	return Math.round(n * 10) / 10;
}

function trayOf(tray: Record<string, unknown>, slot: string): Tray {
	const color = text(tray.tray_color);
	return {
		slot,
		color: color.length >= 6 ? `#${color.slice(0, 6).toUpperCase()}` : "",
		material: text(tray.tray_type),
		name: text(tray.tray_sub_brands),
		profile: text(tray.tray_info_idx),
		remain: tray.remain === undefined ? -1 : num(tray.remain),
	};
}
