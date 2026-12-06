// SPDX-License-Identifier: GPL-2.0-or-later

// Chrome boot: parse the server-rendered #ui-data bootstrap itself
// (⊥ window.uiData — page-module init order is tpl-dependent), mount the
// chrome shell, then adopt the server-rendered #content subtree into the
// shell's content slot. Pre-cutover the tpls still render the checkbox
// chrome — its presence means stay inert so dual chrome never co-exists.

import { mount } from "svelte";
import { parseUiData } from "../lib/boot";
import Chrome from "./Chrome.svelte";
import chromeCss from "./chrome.css?raw";

export function bootChrome(doc: Document = document): boolean {
	// Pre-cutover inertness: tpl checkbox chrome still owns the layout.
	if (doc.getElementById("sidebar-checkbox")) {
		return false;
	}
	// Validate the bootstrap before mutating anything — a missing ui-data
	// tag means the server shell is broken, fail loud and early.
	const uiData = parseUiData(doc);
	// The server titlecases currentPage for display; chrome internals
	// (nav comparison, options-registry keys) use lowercase uniformly.
	uiData.currentPage = uiData.currentPage.toLowerCase();

	const root = doc.createElement("div");
	root.id = "chrome-root";
	doc.body.prepend(root);
	mount(Chrome, { target: root, props: { uiData } });

	// DOM adoption: move (not copy) the server-rendered content subtree
	// into the chrome layout. The slot renders zero svelte-managed
	// children so reconciliation never touches the adopted node.
	const slot = root.querySelector(".chrome-content-slot");
	const content = doc.getElementById("content");
	if (slot && content) {
		slot.appendChild(content);
	}
	return true;
}

if (typeof window !== "undefined" && import.meta.env?.MODE !== "test") {
	// Lane stylesheet travels inside the single-file bundle — injected as
	// a <style> element rather than emitted as a separate asset (same
	// pattern as the settings lane).
	const style = document.createElement("style");
	style.textContent = chromeCss;
	document.head.appendChild(style);
	bootChrome();
}
