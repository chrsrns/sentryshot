// SPDX-License-Identifier: GPL-2.0-or-later

import { registerMonitorSection } from "../../lib/pluginapi";
import ObjectDetectionSection from "./ObjectDetectionSection.svelte";
import type { Monitor } from "../../lib/wire-types";

registerMonitorSection({
	plugin: "object_detection",
	title: "Object detection",
	ownedPaths: [["objectDetection"]],
	component: ObjectDetectionSection,
	validate: (form: Monitor) => {
		const od = form.objectDetection as { feedRate?: number; duration?: number } | undefined;
		if (od === undefined) return undefined;
		if (typeof od.feedRate === "number" && od.feedRate < 0) {
			return "feed rate must be positive";
		}
		if (typeof od.duration === "number" && od.duration < 0) {
			return "trigger duration must be positive";
		}
		return undefined;
	},
});
