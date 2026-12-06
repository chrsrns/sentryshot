// SPDX-License-Identifier: GPL-2.0-or-later

// Logs lane boot — mounts the logs app into the chrome content slot.
// Content adoption: chrome boot has already moved the server-rendered
// #content into the svelte shell; the lane clears it and mounts.

import { mount } from "svelte";
import LogsApp from "./LogsApp.svelte";
import { parseUiData } from "../lib/boot";
// oxlint-disable-next-line no-unused-vars
import css from "./logs.css?raw";

const style = document.createElement("style");
style.textContent = css;
document.head.appendChild(style);

function boot() {
	const content = document.getElementById("content");
	if (!content) return;
	const uiData = parseUiData(document);
	content.innerHTML = "";
	mount(LogsApp, {
		target: content,
		props: { uiData },
	});
}

if (document.readyState === "loading") {
	document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
	boot();
}
