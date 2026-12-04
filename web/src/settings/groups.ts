// SPDX-License-Identifier: GPL-2.0-or-later

// Groups save rebuild — the full-map PUT contract means the client owns
// merge semantics. The map is rebuilt onto the fresh base: user-created
// groups insert, user-deleted groups stay absent, user-edited groups
// apply wholesale over fresh when still present, and an edited group
// absent from fresh means a concurrent deletion — abort, never
// resurrect.

import type { MonitorGroup, MonitorGroupMap } from "../lib/wire-types";

export type RebuildResult =
	| { type: "ok"; map: MonitorGroupMap }
	| { type: "aborted"; groupId: string };

function deepEqualGroup(a: MonitorGroup | undefined, b: MonitorGroup | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	// monitors ordering is not user-meaningful — compare as sets.
	return (
		a.id === b.id &&
		a.name === b.name &&
		JSON.stringify([...a.monitors].sort()) === JSON.stringify([...b.monitors].sort())
	);
}

export function rebuildGroupMap(
	loaded: MonitorGroupMap,
	working: MonitorGroupMap,
	fresh: MonitorGroupMap,
): RebuildResult {
	const out: MonitorGroupMap = JSON.parse(JSON.stringify(fresh)) as MonitorGroupMap;
	const ids = new Set([...Object.keys(loaded), ...Object.keys(working)]);
	for (const id of ids) {
		const wasLoaded = loaded[id];
		const nowWorking = working[id];
		if (wasLoaded === undefined && nowWorking !== undefined) {
			// user-created → insert verbatim.
			out[id] = JSON.parse(JSON.stringify(nowWorking)) as MonitorGroup;
		} else if (wasLoaded !== undefined && nowWorking === undefined) {
			// user-deleted → re-apply deletion even if fresh still has it.
			delete out[id];
		} else if (
			wasLoaded !== undefined &&
			nowWorking !== undefined &&
			!deepEqualGroup(wasLoaded, nowWorking)
		) {
			// user-edited → wholesale over fresh when still present.
			if (fresh[id] === undefined) {
				return { type: "aborted", groupId: id };
			}
			out[id] = JSON.parse(JSON.stringify(nowWorking)) as MonitorGroup;
		}
	}
	return { type: "ok", map: out };
}
