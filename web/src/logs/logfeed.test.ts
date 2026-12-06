// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { newLogFeed } from "./logfeed";
import type { LogEntry } from "./types";

function entry(time: number, msg = "m"): LogEntry {
	return { level: "info", source: "app", message: msg, time };
}

function filters() {
	return { levels: ["error", "warning", "info", "debug"], sources: ["app"], monitors: [] };
}

function mockFetchSequence(handler: (url: string) => { status: number; body: unknown }) {
	const calls: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		const r = handler(url);
		return {
			status: r.status,
			json: async () => r.body,
			text: async () => JSON.stringify(r.body),
		} as Response;
	}));
	return calls;
}

describe("logfeed", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("loader queries backwards with limit 20 and μs time cursor", async () => {
		const calls = mockFetchSequence(() => ({ status: 200, body: [] }));
		const feed = newLogFeed();
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(10);
		const q = calls.find((c) => c.includes("api/log/query"));
		expect(q).toBeTruthy();
		expect(q).toContain("limit=20");
		expect(q).toMatch(/time=\d{10,}/);
		feed.cancel();
	});

	it("feed polls slow-poll at 200ms cadence", async () => {
		const entry = { time: 1, level: "info", source: "s", message: "m" };
		const calls = mockFetchSequence((url) =>
			url.includes("slow-poll") ? { status: 200, body: [entry] } : { status: 200, body: [] },
		);
		const feed = newLogFeed();
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(1000);
		const polls = calls.filter((c) => c.includes("slow-poll"));
		expect(polls.length).toBeGreaterThanOrEqual(3);
		feed.cancel();
	});

	it("emits loader entries then feed entries in order", async () => {
		const base = (Date.now() - 5000) * 1000;
		mockFetchSequence((url) => {
			if (url.includes("query")) return { status: 200, body: [entry(base - 1000, "old")] };
			return { status: 200, body: [entry(base + 5000, "new")] };
		});
		const feed = newLogFeed();
		const seen: string[] = [];
		feed.onEntries((es) => seen.push(...es.map((e) => e.message)));
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(300);
		expect(seen).toContain("old");
		expect(seen).toContain("new");
		feed.cancel();
	});

	it("dedupes entries at the feed/loader boundary", async () => {
		const base = (Date.now() - 5000) * 1000;
		mockFetchSequence((url) => {
			if (url.includes("query")) return { status: 200, body: [entry(base - 1, "boundary")] };
			return { status: 200, body: [entry(base - 1, "boundary")] };
		});
		const feed = newLogFeed();
		let count = 0;
		feed.onEntries((es) => (count += es.filter((e) => e.message === "boundary").length));
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(300);
		expect(count).toBe(1);
		feed.cancel();
	});

	it("re-filter aborts in-flight and resets both cursors", async () => {
		const calls = mockFetchSequence(() => ({ status: 200, body: [] }));
		const feed = newLogFeed();
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(100);
		feed.set({ ...filters(), levels: ["error"] });
		await vi.advanceTimersByTimeAsync(100);
		const errorQueries = calls.filter((c) => c.includes("levels=error") && !c.includes("warning"));
		expect(errorQueries.length).toBeGreaterThan(0);
		feed.cancel();
	});

	it("loader exhaustion: empty page means no further queries", async () => {
		let queryCount = 0;
		mockFetchSequence((url) => {
			if (url.includes("query")) {
				queryCount++;
				return { status: 200, body: [] };
			}
			return { status: 200, body: [] };
		});
		const feed = newLogFeed();
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(50);
		const afterFirst = queryCount;
		feed.lazyLoad();
		await vi.advanceTimersByTimeAsync(50);
		feed.lazyLoad();
		await vi.advanceTimersByTimeAsync(50);
		expect(queryCount).toBe(afterFirst);
		feed.cancel();
	});

	it("non-200 feed response emits error and continues polling after ≥3s backoff", async () => {
		const calls = mockFetchSequence((url) => {
			if (url.includes("slow-poll")) return { status: 500, body: "boom" };
			return { status: 200, body: [] };
		});
		const feed = newLogFeed();
		let errors = 0;
		feed.onError(() => errors++);
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(500);
		expect(errors).toBe(1);
		const pollsDuringBackoff = calls.filter((c) => c.includes("slow-poll")).length;
		// inside backoff window — no hammering
		await vi.advanceTimersByTimeAsync(1000);
		expect(calls.filter((c) => c.includes("slow-poll")).length).toBe(pollsDuringBackoff);
		// after backoff — feed alive again, error repeats per failure
		await vi.advanceTimersByTimeAsync(2500);
		expect(calls.filter((c) => c.includes("slow-poll")).length).toBeGreaterThan(pollsDuringBackoff);
		expect(errors).toBeGreaterThan(1);
		feed.cancel();
	});

	it("recovery: success after failures resumes normal cadence", async () => {
		let failing = true;
		mockFetchSequence((url) => {
			if (url.includes("slow-poll")) return failing ? { status: 500, body: "x" } : { status: 200, body: [] };
			return { status: 200, body: [] };
		});
		const feed = newLogFeed();
		let errors = 0;
		let successes = 0;
		feed.onError(() => errors++);
		feed.onSuccess(() => successes++);
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(500);
		expect(errors).toBe(1);
		failing = false;
		await vi.advanceTimersByTimeAsync(3500);
		expect(successes).toBeGreaterThan(0);
		feed.cancel();
	});

	it("empty feed results continue quietly", async () => {
		mockFetchSequence(() => ({ status: 200, body: [] }));
		const feed = newLogFeed();
		let errors = 0;
		feed.onError(() => errors++);
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(1000);
		expect(errors).toBe(0);
		feed.cancel();
	});

	it("cancel stops all activity", async () => {
		const calls = mockFetchSequence(() => ({ status: 200, body: [] }));
		const feed = newLogFeed();
		feed.set(filters());
		await vi.advanceTimersByTimeAsync(100);
		feed.cancel();
		const count = calls.length;
		await vi.advanceTimersByTimeAsync(1000);
		expect(calls.length).toBe(count);
	});
});
