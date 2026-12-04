// SPDX-License-Identifier: GPL-2.0-or-later

// structuredClone cannot clone svelte 5 reactive proxies; monitor
// configs are pure JSON, so a JSON round-trip is exact and cheap.
export function snapshot<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}
