// SPDX-License-Identifier: GPL-2.0-or-later

// Popover primitive — hand-rolled because the browser floor (Firefox 101)
// predates the Popover API (FF125). Anchored panel with viewport clamping,
// menu semantics, focus management.
//
// Placement is caller-owned: the panel stays where it was declared (fixed
// positioning makes DOM location irrelevant), so svelte-managed subtrees
// are never moved. The primitive syncs the hidden attribute with open
// state — panels should start hidden.

const GAP = 6;
const MARGIN = 8;

export interface Popover {
	open(): void;
	close(): void;
	isOpen(): boolean;
	panelElement(): HTMLElement;
	reposition(): void;
	// activate closes the host popover before invoking the callback so a
	// handler that opens a modal never fights stacking with its own popover.
	activate(item: HTMLElement, cb: () => void): void;
	destroy(): void;
}

export function newPopover(invoker: HTMLElement, panel: HTMLElement): Popover {
	let open = false;

	panel.setAttribute("role", panel.getAttribute("role") ?? "menu");
	panel.style.position = "fixed";
	panel.style.zIndex = "95";

	function items(): HTMLElement[] {
		return [...panel.querySelectorAll("[role=menuitem]")] as HTMLElement[];
	}

	function place() {
		const inv = invoker.getBoundingClientRect();
		const r = panel.getBoundingClientRect();
		let placement: "bottom" | "top" = "bottom";
		let top = inv.bottom + GAP;
		const spaceBelow = window.innerHeight - inv.bottom - GAP - MARGIN;
		if (spaceBelow < r.height && inv.top - GAP - MARGIN >= r.height) {
			placement = "top";
			top = inv.top - r.height - GAP;
		}
		top = Math.max(MARGIN, Math.min(top, window.innerHeight - r.height - MARGIN));
		let left = inv.left;
		left = Math.max(MARGIN, Math.min(left, window.innerWidth - r.width - MARGIN));
		panel.style.top = `${top}px`;
		panel.style.left = `${left}px`;
		panel.dataset.placement = placement;
	}

	function onKeydown(e: KeyboardEvent) {
		if (!open) return;
		const target = e.target as HTMLElement;
		const inField = target.closest("input, textarea, select, [contenteditable]");
		if (e.key === "Escape") {
			e.stopPropagation();
			close();
			return;
		}
		if (inField) return;
		if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
		const list = items();
		if (list.length === 0) return;
		// Only walk the menu when focus is already on a row — nested
		// non-input controls (date-picker buttons) keep their arrows.
		const active = document.activeElement as HTMLElement;
		if (!list.includes(active)) return;
		e.preventDefault();
		const idx = list.indexOf(document.activeElement as HTMLElement);
		let next: number;
		if (e.key === "ArrowDown") {
			next = idx < 0 ? 0 : Math.min(idx + 1, list.length - 1);
		} else {
			next = idx < 0 ? list.length - 1 : Math.max(idx - 1, 0);
		}
		list[next]?.focus();
	}

	function onDocMouseDown(e: MouseEvent) {
		if (!open) return;
		const t = e.target as Node;
		if (panel.contains(t)) return;
		// Invoker clicks are the toggle owner's business — closing here
		// would race the subsequent click handler into reopening.
		if (invoker.contains(t)) return;
		close();
	}

	function openIt() {
		if (open) return;
		open = true;
		panel.hidden = false;
		place();
		document.addEventListener("keydown", onKeydown, true);
		document.addEventListener("mousedown", onDocMouseDown, true);
		const first = items()[0] ?? panel;
		if (first instanceof HTMLElement) {
			if (!first.hasAttribute("tabindex") && first === panel) first.tabIndex = -1;
			first.focus();
		}
	}

	function close() {
		if (!open) return;
		open = false;
		panel.hidden = true;
		document.removeEventListener("keydown", onKeydown, true);
		document.removeEventListener("mousedown", onDocMouseDown, true);
		invoker.focus();
	}

	return {
		open: openIt,
		close,
		isOpen: () => open,
		panelElement: () => panel,
		reposition() {
			if (open) place();
		},
		activate(_item: HTMLElement, cb: () => void) {
			close();
			cb();
		},
		destroy() {
			close();
		},
	};
}
