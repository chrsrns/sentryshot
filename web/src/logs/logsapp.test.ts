// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/svelte";
import LogsApp from "./LogsApp.svelte";
import { formatTimestamp, levelTag } from "./format";
import type { UiData } from "../lib/wire-types";
import type { LogEntry } from "./types";

function entry(time: number, msg: string, level = "info", monitorID?: string): LogEntry {
	return { level, source: "app", message: msg, time, monitorID };
}

function mockFetch(body: (url: string) => unknown) {
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => ({
		status: 200,
		json: async () => body(String(input)),
		text: async () => "",
	} as Response)));
}

function uiData(overrides: Record<string, unknown> = {}): UiData {
	return {
		csrfToken: "t",
		currentPage: "logs",
		isAdmin: true,
		tz: "UTC",
		logSources: ["app", "auth"],
		monitorsInfo: { cam1: { name: "FrontDoor" } },
		...overrides,
	} as unknown as UiData;
}

describe("format", () => {
	it("levelTag maps known levels and falls through unknown", () => {
		expect(levelTag("error")).toBe("[ERROR]");
		expect(levelTag("warning")).toBe("[WARNING]");
		expect(levelTag("custom")).toBe("[custom]");
	});

	it("formatTimestamp produces YY-MM-DD_hh:mm:ss in timezone", () => {
		// 2024-01-15T10:30:45Z in microseconds
		const ts = formatTimestamp(1705314645000000, "UTC");
		expect(ts).toBe("2024-01-15_10:30:45");
	});
});

describe("logsapp", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		document.body.innerHTML = "";
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("first render shows entries at narrow width — list-primary", async () => {
		mockFetch((url) => url.includes("query") ? [entry(Date.now() * 1000 - 500, "hello-world")] : []);
		const { container } = render(LogsApp, { uiData: uiData() });
		// No width-dependent hiding — entries surface immediately.
		await vi.advanceTimersByTimeAsync(50);
		expect(container.querySelector(".logs-list")).toBeTruthy();
		await vi.advanceTimersByTimeAsync(500);
		expect(screen.getByText("hello-world")).toBeTruthy();
	});

	it("filter control is one merged component with icon segment leading", async () => {
		mockFetch(() => []);
		const { container } = render(LogsApp, { uiData: uiData() });
		const control = container.querySelector(".logs-filter-control");
		expect(control).toBeTruthy();
		// Icon segment is the first child of the control.
		const first = control?.firstElementChild;
		expect(first?.classList.contains("logs-filter-icon-segment")).toBe(true);
		// All filter segments live inside the single control.
		const segments = control?.querySelectorAll(".logs-chip");
		expect(segments?.length).toBe(3);
	});

	it("every segment of the merged control opens the drawer", async () => {
		mockFetch(() => []);
		const { container } = render(LogsApp, { uiData: uiData() });
		const control = container.querySelector(".logs-filter-control") as HTMLElement;
		for (const btn of control.querySelectorAll("button")) {
			(btn as HTMLButtonElement).click();
			expect(document.querySelector(".filter-drawer")).toBeTruthy();
			// close for next iteration
			document.querySelector<HTMLElement>(".filter-drawer .filter-clear")?.click();
		}
		expect(control.querySelectorAll("button").length).toBeGreaterThanOrEqual(4);
	});

	it("chip label prefixes are separate spans so narrow css can drop them", async () => {
		mockFetch(() => []);
		const { container } = render(LogsApp, { uiData: uiData() });
		const prefixes = container.querySelectorAll(".logs-chip .chip-prefix");
		expect(prefixes.length).toBe(3);
		expect((prefixes[0] as HTMLElement).textContent).toContain("level:");
	});

	it("entries render newest first", async () => {
		const now = Date.now() * 1000;
		mockFetch((url) => url.includes("query")
			? [entry(now - 2000, "older"), entry(now - 1000, "newer")]
			: []);
		const { container } = render(LogsApp, { uiData: uiData() });
		await vi.advanceTimersByTimeAsync(100);
		const msgs = [...container.querySelectorAll(".log-message")].map((e) => e.textContent);
		expect(msgs.indexOf("newer")).toBeLessThan(msgs.indexOf("older"));
	});

	it("level tint class per entry level", async () => {
		mockFetch((url) => url.includes("query") ? [entry(1, "x", "error")] : []);
		const { container } = render(LogsApp, { uiData: uiData() });
		await vi.advanceTimersByTimeAsync(100);
		expect(container.querySelector(".log-tag-error")).toBeTruthy();
	});

	it("escapes markup in messages — renders as text", async () => {
		mockFetch((url) => url.includes("query") ? [entry(1, "<script>alert(1)</script>")] : []);
		const { container } = render(LogsApp, { uiData: uiData() });
		await vi.advanceTimersByTimeAsync(100);
		expect(container.querySelector(".log-message script")).toBeNull();
		expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();
	});

	it("monitor id resolves to name via monitorsInfo", async () => {
		mockFetch((url) => url.includes("query") ? [entry(1, "x", "info", "cam1")] : []);
		render(LogsApp, { uiData: uiData() });
		await vi.advanceTimersByTimeAsync(100);
		expect(screen.getByText(/FrontDoor:/)).toBeTruthy();
	});

	it("unknown monitor id falls back to raw id", async () => {
		mockFetch((url) => url.includes("query") ? [entry(1, "x", "info", "ghost")] : []);
		render(LogsApp, { uiData: uiData() });
		await vi.advanceTimersByTimeAsync(100);
		expect(screen.getByText(/ghost:/)).toBeTruthy();
	});

	it("empty polls are quiet — no error surface", async () => {
		mockFetch(() => []);
		const { container } = render(LogsApp, { uiData: uiData() });
		await vi.advanceTimersByTimeAsync(1000);
		expect(container.querySelectorAll(".log-entry").length).toBe(0);
	});
});
