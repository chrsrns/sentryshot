// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/svelte";
import { navigationGuard } from "./navigation-guard.svelte";
import GroupsTab from "../settings/GroupsTab.svelte";
import AccountsTab from "../settings/AccountsTab.svelte";
import { uiDataStore } from "./state/stores.svelte";

describe("navigation guard coverage", () => {
	beforeEach(() => {
		navigationGuard.dirty = false;
		navigationGuard.saving = false;
	});

	it("groups tab publishes dirty state when edits diverge", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
		);
		uiDataStore.data = { csrfToken: "t", monitorsInfo: {}, monitorGroups: {} } as never;
		render(GroupsTab);
		expect(navigationGuard.dirty).toBe(false);
		// add a group — working diverges from loaded
		const input = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>(".group-new-name, input.new-group-name, input[placeholder]");
			expect(el).toBeTruthy();
			return el!;
		});
		input.value = "newgroup";
		await fireEvent.input(input);
		const addBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
			b.textContent?.match(/add|\+/i),
		);
		if (addBtn) await fireEvent.click(addBtn);
		await waitFor(() => expect(navigationGuard.dirty).toBe(true));
	});
});

describe("accounts tab guard", () => {
	beforeEach(() => {
		navigationGuard.dirty = false;
		navigationGuard.saving = false;
	});

	it("publishes dirty when an account edit diverges", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.includes("api/accounts")) {
					return new Response(
						JSON.stringify({ a1: { id: "a1", username: "alpha", isAdmin: false } }),
						{ status: 200 },
					);
				}
				return new Response("x", { status: 404 });
			}),
		);
		uiDataStore.data = {
			csrfToken: "t",
			currentPage: "settings",
			isAdmin: true,
			monitorsInfo: {},
		} as never;
		render(AccountsTab);
		const row = await waitFor(() => {
			const el = [...document.querySelectorAll<HTMLElement>(".master-row")].find((r) =>
				r.textContent?.includes("alpha"),
			);
			expect(el).toBeTruthy();
			return el!;
		});
		await fireEvent.click(row);
		const input = await waitFor(() => {
			const el = [...document.querySelectorAll<HTMLInputElement>("input[type=text]")].find(
				(i) => !i.placeholder && i.value === "alpha",
			);
			expect(el).toBeTruthy();
			return el!;
		});
		expect(navigationGuard.dirty).toBe(false);
		input.value = "changed";
		await fireEvent.input(input);
		await waitFor(() => expect(navigationGuard.dirty).toBe(true));
	});
});
