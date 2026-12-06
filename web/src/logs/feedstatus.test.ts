// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { newFeedStatus } from "./feedstatus.svelte";

describe("feedstatus machine", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("starts ok", () => {
		const fs = newFeedStatus();
		expect(fs.state()).toBe("ok");
	});

	it("single failure → degraded, quiet", () => {
		const fs = newFeedStatus();
		fs.failure({ status: 500 });
		expect(fs.state()).toBe("degraded");
	});

	it("success resets to ok", () => {
		const fs = newFeedStatus();
		fs.failure({ status: 500 });
		fs.success();
		expect(fs.state()).toBe("ok");
	});

	it("5 consecutive failures → sustained", () => {
		const fs = newFeedStatus();
		for (let i = 0; i < 5; i++) fs.failure({ status: 500 });
		expect(fs.state()).toBe("sustained");
	});

	it("4 failures stay degraded", () => {
		const fs = newFeedStatus();
		for (let i = 0; i < 4; i++) fs.failure({ status: 500 });
		expect(fs.state()).toBe("degraded");
	});

	it("identical failures coalesce — indicator count stays 1", () => {
		const fs = newFeedStatus();
		for (let i = 0; i < 3; i++) fs.failure({ status: 500, body: "boom" });
		expect(fs.indicators().length).toBe(1);
	});

	it("distinct failures produce distinct coalesced indicators", () => {
		const fs = newFeedStatus();
		fs.failure({ status: 500, body: "boom" });
		fs.failure({ status: 503, body: "down" });
		expect(fs.indicators().length).toBe(2);
	});

	it("401 → disconnected immediately", () => {
		const fs = newFeedStatus();
		fs.failure({ status: 401 });
		expect(fs.state()).toBe("disconnected");
	});

	it("sustained failure lasting 30s window escalates even below count", () => {
		const fs = newFeedStatus();
		fs.failure({ status: 500 });
		vi.advanceTimersByTime(31000);
		fs.failure({ status: 500 });
		expect(fs.state()).toBe("sustained");
	});

	it("retry resets machine to ok", () => {
		const fs = newFeedStatus();
		for (let i = 0; i < 5; i++) fs.failure({ status: 500 });
		fs.retry();
		expect(fs.state()).toBe("ok");
		expect(fs.indicators().length).toBe(0);
	});

	it("429 enters backoff — counted as failure", () => {
		const fs = newFeedStatus();
		fs.failure({ status: 429 });
		expect(fs.state()).toBe("degraded");
	});
});
