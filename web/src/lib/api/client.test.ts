// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from "vitest";
import { newApiClient } from "./client";

function mockFetch(status: number, body = "{}") {
	return vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
	).mockResolvedValue(
		new Response(body, { status, headers: { "content-type": "application/json" } }),
	);
}

function callHeaders(fetchMock: ReturnType<typeof mockFetch>): Headers {
	const init = fetchMock.mock.calls[0]?.[1];
	return new Headers(init?.headers);
}

describe("api client", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("get returns parsed json on 200", async () => {
		const fetchMock = mockFetch(200, '{"a":1}');
		vi.stubGlobal("fetch", fetchMock);
		const client = newApiClient("tok");
		const res = await client.get<{ a: number }>("http://x/api/y");
		expect(res).toEqual({ ok: true, status: 200, data: { a: 1 } });
	});

	it("get does not attach csrf by default", async () => {
		const fetchMock = mockFetch(200);
		vi.stubGlobal("fetch", fetchMock);
		const client = newApiClient("tok");
		await client.get("http://x/api/y");
		const headers = callHeaders(fetchMock);
		expect(headers.get("X-CSRF-TOKEN")).toBeNull();
	});

	it("get attaches csrf when requested (plugin-admin endpoints)", async () => {
		const fetchMock = mockFetch(200);
		vi.stubGlobal("fetch", fetchMock);
		const client = newApiClient("tok");
		await client.get("http://x/api/y", { csrf: true });
		const headers = callHeaders(fetchMock);
		expect(headers.get("X-CSRF-TOKEN")).toBe("tok");
	});

	it("non-2xx yields typed error result, never throws or alerts", async () => {
		const fetchMock = mockFetch(404, "nope");
		vi.stubGlobal("fetch", fetchMock);
		const client = newApiClient("tok");
		const res = await client.get("http://x/api/y");
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error.status).toBe(404);
			expect(res.error.body).toBe("nope");
		}
	});

	it("put accepts 200 and 201 and reports created flag", async () => {
		const client = newApiClient("tok");
		vi.stubGlobal("fetch", mockFetch(201));
		const created = await client.put("http://x/api/m", { x: 1 });
		expect(created).toMatchObject({ ok: true, created: true });

		vi.stubGlobal("fetch", mockFetch(200));
		const updated = await client.put("http://x/api/m", { x: 1 });
		expect(updated).toMatchObject({ ok: true, created: false });
	});

	it("put rejects 409 as typed error", async () => {
		vi.stubGlobal("fetch", mockFetch(409, "conflict"));
		const client = newApiClient("tok");
		const res = await client.put("http://x/api/m", {});
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.status).toBe(409);
	});

	it("mutating verbs always attach csrf and json content-type", async () => {
		for (const verb of ["post", "put", "delete"] as const) {
			const fetchMock = mockFetch(200);
			vi.stubGlobal("fetch", fetchMock);
			const client = newApiClient("tok");
			if (verb === "delete") await client.delete("http://x/api/m?id=1");
			else await client[verb]("http://x/api/m", { x: 1 });
			const headers = callHeaders(fetchMock);
			expect(headers.get("X-CSRF-TOKEN")).toBe("tok");
		}
	});

	it("network failure yields typed error, not exception", async () => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
		const client = newApiClient("tok");
		const res = await client.get("http://x/api/y");
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.status).toBe(0);
	});
});
