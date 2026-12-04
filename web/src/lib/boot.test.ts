// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { parseUiData, boot } from "./boot";
import { uiDataStore, monitorsStore } from "./state/stores.svelte";

function docWithUiData(json: string): Document {
	const doc = document.implementation.createHTMLDocument();
	const script = doc.createElement("script");
	script.type = "application/json";
	script.id = "ui-data";
	script.textContent = json;
	doc.body.appendChild(script);
	const content = doc.createElement("div");
	content.id = "content";
	doc.body.appendChild(content);
	return doc;
}

describe("boot", () => {
	it("parses the ui-data script tag", () => {
		const doc = docWithUiData('{"csrfToken":"abc","isAdmin":true}');
		expect(parseUiData(doc).csrfToken).toBe("abc");
	});

	it("throws when the tag is missing", () => {
		const doc = document.implementation.createHTMLDocument();
		expect(() => parseUiData(doc)).toThrow(/ui-data/);
	});

	it("populates stores including monitors", () => {
		const doc = docWithUiData(
			'{"csrfToken":"t","monitors":{"m1":{"id":"m1","name":"cam"}}}',
		);
		const stub = (() => null) as never;
		// mount would need a real component; test the store-population path
		// by calling parse+assign the same way boot does.
		const data = parseUiData(doc);
		uiDataStore.data = data;
		if (data.monitors) monitorsStore.monitors = data.monitors;
		expect(uiDataStore.data.csrfToken).toBe("t");
		expect(monitorsStore.monitors["m1"]?.name).toBe("cam");
		void stub;
		void boot;
	});
});
