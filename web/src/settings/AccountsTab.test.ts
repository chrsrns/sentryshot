// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import AccountsTab from "./AccountsTab.svelte";
import { uiDataStore } from "../lib/state/stores.svelte";

const ACCOUNTS = {
	a1: { id: "a1", username: "zoe", isAdmin: false },
	a2: { id: "a2", username: "amy", isAdmin: true },
};

function seed() {
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin: true,
		monitorsInfo: {},
	};
}

function mockAccountsFetch(handler?: (url: string, init?: RequestInit) => Response | undefined) {
	const f = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
		const method = init?.method ?? "get";
		if (method === "get" && url.includes("api/accounts")) {
			return Promise.resolve(new Response(JSON.stringify(ACCOUNTS), { status: 200 }));
		}
		if (handler) {
			const custom = handler(url, init);
			if (custom !== undefined) return Promise.resolve(custom);
		}
		return Promise.resolve(new Response("", { status: 200 }));
	});
	vi.stubGlobal("fetch", f);
	return f;
}

beforeEach(() => {
	vi.unstubAllGlobals();
	uiDataStore.data = undefined;
});

describe("AccountsTab", () => {
	it("rows sorted by username with admin badge", async () => {
		seed();
		mockAccountsFetch();
		render(AccountsTab);
		await waitFor(() => {
			const names = [...document.querySelectorAll(".row-name")].map((e) => e.textContent);
			expect(names).toEqual(["amy", "zoe"]);
		});
		expect(screen.getByText("admin")).toBeTruthy();
	});

	it("edit PUTs expect=update, empty password stripped", async () => {
		seed();
		const f = mockAccountsFetch();
		render(AccountsTab);
		await waitFor(() => expect(screen.getByText("zoe")).toBeTruthy());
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
		const f = mockAccountsFetch((_url, init) =>
			(init?.method ?? "") === "put" ? new Response("", { status: 201 }) : undefined,
		);
		render(AccountsTab);
		await waitFor(() => expect(screen.getByText("zoe")).toBeTruthy());
		await fireEvent.input(screen.getByPlaceholderText("new username"), { target: { value: "newbie" } });
		await fireEvent.click(screen.getByRole("button", { name: "+ Add" }));
		await fireEvent.input(screen.getByPlaceholderText("required"), { target: { value: "pw" } });
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		await waitFor(() => {
			const put = f.mock.calls.find((c) => (c[1]?.method ?? "") === "put");
			expect(String(put?.[0])).toContain("expect=create");
		});
	});

	it("delete flow requires confirm", async () => {
		seed();
		const f = mockAccountsFetch();
		render(AccountsTab);
		await waitFor(() => expect(screen.getByText("zoe")).toBeTruthy());
		await fireEvent.click(screen.getByText("zoe"));
		await fireEvent.click(screen.getByRole("button", { name: "Delete" }));
		await fireEvent.click(screen.getByRole("button", { name: "confirm" }));
		await waitFor(() => expect(screen.queryByText("zoe")).toBeNull());
	});
});


describe("wire contract", () => {
	it("new account id is exactly 16 chars and password required gate blocks empty", async () => {
		seed();
		const f = mockAccountsFetch();
		render(AccountsTab);
		await waitFor(() => expect(screen.getByText("zoe")).toBeTruthy());
		await fireEvent.input(screen.getByPlaceholderText("new username"), { target: { value: "newbie" } });
		await fireEvent.click(screen.getByText("+ Add"));
		// empty password — save must be blocked client-side, no PUT issued
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		const puts = f.mock.calls.filter((c) => (c[1]?.method ?? "") === "put");
		expect(puts).toEqual([]);
		// set password — now the save PUTs with a 16-char id
		await fireEvent.input(screen.getByPlaceholderText("required"), { target: { value: "pw12345" } });
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		await waitFor(() => {
			const puts2 = f.mock.calls.filter((c) => (c[1]?.method ?? "") === "put");
			expect(puts2.length).toBe(1);
		});
		const body = JSON.parse(f.mock.calls.find((c) => (c[1]?.method ?? "") === "put")![1]!.body as string);
		expect(body.id).toHaveLength(16);
		expect(body.plainPassword).toBe("pw12345");
		expect(body.password).toBeUndefined();
	});
});
