// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/svelte";
import App from "./App.svelte";
import { monitorsStore, uiDataStore } from "../lib/state/stores.svelte";

function seed(isAdmin: boolean) {
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin,
		monitorsInfo: {},
	};
	monitorsStore.monitors = {};
}

beforeEach(() => {
	monitorsStore.monitors = {};
	uiDataStore.data = undefined;
});

describe("settings shell", () => {
	it("non-admin renders the admin-required notice, no tabs", () => {
		seed(false);
		render(App);
		expect(screen.getByText(/admin account/)).toBeTruthy();
		expect(document.querySelector(".settings-tabs")).toBeNull();
	});

	it("admin sees the three tabs with monitors active", () => {
		seed(true);
		render(App);
		expect(screen.getByRole("button", { name: "monitors" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "groups" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "accounts" })).toBeTruthy();
		expect(document.querySelector(".settings-tab.tab-active")?.textContent).toBe("monitors");
	});

	it("tab click switches the active tab", async () => {
		seed(true);
		render(App);
		await fireEvent.click(screen.getByRole("button", { name: "groups" }));
		expect(document.querySelector(".settings-tab.tab-active")?.textContent).toBe("groups");
	});
});
