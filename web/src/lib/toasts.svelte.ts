// SPDX-License-Identifier: GPL-2.0-or-later

// Toast notifications — save pipeline and error surfaces post here.
// Each lane bundle embeds its own copy of this module (vite inlines
// dynamic imports per lane), so module state cannot be the bus: writers
// in the settings/logs bundles would push into store copies the chrome
// bundle's <Toasts/> never reads. The bus is a window CustomEvent —
// cross-bundle by construction.

export interface Toast {
	id: number;
	kind: "info" | "success" | "error";
	text: string;
}

export const TOAST_EVENT = "lane-toast";

export function pushToast(kind: Toast["kind"], text: string): void {
	window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { kind, text } }));
}
