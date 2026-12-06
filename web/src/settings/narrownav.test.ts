// SPDX-License-Identifier: GPL-2.0-or-later

// Narrow list→detail navigation contract — cross-tab truth table, back
// semantics, state preservation and focus movement. Lane mode is driven
// by setting laneMode.current directly: same module state production uses.

import { describe, expect, it, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/svelte";
import { tick } from "svelte";
import MonitorsTab from "./MonitorsTab.svelte";
import BackDecisionHost from "../lib/components/BackDecisionHost.svelte";
import GroupsTab from "./GroupsTab.svelte";
import AccountsTab from "./AccountsTab.svelte";
import { monitorsStore, uiDataStore } from "../lib/state/stores.svelte";
import { navigationGuard } from "../lib/navigation-guard.svelte";
import { laneMode } from "../lib/lanewidth.svelte";
import { TOAST_EVENT } from "../lib/toasts.svelte";
import {
	installPopstateRouter,
	resetForTests,
	onLaneMode,
	tabCallbacks,
	anySelection,
} from "../lib/narrowhistory.svelte";
import { checkNavigation } from "../lib/navigation-guard.svelte";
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

function seed(monitors: Monitor[], groups: UiData["monitorGroups"] = {}) {
	monitorsStore.monitors = Object.fromEntries(monitors.map((m) => [m.id, m]));
	uiDataStore.data = {
		csrfToken: "t",
		currentPage: "settings",
		isAdmin: true,
		monitorsInfo: {},
		monitorGroups: groups,
	};
}

function flushEcho(): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, 20);
	});
}

// Lane mode lives in two modules that production wires through the
// ResizeObserver callback — tests set both, exactly as that wiring does.
function setLane(mode: "narrow" | "medium" | "wide") {
	laneMode.current = mode;
	onLaneMode(mode);
}

// Mirror the App-level wiring: tabs register their own selection
// callbacks on mount, the router here supplies guard + mutation plumbing
// exactly as the settings shell does in production.
let stopRouter: (() => void) | undefined;

beforeEach(() => {
	stopRouter?.();
	resetForTests();
	history.replaceState(null, "");
	stopRouter = installPopstateRouter({
		guard: () => checkNavigation(),
		selectEntity: (t, entity) => tabCallbacks(t)?.select(entity),
		clearSelection: (t) => tabCallbacks(t)?.clear(),
		resetWorking: (t) => tabCallbacks(t)?.resetWorking(),
		currentSelection: () => anySelection(),
		onBlocked: () => {},
	});
	monitorsStore.monitors = {};
	uiDataStore.data = undefined;
	navigationGuard.dirty = false;
	navigationGuard.saving = false;
	setLane("wide");
	vi.restoreAllMocks();
});

function captureToasts(): Array<{ kind: string; text: string }> {
	const seen: Array<{ kind: string; text: string }> = [];
	window.addEventListener(TOAST_EVENT, (e) => {
		seen.push((e as CustomEvent).detail);
	});
	return seen;
}

function masterEl(): HTMLElement | null {
	return document.querySelector(".master-pane");
}
function detailEl(): HTMLElement | null {
	return document.querySelector(".detail-pane");
}
function masterDetail(): HTMLElement | null {
	return document.querySelector(".master-detail");
}

describe("narrow visibility truth table", () => {
	it("narrow + no selection: master visible, detail hidden", () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		expect(masterDetail?.()?.classList.contains("has-selection")).toBe(false);
		expect(masterEl()).not.toBeNull();
		expect(detailEl()).not.toBeNull();
	});

	it("narrow + valid selection: has-selection set", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("cam"));
		expect(masterDetail()?.classList.contains("has-selection")).toBe(true);
	});

	it("selection invalidation drops has-selection", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("cam"));
		expect(masterDetail()?.classList.contains("has-selection")).toBe(true);
		delete monitorsStore.monitors["a"];
		await tick();
		expect(masterDetail()?.classList.contains("has-selection")).toBe(false);
	});

	it("groups tab tracks valid selection in working map", async () => {
		setLane("narrow");
		seed([], { g1: { id: "g1", name: "grp", monitors: [] } });
		render(GroupsTab);
		expect(masterDetail()?.classList.contains("has-selection")).toBe(false);
		await fireEvent.click(screen.getByText("grp"));
		expect(masterDetail()?.classList.contains("has-selection")).toBe(true);
	});
});

