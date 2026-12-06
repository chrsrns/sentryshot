// SPDX-License-Identifier: GPL-2.0-or-later

// Shape of the window.chromeOptions bridge the vanilla adapter writes to
// and the chrome drains. The queue owner is the adapter module itself —
// it creates this object at import time so registrations never throw even
// when the chrome bundle is absent (silent degrade).

export interface ChromeOptionsItem {
	page: string;
	id: string;
	kind: "action" | "select" | "popover";
	icon: string;
	label: string;
	state?: string;
	onAction?: () => void;
	options?: Array<{ value: string; label: string }>;
	onSelect?: (value: string) => void;
	panel?: HTMLElement;
}

export interface ChromeOptionsBridge {
	queue: ChromeOptionsItem[];
	registered: boolean;
	register(item: ChromeOptionsItem): void;
	update(id: string, patch: Partial<ChromeOptionsItem>): void;
	/** Debug-easter-egg channel: vanilla pages register the menu-button
	    click callback here; the svelte button counts the 6-click burst. */
	onEgg?: (() => void) | undefined;
}

declare global {
	interface Window {
		chromeOptions?: ChromeOptionsBridge;
	}
}
