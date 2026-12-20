// Where the plugin keeps its files on This device: the printer's setup and one folder per model (its source as a file,
// its render, its project and its slice), and the toolkit that makes them (`toolkit/printing.py`, run with python3).

import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";

/** The plugin's data folder. */
export const DATA_DIR = path.join(homedir(), ".local", "share", "pi-3d-printing");

/** Model `thing`'s folder. */
export function modelDir(thing: string): string {
	return path.join(DATA_DIR, "models", thing.replace(/[^A-Za-z0-9_-]/g, "_"));
}

export async function ensureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
}

/** What the toolkit answers: `ok` and the command's fields, or `ok: false` and why. */
export type ToolkitAnswer = { readonly ok: boolean; readonly error?: string; readonly [key: string]: unknown };

/** A PATH that finds OpenSCAD and Homebrew's tools even when the server started without a login shell. */
const PATH = [process.env.PATH ?? "", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":");

/** Runs the toolkit's `command` with `args`; answers its JSON (a failure to run is an answer too). */
export function toolkit(command: string, args: readonly string[], timeoutMs = 600_000): Promise<ToolkitAnswer> {
	return new Promise((resolve) => {
		execFile(
			"python3",
			[pluginFile("toolkit/printing.py"), command, ...args],
			{ timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PATH } },
			(error, stdout, stderr) => {
				const line = stdout.trim().split("\n").pop() ?? "";
				try {
					resolve(JSON.parse(line) as ToolkitAnswer);
				} catch {
					resolve({
						ok: false,
						error: (error?.message ?? "") + (stderr ? `\n${stderr.slice(-2000)}` : "") || "no answer",
					});
				}
			},
		);
	});
}
