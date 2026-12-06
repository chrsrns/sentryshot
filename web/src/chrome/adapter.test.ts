// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, vi } from "vitest";
import { drainChromeOptions } from "./adapter";
import { newOptionsRegistry } from "./options-registry.svelte";
import type { ChromeOptionsBridge } from "./adapter-types";

function bridge(): ChromeOptionsBridge {
	const b: ChromeOptionsBridge = {
		queue: [],
		registered: false,
		register(item) {
			this.queue.push(item);
		},
		update(id, patch) {
			for (const item of this.queue) {
				if (item.id === id) Object.assign(item, patch);
			}
		},
	};
	return b;
}

function item(overrides: Record<string, unknown> = {}) {
	return {
		page: "live",
		id: "x",
		kind: "action" as const,
		icon: "video",
		label: "X",
		...overrides,
	};
}

describe("chrome options drain", () => {
	beforeEach(() => {
		delete window.chromeOptions;
	});

	it("drains queued items into registry on mount", () => {
		const b = bridge();
		b.register(item());
		window.chromeOptions = b;
		const reg = newOptionsRegistry();
		drainChromeOptions(reg);
		expect(reg.itemsFor("live").length).toBe(1);
		expect(b.queue.length).toBe(0);
	});

	it("flips registered flag", () => {
		const b = bridge();
		window.chromeOptions = b;
		drainChromeOptions(newOptionsRegistry());
		expect(b.registered).toBe(true);
	});

	it("post-drain register writes through to registry immediately", () => {
		const b = bridge();
		window.chromeOptions = b;
		const reg = newOptionsRegistry();
		drainChromeOptions(reg);
		b.register(item({ id: "late" }));
		expect(reg.itemsFor("live").some((i) => i.id === "late")).toBe(true);
	});

	it("post-drain update patches registry item", () => {
		const b = bridge();
		b.register(item({ id: "res", state: "HD" }));
		window.chromeOptions = b;
		const reg = newOptionsRegistry();
		drainChromeOptions(reg);
		b.update("res", { state: "SD" });
		expect(reg.itemsFor("live").find((i) => i.id === "res")?.state).toBe("SD");
	});

	it("absent bridge is a no-op", () => {
		const reg = newOptionsRegistry();
		expect(() => drainChromeOptions(reg)).not.toThrow();
	});

	it("items land under their own pages", () => {
		const b = bridge();
		b.register(item({ id: "a", page: "live" }));
		b.register(item({ id: "b", page: "recordings" }));
		window.chromeOptions = b;
		const reg = newOptionsRegistry();
		drainChromeOptions(reg);
		expect(reg.itemsFor("live").length).toBe(1);
		expect(reg.itemsFor("recordings")?.length).toBe(1);
		expect(reg.itemsFor("live")?.[0]?.id).toBe("a");
	});
});

describe("egg channel", () => {
	it("6 clicks within 2s fire the bridge egg callback", async () => {
		vi.useFakeTimers();
		const { drainChromeOptions } = await import("./adapter");
		let fired = 0;
		window.chromeOptions = {
			queue: [],
			registered: false,
			register() {},
			update() {},
			onEgg: () => fired++,
		};
		const reg = newOptionsRegistry();
		drainChromeOptions(reg);
		const { default: OptionsMenu } = await import("./OptionsMenu.svelte");
		const { render, screen, fireEvent } = await import("@testing-library/svelte");
		reg.register("live", {
			id: "x", kind: "action", icon: "plus", label: "X", onAction() {},
		});
		render(OptionsMenu, { registry: reg, page: "live" });
		const btn = screen.getByLabelText("Options");
		for (let i = 0; i < 6; i++) {
			await fireEvent.click(btn);
			vi.advanceTimersByTime(200);
		}
		expect(fired).toBe(1);
		vi.useRealTimers();
	});

	it("spread clicks do not fire", async () => {
		vi.useFakeTimers();
		const mod = await import("./adapter");
		let fired = 0;
		window.chromeOptions = {
			queue: [], registered: false, register() {}, update() {},
			onEgg: () => fired++,
		};
		const reg = newOptionsRegistry();
		mod.drainChromeOptions(reg);
		const { default: OptionsMenu } = await import("./OptionsMenu.svelte");
		const { render, screen, fireEvent } = await import("@testing-library/svelte");
		reg.register("live", { id: "x", kind: "action", icon: "plus", label: "X", onAction() {} });
		render(OptionsMenu, { registry: reg, page: "live" });
		const btn = screen.getByLabelText("Options");
		for (let i = 0; i < 6; i++) {
			await fireEvent.click(btn);
			vi.advanceTimersByTime(600);
		}
		expect(fired).toBe(0);
		vi.useRealTimers();
	});
});
