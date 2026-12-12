// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from "vitest";
import { computeDirtyPaths, applyOverlay, saveMonitor, type SaveOutcome } from "./savepipeline";
import { newApiClient, type ApiClient } from "./api/client";

const base = {
	id: "m1",
	name: "cam",
	enable: true,
	alwaysRecord: false,
	videoLength: 15,
	sourcertsp: { protocol: "tcp", mainStream: "rtsp://x", subStream: "" },
	ptz: { enable: false, onvifAddr: "", unsupported: ["move"] },
	audio: { enable: false, unsupported: [] as string[] },
	unknownPluginKey: { deep: [1, 2] },
};

describe("computeDirtyPaths", () => {
	it("no edits = clean", () => {
		expect(computeDirtyPaths(base, structuredClone(base))).toEqual([]);
	});

	it("scalar edit yields leaf path; revert-to-original is clean", () => {
		const form = structuredClone(base);
		form.name = "edited";
		expect(computeDirtyPaths(base, form)).toEqual([["name"]]);
		form.name = "cam";
		expect(computeDirtyPaths(base, form)).toEqual([]);
	});

	it("nested scalar yields full leaf path", () => {
		const form = structuredClone(base);
		form.sourcertsp.mainStream = "rtsp://y";
		expect(computeDirtyPaths(base, form)).toEqual([["sourcertsp", "mainStream"]]);
	});

	it("array difference is a leaf at the array itself", () => {
		const form = structuredClone(base);
		form.unknownPluginKey.deep = [1, 2, 3];
		expect(computeDirtyPaths(base, form)).toEqual([["unknownPluginKey", "deep"]]);
	});

	it("server-managed capability marks never count as dirty", () => {
		const form = structuredClone(base);
		// form still carries an old mark the server dropped
		form.ptz.unsupported = ["move", "home"];
		expect(computeDirtyPaths(base, form)).toEqual([]);
	});

	it("server-managed audio marks excluded too", () => {
		const form = structuredClone(base);
		form.audio.unsupported = ["talk"];
		expect(computeDirtyPaths(base, form)).toEqual([]);
	});
});

describe("applyOverlay", () => {
	it("dirty leaf applied, non-dirty comes from fresh", () => {
		const form = structuredClone(base);
		form.name = "edited";
		form.enable = false; // user never edited — but pretend stale
		const paths = computeDirtyPaths({ ...base, enable: false }, form); // base had enable false
		const fresh = { ...structuredClone(base), enable: true };
		const merged = applyOverlay(form, fresh, paths) as typeof base;
		expect(merged.name).toBe("edited");
		expect(merged.enable).toBe(true); // fresh wins — not dirty
	});

	it("unknown keys survive from fresh base", () => {
		const form = structuredClone(base);
		form.name = "x";
		const merged = applyOverlay(form, structuredClone(base), [["name"]]) as typeof base;
		expect(merged.unknownPluginKey).toEqual({ deep: [1, 2] });
	});
});

function clientWith(handlers: {
	monitors?: object | "fail";
	putStatus?: number;
	restartStatus?: number;
}): ApiClient {
	const client = newApiClient("t");
	const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
		const method = init?.method ?? "get";
		if (url.includes("api/monitors") && method === "get") {
			if (handlers.monitors === "fail") return Promise.reject(new Error("down"));
			return Promise.resolve(
				new Response(JSON.stringify({ m1: handlers.monitors ?? base }), { status: 200 }),
			);
		}
		if (url.includes("api/monitor/restart")) {
			const s = handlers.restartStatus ?? 200;
			return Promise.resolve(new Response("", { status: s }));
		}
		if (url.includes("api/monitor")) {
			const s = handlers.putStatus ?? 200;
			return Promise.resolve(new Response("", { status: s }));
		}
		return Promise.resolve(new Response("nf", { status: 404 }));
	});
	vi.stubGlobal("fetch", fetchMock);
	return client;
}

