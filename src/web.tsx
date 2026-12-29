// The 3D Printing plugin's web facet: the workshop's and the model's views, models as mentions, pins in transcripts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { BuildIcon, ShapesIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { thingMention } from "@earendil-works/pi-roam/v1/web/mentions";
import { entryRenderer } from "@earendil-works/pi-roam/v1/web/transcript";
import { ModelKind, ModelView, PinSent, WorkshopKind, WorkshopView } from "./contract.ts";
import { messages } from "./messages.ts";
import { MODEL_READ, ModelScreen } from "./model-view.tsx";
import { PinSentBody } from "./pin-row.tsx";
import { WORKSHOP_READ, WorkshopScreen } from "./workshop-view.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, WorkshopKind, {
		title: messages.message("workshopTitle"),
		icon: BuildIcon,
		views: [
			{
				id: WorkshopView,
				title: messages.message("workshopView"),
				area: "main",
				component: WorkshopScreen,
				read: WORKSHOP_READ,
			},
		],
	});
	thingPage(self, ModelKind, {
		title: messages.message("modelTitle"),
		icon: ShapesIcon,
		views: [
			{
				id: ModelView,
				title: messages.message("modelView"),
				area: "main",
				component: ModelScreen,
				read: MODEL_READ,
				keepMounted: true,
			},
		],
	});
	thingMention(self, ModelKind, { title: messages.message("modelTitle"), icon: ShapesIcon });
	entryRenderer(self, PinSent, PinSentBody);
	self.contribute(Translations, messages.translations);
});
