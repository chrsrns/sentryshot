// SPDX-License-Identifier: GPL-2.0-or-later

import {
	fetchCoverage,
	newCoverageMap,
	classifyVodFailure,
	coverageState,
} from "./multiplay.js";

const NS_SECOND = 1000000000;
const NS_MILLISECOND = 1000000;

const windowStart = Date.parse("2020-01-01T00:30:00Z") * NS_MILLISECOND;
const windowEnd = windowStart + 60 * 60 * NS_SECOND;

const rec = (id, state, data) => {
	return { id, state, data };
};

/** Fetch mock dispatching on URLSearchParams. */
const mockFetchSeq = (responses) => {
	const calls = [];
	const fn = (url, opts) => {
		calls.push({ url, opts });
		const r = responses[calls.length - 1];
		if (r instanceof Error) {
			throw r;
		}
		return Promise.resolve({
			status: r.status === undefined ? 200 : r.status,
			json: () => Promise.resolve(r.body),
			text: () => Promise.resolve(JSON.stringify(r.body)),
		});
	};
	// @ts-ignore
	window.fetch = fn;
	return { fn, calls };
};

const queryOf = (call) => {
	return new URL(call.url).searchParams;
};

describe("fetchCoverage", () => {
	test("two-step anchor query", async () => {
		const probe = rec("2020-01-01_00-00-05_m1", "finalized", {
			start: 0,
			end: 1,
			events: [],
		});
		const { calls } = mockFetchSeq([{ body: [probe] }, { body: [] }]);

		const got = await fetchCoverage(
			new AbortController().signal,
			"m1",
			windowStart,
			windowEnd,
		);

		expect(got).toEqual([probe]);
		expect(calls).toHaveLength(2);

		// Backwards probe: anchor one second before window start.
		const probeQ = queryOf(calls[0]);
		expect(probeQ.get("recording-id")).toBe("2020-01-01_00-29-59_m1");
		expect(probeQ.get("reverse")).toBe("false");
		expect(probeQ.get("limit")).toBe("1");
		expect(probeQ.get("end")).toBeNull();
		expect(probeQ.get("monitors")).toBe("m1");
		expect(probeQ.get("include-data")).toBe("true");

		// Forward scan: exclusive anchor at probe id, end one second
		// after window end.
		const fwdQ = queryOf(calls[1]);
		expect(fwdQ.get("recording-id")).toBe("2020-01-01_00-00-05_m1");
		expect(fwdQ.get("reverse")).toBe("true");
		expect(fwdQ.get("end")).toBe("2020-01-01_01-30-01_m1");
		expect(fwdQ.get("limit")).toBe("100000");
		expect(fwdQ.get("include-data")).toBe("true");
	});

	test("empty-probe fallback anchor", async () => {
		const { calls } = mockFetchSeq([{ body: [] }, { body: [] }]);
		const got = await fetchCoverage(
			new AbortController().signal,
			"m1",
			windowStart,
			windowEnd,
		);
		expect(got).toEqual([]);
		expect(queryOf(calls[1]).get("recording-id")).toBe("1700-01-01_00-00-00_x");
	});

	test("non-200 yields null", async () => {
		mockFetchSeq([{ status: 500, body: "err" }]);
		const got = await fetchCoverage(
			new AbortController().signal,
			"m1",
			windowStart,
			windowEnd,
		);
		expect(got).toBeUndefined();
	});

	test("network failure yields null", async () => {
		mockFetchSeq([new Error("boom")]);
		const got = await fetchCoverage(
			new AbortController().signal,
			"m1",
			windowStart,
			windowEnd,
		);
		expect(got).toBeUndefined();
	});

	test("abort propagates", async () => {
		const err = new DOMException("x", "AbortError");
		mockFetchSeq([err]);
		await expect(
			fetchCoverage(new AbortController().signal, "m1", windowStart, windowEnd),
		).rejects.toBe(err);
	});
});

describe("recordingId format", () => {
	test("floors to second, monitor suffix, no _x sentinel", async () => {
		const { calls } = mockFetchSeq([{ body: [] }, { body: [] }]);
		// +0.5 s must floor to the same second.
		await fetchCoverage(
			new AbortController().signal,
			"cam9",
			windowStart + NS_SECOND / 2,
			windowEnd,
		);
		expect(queryOf(calls[0]).get("recording-id")).toBe("2020-01-01_00-29-59_cam9");
	});
});

