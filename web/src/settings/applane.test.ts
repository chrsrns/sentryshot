// SPDX-License-Identifier: GPL-2.0-or-later

// Lane class publication on the settings root: width mode and coarse
// pointer modality map to exactly-one lane-* class plus lane-touch.

import { describe, expect, it, beforeEach, vi } from "vitest";
import { render } from "@testing-library/svelte";
import { tick } from "svelte";
import App from "./App.svelte";
import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
import { laneMode, coarsePointer } from "../lib/lanewidth.svelte";

function seedAdmin() {
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin: true,
		monitorsInfo: {},
		monitorGroups: {},
	};
	monitorsStore.monitors = {};
}

function stubMatchMedia(matches: boolean) {
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches,
		media: query,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		onchange: undefined,
		dispatchEvent: () => false,
	}));
}

beforeEach(() => {
	uiDataStore.data = undefined;
	laneMode.current = "wide";
	coarsePointer.current = false;
	vi.restoreAllMocks();
	stubMatchMedia(false);
});

describe("lane classes", () => {
	it("publishes lane-touch when pointer coarse", async () => {
		seedAdmin();
		// The mount-time watcher republishes from matchMedia, so modality
		// must be mocked at the media-query source, not the state object.
		stubMatchMedia(true);
		render(App);
		await tick();
		const root = document.querySelector(".settings-app")!;
		expect(root.classList.contains("lane-touch")).toBe(true);
	});

	it("omits lane-touch when pointer fine", async () => {
		seedAdmin();
		render(App);
		await tick();
		expect(document.querySelector(".settings-app")!.classList.contains("lane-touch")).toBe(false);
	});

	it("exactly one lane-width class per mode", async () => {
		seedAdmin();
		render(App);
		for (const mode of ["narrow", "medium", "wide"] as const) {
			laneMode.current = mode;
			await tick();
			const root = document.querySelector(".settings-app")!;
			const present = ["lane-narrow", "lane-medium", "lane-wide"].filter((c) =>
				root.classList.contains(c),
			);
			expect(present).toEqual([`lane-${mode}`]);
		}
	});
});
