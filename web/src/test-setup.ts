// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, vi } from "vitest";
import { cleanup } from "@testing-library/svelte";

afterEach(cleanup);

// jsdom ships neither ResizeObserver nor matchMedia — every settings
// component mounts inside the lane shell that needs both. Tests needing
// control re-stub with vi.stubGlobal; these are the inert baselines.
if (globalThis.ResizeObserver === undefined) {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
}
if (globalThis.matchMedia === undefined) {
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: false,
		media: query,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
	}));
}
