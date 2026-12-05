// SPDX-License-Identifier: GPL-2.0-or-later

// Canonical detail-history session machine for the settings lane. One
// history entry per detail session; system Back/Forward, the narrow
// detail-back button and tab switches all funnel through the same
// suspension path so UI position and history position never diverge
// beyond the single compensated transient. Lifecycle (active/suspended/
// terminated) lives in memory — serialized entries carry no status, and
// entries surviving a reload are indistinguishable from live ones, so
// unknown tokens are always treated as stale.

import { untrack } from "svelte";
import { focusMasterRow } from "./focus";

export type DetailTab = "monitors" | "groups" | "accounts";
export type MachineState =
	| "idle"
	| "detail-active"
	| "detail-suspended"
	| "consuming-entry"
	| "decision-pending"
	| "terminated";

export interface DetailEntry {
	v: 1;
	tab: DetailTab;
	entity: string;
	session: string;
}
export interface BaseEntry {
	v: 1;
	base: true;
}

export interface NarrowRouter {
	guard: () => "allow" | "needs-confirm" | "blocked-saving";
	selectEntity: (tab: DetailTab, entity: string) => void;
	clearSelection: (tab: DetailTab) => void;
	resetWorking: (tab: DetailTab) => void;
	currentSelection: () => { tab: DetailTab; entity: string } | undefined;
	onBlocked: () => void;
}

type Lifecycle = "active" | "suspended" | "terminated";

export const activeSession = $state<{ current: { tab: DetailTab; entity: string; session: string } | undefined }>({
	current: undefined,
});
export const pendingDecision = $state<{ current: { tab: DetailTab; entity: string } | undefined }>({
	current: undefined,
});
export const machineState = $state<{ current: MachineState }>({ current: "idle" });

let registry = new Map<string, Lifecycle>();
let mode: "narrow" | "medium" | "wide" = "wide";
let router: NarrowRouter | undefined;
let consuming = false;

export function resetForTests(): void {
	registry = new Map();
	mode = "wide";
	router = undefined;
	consuming = false;
	activeSession.current = undefined;
	pendingDecision.current = undefined;
	machineState.current = "idle";
}

function baseMarker(): BaseEntry {
	return { v: 1, base: true };
}

function isDetailShaped(state: unknown): state is DetailEntry {
	if (typeof state !== "object" || state === null) return false;
	const s = state as Record<string, unknown>;
	return (
		s.v === 1 &&
		typeof s.tab === "string" &&
		typeof s.entity === "string" &&
		typeof s.session === "string"
	);
}

function newToken(): string {
	return crypto.randomUUID();
}

export function onLaneMode(m: "narrow" | "medium" | "wide"): void {
	const was = mode;
	mode = m;
	if (m !== "narrow" || was === "narrow") return;
	// Resize into narrow: an existing valid selection starts a session.
	if (untrack(() => activeSession.current) !== undefined) return;
	const sel = router?.currentSelection();
	if (sel) enterDetail(sel);
}

export function enterDetail({ tab, entity }: { tab: DetailTab; entity: string }): void {
	if (mode !== "narrow") return;
	// Imperative api — untracked so callers inside effects never subscribe
	// to the machine internals they transitively read here (a tracked
	// read re-fires the effect on every transition, re-entering detail
	// in the middle of its own consumption).
	const [active, machine] = untrack(() => [activeSession.current, machineState.current] as const);
	if (machine === "consuming-entry" || machine === "decision-pending") return;
	if (active !== undefined && machine === "detail-active") {
		if (active.entity === entity && active.tab === tab) return;
		// Entity change within session — same token, replace in place.
		activeSession.current = { tab, entity, session: active.session };
		history.replaceState({ v: 1, tab, entity, session: active.session } satisfies DetailEntry, "");
		return;
	}
	const session = newToken();
	registry.set(session, "active");
	history.pushState({ v: 1, tab, entity, session } satisfies DetailEntry, "");
	activeSession.current = { tab, entity, session };
	machineState.current = "detail-active";
}

// Suspend bookkeeping shared by every consumption path — system Back,
// detail-back echo and tab-switch echo all land here exactly once.
function suspendActive(): void {
	const active = activeSession.current;
	if (active === undefined) return;
	registry.set(active.session, "suspended");
	router?.clearSelection(active.tab);
	activeSession.current = undefined;
	machineState.current = "detail-suspended";
}

export function clearDetail({ consumeEntry }: { consumeEntry: boolean }): void {
	if (untrack(() => activeSession.current) === undefined) return;
	if (untrack(() => machineState.current) === "consuming-entry") return; // serialized
	if (!consumeEntry) {
		suspendActive();
		return;
	}
	consuming = true;
	machineState.current = "consuming-entry";
	history.back();
}

export function invalidateDetail(_reason: "delete" | "invalid-selection"): void {
	const active = untrack(() => activeSession.current);
	if (active === undefined) return;
	registry.set(active.session, "terminated");
	// UI and history must agree immediately: if the current entry is the
	// dead session's detail state, overwrite it with the base marker.
	const st = history.state as unknown;
	if (isDetailShaped(st) && st.session === active.session) {
		history.replaceState(baseMarker(), "");
	}
	activeSession.current = undefined;
	pendingDecision.current = undefined;
	machineState.current = "idle";
}

