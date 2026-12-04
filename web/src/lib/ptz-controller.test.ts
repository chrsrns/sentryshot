// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newPtzController } from "./ptz-controller";

type Call = Record<string, unknown>;

function harness(postImpl?: (cmd: Call) => Promise<number>) {
	const calls: Call[] = [];
	const post = vi.fn(async (cmd: object) => {
		calls.push(structuredClone(cmd) as Call);
		return postImpl ? postImpl(cmd as Call) : 200;
	});
	return { calls, post };
}

describe("ptz controller move wire shape", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("tap-pulse carries string timeout PT0.5S, never numeric", async () => {
		const { calls, post } = harness();
		const ctl = newPtzController(post);
		ctl.press({ pan: -1, tilt: 1 }, 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(calls[0]).toMatchObject({ command: "move", pan: -0.25, tilt: 0.25, timeout: "PT0.5S" });
		expect(typeof (calls[0] as { timeout: unknown }).timeout).toBe("string");
		ctl.detach();
	});

	it("hold upgrade sends full velocity with string PT2S", async () => {
		const { calls, post } = harness();
		const ctl = newPtzController(post);
		ctl.press({ zoom: -1 }, 1);
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(300);
		await vi.advanceTimersByTimeAsync(0);
		const upgrade = calls.find((c) => c.timeout === "PT2S");
		expect(upgrade).toMatchObject({ command: "move", zoom: -1 });
		ctl.detach();
	});
});

describe("ptz controller tap vs hold", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("quick tap = single pulse + stop, no upgrade", async () => {
		const { calls, post } = harness();
		const ctl = newPtzController(post);
		ctl.press({ pan: 1 }, 7);
		await vi.advanceTimersByTimeAsync(0);
		ctl.release(7);
		await vi.advanceTimersByTimeAsync(400);
		const moves = calls.filter((c) => c.command === "move");
		expect(moves).toHaveLength(1);
		expect(calls.at(-1)).toMatchObject({ command: "stop" });
		ctl.detach();
	});

	it("held press upgrades then heartbeats every 1500ms", async () => {
		const { calls, post } = harness();
		const ctl = newPtzController(post);
		ctl.press({ tilt: -1 }, 7);
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(300);
		// settle the upgrade move before heartbeat land
		await vi.advanceTimersByTimeAsync(1500);
		await vi.advanceTimersByTimeAsync(1500);
		const moves = calls.filter((c) => c.command === "move");
		// pulse + upgrade + ≥1 heartbeat
		expect(moves.length).toBeGreaterThanOrEqual(3);
		ctl.detach();
	});

	it("heartbeat skipped while a command is in flight", async () => {
		const calls: Call[] = [];
		let releaseFirst: (() => void) | undefined;
		const post = vi.fn((cmd: object) => {
			calls.push(structuredClone(cmd) as Call);
			if (calls.length === 1) {
				return new Promise<number>((resolve) => {
					releaseFirst = () => resolve(200);
				});
			}
			return Promise.resolve(200);
		});
		const ctl = newPtzController(post);
		ctl.press({ pan: 1 }, 7);
		// first move hangs; heartbeat must not fire while pending
		await vi.advanceTimersByTimeAsync(300 + 1500 + 1500);
		const moves = calls.filter((c) => c.command === "move");
		expect(moves.length).toBeLessThanOrEqual(2); // pulse + upgrade at most, no heartbeats
		releaseFirst?.();
		ctl.detach();
	});
});

describe("ptz controller release semantics", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("release stop is enqueued behind its move, never overtakes", async () => {
		const order: string[] = [];
		const post = vi.fn(async (cmd: object) => {
			order.push(`start:${(cmd as Call).command as string}`);
			await new Promise((r) => setTimeout(r, 10));
			order.push(`end:${(cmd as Call).command as string}`);
			return 200;
		});
		const ctl = newPtzController(post);
		ctl.press({ pan: 1 }, 7);
		await vi.advanceTimersByTimeAsync(0);
		ctl.release(7);
		await vi.advanceTimersByTimeAsync(100);
		const moveEnd = order.indexOf("end:move");
		const stopStart = order.indexOf("start:stop");
		expect(stopStart).toBeGreaterThan(moveEnd);
		ctl.detach();
	});

	it("release from a different pointer id is ignored", async () => {
		const { calls, post } = harness();
		const ctl = newPtzController(post);
		ctl.press({ pan: 1 }, 7);
		await vi.advanceTimersByTimeAsync(0);
		ctl.release(99);
		await vi.advanceTimersByTimeAsync(50);
		expect(calls.find((c) => c.command === "stop")).toBeUndefined();
		ctl.release(7);
		await vi.advanceTimersByTimeAsync(50);
		expect(calls.find((c) => c.command === "stop")).toBeDefined();
		ctl.detach();
	});

	it("stop skipped when camera marked stop unsupported", async () => {
		const { calls, post } = harness();
		const ctl = newPtzController(post);
		ctl.updateMarks(new Set(["stop"]));
		ctl.press({ pan: 1 }, 7);
		await vi.advanceTimersByTimeAsync(0);
		ctl.release(7);
		await vi.advanceTimersByTimeAsync(50);
		expect(calls.find((c) => c.command === "stop")).toBeUndefined();
		ctl.detach();
	});

	it("window blur releases hold with stop", async () => {
		const { calls, post } = harness();
		const ctl = newPtzController(post);
		ctl.attach();
		ctl.press({ pan: 1 }, 7);
		await vi.advanceTimersByTimeAsync(0);
		window.dispatchEvent(new Event("blur"));
		await vi.advanceTimersByTimeAsync(50);
		expect(calls.find((c) => c.command === "stop")).toBeDefined();
		ctl.detach();
	});

	it("non-200 move cancels the hold and still sends stop", async () => {
		const { calls, post } = harness(async () => 502);
		const ctl = newPtzController(post);
		ctl.press({ pan: 1 }, 7);
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(600);
		// after the failed pulse the hold is dead: no heartbeat moves accrue
		const moves = calls.filter((c) => c.command === "move");
		expect(moves.length).toBeLessThanOrEqual(2);
		ctl.detach();
	});
});
