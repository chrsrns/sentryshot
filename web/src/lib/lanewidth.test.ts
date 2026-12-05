// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach, vi } from "vitest";
import {
	laneWidthMode,
	observeLaneWidth,
	laneMode,
	coarsePointer,
} from "./lanewidth.svelte";

// jsdom lacks ResizeObserver + matchMedia — minimal controllable mocks.

type ROCallback = (entries: { contentRect: { width: number } }[]) => void;

let roCallback: ROCallback | undefined;
let roDisconnected = false;

class MockResizeObserver {
	constructor(cb: ROCallback) {
		roCallback = cb;
		roDisconnected = false;
	}
	observe() {}
	unobserve() {}
	disconnect() {
		roDisconnected = true;
	}
}

function fireWidth(width: number) {
	roCallback?.([{ contentRect: { width } }]);
}

function mockMatchMedia(initial: boolean) {
	const listeners: ((e: { matches: boolean }) => void)[] = [];
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: initial,
		media: query,
		addEventListener: (_: string, cb: (e: { matches: boolean }) => void) =>
			listeners.push(cb),
		removeEventListener: () => {},
	}));
	return {
		fire(matches: boolean) {
			for (const cb of listeners) cb({ matches });
		},
	};
}

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", MockResizeObserver);
	roCallback = undefined;
	roDisconnected = false;
});

describe("laneWidthMode", () => {
	it("classifies boundary and fractional widths", () => {
		expect(laneWidthMode(320)).toBe("narrow");
		expect(laneWidthMode(620.999)).toBe("narrow");
		expect(laneWidthMode(621)).toBe("medium");
		expect(laneWidthMode(730.5)).toBe("medium");
		expect(laneWidthMode(839.999)).toBe("medium");
		expect(laneWidthMode(840)).toBe("wide");
		expect(laneWidthMode(840.5)).toBe("wide");
		expect(laneWidthMode(1400)).toBe("wide");
	});
});

describe("observeLaneWidth", () => {
	it("fires initial callback synchronously at attach", () => {
		const el = document.createElement("div");
		Object.defineProperty(el, "clientWidth", { value: 500 });
		const seen: string[] = [];
		observeLaneWidth(el, (m) => seen.push(m));
		expect(seen).toEqual(["narrow"]);
	});

	it("invokes callback with mode string on width changes", () => {
		const el = document.createElement("div");
		Object.defineProperty(el, "clientWidth", { value: 900 });
		const seen: string[] = [];
		observeLaneWidth(el, (m) => seen.push(m));
		expect(seen).toEqual(["wide"]);
		fireWidth(700);
		expect(seen).toEqual(["wide", "medium"]);
		fireWidth(400);
		expect(seen).toEqual(["wide", "medium", "narrow"]);
	});

	it("publishes laneMode.current reactively", () => {
		const el = document.createElement("div");
		Object.defineProperty(el, "clientWidth", { value: 900 });
		observeLaneWidth(el, () => {});
		expect(laneMode.current).toBe("wide");
		fireWidth(500);
		expect(laneMode.current).toBe("narrow");
	});

	it("cleanup disconnects — no further callbacks", () => {
		const el = document.createElement("div");
		Object.defineProperty(el, "clientWidth", { value: 900 });
		const seen: string[] = [];
		const cleanup = observeLaneWidth(el, (m) => seen.push(m));
		cleanup();
		expect(roDisconnected).toBe(true);
		fireWidth(100);
		expect(seen).toEqual(["wide"]);
	});
});

describe("coarsePointer", () => {
	it("reflects matchMedia initial state and change events", async () => {
		const mq = mockMatchMedia(true);
		const { watchCoarsePointer } = await import("./lanewidth.svelte");
		const cleanup = watchCoarsePointer();
		expect(coarsePointer.current).toBe(true);
		mq.fire(false);
		expect(coarsePointer.current).toBe(false);
		cleanup();
	});
});
