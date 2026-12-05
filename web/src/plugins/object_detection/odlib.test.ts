// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { odDefaults, patchOdConfig, clampCrop, cropToWire, cropFromWire, readThresholds } from "./odlib";

describe("object detection config", () => {
	it("unknown nested keys round-trip within detector entries", () => {
		const existing = {
			enable: true,
			detectorName: "cpu",
			feedRate: 0.2,
			duration: 120,
			useSubStream: true,
			thresholds: { "5": 6, customFutureKey: { nested: [1, 2] } },
			crop: { size: 50, x: 10, y: 10, futureCropKey: true },
			mask: { enable: false, area: [], futureMaskKey: "x" },
		};
		const patched = patchOdConfig(existing, { enable: false });
		expect(patched.enable).toBe(false);
		expect((patched.thresholds as Record<string, unknown>).customFutureKey).toEqual({
			nested: [1, 2],
		});
		expect((patched.crop as Record<string, unknown>).futureCropKey).toBe(true);
		expect((patched.mask as Record<string, unknown>).futureMaskKey).toBe("x");
	});

	it("patch replaces the named leaf only", () => {
		const d = odDefaults("cpu");
		const patched = patchOdConfig(d, { feedRate: 1.5 });
		expect(patched.feedRate).toBe(1.5);
		expect(patched.duration).toBe(120);
	});

	it("defaults match vanilla", () => {
		const d = odDefaults("cpu");
		expect(d.enable).toBe(false);
		expect(d.feedRate).toBe(0.2);
		expect(d.duration).toBe(120);
		expect(d.useSubStream).toBe(true);
		expect(d.detectorName).toBe("cpu");
	});
});

describe("crop contract", () => {
	it("crop clamps x/y to 0-99 and size to 1-100", () => {
		expect(clampCrop({ x: -5, y: 120, size: 0 })).toEqual({ x: 0, y: 99, size: 1 });
	});

	it("crop size shrinks so max(x,y)+size never exceeds 100", () => {
		expect(clampCrop({ x: 60, y: 10, size: 100 })).toEqual({ x: 60, y: 10, size: 40 });
		expect(clampCrop({ x: 10, y: 80, size: 50 })).toEqual({ x: 10, y: 80, size: 20 });
	});

	it("crop crosses the wire in millionths of percent", () => {
		const wire = cropToWire({ x: 30, y: 20, size: 50 });
		expect(wire).toEqual({ x: 300000, y: 200000, size: 500000 });
		expect(cropFromWire(wire)).toEqual({ x: 30, y: 20, size: 50 });
	});

	it("crop foreign keys inside the crop object survive the round-trip", () => {
		const wire = { x: 300000, y: 200000, size: 500000, futureKey: 7 };
		const editor = cropFromWire(wire);
		const back = cropToWire(editor, wire);
		expect((back as Record<string, unknown>).futureKey).toBe(7);
	});
});

describe("threshold keys", () => {
	it("thresholds keyed by label name, never index", () => {
		const labels = ["person", "car"];
		const t = readThresholds({ person: 65 }, labels);
		expect(t.person).toBe(65);
		expect(t.car).toBeUndefined();
		expect((t as Record<string, unknown>)["0"]).toBeUndefined();
	});
});
