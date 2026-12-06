// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, vi } from "vitest";
import { newSidebarMode, MODE_KEY } from "./sidebarmode.svelte";

interface MQ {
	matches: boolean;
	media: string;
	listeners: Array<() => void>;
	addEventListener(_: string, cb: () => void): void;
	removeEventListener(): void;
	addListener(): void;
	removeListener(): void;
	fire(): void;
}

function makeMQ(query: string, initial: boolean): MQ {
	const mq: MQ = {
		matches: initial,
		media: query,
		listeners: [],
		addEventListener(_: string, cb: () => void) {
			mq.listeners.push(cb);
		},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		fire() {
			for (const cb of [...mq.listeners]) cb();
		},
	};
	return mq;
}

let wideMQ: MQ;
let coarseMQ: MQ;

function installMatchMedia(wide: boolean, coarse: boolean) {
	wideMQ = makeMQ("(width >= 48em)", wide);
	coarseMQ = makeMQ("(any-pointer: coarse)", coarse);
	vi.stubGlobal("matchMedia", (query: string) => (query.includes("width") ? wideMQ : coarseMQ));
}

function setWide(wide: boolean) {
	wideMQ.matches = wide;
	wideMQ.fire();
}

describe("sidebar mode machine", () => {
	beforeEach(() => {
		localStorage.clear();
	});

	it("wide starts expanded by default", () => {
		installMatchMedia(true, false);
		const m = newSidebarMode();
		expect(m.mode()).toBe("expanded");
		m.destroy();
	});

	it("persisted rail restores on wide", () => {
		localStorage.setItem(MODE_KEY, "rail");
		installMatchMedia(true, false);
		const m = newSidebarMode();
		expect(m.mode()).toBe("rail");
		m.destroy();
	});

	it("collapse/expand on wide persists roundtrip", () => {
		installMatchMedia(true, false);
		const m = newSidebarMode();
		m.collapse();
		expect(m.mode()).toBe("rail");
		expect(localStorage.getItem(MODE_KEY)).toBe("rail");
		m.expand();
		expect(m.mode()).toBe("expanded");
		expect(localStorage.getItem(MODE_KEY)).toBe("expanded");
		m.destroy();
	});

	it("narrow is overlay-closed by default, toggle opens", () => {
		installMatchMedia(false, true);
		const m = newSidebarMode();
		expect(m.mode()).toBe("overlay-closed");
		m.openOverlay();
		expect(m.mode()).toBe("overlay-open");
		m.closeOverlay();
		expect(m.mode()).toBe("overlay-closed");
		m.destroy();
	});

	it("overlay open/closed never persisted", () => {
		installMatchMedia(false, true);
		const m = newSidebarMode();
		m.openOverlay();
		expect(localStorage.getItem(MODE_KEY)).toBeNull();
		m.destroy();
	});

	it("crossing wide→narrow closes overlay semantics: mode becomes overlay-closed", () => {
		installMatchMedia(true, false);
		const m = newSidebarMode();
		setWide(false);
		expect(m.mode()).toBe("overlay-closed");
		m.destroy();
	});

	it("crossing narrow→wide restores persisted mode", () => {
		localStorage.setItem(MODE_KEY, "rail");
		installMatchMedia(false, false);
		const m = newSidebarMode();
		setWide(true);
		expect(m.mode()).toBe("rail");
		m.destroy();
	});

	it("crossing resets overlay so drawer closes", () => {
		installMatchMedia(false, true);
		const m = newSidebarMode();
		m.openOverlay();
		expect(m.mode()).toBe("overlay-open");
		setWide(true);
		expect(m.mode()).not.toBe("overlay-open");
		m.destroy();
	});

	it("coarse pointer exposed for hit-target sizing", () => {
		installMatchMedia(true, true);
		const m = newSidebarMode();
		expect(m.coarse()).toBe(true);
		m.destroy();
	});
});
