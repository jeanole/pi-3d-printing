// The printer's camera, kept in memory as its newest JPEG frame. Bambu printers have two kinds:
// - An RTSPS stream (X1, H2, H3: LAN Only Liveview on the printer, port 322, user `bblp` and the access code), read by
//   ffmpeg into JPEG frames, two a second at 1024 px wide.
// - JPEG frames over TLS on port 6000 (A1, A1 mini, P1P, P1S): an 80-byte login (user `bblp` and the access code),
//   then each frame as a 16-byte header (its length, little-endian, first) and the JPEG. No ffmpeg needed.
// The camera runs only while someone asks for frames: it stops after `IDLE_MS` without a request.

import { type ChildProcess, spawn } from "node:child_process";
import tls from "node:tls";
import { programEnv } from "./platform.ts";

/** Where a printer's camera is: its RTSPS stream's address with its credentials, or the host of its JPEG stream. */
export type CameraSource =
	| { readonly kind: "rtsp"; readonly url: string }
	| { readonly kind: "jpeg"; readonly host: string; readonly code: string };

const JPEG_PORT = 6000;
/** The largest frame the JPEG stream may announce; anything bigger means the stream is out of step. */
const MAX_FRAME = 8 * 1024 * 1024;

/** A running camera stream: stopped with `stop`. */
type Running = { stop(): void };

const IDLE_MS = 20_000;
/** How long a stream may run without a frame before the camera says the printer sends no video. */
const SILENT_MS = 15_000;
const SILENT =
	"The printer accepts the camera stream but sends no video. Turn LAN Only Liveview off and on on its screen, " +
	"or restart it after the print";

export type Frame = { readonly jpeg: Buffer; readonly at: number };

export class Camera {
	#source: CameraSource | undefined;
	#key = "";
	#process: Running | undefined;
	#frame: Frame | undefined;
	#asked = 0;
	#idle: ReturnType<typeof setInterval> | undefined;
	#problem = "";
	#waiting: ((frame: Frame | undefined) => void)[] = [];

	/** Where the camera is; `undefined` while the printer streams none. */
	set(source: CameraSource | undefined): void {
		const key = source === undefined ? "" : JSON.stringify(source);
		if (key === this.#key) return;
		this.#key = key;
		this.#source = source;
		this.stop();
	}

	get problem(): string {
		return this.#problem;
	}

	/** The newest frame (starting the stream when it isn't running), waiting up to `waitMs` for a first or newer one. */
	async frame(newerThan: number, waitMs = 8_000): Promise<Frame | undefined> {
		this.#asked = Date.now();
		if (this.#source === undefined) return undefined;
		this.#start();
		if (this.#frame !== undefined && this.#frame.at > newerThan) return this.#frame;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.#waiting = this.#waiting.filter((one) => one !== done);
				resolve(this.#frame);
			}, waitMs);
			const done = (frame: Frame | undefined) => {
				clearTimeout(timer);
				resolve(frame);
			};
			this.#waiting.push(done);
		});
	}

	#start(): void {
		if (this.#process !== undefined || this.#source === undefined) return;
		this.#problem = "";
		const started = Date.now();
		const running = this.#source.kind === "rtsp" ? this.#rtsp(this.#source.url) : this.#jpeg(this.#source);
		this.#process = running;
		const silent = setTimeout(() => {
			if (this.#process === running && (this.#frame === undefined || this.#frame.at < started))
				this.#problem = SILENT;
		}, SILENT_MS);
		silent.unref?.();
		this.#idle ??= setInterval(() => {
			if (Date.now() - this.#asked > IDLE_MS) this.stop();
		}, 5_000);
	}

	/** A new frame: kept, and handed to those waiting for one. */
	#got(jpeg: Buffer): void {
		const frame = { jpeg, at: Date.now() };
		this.#frame = frame;
		this.#problem = "";
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const done of waiting) done(frame);
	}

	/** The RTSPS stream, read by ffmpeg. */
	#rtsp(url: string): Running {
		const child: ChildProcess = spawn(
			"ffmpeg",
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-tls_verify",
				"0",
				"-rtsp_transport",
				"tcp",
				"-i",
				url,
				"-vf",
				"fps=2,scale=1024:-2",
				"-q:v",
				"6",
				"-f",
				"image2pipe",
				"-vcodec",
				"mjpeg",
				"-",
			],
			{ env: programEnv(), stdio: ["ignore", "pipe", "pipe"] },
		);
		const running: Running = { stop: () => child.kill("SIGKILL") };
		let buffer = Buffer.alloc(0);
		child.stdout?.on("data", (data: Buffer) => {
			buffer = Buffer.concat([buffer, data]);
			for (;;) {
				const start = buffer.indexOf(Buffer.from([0xff, 0xd8]));
				if (start < 0) {
					buffer = Buffer.alloc(0);
					return;
				}
				const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
				if (end < 0) {
					if (start > 0) buffer = buffer.subarray(start);
					return;
				}
				const jpeg = Buffer.from(buffer.subarray(start, end + 2));
				buffer = buffer.subarray(end + 2);
				this.#got(jpeg);
			}
		});
		let errors = "";
		child.stderr?.on("data", (data: Buffer) => {
			errors = (errors + data.toString("utf8")).slice(-2000);
		});
		child.on("error", (error) => {
			this.#problem = error.message;
		});
		child.on("exit", () => {
			if (this.#process === running) this.#process = undefined;
			if (errors !== "") this.#problem = errors.replaceAll(url, "<camera>").trim().split("\n").pop() ?? "";
		});
		return running;
	}

	/** The JPEG stream on port 6000. */
	#jpeg(source: { readonly host: string; readonly code: string }): Running {
		const login = Buffer.alloc(80);
		login.writeUInt32LE(0x40, 0);
		login.writeUInt32LE(0x3000, 4);
		login.write("bblp", 16, 32, "ascii");
		login.write(source.code, 48, 32, "ascii");
		// The printer's certificate is its own, signed by no authority a computer knows.
		const socket = tls.connect({ host: source.host, port: JPEG_PORT, rejectUnauthorized: false }, () =>
			socket.write(login),
		);
		const running: Running = { stop: () => socket.destroy() };
		let buffer = Buffer.alloc(0);
		socket.on("data", (data: Buffer) => {
			buffer = Buffer.concat([buffer, data]);
			while (buffer.length >= 16) {
				const size = buffer.readUInt32LE(0);
				if (size === 0 || size > MAX_FRAME) {
					this.#problem = "the camera sent a frame that is no picture";
					socket.destroy();
					return;
				}
				if (buffer.length < 16 + size) return;
				const jpeg = Buffer.from(buffer.subarray(16, 16 + size));
				buffer = buffer.subarray(16 + size);
				if (jpeg[0] === 0xff && jpeg[1] === 0xd8) this.#got(jpeg);
			}
		});
		socket.on("error", (error: Error) => {
			this.#problem = `camera: ${error.message}`;
		});
		socket.on("close", () => {
			if (this.#process === running) this.#process = undefined;
		});
		return running;
	}

	stop(): void {
		if (this.#idle !== undefined) clearInterval(this.#idle);
		this.#idle = undefined;
		this.#process?.stop();
		this.#process = undefined;
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const done of waiting) done(this.#frame);
	}
}
