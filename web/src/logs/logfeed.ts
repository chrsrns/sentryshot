// SPDX-License-Identifier: GPL-2.0-or-later

// Logs data layer — direct port of the vanilla semantics. Two cursors per
// filter session: a slow-poll feed streaming new entries forward at 200ms
// cadence, and a lazy backwards loader paging 20 entries per query. Both
// abort and reset on re-filter. Wire time unit is UnixMicro (μs).
//
// Error posture: a non-200 response emits exactly one error and stops
// that cursor — the failure-surfacing machine (sustained indicator,
// retry) is a separate concern layered on by the app.

import type { LogEntry, LogFilters } from "./types";

const POLL_INTERVAL_MS = 200;
const BACKOFF_MS = 3000;

function sleep(signal: AbortSignal, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => {
			clearTimeout(t);
			resolve();
		}, { once: true });
	});
}
const LOADER_PAGE = 20;
const SPAN_MS = 5000;

function query(filters: LogFilters, time: number, extra: Record<string, string | number> = {}): string {
	const params = new URLSearchParams();
	if (filters.levels.length > 0) params.set("levels", filters.levels.join(","));
	if (filters.sources.length > 0) params.set("sources", filters.sources.join(","));
	if (filters.monitors.length > 0) params.set("monitors", filters.monitors.join(","));
	params.set("time", String(time));
	for (const [k, v] of Object.entries(extra)) params.set(k, String(v));
	return params.toString();
}

function key(e: LogEntry): string {
	return `${e.time}:${e.source}:${e.monitorID ?? ""}:${e.message}`;
}

export interface LogFeed {
	set(filters: LogFilters): void;
	lazyLoad(): void;
	cancel(): void;
	onEntries(cb: (entries: LogEntry[]) => void): void;
	onError(cb: (err: { kind: "feed" | "loader"; status: number; body: string }) => void): void;
	onSuccess(cb: () => void): void;
}

export function newLogFeed(): LogFeed {
	const entryCbs: Array<(entries: LogEntry[]) => void> = [];
	const successCbs: Array<() => void> = [];
	const errorCbs: Array<(err: { kind: "feed" | "loader"; status: number; body: string }) => void> = [];

	let cancelled = false;
	let generation = 0;

	function emitEntries(entries: LogEntry[]) {
		if (entries.length === 0) return;
		for (const cb of entryCbs) cb(entries);
	}
	function emitError(err: { kind: "feed" | "loader"; status: number; body: string }) {
		for (const cb of errorCbs) cb(err);
	}

	async function runFeed(gen: number, filters: LogFilters, startTime: number, seen: Set<string>) {
		const abort = new AbortController();
		if (gen === generation) sessionAbort = abort;
		let cursor = startTime - 1; // overlap loader boundary by 1μs; dedupe covers it
		while (!cancelled && gen === generation) {
			const started = Date.now();
			let logs: LogEntry[] | undefined;
			try {
				const response = await fetch(`api/log/slow-poll?${query(filters, cursor)}`, {
					signal: abort.signal,
				});
				if (response.status !== 200) {
					emitError({ kind: "feed", status: response.status, body: await response.text() });
					// Bounded backoff — feed continues polling; death only via
					// explicit unrecoverable classification surfaced upstream.
					await sleep(abort.signal, BACKOFF_MS);
					continue;
				}
				logs = await response.json();
				for (const cb of successCbs) cb();
			} catch (error) {
				if (error instanceof DOMException && error.name === "AbortError") return;
				emitError({ kind: "feed", status: 0, body: String(error) });
				await sleep(abort.signal, BACKOFF_MS);
				continue;
			}
			const fresh = (logs ?? []).filter((e) => {
				const k = key(e);
				if (seen.has(k)) return false;
				seen.add(k);
				return true;
			});
			if (fresh.length > 0) {
				cursor = Math.max(...fresh.map((e) => e.time));
				emitEntries(fresh);
			}
			const elapsed = Date.now() - started;
			// Empty result = nothing new — quiet 3s like vanilla, not the
			// active-feed 200ms interval.
			const floor = !logs || logs.length === 0 ? BACKOFF_MS : POLL_INTERVAL_MS;
			const wait = Math.max(0, floor - elapsed);
			await new Promise((r) => setTimeout(r, wait));
		}
	}

	let sessionAbort: AbortController | undefined;
	let loaderExhausted = false;
	let loaderInFlight = false;
	let loaderCursor = 0;
	let loaderRetryAfter = 0;

	async function runLoader(gen: number, filters: LogFilters, seen: Set<string>) {
		if (loaderExhausted || loaderInFlight || cancelled || gen !== generation) return;
		if (loaderRetryAfter > Date.now()) return;
		loaderInFlight = true;
		try {
			const response = await fetch(
				`api/log/query?${query(filters, loaderCursor, { limit: LOADER_PAGE })}`,
				{ signal: sessionAbort?.signal ?? null },
			);
			if (cancelled || gen !== generation) return;
			if (response.status !== 200) {
				emitError({ kind: "loader", status: response.status, body: await response.text() });
				loaderRetryAfter = Date.now() + BACKOFF_MS;
				return;
			}
			const logs: LogEntry[] = await response.json();
			if (logs.length === 0) {
				loaderExhausted = true;
				return;
			}
			const fresh = (logs ?? []).filter((e) => {
				const k = key(e);
				if (seen.has(k)) return false;
				seen.add(k);
				return true;
			});
			loaderCursor = Math.min(...logs.map((e) => e.time)) - 1;
			emitEntries(fresh);
			if (logs.length < LOADER_PAGE) loaderExhausted = true;
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") return;
			emitError({ kind: "loader", status: 0, body: String(error) });
			loaderRetryAfter = Date.now() + BACKOFF_MS;
		} finally {
			loaderInFlight = false;
		}
	}

	let currentFilters: LogFilters | undefined;
	let currentSeen: Set<string> = new Set();
	let currentGen = 0;

	return {
		set(filters: LogFilters) {
			// Re-filter: abort everything in-flight, reset both cursors.
			generation++;
			sessionAbort?.abort();
			const gen = generation;
			currentGen = gen;
			cancelled = false;
			sessionAbort = new AbortController();
			currentFilters = filters;
			currentSeen = new Set();
			loaderExhausted = false;
			loaderInFlight = false;
			loaderRetryAfter = 0;
			const startTime = (Date.now() - SPAN_MS) * 1000;
			loaderCursor = startTime;
			void runFeed(gen, filters, startTime, currentSeen);
			void runLoader(gen, filters, currentSeen);
		},
		lazyLoad() {
			if (currentFilters) void runLoader(currentGen, currentFilters, currentSeen);
		},
		cancel() {
			cancelled = true;
			generation++;
			sessionAbort?.abort();
		},
		onEntries(cb) {
			entryCbs.push(cb);
		},
		onError(cb) {
			errorCbs.push(cb);
		},
		onSuccess(cb) {
			successCbs.push(cb);
		},
	};
}
