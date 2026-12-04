// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { render, screen, fireEvent } from "@testing-library/svelte";
import CollapsibleSection from "./CollapsibleSection.svelte";
import Modal from "./Modal.svelte";
import DirtyBar from "./DirtyBar.svelte";
import { createRawSnippet, tick } from "svelte";

const body = createRawSnippet(() => ({
	render: () => "<span>body-content</span>",
}));

describe("CollapsibleSection", () => {
	it("toggles body on header click", async () => {
		render(CollapsibleSection, { props: { title: "General", children: body } });
		const btn = screen.getByText("General");
		expect(document.querySelector(".section-body")).toBeNull();
		await fireEvent.click(btn);
		expect(document.querySelector(".section-body")).not.toBeNull();
	});
});

describe("Modal", () => {
	it("close button fires onclose", async () => {
		let closed = false;
		render(Modal, {
			props: { title: "t", onclose: () => (closed = true), children: body },
		});
		await fireEvent.click(document.querySelector(".modal-close") as Element);
		expect(closed).toBe(true);
	});

	it("escape fires onclose", async () => {
		let closed = false;
		render(Modal, {
			props: { title: "t", onclose: () => (closed = true), children: body },
		});
		await fireEvent.keyDown(window, { key: "Escape" });
		await tick();
		expect(closed).toBe(true);
	});
});

describe("DirtyBar", () => {
	it("renders disabled buttons when clean", () => {
		render(DirtyBar, { props: { count: 0, onsave: () => {}, ondiscard: () => {} } });
		expect(document.querySelector(".dirty-bar")).not.toBeNull();
		expect(document.querySelector(".dirty-save")).toHaveProperty("disabled", true);
	});

	it("shows count and wires buttons", async () => {
		let saved = false;
		let discarded = false;
		render(DirtyBar, {
			props: {
				count: 3,
				onsave: () => (saved = true),
				ondiscard: () => (discarded = true),
			},
		});
		expect(screen.getByText("3 unsaved changes")).toBeTruthy();
		await fireEvent.click(screen.getByText(/Save/));
		expect(saved).toBe(true);
		await fireEvent.click(screen.getByText("Discard"));
		expect(discarded).toBe(true);
	});

	it("buttons disable during save flight", () => {
		render(DirtyBar, {
			props: { count: 1, disabled: true, onsave: () => {}, ondiscard: () => {} },
		});
		expect((screen.getByText(/Save/) as HTMLButtonElement).disabled).toBe(true);
	});
});
