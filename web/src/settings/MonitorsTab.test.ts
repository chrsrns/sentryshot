// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/svelte";
import MonitorsTab from "./MonitorsTab.svelte";
import { monitorsStore, uiDataStore } from "../lib/state/stores.svelte";
import type { Monitor, UiData } from "../lib/wire-types";

function monitor(id: string, name: string, enable = true): Monitor {
	return {
		id,
		name,
		enable,
		source: "rtsp",
		alwaysRecord: false,
		videoLength: 15,
		ptz: { enable: false, onvifAddr: "" },
	};
}

function seed(monitors: Monitor[], info: UiData["monitorsInfo"] = {}) {
	monitorsStore.monitors = Object.fromEntries(monitors.map((m) => [m.id, m]));
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin: true,
		monitorsInfo: info,
	};
}

beforeEach(() => {
	monitorsStore.monitors = {};
	uiDataStore.data = undefined;
});

describe("MonitorsTab", () => {
	it("renders rows sorted by name", () => {
		seed([monitor("b", "zebra"), monitor("a", "alpha"), monitor("c", "mid")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		const names = [...document.querySelectorAll(".row-name")].map((e) => e.textContent);
		expect(names).toEqual(["alpha", "mid", "zebra"]);
	});

	it("filter narrows by name and id", async () => {
		seed([monitor("a", "front door"), monitor("b", "back yard")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.input(screen.getByPlaceholderText("filter"), {
			target: { value: "back" },
		});
		const names = [...document.querySelectorAll(".row-name")].map((e) => e.textContent);
		expect(names).toEqual(["back yard"]);
	});

	it("disabled monitor carries badge and class", () => {
		seed([monitor("a", "cam", false)]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		expect(screen.getByText("disabled")).toBeTruthy();
		expect(document.querySelector(".monitor-disabled")).not.toBeNull();
	});

	it("codec and sub badges render from boot-time monitorsInfo", () => {
		seed([monitor("a", "cam")], { a: { videoCodec: "h265", subStream: true } });
		render(MonitorsTab, { props: { onadd: () => {} } });
		expect(screen.getByText("h265")).toBeTruthy();
		expect(screen.getByText("sub")).toBeTruthy();
	});

	it("codec-absent renders no badge, no error", () => {
		seed([monitor("a", "cam")], {});
		render(MonitorsTab, { props: { onadd: () => {} } });
		expect(document.querySelector(".badge-codec")).toBeNull();
	});

	it("add button fires onadd", async () => {
		let added = false;
		render(MonitorsTab, {
			props: { onadd: () => (added = true) },
		});
		await fireEvent.click(screen.getByText("+ Add"));
		expect(added).toBe(true);
	});

	it("row click selects the monitor", async () => {
		seed([monitor("a", "cam")]);
		const { component } = render(MonitorsTab, {
			props: { onadd: () => {}, selected: undefined },
		});
		await fireEvent.click(screen.getByText("cam"));
		expect(document.querySelector(".master-row.selected")).not.toBeNull();
		void component;
	});
});
