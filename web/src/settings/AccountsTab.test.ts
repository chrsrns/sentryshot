// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import AccountsTab from "./AccountsTab.svelte";
import { uiDataStore } from "../lib/state/stores.svelte";

function seed() {
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin: true,
		monitorsInfo: {},
		accounts: {
			a1: { id: "a1", username: "zoe", isAdmin: false },
			a2: { id: "a2", username: "amy", isAdmin: true },
		},
	};
}

beforeEach(() => {
	vi.unstubAllGlobals();
	uiDataStore.data = undefined;
});

describe("AccountsTab", () => {
	it("rows sorted by username with admin badge", () => {
		seed();
		render(AccountsTab);
		const names = [...document.querySelectorAll(".row-name")].map((e) => e.textContent);
		expect(names).toEqual(["amy", "zoe"]);
		expect(screen.getByText("admin")).toBeTruthy();
	});

	it("edit PUTs expect=update, empty password stripped", async () => {
		seed();
		const f = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
		vi.stubGlobal("fetch", f);
		render(AccountsTab);
		await fireEvent.click(screen.getByText("zoe"));
		const input = document.querySelector(".detail-pane input[type=text]") as HTMLInputElement;
		await fireEvent.input(input, { target: { value: "zoey" } });
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		await waitFor(() => {
			const put = f.mock.calls.find((c) => (c[1]?.method ?? "") === "put");
			expect(String(put?.[0])).toContain("expect=update");
			const body = JSON.parse(put![1]!.body as string);
			expect(body.username).toBe("zoey");
			expect(body.plainPassword).toBeUndefined();
		});
	});

	it("create flow PUTs expect=create", async () => {
		seed();
		const f = vi.fn().mockResolvedValue(new Response("", { status: 201 }));
		vi.stubGlobal("fetch", f);
		render(AccountsTab);
		await fireEvent.input(screen.getByPlaceholderText("new username"), { target: { value: "newbie" } });
		await fireEvent.click(screen.getByRole("button", { name: "+ Add" }));
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		await waitFor(() => {
			const put = f.mock.calls.find((c) => (c[1]?.method ?? "") === "put");
			expect(String(put?.[0])).toContain("expect=create");
		});
	});

	it("delete flow requires confirm", async () => {
		seed();
		const f = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
		vi.stubGlobal("fetch", f);
		render(AccountsTab);
		await fireEvent.click(screen.getByText("zoe"));
		await fireEvent.click(screen.getByRole("button", { name: "Delete" }));
		await fireEvent.click(screen.getByRole("button", { name: "confirm" }));
		await waitFor(() => expect(screen.queryByText("zoe")).toBeNull());
	});
});