describe("detail-back semantics", () => {
	it("renders back button only when detail open, with accessible name", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		expect(document.querySelector(".detail-back")).toBeNull();
		await fireEvent.click(screen.getByText("cam"));
		const back = document.querySelector(".detail-back");
		expect(back).not.toBeNull();
		expect(back?.getAttribute("aria-label") ?? back?.textContent?.toLowerCase()).toContain("back");
	});

	it("clean back clears selection", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("cam"));
		await fireEvent.click(document.querySelector(".detail-back")!);
		await flushEcho();
		expect(masterDetail()?.classList.contains("has-selection")).toBe(false);
	});

	it("saving back is blocked with toast, selection kept", async () => {
		const toasts = captureToasts();
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("cam"));
		navigationGuard.saving = true;
		await fireEvent.click(document.querySelector(".detail-back")!);
		expect(masterDetail()?.classList.contains("has-selection")).toBe(true);
		expect(toasts.some((t) => t.text.includes("save in flight"))).toBe(true);
	});

	it("dirty back shows confirm with return-to-list copy", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		render(BackDecisionHost);
		await fireEvent.click(screen.getByText("cam"));
		navigationGuard.dirty = true;
		await fireEvent.click(document.querySelector(".detail-back")!);
		const discard = document.querySelector(".confirm-discard");
		expect(discard?.textContent?.toLowerCase()).toContain("return to list");
		expect(discard?.textContent?.toLowerCase()).not.toContain("switch");
	});

	it("dirty back stay keeps selection; discard clears", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		render(BackDecisionHost);
		await fireEvent.click(screen.getByText("cam"));
		navigationGuard.dirty = true;
		await fireEvent.click(document.querySelector(".detail-back")!);
		await fireEvent.click(screen.getByText("Stay"));
		expect(masterDetail()?.classList.contains("has-selection")).toBe(true);
		await fireEvent.click(document.querySelector(".detail-back")!);
		await fireEvent.click(document.querySelector(".confirm-discard")!);
		await flushEcho();
		expect(masterDetail()?.classList.contains("has-selection")).toBe(false);
	});
});

describe("state preservation across lane-mode transitions", () => {
	it("monitor filter input survives narrow→medium→narrow flip", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		const filter = screen.getByPlaceholderText("filter") as HTMLInputElement;
		await fireEvent.input(filter, { target: { value: "ca" } });
		setLane("medium");
		await tick();
		setLane("narrow");
		await tick();
		expect((screen.getByPlaceholderText("filter") as HTMLInputElement).value).toBe("ca");
	});

	it("group create input survives mode flip", async () => {
		setLane("narrow");
		seed([], { g1: { id: "g1", name: "grp", monitors: [] } });
		render(GroupsTab);
		const input = screen.getByPlaceholderText("new group id") as HTMLInputElement;
		await fireEvent.input(input, { target: { value: "g2" } });
		setLane("medium");
		await tick();
		setLane("narrow");
		await tick();
		expect((screen.getByPlaceholderText("new group id") as HTMLInputElement).value).toBe("g2");
	});
});

describe("focus movement", () => {
	it("narrow row selection moves focus to detail-back", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("cam"));
		await tick();
		await tick();
		expect(document.activeElement?.classList.contains("detail-back")).toBe(true);
	});

	it("wide row selection does not move focus", async () => {
		setLane("wide");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("cam"));
		await tick();
		expect(document.activeElement?.classList.contains("detail-back")).toBe(false);
	});

	it("clean back returns focus to originating row", async () => {
		setLane("narrow");
		seed([monitor("a", "cam"), monitor("b", "zed")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("zed"));
		await tick();
		await fireEvent.click(document.querySelector(".detail-back")!);
		await tick();
		await tick();
		const row = screen.getByText("zed").closest("button");
		expect(document.activeElement).toBe(row);
	});
});

describe("history session invalidation on delete", () => {
	it("self-delete while detail active replaces history entry with base marker", async () => {
		// Groups delete path mutates the working map and clears selection
		// in one flush — the exact ordering that must not strand the
		// history entry on the dead entity.
		setLane("narrow");
		seed([], { g1: { id: "g1", name: "grp", monitors: [] } });
		render(GroupsTab);
		await screen.findByText("grp");
		await fireEvent.click(screen.getByText("grp"));
		await tick();
		expect((history.state as { entity?: string }).entity).toBe("g1");
		await fireEvent.click(screen.getByText("Delete"));
		await tick();
		await fireEvent.click(screen.getByText("confirm"));
		await tick();
		expect((history.state as { base?: boolean }).base).toBe(true);
	});

	it("external deletion with selection intact still invalidates", async () => {
		setLane("narrow");
		seed([monitor("a", "cam")]);
		render(MonitorsTab, { props: { onadd: () => {} } });
		await fireEvent.click(screen.getByText("cam"));
		await tick();
		expect((history.state as { entity?: string }).entity).toBe("a");
		monitorsStore.monitors = {};
		await tick();
		expect((history.state as { base?: boolean }).base).toBe(true);
	});
});
