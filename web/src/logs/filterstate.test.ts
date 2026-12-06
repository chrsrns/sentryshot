// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { newFilterState, wireParams } from "./filterstate.svelte";

const ALL_LEVELS = ["error", "warning", "info", "debug"];
const ALL_SOURCES = ["app", "auth", "eventdb", "monitor", "recdb"];

describe("wireParams", () => {
	it("cumulative level: error threshold = error only", () => {
		const p = wireParams({ level: "error", monitors: [], sources: ALL_SOURCES }, ALL_SOURCES);
		expect(p.levels).toEqual(["error"]);
	});

	it("cumulative level: warning = error+warning", () => {
		const p = wireParams({ level: "warning", monitors: [], sources: ALL_SOURCES }, ALL_SOURCES);
		expect(p.levels).toEqual(["error", "warning"]);
	});

	it("cumulative level: debug = all four", () => {
		const p = wireParams({ level: "debug", monitors: [], sources: ALL_SOURCES }, ALL_SOURCES);
		expect(p.levels).toEqual(["error", "warning", "info", "debug"]);
	});

	it("empty monitors omitted — omission keeps monitor_id=None entries", () => {
		const p = wireParams({ level: "info", monitors: [], sources: ALL_SOURCES }, ALL_SOURCES);
		expect(p.monitors).toBeUndefined();
	});

	it("all monitors checked = omitted (equivalent to no filter)", () => {
		const p = wireParams({ level: "info", monitors: ["a", "b"], sources: ALL_SOURCES }, ALL_SOURCES, ["a", "b"]);
		expect(p.monitors).toBeUndefined();
	});

	it("partial monitors included", () => {
		const p = wireParams({ level: "info", monitors: ["a"], sources: ALL_SOURCES }, ALL_SOURCES, ["a", "b"]);
		expect(p.monitors).toEqual(["a"]);
	});

	it("empty sources omitted, all sources omitted, partial included", () => {
		expect(wireParams({ level: "info", monitors: [], sources: [] }, ALL_SOURCES).sources).toBeUndefined();
		expect(wireParams({ level: "info", monitors: [], sources: ALL_SOURCES }, ALL_SOURCES).sources).toBeUndefined();
		expect(wireParams({ level: "info", monitors: [], sources: ["app"] }, ALL_SOURCES).sources).toEqual(["app"]);
	});
});

describe("filterstate", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function setup() {
		const applies: unknown[] = [];
		const fs = newFilterState({
			allSources: ALL_SOURCES,
			allMonitors: ["m1", "m2"],
			onApply: (f) => applies.push(f),
		});
		return { fs, applies };
	}

	it("initial state: info threshold, all sources, no monitor filter", () => {
		const { fs } = setup();
		expect(fs.level()).toBe("info");
		expect(fs.monitors()).toEqual([]);
		expect(fs.sources()).toEqual(ALL_SOURCES);
	});

	it("edits live-apply after 300ms debounce", () => {
		const { fs, applies } = setup();
		fs.setLevel("warning");
		expect(applies.length).toBe(0);
		vi.advanceTimersByTime(350);
		expect(applies.length).toBe(1);
	});

	it("burst of edits collapses to one re-query", () => {
		const { fs, applies } = setup();
		fs.setLevel("warning");
		vi.advanceTimersByTime(100);
		fs.setLevel("error");
		vi.advanceTimersByTime(100);
		fs.toggleMonitor("m1");
		vi.advanceTimersByTime(350);
		expect(applies.length).toBe(1);
	});

	it("applied params carry cumulative levels", () => {
		const { fs, applies } = setup();
		fs.setLevel("warning");
		vi.advanceTimersByTime(350);
		expect((applies[0] as { levels: string[] }).levels).toEqual(["error", "warning"]);
	});

	it("clear resets to defaults and re-queries", () => {
		const { fs, applies } = setup();
		fs.setLevel("error");
		vi.advanceTimersByTime(350);
		expect(applies.length).toBe(1);
		fs.clear();
		vi.advanceTimersByTime(350);
		expect(applies.length).toBe(2);
		expect(fs.level()).toBe("info");
		expect(fs.monitors()).toEqual([]);
	});

	it("chip summaries accurate", () => {
		const { fs } = setup();
		expect(fs.chips().level).toBe("info+");
		fs.toggleMonitor("m1");
		expect(fs.chips().monitors).toBe("1/2");
		expect(fs.chips().sources).toBe("5/5");
		fs.toggleSource("auth");
		expect(fs.chips().sources).toBe("4/5");
	});

	it("monitor toggle on/off", () => {
		const { fs } = setup();
		fs.toggleMonitor("m1");
		expect(fs.monitors()).toEqual(["m1"]);
		fs.toggleMonitor("m1");
		expect(fs.monitors()).toEqual([]);
	});
});
