// SPDX-License-Identifier: GPL-2.0-or-later

// Chrome side of the vanilla adapter bridge. Drains the pre-mount queue
// into the registry and rewires the bridge so post-drain registrations
// and updates write through live. Absent bridge = adapter never loaded =
// nothing to do.

import type { OptionsRegistry } from "./options-registry.svelte";

// Drained egg callback — module-level so OptionsMenu can fire it.
export let eggCallback: (() => void) | undefined;

export function drainChromeOptions(registry: OptionsRegistry): void {
	const bridge = window.chromeOptions;
	if (!bridge) return;
	eggCallback = bridge.onEgg;

	const pageById = new Map<string, string>();

	for (const item of bridge.queue) {
		const { page, ...rest } = item;
		registry.register(page, rest);
		pageById.set(item.id, page);
	}
	bridge.queue.length = 0;
	bridge.registered = true;

	bridge.register = (item) => {
		const { page, ...rest } = item;
		registry.register(page, rest);
		pageById.set(item.id, page);
	};
	bridge.update = (id, patch) => {
		const page = pageById.get(id);
		if (page !== undefined) {
			registry.update(page, id, patch);
		}
	};
}
