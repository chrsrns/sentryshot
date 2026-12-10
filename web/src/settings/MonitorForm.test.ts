// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import MonitorForm from "./MonitorForm.svelte";
import { monitorsStore, uiDataStore } from "../lib/state/stores.svelte";
import type { Monitor } from "../lib/wire-types";

function monitor(id = "m1", enable = true): Monitor {
	return {
		id,
		name: "testcam",
		enable,
		source: "rtsp",
		alwaysRecord: false,
		videoLength: 15,
		sourcertsp: { protocol: "tcp", mainStream: "rtsp://cam/main", subStream: "" },
		ptz: { enable: false, onvifAddr: "" },
		audio: { enable: false },
	};
}

function seed(m: Monitor) {
	monitorsStore.monitors = { [m.id]: m };
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin: true,
		monitorsInfo: {},
	};
}

function mockFetchAllOk() {
	vi.stubGlobal(
		"fetch",
		vi.fn().mockImplementation((url: string) =>
			Promise.resolve(
				url.includes("api/monitors")
					? new Response(JSON.stringify({ m1: monitor() }), { status: 200 })
					: new Response("", { status: 200 }),
			),
		),
	);
}

beforeEach(() => {
	vi.unstubAllGlobals();
	monitorsStore.monitors = {};
	uiDataStore.data = undefined;
});

describe("MonitorForm", () => {
	it("renders section inputs from the loaded monitor", () => {
		seed(monitor());
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("testcam");
	});

	it("clean form disables save; edit enables it", async () => {
		seed(monitor());
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		const save = screen.getByRole("button", { name: /save/i }) as HTMLButtonElement;
		expect(save.disabled).toBe(true);
		await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "renamed" } });
		expect(save.disabled).toBe(false);
	});

	it("edit then revert to original is clean again", async () => {
		seed(monitor());
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		const input = screen.getByLabelText("Name");
		await fireEvent.input(input, { target: { value: "x" } });
		await fireEvent.input(input, { target: { value: "testcam" } });
		expect((screen.getByRole("button", { name: /save/i }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("discard reverts to the last loaded values", async () => {
		seed(monitor());
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		const input = screen.getByLabelText("Name") as HTMLInputElement;
		await fireEvent.input(input, { target: { value: "renamed" } });
		await fireEvent.click(screen.getByRole("button", { name: /discard/i }));
		expect(input.value).toBe("testcam");
	});

	it("validation error blocks save and shows inline", async () => {
		seed(monitor());
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "" } });
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		expect(document.body.textContent).toMatch(/required/i);
	});

	it("happy path save locks inputs mid-flight and toasts after", async () => {
		seed(monitor());
		mockFetchAllOk();
		let resolveRestart: ((r: Response) => void) | undefined;
		vi.mocked(fetch).mockImplementation((input: unknown) => {
			const url = String(input);
			if (url.includes("restart"))
				return new Promise<Response>((resolve) => {
					resolveRestart = resolve;
				});
			return Promise.resolve(
				url.includes("api/monitors")
					? new Response(JSON.stringify({ m1: monitor() }), { status: 200 })
					: new Response("", { status: 200 }),
			);
		});
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "renamed" } });
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		await waitFor(() => {
			expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true);
		});
		await waitFor(() => expect(resolveRestart).toBeDefined());
		resolveRestart!(new Response("", { status: 200 }));
		await waitFor(() => {
			expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(false);
		});
	});

	it("successful save clears dirty", async () => {
		seed(monitor());
		mockFetchAllOk();
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "renamed" } });
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		await waitFor(() => {
			expect((screen.getByRole("button", { name: /save/i }) as HTMLButtonElement).disabled).toBe(true);
		});
	});

	it("delete requires confirm then fires ondeleted", async () => {
		seed(monitor());
		mockFetchAllOk();
		let deleted = false;
		render(MonitorForm, {
			props: { monitorId: "m1", ondeleted: () => (deleted = true) },
		});
		await fireEvent.click(screen.getByRole("button", { name: "Delete" }));
		await fireEvent.click(screen.getByRole("button", { name: "confirm" }));
		await waitFor(() => expect(deleted).toBe(true));
	});
});

describe("validation error summary", () => {
	it("submit with invalid fields lists errors and scroll targets exist", async () => {
		seed(monitor());
		mockFetchAllOk();
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		await fireEvent.input(document.querySelector('[data-anchor="name"] input')!, {
			target: { value: "" },
		});
		await fireEvent.click(screen.getByRole("button", { name: /save/i }));
		const summary = document.querySelector(".error-summary");
		expect(summary).toBeTruthy();
		expect(summary!.textContent).toContain("Name");
		// anchor scroll — jsdom lacks scrollIntoView; stub it
		const el = document.querySelector('[data-anchor="name"]') as HTMLElement;
		const scrolls: string[] = [];
		el.scrollIntoView = () => scrolls.push("scrolled");
		const link = summary!.querySelector(".error-summary-link") as HTMLButtonElement;
		await fireEvent.click(link);
		expect(scrolls).toEqual(["scrolled"]);
	});
});

describe("audio command row exposure", () => {
	it("unsaved audio enable toggle does not render audio command row", async () => {
		seed(monitor());
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		await fireEvent.click(screen.getByRole("button", { name: /audio/i }));
		expect(screen.queryByText("hold to talk")).toBeNull();
		const audioSection = screen.getByRole("button", { name: /audio/i }).closest("section");
		const enable = audioSection?.querySelector('input[type="checkbox"]');
		if (!enable) throw new Error("audio enable checkbox missing");
		await fireEvent.click(enable);
		expect(screen.queryByText("hold to talk")).toBeNull();
	});

	it("persisted enabled audio renders audio command row", async () => {
		const m = monitor();
		m.audio = { enable: true };
		seed(m);
		render(MonitorForm, { props: { monitorId: "m1", ondeleted: () => {} } });
		await fireEvent.click(screen.getByRole("button", { name: /audio/i }));
		expect(screen.getByText("hold to talk")).toBeTruthy();
	});
});
