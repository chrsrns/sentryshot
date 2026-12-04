// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/svelte";
import MotionSection from "./MotionSection.svelte";
import { motionDefaults, normalizeZones, defaultZone } from "./motionlib";

function formWithMotion(foreign: Record<string, unknown>, zoneForeign: Record<string, unknown>) {
	const zones = normalizeZones([defaultZone()]);
	Object.assign(zones[0] as object, zoneForeign);
	return {
		id: "m1",
		motion: {
			...motionDefaults(),
			enable: true,
			zones,
			...foreign,
		},
	};
}

describe("motion section writeback", () => {
	it("foreign keys survive an edit at motion level and inside zones", async () => {
		const form = formWithMotion(
			{ futureMotionKey: { nested: [1, 2] } },
			{ futureZoneKey: "deep-value" },
		) as never;
		render(MotionSection, { props: { form, disabled: false } });
		// wait for the zone editor state to initialize, then edit a scalar
		await waitFor(() => expect(document.querySelector(".zones-editor")).not.toBeNull());
		const sensitivity = document.querySelector<HTMLInputElement>(
			".zones-editor input[type='number']",
		);
		expect(sensitivity).not.toBeNull();
		await fireEvent.input(sensitivity!, { target: { value: "42" } });
		const motion = (form as Record<string, unknown>).motion as Record<string, unknown>;
		expect(motion.futureMotionKey).toEqual({ nested: [1, 2] });
		const zones = motion.zones as Record<string, unknown>[];
		expect(zones[0]!.futureZoneKey).toBe("deep-value");
	});

	it("edits still write through — sensitivity actually changes", async () => {
		const form = formWithMotion({}, {}) as never;
		render(MotionSection, { props: { form, disabled: false } });
		await waitFor(() => expect(document.querySelector(".zones-editor")).not.toBeNull());
		const sensitivity = document.querySelector<HTMLInputElement>(
			".zones-editor input[type='number']",
		);
		await fireEvent.input(sensitivity!, { target: { value: "42" } });
		const zones = ((form as Record<string, unknown>).motion as Record<string, unknown>)
			.zones as Record<string, unknown>[];
		expect(zones[0]!.sensitivity).toBe(42);
	});
});
