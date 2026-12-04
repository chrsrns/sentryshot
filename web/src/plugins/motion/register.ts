// SPDX-License-Identifier: GPL-2.0-or-later

import { registerMonitorSection } from "../../lib/pluginapi";
import MotionSection from "./MotionSection.svelte";
import type { Monitor } from "../../lib/wire-types";

registerMonitorSection({
	plugin: "motion",
	title: "Motion detection",
	ownedPaths: [["motion"]],
	component: MotionSection,
	validate: (form: Monitor) => {
		const m = form.motion as { feedRate?: number; duration?: number } | undefined;
		if (m === undefined) return undefined;
		if (typeof m.feedRate === "number" && (m.feedRate < 0 || m.feedRate > 60)) {
			return "feed rate out of range (0-60)";
		}
		if (typeof m.duration === "number" && m.duration < 0) {
			return "trigger duration must be positive";
		}
		return undefined;
	},
});
