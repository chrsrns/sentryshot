// SPDX-License-Identifier: GPL-2.0-or-later

import { registerMonitorSection } from "../../lib/pluginapi";
import ThumbScaleSection from "./ThumbScaleSection.svelte";

registerMonitorSection({
	plugin: "thumb_scale",
	title: "Thumbnail scale",
	ownedPaths: [["thumbScale"]],
	component: ThumbScaleSection,
});
