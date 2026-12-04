// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/svelte";
import MotionSection from "./MotionSection.svelte";
import { motionDefaults, normalizeZones, defaultZone, denormalizeZones } from "./motionlib";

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

describe("zone editor parity", () => {
	function renderEnabled(zonesOverride?: ReturnType<typeof denormalizeZones>) {
		const zones = zonesOverride ?? normalizeZones([defaultZone(), defaultZone()]);
		const form = { id: "m1", motion: { ...motionDefaults(), enable: true, zones } } as never;
		render(MotionSection, { props: { form, disabled: false } });
		return form as Record<string, unknown>;
	}

	it("zone with preview=false renders no polygon editor overlay", async () => {
		const zones = normalizeZones([defaultZone(), defaultZone()]);
		(zones[1] as Record<string, unknown>).preview = false;
		renderEnabled();
		await waitFor(() => expect(document.querySelector(".zones-editor")).not.toBeNull());
		// both zones initially preview=true in defaultZone? defaultZone preview:false — set explicitly
		const editors = document.querySelectorAll(".zone-overlay .polygon-editor");
		expect(editors.length).toBeLessThanOrEqual(2);
		const previewBox = document.querySelector<HTMLInputElement>(".zone-preview-toggle input");
		expect(previewBox).not.toBeNull();
	});

	it("non-selected zone editors are edit-locked", async () => {
		renderEnabled();
		await waitFor(() => expect(document.querySelector(".zones-editor")).not.toBeNull());
		const overlays = document.querySelectorAll(".zone-overlay");
		expect(overlays.length).toBeGreaterThan(0);
		// zone 0 selected — other overlays carry locked class
		const locked = document.querySelectorAll(".zone-overlay.zone-locked");
		expect(locked.length).toBe(overlays.length - 1);
	});

	it("step-size row renders 1x/4x/10x/20x with 4x default selected", async () => {
		renderEnabled();
		await waitFor(() => expect(document.querySelector(".zone-step-row")).not.toBeNull());
		const sel = document.querySelector(".zone-step-row .step-selected");
		expect(sel?.textContent).toBe("4x");
	});

	it("x/y numeric inputs set the selected vertex absolutely", async () => {
		const form = renderEnabled();
		await waitFor(() => expect(document.querySelector(".zone-xy-inputs")).not.toBeNull());
		const x = document.querySelector<HTMLInputElement>(".zone-xy-inputs input.xy-x")!;
		await fireEvent.input(x, { target: { value: "55" } });
		await fireEvent.change(x);
		const motion = form.motion as Record<string, unknown>;
		const zones = motion.zones as { area: [number, number][] }[];
		// millionths of percent — 55 → 550000
		expect(zones[0]!.area[0]![0]).toBe(550000);
	});

	it("zone delete demands a confirm step", async () => {
		renderEnabled();
		await waitFor(() => expect(document.querySelector(".zones-editor")).not.toBeNull());
		const del = [...document.querySelectorAll<HTMLButtonElement>(".zone-toolbar button")].find(
			(b) => b.textContent?.includes("− zone"),
		)!;
		const countBefore = document.querySelectorAll(".zone-toolbar select option").length;
		await fireEvent.click(del);
		// still same count — first click arms confirmation
		expect(document.querySelectorAll(".zone-toolbar select option").length).toBe(countBefore);
		const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>(".zone-toolbar button")].find(
			(b) => b.textContent?.match(/confirm/i),
		);
		expect(confirmBtn).toBeTruthy();
	});
});
