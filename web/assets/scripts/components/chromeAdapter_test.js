// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import {
	ensureChromeBridge,
	chromeRegister,
	chromeUpdate,
	chromeRegisterGridSize,
	chromeRegisterGroups,
} from "./optionsMenu.js";

describe("chrome options bridge adapter", () => {
	beforeEach(() => {
		delete window.chromeOptions;
		localStorage.clear();
		document.body.innerHTML = "";
	});

	test("bridge created at import time access with queue semantics", () => {
		const bridge = ensureChromeBridge();
		expect(Array.isArray(bridge.queue)).toBe(true);
		expect(bridge.registered).toBe(false);
	});

	test("register queues items pre-drain", () => {
		chromeRegister({
			page: "live",
			id: "x",
			kind: "action",
			icon: "video",
			label: "X",
		});
		expect(window.chromeOptions.queue.length).toBe(1);
		expect(window.chromeOptions.queue[0].id).toBe("x");
	});

	test("update patches queued item pre-drain", () => {
		chromeRegister({
			page: "live",
			id: "res",
			kind: "action",
			icon: "video",
			label: "Resolution",
			state: "HD",
		});
		chromeUpdate("res", { state: "SD" });
		expect(window.chromeOptions.queue[0].state).toBe("SD");
	});

	test("grid-size pair registers as two action items sharing behavior", () => {
		localStorage.setItem("gridsize", "3");
		let resets = 0;
		chromeRegisterGridSize("live", { reset: () => resets++ });
		const items = window.chromeOptions.queue;
		expect(items.map((i) => i.id)).toEqual(["grid-larger", "grid-smaller"]);
		expect(items.every((i) => i.kind === "action")).toBe(true);
		items[0].onAction();
		expect(localStorage.getItem("gridsize")).toBe("2");
		expect(resets).toBe(1);
		items[1].onAction();
		expect(localStorage.getItem("gridsize")).toBe("3");
		expect(resets).toBe(2);
	});

	test("grid larger stops at 1", () => {
		localStorage.setItem("gridsize", "1");
		let resets = 0;
		chromeRegisterGridSize("live", { reset: () => resets++ });
		window.chromeOptions.queue[0].onAction();
		expect(localStorage.getItem("gridsize")).toBe("1");
		expect(resets).toBe(0);
	});

	test("group picker registers select with sorted options and alias persistence", () => {
		const groups = {
			b: { id: "b", name: "Beta", monitors: ["m2"] },
			a: { id: "a", name: "Alpha", monitors: ["m1"] },
		};
		/** @type {string[]} */
		let monitors = [];
		let resets = 0;
		chromeRegisterGroups("live", groups, {
			setMonitors: (m) => (monitors = m),
			reset: () => resets++,
		});
		const item = window.chromeOptions.queue.find((i) => i.id === "group-picker");
		expect(item.kind).toBe("select");
		expect(item.options.map((o) => o.value)).toEqual(["a", "b"]);
		expect(item.state).toBeUndefined();
		item.onSelect("b");
		expect(localStorage.getItem("group")).toBe("b");
		expect(monitors).toEqual(["m2"]);
		expect(resets).toBe(1);
		expect(item.state).toBe("b");
	});

	test("group selection updates item state via bridge", () => {
		const groups = {
			a: { id: "a", name: "Alpha", monitors: ["m1"] },
		};
		chromeRegisterGroups("live", groups, {
			setMonitors: () => {},
			reset: () => {},
		});
		const item = window.chromeOptions.queue.find((i) => i.id === "group-picker");
		item.onSelect("a");
		expect(item.state).toBe("a");
	});

	test("absent chrome never throws — silent degrade", () => {
		delete window.chromeOptions;
		expect(() => {
			chromeRegister({
				page: "live",
				id: "y",
				kind: "action",
				icon: "video",
				label: "Y",
			});
		}).not.toThrow();
		// Bridge recreated, item queued harmlessly.
		expect(window.chromeOptions.queue.length).toBe(1);
	});
});