function compensate(token: string, tab: DetailTab, entity: string): void {
	// Compensation pushes reuse the session token: they are not session
	// starts and they inherit the Forward-restore role of the entry.
	history.pushState({ v: 1, tab, entity, session: token } satisfies DetailEntry, "");
}

function onPopstate(event: PopStateEvent): void {
	if (router === undefined) return;
	const state = event.state as unknown;

	// Echo of our own programmatic consumption — never re-guarded.
	if (consuming) {
		consuming = false;
		suspendActive();
		return;
	}

	// Nested navigation while a dirty decision is pending: the pop just
	// consumed the compensation entry — re-compensate immediately and
	// keep the existing confirm open.
	if (machineState.current === "decision-pending") {
		const pending = pendingDecision.current;
		const active = activeSession.current;
		if (pending && active) {
			compensate(active.session, pending.tab, pending.entity);
		}
		return;
	}

	if (isDetailShaped(state)) {
		const status = registry.get(state.session);
		if (status === "suspended") {
			// System navigation onto a suspended valid entry — reactivate
			// the same session through the guard, no new push, no new token.
			const decision = router.guard();
			if (decision === "blocked-saving") {
				router.onBlocked();
				return;
			}
			if (decision === "needs-confirm") {
				// Reactivation loses dirty state elsewhere — surface the same
				// centralized confirm; position is already on the entry.
				pendingDecision.current = { tab: state.tab, entity: state.entity };
				machineState.current = "decision-pending";
				return;
			}
			registry.set(state.session, "active");
			activeSession.current = { tab: state.tab, entity: state.entity, session: state.session };
			machineState.current = "detail-active";
			router.selectEntity(state.tab, state.entity);
			return;
		}
		if (status === "active") {
			// Landing on the live entry (e.g. Forward after suspension
			// echo) — nothing to do, UI and history already agree.
			return;
		}
		// Unknown or terminated token — stale entry, possibly surviving a
		// reload. UI no-op; compensate the position to the base marker.
		history.replaceState(baseMarker(), "");
		return;
	}

	// Base-shaped or foreign state: system Back off the detail.
	if (activeSession.current === undefined) return;
	const active = activeSession.current;
	const decision = router.guard();
	if (decision === "allow") {
		suspendActive();
		// System Back follows the back focus rule — originating row when
		// still rendered, else the master list fallback chain.
		focusMasterRow();
	} else if (decision === "blocked-saving") {
		compensate(active.session, active.tab, active.entity);
		router.onBlocked();
	} else {
		compensate(active.session, active.tab, active.entity);
		pendingDecision.current = { tab: active.tab, entity: active.entity };
		machineState.current = "decision-pending";
	}
}

export function resolveDecision(decision: "stay" | "discard"): void {
	if (machineState.current !== "decision-pending") return;
	const pending = pendingDecision.current;
	pendingDecision.current = undefined;
	if (decision === "stay") {
		machineState.current =
			activeSession.current === undefined ? "idle" : "detail-active";
		return;
	}
	// Discard: reset working state first so no stale edits linger, then
	// consume the detail entry — the echo popstate finishes suspension.
	if (pending) router?.resetWorking(pending.tab);
	focusMasterRow();
	if (activeSession.current === undefined) {
		machineState.current = "idle";
	} else {
		consuming = true;
		machineState.current = "consuming-entry";
		history.back();
	}
}

// Tab callback registry — selection state lives inside the tab
// components, so the router can't know it directly. Each tab registers
// handlers on mount; App's router implementation delegates through this
// registry.
export interface TabHandlers {
	select: (entity: string) => void;
	clear: () => void;
	resetWorking: () => void;
	selected: () => string | undefined;
}

const tabHandlers = new Map<DetailTab, TabHandlers>();

export function registerTab(tab: DetailTab, handlers: TabHandlers): () => void {
	tabHandlers.set(tab, handlers);
	return () => {
		if (tabHandlers.get(tab) === handlers) tabHandlers.delete(tab);
	};
}

export function tabCallbacks(tab: DetailTab): TabHandlers | undefined {
	return tabHandlers.get(tab);
}

export function anySelection(): { tab: DetailTab; entity: string } | undefined {
	for (const [tab, h] of tabHandlers) {
		const sel = h.selected();
		if (sel !== undefined) return { tab, entity: sel };
	}
	return undefined;
}

// Dirty detail-back and dirty tab-switch open the same centralized
// confirm the system-Back path uses — position untouched because no
// popstate happened, so no compensation is needed here.
export function requestDecision(tab: DetailTab, entity: string): void {
	if (machineState.current === "decision-pending") return;
	pendingDecision.current = { tab, entity };
	machineState.current = "decision-pending";
}

export function installPopstateRouter(r: NarrowRouter): () => void {
	router = r;
	// Bootstrap normalization: lane owns the entry shape, so a null or
	// foreign boot state becomes the versioned base marker, and a
	// reload-surviving detail state (unknown token by definition — the
	// registry is empty at boot) is overwritten before first render.
	const st = history.state as unknown;
	if (st === null || st === undefined) {
		history.replaceState(baseMarker(), "");
	} else if (isDetailShaped(st) && !registry.has(st.session)) {
		history.replaceState(baseMarker(), "");
	}
	window.addEventListener("popstate", onPopstate);
	return () => {
		window.removeEventListener("popstate", onPopstate);
		router = undefined;
	};
}