describe("newCoverageMap", () => {
	const finalized = (start, end) => {
		return rec("x", "finalized", { start, end, events: [] });
	};
	const active = (start, end) => {
		return rec("x", "active", { start, end, events: [] });
	};

	test("empty", () => {
		const m = newCoverageMap([], windowStart, windowEnd);
		expect(coverageState(m, windowStart)).toBe("gap");
		expect(coverageState(m, windowEnd - NS_MILLISECOND)).toBe("gap");
	});

	test("full coverage", () => {
		const m = newCoverageMap(
			[finalized(windowStart, windowEnd)],
			windowStart,
			windowEnd,
		);
		expect(coverageState(m, windowStart)).toBe("finalized");
		expect(coverageState(m, windowEnd - NS_MILLISECOND)).toBe("finalized");
		expect(coverageState(m, windowEnd)).toBe("gap");
	});

	test("leading + trailing gap", () => {
		const m = newCoverageMap(
			[finalized(windowStart + 10 * NS_SECOND, windowStart + 20 * NS_SECOND)],
			windowStart,
			windowEnd,
		);
		expect(coverageState(m, windowStart)).toBe("gap");
		expect(coverageState(m, windowStart + 10 * NS_SECOND)).toBe("finalized");
		expect(coverageState(m, windowStart + 20 * NS_SECOND)).toBe("gap");
	});

	test("mid gap", () => {
		const m = newCoverageMap(
			[
				finalized(windowStart, windowStart + 10 * NS_SECOND),
				finalized(windowStart + 20 * NS_SECOND, windowStart + 30 * NS_SECOND),
			],
			windowStart,
			windowEnd,
		);
		expect(coverageState(m, windowStart + 5 * NS_SECOND)).toBe("finalized");
		expect(coverageState(m, windowStart + 10 * NS_SECOND)).toBe("gap");
		expect(coverageState(m, windowStart + 19 * NS_SECOND)).toBe("gap");
		expect(coverageState(m, windowStart + 20)).toBe("finalized");
	});

	test("pre-window-start rec clips to window start", () => {
		const m = newCoverageMap(
			[finalized(windowStart - 50 * NS_SECOND, windowStart + 10 * NS_SECOND)],
			windowStart,
			windowEnd,
		);
		expect(coverageState(m, windowStart)).toBe("finalized");
		expect(coverageState(m, windowStart + 9 * NS_SECOND)).toBe("finalized");
		expect(coverageState(m, windowStart + 10 * NS_SECOND)).toBe("gap");
	});

	test("active tail is active, then gap", () => {
		const m = newCoverageMap(
			[
				finalized(windowStart, windowStart + 10 * NS_SECOND),
				active(windowStart + 10 * NS_SECOND, windowStart + 15 * NS_SECOND),
			],
			windowStart,
			windowEnd,
		);
		expect(coverageState(m, windowStart + 12 * NS_SECOND)).toBe("active");
		// Past snapshot Active.data.end = gap.
		expect(coverageState(m, windowStart + 15 * NS_SECOND)).toBe("gap");
	});

	test("incomplete contributes nothing", () => {
		const m = newCoverageMap(
			[rec("x", "incomplete", { start: windowStart, end: windowEnd })],
			windowStart,
			windowEnd,
		);
		expect(coverageState(m, windowStart + 1)).toBe("gap");
	});

	test("rec starting past window end dropped", () => {
		const m = newCoverageMap(
			[finalized(windowEnd + 5 * NS_SECOND, windowEnd + 10 * NS_SECOND)],
			windowStart,
			windowEnd,
		);
		expect(m.finalized).toHaveLength(0);
	});

	test("null recordings = unknown coverage", () => {
		const m = newCoverageMap(undefined, windowStart, windowEnd);
		expect(m.unknown).toBe(true);
		expect(coverageState(m, windowStart)).toBe("unknown");
	});

	test("finalized data:null sole evidence = unknown", () => {
		const m = newCoverageMap([rec("x", "finalized")], windowStart, windowEnd);
		expect(m.unknown).toBe(true);
		expect(coverageState(m, windowStart)).toBe("unknown");
	});

	test("finalized data:null mixed contributes nothing", () => {
		const m = newCoverageMap(
			[rec("x", "finalized"), finalized(windowStart, windowStart + 5 * NS_SECOND)],
			windowStart,
			windowEnd,
		);
		expect(m.unknown).toBe(false);
		expect(m.finalized).toHaveLength(1);
		expect(coverageState(m, windowStart + 10 * NS_SECOND)).toBe("gap");
	});

	test("active data:null point mark", () => {
		const id = "2020-01-01_00-30-10_m1";
		const m = newCoverageMap([rec(id, "active")], windowStart, windowEnd);
		expect(m.active).toHaveLength(1);
		// Point span at the id timestamp.
		expect(coverageState(m, windowStart + 10 * NS_SECOND)).toBe("active");
		expect(coverageState(m, windowStart + 11 * NS_SECOND)).toBe("gap");
	});

	test("events retained on finalized spans", () => {
		const events = [{ time: 1, duration: 2, detections: [] }];
		const m = newCoverageMap(
			[rec("x", "finalized", { start: windowStart, end: windowEnd, events })],
			windowStart,
			windowEnd,
		);
		expect(m.finalized[0].events).toEqual(events);
	});
});

describe("classifyVodFailure", () => {
	const mapWith = (finalized, active, unknown = false) => {
		return { finalized, active, unknown };
	};

	test("404 with finalized span = error", () => {
		const m = mapWith([{ start: 1, end: 2, events: [] }], []);
		expect(classifyVodFailure(404, m)).toBe("error");
	});

	test("404 with active only = still-recording", () => {
		const m = mapWith([], [{ start: 1, end: 2 }]);
		expect(classifyVodFailure(404, m)).toBe("still-recording");
	});

	test("404 with both = error wins", () => {
		const m = mapWith([{ start: 1, end: 2, events: [] }], [{ start: 3, end: 4 }]);
		expect(classifyVodFailure(404, m)).toBe("error");
	});

	test("404 empty coverage = no-recordings", () => {
		expect(classifyVodFailure(404, mapWith([], []))).toBe("no-recordings");
	});

	test("500 = error", () => {
		expect(classifyVodFailure(500, mapWith([], []))).toBe("error");
	});

	test("unknown coverage = error", () => {
		expect(classifyVodFailure(404, mapWith([], [], true))).toBe("error");
	});
});
