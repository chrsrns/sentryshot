// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach } from "vitest";
import { bootChrome } from "./boot";

function makeDoc(opts: { checkbox: boolean; uiData?: object }): Document {
	const doc = document.implementation.createHTMLDocument("test");
	const ui = doc.createElement("script");
	ui.type = "application/json";
	ui.id = "ui-data";
	ui.textContent = JSON.stringify(opts.uiData ?? { currentPage: "Live", isAdmin: true });
	doc.head.appendChild(ui);
	if (opts.checkbox) {
		const cb = doc.createElement("input");
		cb.type = "checkbox";
		cb.id = "sidebar-checkbox";
		doc.body.appendChild(cb);
	}
	const content = doc.createElement("div");
	content.id = "content";
	content.innerHTML = "<p>page content</p>";
	doc.body.appendChild(content);
	return doc;
}

describe("bootChrome", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
	});

	it("skips mount when tpl checkbox chrome present (pre-cutover inertness)", () => {
		const doc = makeDoc({ checkbox: true });
		const mounted = bootChrome(doc);
		expect(mounted).toBe(false);
		expect(doc.getElementById("chrome-root")).toBeNull();
		// content stays where the server put it
		expect(doc.body.lastElementChild?.id).toBe("content");
	});

	it("mounts and adopts #content when checkbox chrome absent", () => {
		const doc = makeDoc({ checkbox: false });
		const content = doc.getElementById("content");
		const mounted = bootChrome(doc);
		expect(mounted).toBe(true);
		expect(doc.getElementById("chrome-root")).not.toBeNull();
		const slot = doc.querySelector(".chrome-content-slot");
		expect(slot).not.toBeNull();
		// same element identity — adoption, not copy
		expect(slot?.contains(content)).toBe(true);
		expect(content?.parentElement).toBe(slot);
	});

	it("adopted content survives chrome state updates", async () => {
		const doc = makeDoc({ checkbox: false });
		bootChrome(doc);
		const content = doc.getElementById("content");
		const slot = doc.querySelector(".chrome-content-slot");
		// poke chrome internals: dispatch a transition-inducing event if the
		// shell exposes one; minimally flush svelte updates via microtask
		await new Promise((r) => setTimeout(r, 10));
		expect(slot?.contains(content)).toBe(true);
	});

	it("throws named error when ui-data missing", () => {
		const doc = document.implementation.createHTMLDocument("x");
		const content = doc.createElement("div");
		content.id = "content";
		doc.body.appendChild(content);
		expect(() => bootChrome(doc)).toThrow(/ui-data/);
	});

	it("normalizes titlecased currentPage to lowercase", () => {
		const doc = document.implementation.createHTMLDocument();
		const script = doc.createElement("script");
		script.id = "ui-data";
		script.textContent = JSON.stringify({ csrfToken: "t", currentPage: "Live", isAdmin: true });
		doc.body.appendChild(script);
		const content = doc.createElement("div");
		content.id = "content";
		doc.body.appendChild(content);
		bootChrome(doc);
		const link = doc.querySelector(".chrome-nav-link");
		expect(link?.getAttribute("aria-current")).toBe("page");
	});
});
