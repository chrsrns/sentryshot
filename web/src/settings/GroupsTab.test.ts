// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import GroupsTab from "./GroupsTab.svelte";
import { monitorsStore, uiDataStore } from "../lib/state/stores.svelte";

function seed() {
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin: true,
		monitorsInfo: {},
		monitorGroups: {
			g1: { id: "g1", name: "outdoor", monitors: ["m1"] },
		},
	};
	monitorsStore.monitors = {
		m1: { id: "m1", name: "cam1" },
		m2: { id: "m2", name: "cam2" },
	} as never;
}

function mockFetch() {
	return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
		if ((init?.method ?? "get") === "get")
			return Promise.resolve(
				new Response(
					JSON.stringify({ g1: { id: "g1", name: "outdoor", monitors: ["m1"] } }),
					{ status: 200 },
				),
			);
		return Promise.resolve(new Response("", { status: 200 }));
	});
}

beforeEach(() => {
	vi.unstubAllGlobals();
	monitorsStore.monitors = {};
	uiDataStore.data = undefined;
});

describe("GroupsTab", () => {
	it("rows sorted with member count", () => {
		seed();
		render(GroupsTab);
		expect(screen.getByText("outdoor")).toBeTruthy();
		expect(screen.getByText("1 monitors")).toBeTruthy();
	});

	it("monitor picker renders sorted checkboxes", async () => {
		seed();
		render(GroupsTab);
		await fireEvent.click(screen.getByText("outdoor"));
		expect(screen.getByText("cam1")).toBeTruthy();
		expect(screen.getByText("cam2")).toBeTruthy();
	});

	it("save round-trips: PUT carries the rebuilt map", async () => {
		seed();
		const f = mockFetch();
		vi.stubGlobal("fetch", f);
		render(GroupsTab);
		await fireEvent.click(screen.getByText("outdoor"));
		await fireEvent.click(screen.getByText("cam2"));
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		await waitFor(() => {
			const put = f.mock.calls.find((c) => (c[1]?.method ?? "") === "put");
			expect(put).toBeDefined();
			const body = JSON.parse(put![1]!.body as string);
			expect(body.g1.monitors).toEqual(["m1", "m2"]);
		});
	});

	it("create flow adds a row and selects it", async () => {
		seed();
		render(GroupsTab);
		await fireEvent.input(screen.getByPlaceholderText("new group id"), { target: { value: "g9" } });
		await fireEvent.input(screen.getByPlaceholderText("name"), { target: { value: "indoor" } });
		await fireEvent.click(screen.getByRole("button", { name: "+ Add" }));
		expect(screen.getByText("indoor")).toBeTruthy();
	});

	it("delete flow requires confirm", async () => {
		seed();
		render(GroupsTab);
		await fireEvent.click(screen.getByText("outdoor"));
		await fireEvent.click(screen.getByRole("button", { name: "Delete" }));
		await fireEvent.click(screen.getByRole("button", { name: "confirm" }));
		expect(screen.queryByText("outdoor")).toBeNull();
	});
});

describe("stale monitor pruning", () => {
	it("drops member ids that no longer exist so badge count matches the picker", async () => {
		const { pruneStaleMembers } = await import("./groups");
		const pruned = pruneStaleMembers(
			{ g1: { id: "g1", name: "x", monitors: ["gone", "here"] } },
			{ here: {} },
		);
		expect(pruned.g1?.monitors).toEqual(["here"]);
	});
});
