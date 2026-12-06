// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/svelte";
import Chrome from "./Chrome.svelte";
import type { UiData } from "../lib/wire-types";

function mq(initial: boolean) {
	const listeners: Array<() => void> = [];
	return {
		matches: initial,
		media: "",
		addEventListener(_: string, cb: () => void) {
			listeners.push(cb);
		},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		fire() {
			for (const cb of [...listeners]) cb();
		},
		setMatches(v: boolean) {
			this.matches = v;
			this.fire();
		},
	};
}

let wideMQ: ReturnType<typeof mq>;
let coarseMQ: ReturnType<typeof mq>;

function installMedia(wide: boolean, coarse: boolean) {
	wideMQ = mq(wide);
	coarseMQ = mq(coarse);
	vi.stubGlobal("matchMedia", (query: string) => (query.includes("width") ? wideMQ : coarseMQ));
}

function uiData(overrides: Partial<UiData> = {}): UiData {
	return {
		csrfToken: "t",
		currentPage: "live",
		isAdmin: false,
		...overrides,
	};
}

describe("chrome shell", () => {
	beforeEach(() => {
		localStorage.clear();
		document.body.innerHTML = "";
		history.replaceState(null, "");
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("renders nav landmark with aria-label Main", () => {
		installMedia(true, false);
		render(Chrome, { uiData: uiData() });
		expect(screen.getByRole("navigation", { name: "Main" })).toBeTruthy();
	});

	it("aria-current=page on current page link only", () => {
		installMedia(true, false);
		render(Chrome, { uiData: uiData({ currentPage: "recordings", isAdmin: true }) });
		const rec = screen.getByRole("link", { name: /Recordings/ });
		expect(rec.getAttribute("aria-current")).toBe("page");
		const live = screen.getByRole("link", { name: /Live/ });
		expect(live.getAttribute("aria-current")).toBeNull();
	});

	it("settings and logs hidden for non-admin, shown for admin", () => {
		installMedia(true, false);
		const { unmount } = render(Chrome, { uiData: uiData({ isAdmin: false }) });
		expect(screen.queryByRole("link", { name: /Settings/ })).toBeNull();
		expect(screen.queryByRole("link", { name: /Logs/ })).toBeNull();
		unmount();
		render(Chrome, { uiData: uiData({ isAdmin: true }) });
		expect(screen.getByRole("link", { name: /Settings/ })).toBeTruthy();
		expect(screen.getByRole("link", { name: /Logs/ })).toBeTruthy();
	});

	it("expanded mode shows labels; shell carries mode class", () => {
		installMedia(true, false);
		const { container } = render(Chrome, { uiData: uiData() });
		expect(container.querySelector(".chrome-mode-expanded")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Live" })).toBeTruthy();
	});

	it("rail mode hides labels, keeps icon links", async () => {
		localStorage.setItem("chrome-sidebar-mode", "rail");
		installMedia(true, false);
		const { container } = render(Chrome, { uiData: uiData() });
		expect(container.querySelector(".chrome-mode-rail")).toBeTruthy();
		expect(container.querySelector(".chrome-nav-label")).toBeNull();
		expect(container.querySelectorAll(".chrome-nav-link").length).toBeGreaterThan(0);
	});

	it("narrow renders hamburger and opens overlay drawer on click", async () => {
		installMedia(false, true);
		const { container } = render(Chrome, { uiData: uiData() });
		expect(container.querySelector(".chrome-mode-overlay-closed")).toBeTruthy();
		const burger = screen.getByRole("button", { name: "Open navigation" });
		burger.click();
		await new Promise((r) => setTimeout(r, 20));
		expect(container.querySelector(".chrome-mode-overlay-open")).toBeTruthy();
		const drawer = document.querySelector(".drawer") as HTMLElement;
		expect(drawer.hidden).toBe(false);
	});

	it("narrow topbar shows current page name", () => {
		installMedia(false, true);
		render(Chrome, { uiData: uiData({ currentPage: "logs", isAdmin: true }) });
		expect(screen.getByRole("heading", { name: "Logs" })).toBeTruthy();
	});

	it("crossing to narrow closes overlay and consumes nothing extra", async () => {
		installMedia(false, true);
		const { container } = render(Chrome, { uiData: uiData() });
		screen.getByRole("button", { name: "Open navigation" }).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(container.querySelector(".chrome-mode-overlay-open")).toBeTruthy();
		wideMQ.setMatches(true);
		await new Promise((r) => setTimeout(r, 20));
		expect(container.querySelector(".chrome-mode-expanded")).toBeTruthy();
		// Wide mode renders no drawer branch at all — svelte unmounts it.
		const drawer = document.querySelector(".drawer") as HTMLElement | null;
		expect(drawer === null || drawer.hidden).toBe(true);
	});

	it("content slot offset class switches with mode", async () => {
		installMedia(true, false);
		const { container } = render(Chrome, { uiData: uiData() });
		const shell = container.querySelector(".chrome-shell")!;
		expect(shell.classList.contains("chrome-mode-expanded")).toBe(true);
		screen.getByRole("button", { name: "Collapse sidebar" }).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(shell.classList.contains("chrome-mode-rail")).toBe(true);
	});
});
