// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/svelte";
import Chrome from "./Chrome.svelte";
import type { UiData } from "../lib/wire-types";

function mqStub() {
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: query.includes("width") ? true : false,
		media: query,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
	}));
}

function uiData(overrides: Record<string, unknown> = {}): UiData {
	return {
		csrfToken: "t",
		currentPage: "live",
		isAdmin: true,
		...overrides,
	} as UiData;
}

describe("logout control", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
		history.replaceState(null, "");
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("renders iff uiData.logout truthy", () => {
		mqStub();
		const { unmount } = render(Chrome, { uiData: uiData() });
		expect(screen.queryByRole("link", { name: /logout/i })).toBeNull();
		unmount();
		render(Chrome, { uiData: uiData({ logout: true }) });
		expect(screen.getByRole("link", { name: /logout/i })).toBeTruthy();
	});

	it("two-step arm: first click arms, does not navigate", async () => {
		mqStub();
		render(Chrome, { uiData: uiData({ logout: true }) });
		const btn = screen.getByRole("link", { name: /logout/i });
		btn.click();
		await new Promise((r) => setTimeout(r, 20));
		// Armed state — button now reads as confirmation.
		expect(screen.getByRole("link", { name: /confirm/i })).toBeTruthy();
		expect(window.location.pathname).not.toBe("/logout");
	});

	it("control is a real anchor to logout, armed click passes through", async () => {
		mqStub();
		render(Chrome, { uiData: uiData({ logout: true }) });
		const link = screen.getByRole("link", { name: /logout/i });
		expect(link.getAttribute("href")).toBe("logout");
		// First click: prevented, arms.
		const ev1 = new MouseEvent("click", { bubbles: true, cancelable: true });
		link.dispatchEvent(ev1);
		expect(ev1.defaultPrevented).toBe(true);
		await new Promise((r) => setTimeout(r, 20));
		// Armed second click: not prevented — real navigation passes through.
		const armed = screen.getByRole("link", { name: /confirm/i });
		const ev2 = new MouseEvent("click", { bubbles: true, cancelable: true });
		armed.dispatchEvent(ev2);
		expect(ev2.defaultPrevented).toBe(false);
	});

	it("arm times out back to disarmed", async () => {
		vi.useFakeTimers();
		mqStub();
		render(Chrome, { uiData: uiData({ logout: true }) });
		screen.getByRole("link", { name: /logout/i }).click();
		await vi.advanceTimersByTimeAsync(20);
		expect(screen.getByRole("link", { name: /confirm/i })).toBeTruthy();
		await vi.advanceTimersByTimeAsync(4000);
		expect(screen.queryByRole("link", { name: /confirm/i })).toBeNull();
		vi.useRealTimers();
	});
});
