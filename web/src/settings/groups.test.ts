// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { rebuildGroupMap, type RebuildResult } from "./groups";
import type { MonitorGroupMap } from "../lib/wire-types";

function groups(entries: [string, string][]): MonitorGroupMap {
	return Object.fromEntries(
		entries.map(([id, name]) => [id, { id, name, monitors: {} }]),
	);
}

describe("rebuildGroupMap", () => {
	it("round-trip: untouched map rebuilds to fresh", () => {
		const loaded = groups([["g1", "one"]]);
		const working = groups([["g1", "one"]]);
		const fresh = groups([["g1", "one"]]);
		const r = rebuildGroupMap(loaded, working, fresh);
		expect(r).toEqual({ type: "ok", map: fresh });
	});

	it("user-created group inserts onto fresh", () => {
		const loaded = groups([]);
		const working = groups([["g2", "created"]]);
		const fresh = groups([["g1", "concurrent"]]); // another admin added one
		const r = rebuildGroupMap(loaded, working, fresh) as { type: "ok"; map: MonitorGroupMap };
		expect(r.map.g1).toBeDefined(); // concurrent insert survives
		expect(r.map.g2?.name).toBe("created");
	});

	it("user-deleted group stays absent even though fresh still has it", () => {
		const loaded = groups([["g1", "one"], ["g2", "two"]]);
		const working = groups([["g1", "one"]]); // user deleted g2
		const fresh = groups([["g1", "one"], ["g2", "two"]]);
		const r = rebuildGroupMap(loaded, working, fresh) as { type: "ok"; map: MonitorGroupMap };
		expect(r.map.g2).toBeUndefined();
	});

	it("user-edited group applies wholesale over fresh when still present", () => {
		const loaded = groups([["g1", "one"]]);
		const working = groups([["g1", "renamed"]]);
		const fresh = groups([["g1", "one"]]);
		(fresh.g1 as unknown as Record<string, unknown>).extra = "concurrent";
		const r = rebuildGroupMap(loaded, working, fresh) as { type: "ok"; map: MonitorGroupMap };
		expect(r.map.g1?.name).toBe("renamed");
		// wholesale = the concurrent edit to the SAME group is clobbered
		expect((r.map.g1 as unknown as Record<string, unknown>).extra).toBeUndefined();
	});

	it("edited group absent from fresh = concurrent deletion, abort", () => {
		const loaded = groups([["g1", "one"]]);
		const working = groups([["g1", "renamed"]]);
		const fresh = groups([]); // another admin deleted it
		const r = rebuildGroupMap(loaded, working, fresh);
		expect(r).toEqual({ type: "aborted", groupId: "g1" });
	});

	it("deleted-by-user group absent from fresh is fine (no abort)", () => {
		const loaded = groups([["g1", "one"]]);
		const working = groups([]); // user deleted it too
		const fresh = groups([]); // concurrent admin also deleted
		const r = rebuildGroupMap(loaded, working, fresh);
		expect(r.type).toBe("ok");
	});
});
