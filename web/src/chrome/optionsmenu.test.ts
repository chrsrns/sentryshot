// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen } from "@testing-library/svelte";
import OptionsMenu from "./OptionsMenu.svelte";
import { newOptionsRegistry } from "./options-registry.svelte";

function item(overrides: Record<string, unknown> = {}) {
	return {
		id: "test-item",
		kind: "action" as const,
		icon: "video",
		label: "Do thing",
		...overrides,
	};
}

describe("options registry", () => {
	it("registers and unregisters per page", () => {
		const reg = newOptionsRegistry();
		expect(reg.itemsFor("live")).toEqual([]);
		const unreg = reg.register("live", item());
		expect(reg.itemsFor("live").length).toBe(1);
		unreg();
		expect(reg.itemsFor("live")).toEqual([]);
	});

	it("rejects duplicate ids on same page", () => {
		const reg = newOptionsRegistry();
		reg.register("live", item());
		expect(() => reg.register("live", item())).toThrow(/test-item/);
	});

	it("same id on different pages is fine", () => {
		const reg = newOptionsRegistry();
		reg.register("live", item());
		expect(() => reg.register("recordings", item())).not.toThrow();
	});
});

describe("options menu component", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
	});

	it("renders nothing when no items registered", () => {
		const reg = newOptionsRegistry();
		const { container } = render(OptionsMenu, { registry: reg, page: "live" });
		expect(container.querySelector(".chrome-options-btn")).toBeNull();
	});

	it("renders button when items exist", () => {
		const reg = newOptionsRegistry();
		reg.register("live", item());
		const { container } = render(OptionsMenu, { registry: reg, page: "live" });
		expect(container.querySelector(".chrome-options-btn")).toBeTruthy();
	});

	it("menu opens on click with icon+label rows", async () => {
		const reg = newOptionsRegistry();
		reg.register("live", item({ label: "Grid up" }));
		render(OptionsMenu, { registry: reg, page: "live" });
		screen.getByRole("button", { name: "Options" }).click();
		await new Promise((r) => setTimeout(r, 20));
		const row = screen.getByRole("menuitem", { name: /Grid up/ });
		expect(row.querySelector("img")).toBeTruthy();
	});

	it("inline state text renders inside row", async () => {
		const reg = newOptionsRegistry();
		reg.register("live", item({ label: "Quality", state: "HD" }));
		render(OptionsMenu, { registry: reg, page: "live" });
		screen.getByRole("button", { name: "Options" }).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.getByRole("menuitem", { name: /Quality HD/ })).toBeTruthy();
	});

	it("action row click invokes callback and closes menu", async () => {
		const reg = newOptionsRegistry();
		let calls = 0;
		reg.register("live", item({ onAction: () => calls++ }));
		render(OptionsMenu, { registry: reg, page: "live" });
		screen.getByRole("button", { name: "Options" }).click();
		await new Promise((r) => setTimeout(r, 20));
		screen.getByRole("menuitem").click();
		await new Promise((r) => setTimeout(r, 20));
		expect(calls).toBe(1);
		expect(screen.queryByRole("menuitem")).toBeNull();
	});

	it("select row opens popover with option list", async () => {
		const reg = newOptionsRegistry();
		reg.register(
			"live",
			item({
				kind: "select",
				label: "Group",
				options: [
					{ value: "a", label: "Alpha" },
					{ value: "b", label: "Beta" },
				],
				state: "a",
			}),
		);
		render(OptionsMenu, { registry: reg, page: "live" });
		screen.getByRole("button", { name: "Options" }).click();
		await new Promise((r) => setTimeout(r, 20));
		screen.getByRole("menuitem", { name: /Group/ }).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.getByRole("menuitem", { name: "Alpha" })).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: "Beta" })).toBeTruthy();
	});

	it("select option selection fires onSelect and closes", async () => {
		const reg = newOptionsRegistry();
		let picked = "";
		reg.register(
			"live",
			item({
				kind: "select",
				label: "Group",
				options: [
					{ value: "a", label: "Alpha" },
					{ value: "b", label: "Beta" },
				],
				onSelect: (v: string) => (picked = v),
			}),
		);
		render(OptionsMenu, { registry: reg, page: "live" });
		screen.getByRole("button", { name: "Options" }).click();
		await new Promise((r) => setTimeout(r, 20));
		screen.getByRole("menuitem", { name: /Group/ }).click();
		await new Promise((r) => setTimeout(r, 20));
		screen.getByRole("menuitem", { name: "Beta" }).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(picked).toBe("b");
		expect(screen.queryByRole("menuitem")).toBeNull();
	});

	it("keyboard: escape closes menu", async () => {
		const reg = newOptionsRegistry();
		reg.register("live", item());
		render(OptionsMenu, { registry: reg, page: "live" });
		screen.getByRole("button", { name: "Options" }).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.getByRole("menuitem")).toBeTruthy();
		const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		document.activeElement!.dispatchEvent(ev);
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.queryByRole("menuitem")).toBeNull();
	});

	it("rows reach 44px when coarse", async () => {
		const reg = newOptionsRegistry();
		reg.register("live", item());
		const { container } = render(OptionsMenu, { registry: reg, page: "live", coarse: true });
		screen.getByRole("button", { name: "Options" }).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(container.ownerDocument.querySelector(".chrome-options-menu.coarse")).toBeTruthy();
	});

	it("unregistration while mounted removes the button", async () => {
		const reg = newOptionsRegistry();
		const unreg = reg.register("live", item());
		const { container } = render(OptionsMenu, { registry: reg, page: "live" });
		expect(container.querySelector(".chrome-options-btn")).toBeTruthy();
		unreg();
		await new Promise((r) => setTimeout(r, 20));
		expect(container.querySelector(".chrome-options-btn")).toBeNull();
	});
});