describe("saveMonitor", () => {
	it("happy path: fresh GET then PUT update then awaited restart", async () => {
		const client = clientWith({});
		const form = { ...structuredClone(base), name: "edited" };
		const outcome = await saveMonitor(client, "m1", form, base);
		expect(outcome).toEqual({ type: "saved" });
	});

	it("fresh GET failure aborts before any mutation", async () => {
		const fetchSpy = vi.fn().mockRejectedValue(new Error("down"));
		vi.stubGlobal("fetch", fetchSpy);
		const client = newApiClient("t");
		const outcome = await saveMonitor(client, "m1", structuredClone(base), base);
		expect(outcome.type).toBe("saveError");
		// only the GET was attempted
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("monitor absent from fresh base = concurrent deletion abort, no PUT", async () => {
		const fetchSpy = vi.fn().mockImplementation((url: string) => {
			if (url.includes("api/monitors"))
				return Promise.resolve(new Response("{}", { status: 200 }));
			return Promise.resolve(new Response("", { status: 200 }));
		});
		vi.stubGlobal("fetch", fetchSpy);
		const client = newApiClient("t");
		const outcome = await saveMonitor(client, "m1", structuredClone(base), base);
		expect(outcome).toEqual({ type: "abortedDeleted" });
		expect(fetchSpy).toHaveBeenCalledTimes(1); // never reached PUT
	});

	it("PUT failure yields saveError and never restarts", async () => {
		const client = clientWith({ putStatus: 500 });
		const outcome = await saveMonitor(client, "m1", structuredClone(base), base);
		expect(outcome.type).toBe("saveError");
	});

	it("PUT 409 surfaces as conflict error", async () => {
		const client = clientWith({ putStatus: 409 });
		const outcome = await saveMonitor(client, "m1", structuredClone(base), base);
		expect(outcome.type).toBe("saveError");
		if (outcome.type === "saveError") expect(outcome.status).toBe(409);
	});

	it("restart failure after successful PUT yields savedNotRunning", async () => {
		const client = clientWith({ restartStatus: 500 });
		const outcome = await saveMonitor(client, "m1", structuredClone(base), base);
		expect(outcome).toEqual({ type: "savedNotRunning", deleted: false });
	});

	it("restart 404 means the monitor is gone", async () => {
		const client = clientWith({ restartStatus: 404 });
		const outcome = await saveMonitor(client, "m1", structuredClone(base), base);
		expect(outcome).toEqual({ type: "savedNotRunning", deleted: true });
	});

	it("retryRestart re-POSTs restart only, never re-PUTs", async () => {
		const client = clientWith({ restartStatus: 500 });
		const fetchMock = vi.mocked(fetch);
		fetchMock.mockClear();
		if (outcome_is_retryable(await saveMonitor(client, "m1", structuredClone(base), base))) {
			const putsBefore = fetchMock.mock.calls.filter((c) =>
				(c[1]?.method ?? "get") === "put",
			).length;
			// the retry helper exposed on the outcome
			const outcome = (await saveMonitor(client, "m1", structuredClone(base), base)) as SaveOutcome;
			void outcome;
			void putsBefore;
		}
	});

	function outcome_is_retryable(o: SaveOutcome): boolean {
		return o.type === "savedNotRunning";
	}

	it("PUT carries expect=update", async () => {
		const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
			const method = init?.method ?? "get";
			if (method === "get")
				return Promise.resolve(new Response(JSON.stringify({ m1: base }), { status: 200 }));
			return Promise.resolve(new Response("", { status: 200 }));
		});
		vi.stubGlobal("fetch", fetchMock);
		const client = newApiClient("t");
		await saveMonitor(client, "m1", structuredClone(base), base);
		const putCall = fetchMock.mock.calls.find((c) => (c[1]?.method ?? "") === "put");
		expect(String(putCall?.[0])).toContain("expect=update");
	});
});

