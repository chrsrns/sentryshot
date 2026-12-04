// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import {
	defaultZone,
	denormalizeMillionths,
	denormalizeZones,
	motionDefaults,
	normalizeMillionths,
	normalizeZones,
} from "./motionlib";

describe("millionths contract", () => {
	it("normalize is floor of millionths-of-percent", () => {
		expect(normalizeMillionths(50)).toBe(500000);
		expect(normalizeMillionths(100)).toBe(1000000);
		expect(normalizeMillionths(0)).toBe(0);
	});

	it("denormalize round-trips exact editor values", () => {
		for (const pct of [0, 10, 25, 50, 90, 100]) {
			expect(denormalizeMillionths(normalizeMillionths(pct))).toBe(pct);
		}
	});

	it("zone round-trip preserves the full shape", () => {
		const zones = [defaultZone()];
		const wire = normalizeZones(zones);
		expect(wire[0]!.area[0]).toEqual([300000, 200000]);
		const back = denormalizeZones(wire);
		expect(back).toEqual(zones);
	});

	it("wire area values are integers", () => {
		const wire = normalizeZones([defaultZone()]);
		for (const [x, y] of wire[0]!.area) {
			expect(Number.isInteger(x)).toBe(true);
			expect(Number.isInteger(y)).toBe(true);
		}
	});

	it("motionDefaults matches vanilla defaults", () => {
		const d = motionDefaults();
		expect(d.enable).toBe(false);
		expect(d.feedRate).toBe(2);
		expect(d.duration).toBe(120);
		expect(d.zones).toHaveLength(1);
	});
});

describe("unknown-key round-trip", () => {
	it("foreign keys inside zone objects survive normalize/denormalize", () => {
		const wire = normalizeZones([defaultZone()]);
		(wire[0] as Record<string, unknown>).futureZoneKey = { nested: [1, 2] };
		const editor = denormalizeZones(wire);
		expect((editor[0] as Record<string, unknown>).futureZoneKey).toEqual({ nested: [1, 2] });
		const rewired = normalizeZones(editor);
		expect((rewired[0] as Record<string, unknown>).futureZoneKey).toEqual({ nested: [1, 2] });
	});
});

describe("defaultZone vanilla parity", () => {
	it("matches vanilla defaults — preview on, sensitivity 8, thresholds 10/100", () => {
		const z = defaultZone();
		expect(z.preview).toBe(true);
		expect(z.enable).toBe(true);
		expect(z.sensitivity).toBe(8);
		expect(z.thresholdMin).toBe(10);
		expect(z.thresholdMax).toBe(100);
		expect(z.area).toEqual([
			[30, 20],
			[70, 20],
			[70, 80],
			[30, 80],
		]);
	});
});
