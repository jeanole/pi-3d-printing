// Where the plugin keeps its files on This device: the printer's setup and one folder per model (its source as a file,
// its render, its project and its slice).

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** The plugin's data folder. */
export const DATA_DIR = path.join(homedir(), ".local", "share", "pi-3d-printing");

/** Model `thing`'s folder. */
export function modelDir(thing: string): string {
	return path.join(DATA_DIR, "models", thing.replace(/[^A-Za-z0-9_-]/g, "_"));
}

export async function ensureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
}
