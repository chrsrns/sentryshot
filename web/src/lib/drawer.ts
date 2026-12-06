// SPDX-License-Identifier: GPL-2.0-or-later

// Drawer primitive — overlay panel.
// Placement is caller-owned: the panel must already be in the DOM (the
// primitive never moves nodes, so svelte-managed trees stay valid — it
// only manages behavior: history, focus, keys). with strict-LIFO registry, system-Back
// integration via a single pushState entry per open session, focus trap,
// and capture-phase Escape handling.
//
// History algebra: open pushes {drawer:1, id} exactly once. A popstate
// landing on a non-own shape while open means the browser consumed the
// entry — the drawer closes without further navigation. Landing on the own
// shape means a foreign entry above was popped — the drawer stays open.
// Programmatic close issues history.back() only when the own entry is on
// top; otherwise it closes locally and leaves inert debris (accepted
// posture). Closed drawers never act on popstate.

interface DrawerOpts {
	// Static element, or getter resolved at close time — use a getter when
	// the invoker identity is only known at open time (framework state).
	invoker?: HTMLElement | (() => HTMLElement | undefined) | undefined;
	// Optional backdrop element: visibility synced with open state, click
	// closes the drawer. Caller-owned placement like the panel.
	backdrop?: HTMLElement | undefined;
	// Called on every open→closed transition, including browser-back and
	// Escape closes, so framework state can resync.
	onclose?: (() => void) | undefined;
}

interface Entry {
	id: number;
	panel: HTMLElement;
	invoker?: HTMLElement | (() => HTMLElement | undefined) | undefined;
	backdrop?: HTMLElement | undefined;
	onclose?: (() => void) | undefined;
	previouslyFocused: Element | null;
	open: boolean;
	keydownHandler: (e: KeyboardEvent) => void;
	backdropClickHandler?: () => void;
}

let registry: Entry[] = [];
let nextId = 1;
let popstateAttached = false;

// Lane bundles each embed their own copy of this module — ids collide
// across bundles. The owner token discriminates: distinct per module
// instance, constant within it, so same-bundle entries stay ordered.
const OWNER = Math.random().toString(36).slice(2);

function ownShape(id: number): object {
	return { drawer: 1, owner: OWNER, id };
}

function isOwnShape(state: unknown, id: number): boolean {
	if (typeof state !== "object" || state === null) return false;
	const s = state as { drawer?: number; owner?: string; id?: number };
	return s.drawer === 1 && s.owner === OWNER && s.id === id;
}

function focusables(panel: HTMLElement): HTMLElement[] {
	return [...panel.querySelectorAll("button, a[href], input, select, textarea, [tabindex]")] as HTMLElement[];
}

function closeLocal(entry: Entry) {
	if (!entry.open) return;
	entry.open = false;
	document.removeEventListener("keydown", entry.keydownHandler, true);
	if (entry.backdrop && entry.backdropClickHandler) {
		entry.backdrop.removeEventListener("click", entry.backdropClickHandler);
		entry.backdrop.hidden = true;
	}
	entry.panel.hidden = true;
	registry = registry.filter((e) => e !== entry);
	const inv = typeof entry.invoker === "function" ? entry.invoker() : entry.invoker;
	const target = inv ?? entry.previouslyFocused;
	if (target instanceof HTMLElement) target.focus();
	entry.onclose?.();
}

function onPopstate() {
	const state = history.state;
	for (const entry of [...registry]) {
		if (!entry.open) continue;
		if (isOwnShape(state, entry.id)) continue; // foreign above popped — stay open
		closeLocal(entry); // browser consumed own entry — no further navigation
	}
}

function ensurePopstate() {
	if (popstateAttached) return;
	popstateAttached = true;
	window.addEventListener("popstate", onPopstate);
}

export interface Drawer {
	open(): void;
	close(): void;
	isOpen(): boolean;
}

export function newDrawer(panel: HTMLElement, opts: DrawerOpts = {}): Drawer {
	const id = nextId++;
	const entry: Entry = {
		id,
		panel,
		invoker: opts.invoker,
		backdrop: opts.backdrop,
		onclose: opts.onclose,
		previouslyFocused: null,
		open: false,
		keydownHandler: () => {},
	};

	entry.keydownHandler = (e: KeyboardEvent) => {
		if (!entry.open) return;
		if (registry[registry.length - 1] !== entry) return; // only top drawer acts
		if (e.key === "Escape") {
			e.stopPropagation();
			e.preventDefault();
			api.close();
			return;
		}
		if (e.key !== "Tab") return;
		const items = focusables(panel);
		if (items.length === 0) {
			e.preventDefault();
			return;
		}
		const active = document.activeElement as HTMLElement | null;
		const inside = active !== null && panel.contains(active);
		if (!inside) {
			e.preventDefault();
			items[0]?.focus();
			return;
		}
		const idx = items.indexOf(active);
		if (!e.shiftKey && idx === items.length - 1) {
			e.preventDefault();
			items[0]?.focus();
		} else if (e.shiftKey && idx === 0) {
			e.preventDefault();
			items[items.length - 1]?.focus();
		}
	};

	function closeCascade() {
		// Strict LIFO: closing a drawer also closes every drawer above it.
		const idx = registry.indexOf(entry);
		if (idx < 0) return;
		for (const above of [...registry.slice(idx + 1)]) {
			closeOne(above);
		}
	}

	function closeOne(e2: Entry) {
		if (!e2.open) return;
		const ownOnTop = isOwnShape(history.state, e2.id);
		closeLocal(e2);
		if (ownOnTop) history.back();
	}

	const api: Drawer = {
		open() {
			if (entry.open) return;
			ensurePopstate();
			entry.open = true;
			// Fresh id every open: a consumed entry's debris must never
			// alias a later reopen under multi-step history jumps.
			entry.id = nextId++;
			entry.previouslyFocused = document.activeElement;
			registry.push(entry);
			history.pushState(ownShape(entry.id), "");
			panel.hidden = false;
			if (entry.backdrop) {
				entry.backdrop.hidden = false;
				entry.backdropClickHandler = () => api.close();
				entry.backdrop.addEventListener("click", entry.backdropClickHandler);
			}
			document.addEventListener("keydown", entry.keydownHandler, true);
			const first = focusables(panel)[0] ?? panel;
			if (first instanceof HTMLElement) {
				if (first === panel && !first.hasAttribute("tabindex")) first.tabIndex = -1;
				first.focus();
			}
		},
		close() {
			if (!entry.open) return;
			closeCascade();
			closeOne(entry);
		},
		isOpen: () => entry.open,
	};
	return api;
}

export function resetDrawerRegistry() {
	for (const e of [...registry]) closeLocal(e);
	registry = [];
}
