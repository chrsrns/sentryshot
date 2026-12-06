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

	return {
		state: () => state,
		failure(f: Failure) {
			if (f.status === 401) {
				state = "disconnected";
				return;
			}
			if (consecutive === 0) firstFailureAt = Date.now();
			consecutive++;
			if (state === "disconnected") return;
			const elapsed = Date.now() - firstFailureAt;
			if (elapsed >= 60000) {
				// Bounded retry window spent — explicit disconnected state,
				// user-owned retry. Feed keeps polling regardless.
				state = "disconnected";
			} else if (consecutive >= 5 || elapsed >= 30000) {
				state = "sustained";
			} else if (state === "ok") {
				state = "degraded";
			}
		},
		success() {
			state = "ok";
			consecutive = 0;
		},
		retry() {
			state = "ok";
			consecutive = 0;
		},
	};
}

export type FeedStatus = ReturnType<typeof newFeedStatus>;
