// A pin sent to the agent of the session the model lives in, by the person who put it (as the HTML widgets' sends):
// placed through the sessions plugin's `SessionControl` as an input of the plugin's own entry kind (`PinSent`), which
// its renderer draws; the model reads the person's sender block, then the pin in a `model-pin` block.

import {
	type Ctx,
	forbidden,
	type Host,
	invalid,
	type KindName,
	type PiRoamPrincipal,
	sessionOf,
	until,
	type Watchable,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type ModelId, type Pin, PinSent, type PinSentData } from "./contract.ts";

export type PinTarget = {
	readonly host: Pick<Host<PiRoamPrincipal>, "root">;
	readonly workspace: WorkspaceId;
	readonly model: ModelId;
	readonly given: Watchable<Readonly<Record<string, { readonly depth: number; readonly name: string }>>>;
	readonly place: Watchable<KindName | null>;
};

export async function sendPin(
	{ host, workspace, model, given, place }: PinTarget,
	pin: Pin,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	const principal = ctx.principal;
	if (principal?.kind !== "person") throw forbidden("printing: only a person's pin is sent");
	const answers = await until(given, () => true, ctx);
	const answer = Object.hasOwn(answers, model) ? answers[model] : undefined;
	if (answer === undefined || (await until(place, () => true, ctx)) !== SessionWorkspace.name)
		throw invalid("args", "printing: this model is seen from no session");
	const session = sessionOf(workspace);
	const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(principal) });
	try {
		const now = await until(access.answer, (one) => one !== undefined, ctx);
		if (now?.ticks.includes("send") !== true) throw forbidden("printing: you may not send to this session's agent");
		const at = pin.at.map((n) => Math.round(n * 10) / 10);
		const data: PinSentData = { model, name: answer.name, id: pin.id, text: pin.text, at, color: pin.color };
		const said =
			`<model-pin model="${model}" name="${escaped(answer.name)}" pin="${pin.id}" at="${at.join(",")}" color="${pin.color}">` +
			`${escaped(pin.text)}</model-pin>\n(at: mm in the preview's frame, centered in x and y, z up from the plate)`;
		await host.root(
			async (root) =>
				(await root.get(SessionControl, { session })).send(
					{
						text: said,
						author: { kind: "person", person: principal.person, name: principal.name },
						entry: { kind: PinSent.kind, data },
						requestId: `${model}:${pin.id}`,
						whenBusy: "followUp",
					},
					root,
				),
			ctx,
		);
	} finally {
		access.release();
	}
}

function escaped(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
