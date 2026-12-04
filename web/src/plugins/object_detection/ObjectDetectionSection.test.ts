// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/svelte";
import ObjectDetectionSection from "./ObjectDetectionSection.svelte";
import { uiDataStore } from "../../lib/state/stores.svelte";

const detectorsPayload = {
	cpu: { width: 300, height: 300, labels: ["person", "car"] },
};

function mockFetch() {
	const calls: { url: string; headers: Record<string, string> }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
			if (url.includes("detectors")) {
				return new Response(JSON.stringify(detectorsPayload), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}),
	);
	return calls;
}

function renderSection(odConfig?: Record<string, unknown>) {
	const form = {
		id: "m1",
		objectDetection: odConfig ?? {
			enable: true,
			detectorName: "cpu",
			feedRate: 0.2,
			duration: 120,
			useSubStream: true,
			thresholds: { person: 65 },
			crop: { x: 300000, y: 200000, size: 500000 },
			mask: { enable: false, area: [] },
		},
	} as never;
	render(ObjectDetectionSection, { props: { form, disabled: false } });
	return form as Record<string, unknown>;
}

describe("object detection section", () => {
	beforeEach(() => {
		uiDataStore.data = { csrfToken: "tok123", monitorsInfo: {} } as never;
	});

	it("detectors GET sends the CSRF token — route_admin layers csrf on GET too", async () => {
		const calls = mockFetch();
		renderSection();
		await waitFor(() => expect(calls.some((c) => c.url.includes("detectors"))).toBe(true));
		const get = calls.find((c) => c.url.includes("detectors"))!;
		expect(get.headers["X-CSRF-TOKEN"]).toBe("tok123");
	});

	it("threshold input reads by label name and writes by label name", async () => {
		mockFetch();
		const form = renderSection();
		const input = await waitFor(() => {
			const el = [...document.querySelectorAll<HTMLInputElement>(".od-thresholds input")][0];
			expect(el).toBeTruthy();
			return el!;
		});
		expect(Number(input.value)).toBe(65);
		await fireEvent.input(input, { target: { value: "80" } });
		const od = form.objectDetection as Record<string, unknown>;
		const thresholds = od.thresholds as Record<string, number>;
		expect(thresholds.person).toBe(80);
		expect(thresholds["0"]).toBeUndefined();
	});

	it("crop editor renders x/y/size inputs initialized from denormalized wire values", async () => {
		mockFetch();
		renderSection();
		const x = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>(".crop-inputs .crop-x");
			expect(el).toBeTruthy();
			return el!;
		});
		expect(Number(x.value)).toBe(30);
		expect(Number(document.querySelector<HTMLInputElement>(".crop-inputs .crop-y")!.value)).toBe(20);
		expect(Number(document.querySelector<HTMLInputElement>(".crop-inputs .crop-size")!.value)).toBe(50);
	});

	it("crop edit clamps and writes back in millionths", async () => {
		mockFetch();
		const form = renderSection();
		const x = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>(".crop-inputs .crop-x");
			expect(el).toBeTruthy();
			return el!;
		});
		const size = document.querySelector<HTMLInputElement>(".crop-inputs .crop-size")!;
		x.value = "60";
		await fireEvent.input(x);
		await fireEvent.change(x);
		size.value = "100";
		await fireEvent.input(size);
		await fireEvent.change(size);
		const od = form.objectDetection as Record<string, unknown>;
		const crop = od.crop as Record<string, number>;
		// x=60 → size clamped to 40; millionths on the wire
		expect(crop.x).toBe(600000);
		expect(crop.size).toBe(400000);
	});

	it("crop shaded overlay path is rendered over the preview", async () => {
		mockFetch();
		renderSection();
		await waitFor(() => expect(document.querySelector(".crop-overlay path")).toBeTruthy());
	});
});
