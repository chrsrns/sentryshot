// SPDX-License-Identifier: GPL-2.0-or-later

// Feed failure surfacing machine.
//
// ok → degraded (any failure) → sustained (5 consecutive failures, or
// still failing 30s after the first) → disconnected (auth-expired 401,
// or user abandonment). Sustained surfaces as a single refreshable
// indicator; disconnected as an explicit panel with a retry control.
// Identical failures coalesce — one indicator, never a toast stack.

export type FeedState = "ok" | "degraded" | "sustained" | "disconnected";

interface Failure {
	status: number;
	body?: string;
}

export function newFeedStatus() {
	let state = $state<FeedState>("ok");
	let consecutive = 0;
	let firstFailureAt = 0;
	let indicatorMap = new Map<string, Failure>();

	return {
		state: () => state,
		indicators: () => [...indicatorMap.values()],
		failure(f: Failure) {
			if (f.status === 401) {
				state = "disconnected";
				return;
			}
			if (consecutive === 0) firstFailureAt = Date.now();
			consecutive++;
			const key = `${f.status}:${f.body ?? ""}`;
			indicatorMap.set(key, f);
			if (state === "disconnected") return;
			if (consecutive >= 5 || Date.now() - firstFailureAt >= 30000) {
				state = "sustained";
			} else if (state === "ok") {
				state = "degraded";
			}
		},
		success() {
			state = "ok";
			consecutive = 0;
			indicatorMap = new Map();
		},
		retry() {
			state = "ok";
			consecutive = 0;
			indicatorMap = new Map();
		},
	};
}

export type FeedStatus = ReturnType<typeof newFeedStatus>;
