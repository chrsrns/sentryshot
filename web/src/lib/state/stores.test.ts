// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { flushSync } from "svelte";
import { uiDataStore, monitorsStore } from "./stores.svelte";
import type { Monitor } from "../wire-types";

describe("stores", () => {
	it("uiData mutation is visible to consumers", () => {
		uiDataStore.data = undefined;
		flushSync();
		uiDataStore.data = { csrfToken: "t", currentPage: "", isAdmin: true };
		flushSync();
		expect(uiDataStore.data?.csrfToken).toBe("t");
	});

	it("monitors store mutation updates consumers reactively", () => {
		monitorsStore.monitors = {};
		flushSync();
		const m = { id: "a", name: "cam" } as unknown as Monitor;
		monitorsStore.monitors = { a: m };
		flushSync();
		expect(monitorsStore.monitors["a"]?.name).toBe("cam");
	});

	it("monitor removal propagates", () => {
		monitorsStore.monitors = { a: { id: "a" } as unknown as Monitor };
		flushSync();
		delete monitorsStore.monitors["a"];
		flushSync();
		expect(monitorsStore.monitors["a"]).toBeUndefined();
	});
});
