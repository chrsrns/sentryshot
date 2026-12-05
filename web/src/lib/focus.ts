// SPDX-License-Identifier: GPL-2.0-or-later

// Focus movement helpers for the narrow master-detail contract. All
// movement is async-after-tick because the visibility flip and the focus
// target's existence resolve in the same render pass. Calls invalidate
// each other — a navigation can queue several corrections in one flush
// (click handler, mode effect, deletion fallback) and only the newest
// reflects the final ui state.

import { tick } from "svelte";

let generation = 0;

function latest(): number {
	return ++generation;
}

function stale(token: number): boolean {
	return token !== generation;
}

export function focusDetailBack(): void {
	const token = latest();
	void (async () => {
		await tick();
		if (stale(token)) return;
		document.querySelector<HTMLElement>(".detail-back")?.focus();
	})();
}

// Return focus after leaving detail: originating row when still rendered,
// else first master row, else the first master-toolbar input.
export function focusMasterRow(entity?: string): void {
	const token = latest();
	void (async () => {
		await tick();
		if (stale(token)) return;
			if (entity !== undefined) {
				// Dataset match instead of selector escaping — entity strings
				// are arbitrary user data (group/account names) and jsdom has
				// no CSS.escape, so selector interpolation is doubly fragile.
				const row = [
					...document.querySelectorAll<HTMLElement>(".master-row"),
				].find((el) => el.dataset.entity === entity);
				if (row) {
					row.focus();
					return;
				}
			}
			const first = document.querySelector<HTMLElement>(".master-row");
			if (first) {
				first.focus();
				return;
			}
		document.querySelector<HTMLElement>(".master-toolbar input")?.focus();
	})();
}
