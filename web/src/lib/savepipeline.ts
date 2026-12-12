// SPDX-License-Identifier: GPL-2.0-or-later

// The monitor save pipeline — pure logic, component-independent.
// Sequence: fresh GET → dirty-leaf overlay onto fresh base → conditional
// PUT → awaited restart. Only leaves whose values diverge from the
// loaded base overlay; server-managed capability marks never count as
// dirty, so a stale form copy can never resurrect a server-dropped mark.

import type { ApiClient } from "./api/client";
import type { MonitorMap } from "./wire-types";
import { sanitizeMonitor } from "../settings/scanwizard";

export type Path = string[];

// Server-owned capability marks — always copied from the fresh base,
// never overlaid, never user-dirty.
const SERVER_MANAGED: Path[] = [
	["ptz", "unsupported"],
	["audio", "unsupported"],
];

function isExcluded(path: Path): boolean {
	return SERVER_MANAGED.some(
		(ex) => ex.length === path.length && ex.every((seg, i) => path[i] === seg),
	);
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b) return false;
	if (a === null || b === null) return false;
	if (typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((v, i) => deepEqual(v, b[i]));
	}
	const ka = Object.keys(a as object);
	const kb = Object.keys(b as object);
	if (ka.length !== kb.length) return false;
	return ka.every((k) =>
		deepEqual(
			(a as Record<string, unknown>)[k],
			(b as Record<string, unknown>)[k],
		),
	);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Leaf-path diff: scalars and arrays compare as leaves, plain objects
// recurse. Keys absent on either side compare against undefined.
export function computeDirtyPaths(base: unknown, form: unknown, prefix: Path = []): Path[] {
	if (deepEqual(base, form)) return [];
	// A form-created plain object diffs leaf-by-leaf even when the
	// loaded base lacked that subtree — treating it as one leaf would
	// wholesale-replace fresh server keys the form never knew about.
	if (!isPlainObject(base) && isPlainObject(form)) {
		return computeDirtyPaths({}, form, prefix);
	}
	// Diverged non-object pair (or object-vs-nonobject) = leaf difference.
	if (!isPlainObject(base) || !isPlainObject(form)) {
		return isExcluded(prefix) ? [] : [prefix];
	}
	const keys = new Set([...Object.keys(base), ...Object.keys(form)]);
	const out: Path[] = [];
	for (const key of keys) {
		const path = [...prefix, key];
		if (isExcluded(path)) continue;
		const b = base[key];
		const f = form[key];
		if (deepEqual(b, f)) continue;
		if (!isPlainObject(b) && isPlainObject(f)) {
			out.push(...computeDirtyPaths({}, f, path));
		} else if (isPlainObject(b) && isPlainObject(f)) {
			out.push(...computeDirtyPaths(b, f, path));
		} else {
			out.push(path);
		}
	}
	return out;
}

export function getPath(obj: unknown, path: Path): unknown {
	let cur = obj;
	for (const seg of path) {
		if (cur === null || typeof cur !== "object") return undefined;
		cur = (cur as Record<string, unknown>)[seg];
	}
	return cur;
}

function setPathInPlace(obj: Record<string, unknown>, path: Path, value: unknown): void {
	const [head, ...rest] = path as [string, ...string[]];
	if (rest.length === 0) {
		obj[head] = value;
		return;
	}
	if (!isPlainObject(obj[head])) obj[head] = {};
	setPathInPlace(obj[head] as Record<string, unknown>, rest, value);
}

// Overlay the dirty leaf values from the form state onto a deep copy
// of the fresh base.
export function applyOverlay(formState: unknown, freshBase: unknown, paths: Path[]): unknown {
	const out = structuredClone(freshBase) as Record<string, unknown>;
	for (const path of paths) {
		if (path.length === 0) continue;
		setPathInPlace(out, path, structuredClone(getPath(formState, path)));
	}
	return out;
}

export type SaveOutcome =
	| { type: "saved" }
	| { type: "saveError"; cause: string; status?: number }
	| { type: "savedNotRunning"; deleted: boolean }
	| { type: "abortedDeleted" };

export async function saveMonitor(
	client: ApiClient,
	monitorId: string,
	formState: unknown,
	loadedBase: unknown,
): Promise<SaveOutcome> {
	// 1 — fresh base. Failure here means nothing has been mutated.
	const fresh = await client.get<MonitorMap>("api/monitors");
	if (!fresh.ok) {
		return {
			type: "saveError",
			cause: fresh.error.status === 0 ? "network failure" : fresh.error.body,
			status: fresh.error.status,
		};
	}

	// 2 — concurrent deletion: the monitor is gone, abort before the
	// upsert-shaped PUT can silently re-create it.
	const freshConfig = fresh.data[monitorId];
	if (freshConfig === undefined) {
		return { type: "abortedDeleted" };
	}

	// 3 — merge: dirty leaves overlay the fresh config.
	const dirtyPaths = computeDirtyPaths(loadedBase, formState);
	const merged = applyOverlay(formState, freshConfig, dirtyPaths);

	// 4 — conditional PUT. sanitize: a user-cleared subStream is "" in
	// form state but must reach the server as an absent key — empty
	// string fails URL deserialization with a 422.
	const put = await client.put(`api/monitor?expect=update`, sanitizeMonitor(merged as Record<string, unknown>));
	if (!put.ok) {
		return { type: "saveError", cause: put.error.body, status: put.error.status };
	}

	// 5 — awaited restart. 404 here means the monitor vanished between
	// PUT and restart — deletion, not an old-config copy.
	const restart = await client.post(`api/monitor/restart?id=${monitorId}`);
	if (!restart.ok) {
		return { type: "savedNotRunning", deleted: restart.error.status === 404 };
	}

	return { type: "saved" };
}

// Retry-restart re-POSTs restart only — a re-PUT would re-dirty the
// pipeline semantics.
export async function retryRestart(
	client: ApiClient,
	monitorId: string,
): Promise<"ok" | "failed" | "deleted"> {
	const restart = await client.post(`api/monitor/restart?id=${monitorId}`);
	if (restart.ok) return "ok";
	return restart.error.status === 404 ? "deleted" : "failed";
}
