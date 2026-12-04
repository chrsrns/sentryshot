// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { odDefaults, patchOdConfig } from "./odlib";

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
