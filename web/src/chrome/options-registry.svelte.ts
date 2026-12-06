// SPDX-License-Identifier: GPL-2.0-or-later

// Options-menu item registry. Pages (the vanilla adapter today, svelte
// lanes later) register typed items; the chrome renders the menu iff at
// least one item exists for the current page — no items, no button.

export interface SelectOption {
	value: string;
	label: string;
}

export interface OptionsItem {
	id: string;
	kind: "action" | "select" | "popover";
	icon: string;
	label: string;
	// Inline state text rendered inside the row (e.g. "HD").
	state?: string;
	onAction?: () => void;
	options?: SelectOption[];
	onSelect?: (value: string) => void;
	// Custom anchored content for kind=popover rows.
	panel?: HTMLElement;
}

export function newOptionsRegistry() {
	// Plain array + version counter — $state array proxies break object
	// identity (raw !== proxied element), which unregister depends on.
	const entries: Array<{ page: string; item: OptionsItem }> = [];
	let version = $state(0);

	return {
		register(page: string, item: OptionsItem): () => void {
			if (entries.some((e) => e.page === page && e.item.id === item.id)) {
				throw new Error(`options item id collision on page "${page}": ${item.id}`);
			}
			const entry = { page, item };
			entries.push(entry);
			version++;
			return () => {
				const idx = entries.indexOf(entry);
				if (idx >= 0) entries.splice(idx, 1);
				version++;
			};
		},
		itemsFor(page: string): OptionsItem[] {
			void version; // reactive dependency
			return entries.filter((e) => e.page === page).map((e) => e.item);
		},
		// Items are plain objects (proxy identity hazards) — mutations do not
		// propagate by themselves; callers patch through here.
		update(page: string, id: string, patch: Partial<OptionsItem>): void {
			const entry = entries.find((e) => e.page === page && e.item.id === id);
			if (!entry) return;
			Object.assign(entry.item, patch);
			version++;
		},
	};
}

export type OptionsRegistry = ReturnType<typeof newOptionsRegistry>;
