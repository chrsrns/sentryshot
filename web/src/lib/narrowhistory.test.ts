// SPDX-License-Identifier: GPL-2.0-or-later

// narrowhistory state machine truth table. jsdom implements pushState/
// replaceState/history.state but traversal is manually driven: tests
// dispatch PopStateEvent with explicit state payloads to simulate system
// Back/Forward landings exactly as a browser would deliver them.

import { describe, expect, it, beforeEach, vi } from "vitest";
import {
	enterDetail,
	clearDetail,
	invalidateDetail,
	onLaneMode,
	installPopstateRouter,
	resolveDecision,
	activeSession,
	pendingDecision,
	machineState,
	resetForTests,
} from "./narrowhistory.svelte";

interface RouterLog {
	selects: Array<{ tab: string; entity: string }>;
	clears: string[];
	resets: string[];
	blocked: number;
}

function makeRouter(guard: () => "allow" | "needs-confirm" | "blocked-saving" = () => "allow") {
	const log: RouterLog = { selects: [], clears: [], resets: [], blocked: 0 };
	const router = {
		guard,
		selectEntity: (tab: "monitors" | "groups" | "accounts", entity: string) => {
			log.selects.push({ tab, entity });
		},
		clearSelection: (tab: "monitors" | "groups" | "accounts") => {
			log.clears.push(tab);
		},
		resetWorking: (tab: "monitors" | "groups" | "accounts") => {
			log.resets.push(tab);
		},
		currentSelection: () => selection as { tab: "monitors" | "groups" | "accounts"; entity: string } | undefined,
		onBlocked: () => {
			log.blocked++;
		},
	};
	return { router, log };
}

function flushEcho(): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, 20);
	});
}

let selection: { tab: "monitors" | "groups" | "accounts"; entity: string } | undefined;
let cleanup: (() => void) | undefined;

function popstate(state: unknown) {
	window.dispatchEvent(new PopStateEvent("popstate", { state: state ?? null }));
}

function install(router: ReturnType<typeof makeRouter>["router"]) {
	cleanup?.();
	cleanup = installPopstateRouter(router);
}

beforeEach(() => {
	cleanup?.();
	cleanup = undefined;
	resetForTests();
	selection = undefined;
	// Reset history to a single clean null-state entry.
	history.replaceState(null, "");
});

