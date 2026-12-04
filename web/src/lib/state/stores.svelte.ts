// SPDX-License-Identifier: GPL-2.0-or-later

// Rune stores for the svelte lane — mutation here drives all consumers
// reactively, replacing the vanilla manual delete/repopulate pattern.

import type { MonitorMap, UiData } from "../wire-types";

export const uiDataStore = $state<{ data: UiData | undefined }>({
	data: undefined,
});

export const monitorsStore = $state<{ monitors: MonitorMap }>({
	monitors: {},
});
