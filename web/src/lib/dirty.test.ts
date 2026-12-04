// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { getPath, setPath, pathKey, newDirtyTracker } from "./dirty";

describe("path utils", () => {
	it("getPath reads nested values", () => {
		expect(getPath({ a: { b: 1 } }, ["a", "b"])).toBe(1);
		expect(getPath({ a: {} }, ["a", "b", "c"])).toBeUndefined();
	});

	it("setPath writes nested values immutably at the root", () => {
		const base = { a: { b: 1 }, z: 2 };
		const out = setPath(base, ["a", "b"], 9);
		expect(getPath(out, ["a", "b"])).toBe(9);
		expect(out.z).toBe(2);
	});

	it("pathKey never collides across segment shapes", () => {
		expect(pathKey(["a.b"])).not.toBe(pathKey(["a", "b"]));
		expect(pathKey(["a", "b"])).toBe(pathKey(["a", "b"]));
	});
});

describe("dirty tracker", () => {
	it("marks and counts dirty leaf paths", () => {
		const t = newDirtyTracker();
		t.markDirty(["name"]);
		t.markDirty(["sourcertsp", "mainStream"]);
		expect(t.count()).toBe(2);
		expect(t.isDirty(["name"])).toBe(true);
		expect(t.isDirty(["enable"])).toBe(false);
	});

	it("marking a parent path subsumes children (arrays/units)", () => {
		const t = newDirtyTracker();
		t.markDirty(["motion", "zones", "a"]);
		t.markDirty(["motion", "zones"]);
		expect(t.count()).toBe(1);
		expect(t.isDirty(["motion", "zones", "a"])).toBe(true);
	});

	it("revert clears a path and its children", () => {
		const t = newDirtyTracker();
		t.markDirty(["ptz", "enable"]);
		t.markDirty(["ptz", "onvifAddr"]);
		t.revert(["ptz"]);
		expect(t.count()).toBe(0);
	});

	it("overlay applies only dirty leaves from form state onto fresh base", () => {
		const t = newDirtyTracker();
		t.markDirty(["name"]);
		const formState = {
			name: "edited",
			enable: false, // stale form value — user never touched it
			nested: { x: 1 },
		};
		const freshBase = {
			name: "original",
			enable: true, // concurrently flipped server-side
			nested: { x: 2 },
		};
		const merged = t.overlay(formState, freshBase) as typeof freshBase;
		expect(merged.name).toBe("edited"); // dirty leaf applied
		expect(merged.enable).toBe(true); // non-dirty comes from fresh, never form
		expect(merged.nested.x).toBe(2); // non-dirty nested fresh
	});

	it("overlay replaces arrays as units", () => {
		const t = newDirtyTracker();
		t.markDirty(["list"]);
		const formState = { list: [1, 2] };
		const freshBase = { list: [3, 4, 5] };
		expect((t.overlay(formState, freshBase) as typeof freshBase).list).toEqual([1, 2]);
	});

	it("unknown keys in fresh base survive untouched", () => {
		const t = newDirtyTracker();
		t.markDirty(["name"]);
		const merged = t.overlay({ name: "x" }, { name: "y", pluginKey: { deep: true } }) as Record<
			string,
			unknown
		>;
		expect(merged["pluginKey"]).toEqual({ deep: true });
	});

	it("clear resets everything", () => {
		const t = newDirtyTracker();
		t.markDirty(["a"]);
		t.clear();
		expect(t.count()).toBe(0);
	});
});
