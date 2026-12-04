// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach } from "vitest";
import {
	activeSections,
	registerMonitorSection,
	resetRegistrationsForTest,
	validateSections,
} from "./pluginapi";
import type { Monitor } from "./wire-types";

function reg(plugin: string, validate?: (f: Monitor) => string | undefined) {
	return {
		plugin,
		title: plugin,
		ownedPaths: [[plugin]],
		component: (() => {}) as never,
		...(validate !== undefined ? { validate } : {}),
	};
}

beforeEach(() => resetRegistrationsForTest());

describe("registerMonitorSection", () => {
	it("registration order preserved", () => {
		registerMonitorSection(reg("motion"));
		registerMonitorSection(reg("thumb_scale"));
		expect(activeSections(["motion", "thumb_scale"]).map((r) => r.plugin)).toEqual([
			"motion",
			"thumb_scale",
		]);
	});

	it("duplicate plugin registration throws", () => {
		registerMonitorSection(reg("x"));
		expect(() => registerMonitorSection(reg("x"))).toThrow(/duplicate/);
	});

	it("inactive plugin sections are absent", () => {
		registerMonitorSection(reg("motion"));
		registerMonitorSection(reg("thumb_scale"));
		expect(activeSections(["thumb_scale"]).map((r) => r.plugin)).toEqual(["thumb_scale"]);
		expect(activeSections([])).toEqual([]);
	});

	it("validate hooks run at save-click in registration order, first error wins", () => {
		registerMonitorSection(reg("a", () => "err-a"));
		registerMonitorSection(reg("b", () => "err-b"));
		const result = validateSections({} as Monitor, ["a", "b"]);
		expect(result).toEqual({ plugin: "a", error: "err-a" });
	});

	it("sections without validate hooks pass", () => {
		registerMonitorSection(reg("a"));
		expect(validateSections({} as Monitor, ["a"])).toBeUndefined();
	});

	it("inactive plugin validate hooks never run", () => {
		registerMonitorSection(reg("a", () => "should not run"));
		expect(validateSections({} as Monitor, [])).toBeUndefined();
	});
});
