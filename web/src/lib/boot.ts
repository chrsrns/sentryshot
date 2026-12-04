// SPDX-License-Identifier: GPL-2.0-or-later

// Page boot: parse the server-rendered #ui-data json into the stores,
// then mount the page component. Mirrors the vanilla init(uiData)
// contract — the tpl script tag is the single bootstrap channel.

import { mount } from "svelte";
import type { Component } from "svelte";
import { uiDataStore, monitorsStore } from "./state/stores.svelte";
import type { UiData } from "./wire-types";

export function parseUiData(doc: Document): UiData {
	const elem = doc.getElementById("ui-data");
	if (!elem?.textContent) {
		throw new Error("ui-data script tag missing — server bootstrap broken");
	}
	return JSON.parse(elem.textContent) as UiData;
}

export function boot(
	app: Component,
	doc: Document = document,
	target?: Element,
): void {
	const data = parseUiData(doc);
	uiDataStore.data = data;
	if (data.monitors) {
		monitorsStore.monitors = data.monitors;
	}
	mount(app, { target: target ?? doc.getElementById("content") ?? doc.body });
}
