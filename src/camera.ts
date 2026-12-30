// The printer's camera: its RTSPS stream (LAN Only Liveview on the printer, port 322, user `bblp` and the access code)
// read by ffmpeg into JPEG frames, two a second at 1024 px wide, kept in memory (the newest only). ffmpeg runs only
// while someone asks for frames: it stops after `IDLE_MS` without a request.

import { type ChildProcess, spawn } from "node:child_process";

const IDLE_MS = 20_000;
/** How long a stream may run without a frame before the camera says the printer sends no video. */
const SILENT_MS = 15_000;
const SILENT =
	"The printer accepts the camera stream but sends no video. Turn LAN Only Liveview off and on on its screen, " +
	"or restart it after the print";
const PATH = [process.env.PATH ?? "", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":");

export type Frame = { readonly jpeg: Buffer; readonly at: number };

export class Camera {
	#url = "";
	#process: ChildProcess | undefined;
	#frame: Frame | undefined;
	#asked = 0;
	#idle: ReturnType<typeof setInterval> | undefined;
	#problem = "";
	#waiting: ((frame: Frame | undefined) => void)[] = [];

	/** The stream's address with its credentials; `""` while the printer streams none. */
	set(url: string): void {
		if (url === this.#url) return;
		this.#url = url;
		this.stop();
	}

	get problem(): string {
		return this.#problem;
	}

	/** The newest frame (starting the stream when it isn't running), waiting up to `waitMs` for a first or newer one. */
	async frame(newerThan: number, waitMs = 8_000): Promise<Frame | undefined> {
		this.#asked = Date.now();
		if (this.#url === "") return undefined;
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
		if (this.#process !== undefined) return;
		this.#problem = "";
		const child = spawn(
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
				this.#url,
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
			{ env: { ...process.env, PATH }, stdio: ["ignore", "pipe", "pipe"] },
		);
		this.#process = child;
		const started = Date.now();
		const silent = setTimeout(() => {
			if (this.#process === child && (this.#frame === undefined || this.#frame.at < started)) this.#problem = SILENT;
		}, SILENT_MS);
		child.on("exit", () => clearTimeout(silent));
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
				const frame = { jpeg: Buffer.from(buffer.subarray(start, end + 2)), at: Date.now() };
				buffer = buffer.subarray(end + 2);
				this.#frame = frame;
				this.#problem = "";
				const waiting = this.#waiting;
				this.#waiting = [];
				for (const done of waiting) done(frame);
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
			if (this.#process === child) this.#process = undefined;
			if (errors !== "") this.#problem = errors.replaceAll(this.#url, "<camera>").trim().split("\n").pop() ?? "";
		});
		this.#idle ??= setInterval(() => {
			if (Date.now() - this.#asked > IDLE_MS) this.stop();
		}, 5_000);
	}

	stop(): void {
		if (this.#idle !== undefined) clearInterval(this.#idle);
		this.#idle = undefined;
		this.#process?.kill("SIGKILL");
		this.#process = undefined;
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const done of waiting) done(this.#frame);
	}
}
