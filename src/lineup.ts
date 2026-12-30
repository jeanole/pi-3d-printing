// A project's printers on the server: the lineup its 3D Printers thing keeps (printer profiles, each an owned printer's
// or one alone), joined with the owned printers' setup and live status (`Printers`). A lineup never changed shows every
// printer this Pi owns, by ids of their serials, kept when it is first changed: a project made before projects had
// lineups keeps its printer.

import { arr, bool, type Ctx, type FacetHost, obj, type PiRoamPrincipal, str } from "@earendil-works/pi-roam/v1";
import {
	type OwnedPrinter,
	PrinterEntry,
	type PrinterStatus,
	ProjectPrinter,
	type WorkshopId,
	WorkshopKind,
} from "./contract.ts";
import { printingPlugin } from "./plugin.ts";
import { OFFLINE, Printers } from "./printer.ts";

/** A project's lineup: its printers, and whether it was ever changed (else: every owned printer). */
export type Lineup = { readonly printers: readonly PrinterEntry[]; readonly changed: boolean };

/** Every 3D Printers thing's lineup. */
export const LineupValue = printingPlugin.thingValue(WorkshopKind, "lineup", {
	version: 1,
	schema: obj({ printers: arr(PrinterEntry), changed: bool() }),
	empty: { printers: [], changed: false },
});

/** An owned printer as a lineup's entry: its name, its model's profile, an id of its serial. */
function entryOf(owned: OwnedPrinter): PrinterEntry {
	return {
		id: `owned-${owned.config.serial}`,
		name: owned.config.name,
		machine: owned.config.machine,
		process: "",
		volume: owned.config.volume,
		serial: owned.config.serial,
	};
}

/** `lineup`'s entries: its own once changed, else every owned printer's. */
export function entriesOf(lineup: Lineup, owned: readonly OwnedPrinter[]): PrinterEntry[] {
	return lineup.changed ? [...lineup.printers] : owned.map(entryOf);
}

/** The project's printers as everyone sees them: each entry with its owned printer's address and status. */
export function projectPrinters(lineup: Lineup, owned: readonly OwnedPrinter[]): ProjectPrinter[] {
	return entriesOf(lineup, owned).map((entry) => {
		const mine = entry.serial === "" ? undefined : owned.find((o) => o.config.serial === entry.serial);
		const status: PrinterStatus =
			mine?.status ?? (entry.serial === "" ? OFFLINE : { ...OFFLINE, problem: "This Pi doesn't own it any more" });
		return {
			...entry,
			machine: entry.machine || mine?.config.machine || "",
			volume: entry.volume.length === 3 ? entry.volume : (mine?.config.volume ?? []),
			owned: entry.serial !== "",
			host: mine?.config.host ?? "",
			model: mine?.config.model ?? "",
			code: mine?.config.code ?? "none",
			status,
		};
	});
}

/** Printer `which` of `printers`: by id, else by name (any case); none asked: the first owned one, else the first. */
export function pick(printers: readonly ProjectPrinter[], which: string | undefined): ProjectPrinter | undefined {
	if (which === undefined || which === "") return printers.find((p) => p.owned) ?? printers[0];
	const lower = which.toLowerCase();
	return printers.find((p) => p.id === which) ?? printers.find((p) => p.name.toLowerCase() === lower);
}

/** One project's printers, for server code of other kinds (a model slicing for one): `workshop` is the thing's id. */
export const ProjectPrinters = printingPlugin.local("project-printers", {
	version: 1,
	params: { workshop: str() },
	members: { printers: arr(ProjectPrinter) },
});

/** Serves `ProjectPrinters` on `host`. */
export function serveProjectPrinters(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(ProjectPrinters, ({ workshop }, self) => {
		const lineup = LineupValue.at(self, workshop as WorkshopId);
		const owned = self.get(Printers, {}).owned;
		return {
			printers: self.derive([lineup.value, owned], ([l, o]) => projectPrinters(l, o.printers)),
		};
	});
}

/** Changes a lineup with `fn` of its entries (taking the owned printers in first when it was never changed). */
export function changeLineup(
	lineup: { update(fn: (current: Lineup) => Lineup, ctx: Ctx<PiRoamPrincipal>): Promise<null> },
	owned: readonly OwnedPrinter[],
	fn: (entries: PrinterEntry[]) => PrinterEntry[],
	ctx: Ctx<PiRoamPrincipal>,
): Promise<null> {
	return lineup.update((current) => ({ printers: fn(entriesOf(current, owned)), changed: true }), ctx);
}
