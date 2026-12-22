// A pin in a session's transcript (`PinSent`), the body of its message: the model's chip (opening it), the pin's text.

import { thingMentionType } from "@earendil-works/pi-roam/v1/mentions";
import { type EntryRendererProps, MessageMention } from "@earendil-works/pi-roam/v1/web/transcript";
import { useMemo } from "react";
import { ModelKind, type PinSentData } from "./contract.ts";
import styles from "./printing.module.css";

const MODEL_MENTION = thingMentionType(ModelKind).name;

export function PinSentBody({ entry, session }: EntryRendererProps<PinSentData>) {
	const { model, name, text, color } = entry.data;
	const subject = useMemo(() => ({ workspace: session, thing: model }), [session, model]);
	return (
		<div className={styles.pinSent}>
			<div className={styles.pinSentFrom}>
				<span className={styles.pinDot} style={{ background: color || undefined }} />
				<MessageMention label={name} subject={subject} type={MODEL_MENTION} />
			</div>
			<div>{text}</div>
		</div>
	);
}