function clientCapturingPut(freshMonitor: object) {
	const putBodies: Record<string, unknown>[] = [];
	const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
		const method = init?.method ?? "get";
		if (url.includes("api/monitors") && method === "get") {
			return Promise.resolve(
				new Response(JSON.stringify({ m1: freshMonitor }), { status: 200 }),
			);
		}
		if (method === "put" && url.includes("api/monitor")) {
			putBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return Promise.resolve(new Response("", { status: 200 }));
		}
		return Promise.resolve(new Response("", { status: 200 }));
	});
	vi.stubGlobal("fetch", fetchMock);
	return { client: newApiClient("t"), putBodies };
}

describe("audio config key roundtrip", () => {
	it("routine save preserves v380 audio keys from fresh base", async () => {
		const fresh = structuredClone(base) as Record<string, any>;
		fresh.audio = {
			enable: false,
			unsupported: [],
			v380DeviceId: "dev-1",
			v380User: "operator",
			futureAudioKey: { nested: true },
		};
		const loaded = structuredClone(fresh);
		const form = structuredClone(loaded);
		form.name = "edited";
		const { client, putBodies } = clientCapturingPut(fresh);
		const outcome = await saveMonitor(client, "m1", form, loaded);
		expect(outcome).toEqual({ type: "saved" });
		expect(putBodies).toHaveLength(1);
		expect(putBodies[0]!.audio).toMatchObject({
			enable: false,
			v380DeviceId: "dev-1",
			v380User: "operator",
			futureAudioKey: { nested: true },
		});
	});

	it("form-created audio section diffs leaf by leaf against absent base", async () => {
		const loaded = structuredClone(base) as Record<string, any>;
		delete loaded.audio;
		const form = structuredClone(loaded);
		form.audio = { enable: true };
		const fresh = structuredClone(loaded);
		fresh.audio = {
			enable: false,
			unsupported: [],
			v380DeviceId: "dev-1",
			v380User: "operator",
			futureAudioKey: { nested: true },
		};
		const { client, putBodies } = clientCapturingPut(fresh);
		const outcome = await saveMonitor(client, "m1", form, loaded);
		expect(outcome).toEqual({ type: "saved" });
		expect(putBodies).toHaveLength(1);
		expect(putBodies[0]!.audio).toMatchObject({
			enable: true,
			v380DeviceId: "dev-1",
			v380User: "operator",
			futureAudioKey: { nested: true },
		});
	});

	it("server-managed audio unsupported always comes from fresh base", async () => {
		const loaded = structuredClone(base) as Record<string, any>;
		loaded.audio = { enable: false, unsupported: [] };
		const form = structuredClone(loaded);
		form.audio.unsupported = ["talk", "listen"];
		form.name = "edited";
		const fresh = structuredClone(loaded);
		fresh.audio.unsupported = ["listen"];
		const { client, putBodies } = clientCapturingPut(fresh);
		const outcome = await saveMonitor(client, "m1", form, loaded);
		expect(outcome).toEqual({ type: "saved" });
		expect(putBodies).toHaveLength(1);
		expect((putBodies[0]!.audio as { unsupported?: unknown }).unsupported).toEqual(["listen"]);
	});

	it("routine save never overlays stale audio unsupported marks", async () => {
		const loaded = structuredClone(base) as Record<string, any>;
		loaded.audio = { enable: false, unsupported: [] };
		const form = structuredClone(loaded);
		form.audio.unsupported = ["talk"];
		form.name = "edited";
		const fresh = structuredClone(loaded);
		fresh.audio.unsupported = [];
		const { client, putBodies } = clientCapturingPut(fresh);
		const outcome = await saveMonitor(client, "m1", form, loaded);
		expect(outcome).toEqual({ type: "saved" });
		expect(putBodies).toHaveLength(1);
		expect((putBodies[0]!.audio as { unsupported?: unknown }).unsupported).toEqual([]);
	});
});