describe("session start", () => {
	it("enterDetail pushes exactly one detail state", () => {
		const { router } = makeRouter();
		install(router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const st = history.state as { v: number; tab?: string; entity?: string; session?: string };
		expect(st.v).toBe(1);
		expect(st.tab).toBe("monitors");
		expect(st.entity).toBe("cam1");
		expect(typeof st.session).toBe("string");
		expect(activeSession.current?.entity).toBe("cam1");
		expect(machineState.current).toBe("detail-active");
	});

	it("entity change within session replaceStates, same token", () => {
		const { router } = makeRouter();
		install(router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token1 = (history.state as { session: string }).session;
		enterDetail({ tab: "monitors", entity: "cam2" });
		const st = history.state as { session: string; entity: string };
		expect(st.entity).toBe("cam2");
		expect(st.session).toBe(token1);
	});

	it("medium/wide selection creates no entry", () => {
		const { router } = makeRouter();
		install(router);
		onLaneMode("wide");
		enterDetail({ tab: "monitors", entity: "cam1" });
		expect((history.state as { base?: boolean }).base).toBe(true);
		expect(activeSession.current).toBeUndefined();
	});

	it("resize into narrow with existing selection starts session", () => {
		const { router } = makeRouter();
		install(router);
		onLaneMode("wide");
		selection = { tab: "monitors", entity: "cam1" };
		onLaneMode("narrow");
		expect((history.state as { entity?: string }).entity).toBe("cam1");
		expect(activeSession.current?.entity).toBe("cam1");
	});

	it("resize continuity creates no duplicate pushes", () => {
		const { router } = makeRouter();
		install(router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token = (history.state as { session: string }).session;
		selection = { tab: "monitors", entity: "cam1" };
		onLaneMode("medium");
		onLaneMode("narrow");
		expect((history.state as { session: string }).session).toBe(token);
	});
});

describe("clean system back", () => {
	it("landing on base suspends session and clears selection", () => {
		const r = makeRouter();
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		popstate({ v: 1, base: true });
		expect(machineState.current).toBe("detail-suspended");
		expect(activeSession.current).toBeUndefined();
		expect(r.log.clears).toEqual(["monitors"]);
	});
});

describe("dirty system back", () => {
	it("compensates synchronously and opens confirm", () => {
		const r = makeRouter(() => "needs-confirm");
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token = (history.state as { session: string }).session;
		popstate({ v: 1, base: true });
		// Position restored synchronously: detail-shaped, same token.
		const st = history.state as { session?: string; entity?: string };
		expect(st.session).toBe(token);
		expect(st.entity).toBe("cam1");
		expect(machineState.current).toBe("decision-pending");
		expect(pendingDecision.current).toBeDefined();
		expect(r.log.clears).toEqual([]);
	});

	it("nested popstate during pending re-compensates without second confirm", () => {
		const r = makeRouter(() => "needs-confirm");
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token = (history.state as { session: string }).session;
		popstate({ v: 1, base: true });
		expect(machineState.current).toBe("decision-pending");
		// User presses system Back again — compensation entry pops.
		popstate({ v: 1, base: true });
		expect((history.state as { session?: string }).session).toBe(token);
		expect(machineState.current).toBe("decision-pending");
	});

	it("stay closes confirm in place, session still active", () => {
		const r = makeRouter(() => "needs-confirm");
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		popstate({ v: 1, base: true });
		resolveDecision("stay");
		expect(machineState.current).toBe("detail-active");
		expect(pendingDecision.current).toBeUndefined();
		expect(r.log.clears).toEqual([]);
		expect((history.state as { entity?: string }).entity).toBe("cam1");
	});

	it("discard resets working state and consumes the entry", async () => {
		const r = makeRouter(() => "needs-confirm");
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		popstate({ v: 1, base: true });
		resolveDecision("discard");
		expect(r.log.resets).toEqual(["monitors"]);
		// jsdom implements real traversal — the echo popstate arrives async.
		await flushEcho();
		expect(machineState.current).toBe("detail-suspended");
		expect(r.log.clears).toEqual(["monitors"]);
	});
});

describe("saving system back", () => {
	it("compensates and reports blocked, no confirm", () => {
		const r = makeRouter(() => "blocked-saving");
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token = (history.state as { session: string }).session;
		popstate({ v: 1, base: true });
		expect((history.state as { session?: string }).session).toBe(token);
		expect(machineState.current).toBe("detail-active");
		expect(pendingDecision.current).toBeUndefined();
		expect(r.log.blocked).toBe(1);
	});
});

describe("forward reactivation", () => {
	it("landing on suspended valid entry restores owning tab+entity", () => {
		const r = makeRouter();
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token = (history.state as { session: string }).session;
		popstate({ v: 1, base: true });
		expect(machineState.current).toBe("detail-suspended");
		r.log.clears.length = 0;
		popstate({ v: 1, tab: "monitors", entity: "cam1", session: token });
		expect(r.log.selects).toEqual([{ tab: "monitors", entity: "cam1" }]);
		expect(machineState.current).toBe("detail-active");
		expect(activeSession.current?.session).toBe(token);
	});

	it("manual reselection after suspension starts a new session", () => {
		const r = makeRouter();
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token1 = (history.state as { session: string }).session;
		popstate({ v: 1, base: true });
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token2 = (history.state as { session: string }).session;
		expect(token2).not.toBe(token1);
	});
});

describe("stale entries", () => {
	it("unknown token navigation replaces with base marker, no restore", () => {
		const r = makeRouter();
		install(r.router);
		onLaneMode("narrow");
		popstate({ v: 1, tab: "monitors", entity: "ghost", session: "deadbeef" });
		expect((history.state as { base?: boolean }).base).toBe(true);
		expect(r.log.selects).toEqual([]);
	});

	it("terminated entry navigation is a ui no-op with base compensation", () => {
		const r = makeRouter();
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		const token = (history.state as { session: string }).session;
		invalidateDetail("delete");
		expect(machineState.current).toBe("idle");
		popstate({ v: 1, tab: "monitors", entity: "cam1", session: token });
		expect(r.log.selects).toEqual([]);
		expect((history.state as { base?: boolean }).base).toBe(true);
	});
});

describe("invalidation", () => {
	it("deletion while active replaceStates base marker immediately", () => {
		const r = makeRouter();
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		invalidateDetail("delete");
		expect((history.state as { base?: boolean }).base).toBe(true);
		expect(activeSession.current).toBeUndefined();
	});
});

describe("programmatic consumption", () => {
	it("clearDetail consume echo popstate does not re-guard", async () => {
		let calls = 0;
		const r = makeRouter(() => {
			calls++;
			return "allow";
		});
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		calls = 0;
		clearDetail({ consumeEntry: true });
		await flushEcho();
		expect(calls).toBe(0);
		expect(machineState.current).toBe("detail-suspended");
		expect(r.log.clears).toEqual(["monitors"]);
	});

	it("double consumption while in-flight is a no-op", () => {
		const r = makeRouter();
		install(r.router);
		onLaneMode("narrow");
		enterDetail({ tab: "monitors", entity: "cam1" });
		clearDetail({ consumeEntry: true });
		expect(machineState.current).toBe("consuming-entry");
		clearDetail({ consumeEntry: true });
		expect(machineState.current).toBe("consuming-entry");
	});
});

describe("install normalization", () => {
	it("null state becomes base marker", () => {
		const r = makeRouter();
		history.replaceState(null, "");
		install(r.router);
		expect((history.state as { base?: boolean }).base).toBe(true);
	});

	it("boot detail-shaped unknown token replaced before first render", () => {
		const r = makeRouter();
		history.replaceState({ v: 1, tab: "monitors", entity: "old", session: "stale-token" }, "");
		install(r.router);
		expect((history.state as { base?: boolean }).base).toBe(true);
	});
});
