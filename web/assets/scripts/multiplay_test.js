// SPDX-License-Identifier: GPL-2.0-or-later

import { jest } from "@jest/globals";
import {
	fetchCoverage,
	newCoverageMap,
	classifyVodFailure,
	coverageState,
	computeWindowEnd,
	newMultiPlay,
} from "./multiplay.js";
import { getHashParam } from "./libs/common.js";
import { init } from "./recordings.js";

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

const flush = async () => {
	// Drain chained microtasks (fake-timer safe — no setTimeout).
	for (let i = 0; i < 20; i++) {
		await Promise.resolve();
	}
};

describe("newMultiPlay", () => {
	const uiData = /** @type {any} */ ({
		csrfToken: "",
		isAdmin: false,
		monitorsInfo: {},
		tz: "utc",
	});

	const newSession = (monitors, coverageResponses = []) => {
		mockFetchSeq(coverageResponses);
		// @ts-ignore
		window.HTMLMediaElement.prototype.play = () => {};
		document.body.innerHTML = "<div></div>";
		const session = newMultiPlay(uiData, monitors, windowStart, windowEnd);
		return session;
	};

	const tileState = (session, i) => {
		return session.testing.tiles[i].state;
	};

	test("vod url params", () => {
		const s = newSession(["m1"]);
		const src = s.testing.tiles[0].elem.querySelector("source").src;
		const q = new URL(src).searchParams;
		expect(q.get("monitor-id")).toBe("m1");
		expect(q.get("start")).toBe(String(Math.trunc(windowStart)));
		expect(q.get("end")).toBe(String(Math.trunc(windowEnd)));
		expect(/^\d+$/u.test(q.get("cache-id"))).toBe(true);
		expect(s.testing.tiles[0].video.hasAttribute("disablepictureinpicture")).toBe(
			true,
		);
	});

	test("monitors deduped", () => {
		const s = newSession(["m1", "m1", "m2"]);
		expect(s.testing.tiles).toHaveLength(2);
	});

	test("0 monitors refused", () => {
		expect(newSession([])).toBeUndefined();
	});

	test("5th monitor refused", () => {
		expect(newSession(["a", "b", "c", "d", "e"])).toBeUndefined();
	});

	test("probe 404 + empty coverage = no-recordings placeholder", async () => {
		const s = newSession(
			["m1"],
			[{ body: [] }, { body: [] }, { status: 404, body: "no recordings" }],
		);
		const t = s.testing.tiles[0];
		t.elem.querySelector("source").dispatchEvent(new Event("error"));
		await flush();
		expect(tileState(s, 0)).toBe("placeholder");
		expect(t.marks.has("no-footage")).toBe(true);
	});

	test("probe 404 + active coverage = still-recording placeholder", async () => {
		const activeRec = {
			id: "x",
			state: "active",
			data: {
				start: windowStart,
				end: windowStart + 5 * NS_SECOND,
				events: [],
			},
		};
		const s = newSession(
			["m1"],
			[{ body: [activeRec] }, { body: [] }, { status: 404, body: "no recordings" }],
		);
		const t = s.testing.tiles[0];
		t.elem.querySelector("source").dispatchEvent(new Event("error"));
		await flush();
		expect(tileState(s, 0)).toBe("placeholder");
		expect(t.marks.has("still-recording")).toBe(true);
	});

	test("probe 500 = error tile", async () => {
		const s = newSession(
			["m1"],
			[{ body: [] }, { body: [] }, { status: 500, body: "error printed to logs" }],
		);
		const t = s.testing.tiles[0];
		t.elem.querySelector("source").dispatchEvent(new Event("error"));
		await flush();
		expect(tileState(s, 0)).toBe("error");
	});

	test("probe fetch failure = generic error tile", async () => {
		const s = newSession(["m1"], [{ body: [] }, { body: [] }, new Error("net down")]);
		const t = s.testing.tiles[0];
		t.elem.querySelector("source").dispatchEvent(new Event("error"));
		await flush();
		expect(tileState(s, 0)).toBe("error");
	});

	test("probe 200 after source error = codec-unsupported error", async () => {
		const s = newSession(
			["m1"],
			[{ body: [] }, { body: [] }, { status: 206, body: "" }],
		);
		const t = s.testing.tiles[0];
		t.elem.querySelector("source").dispatchEvent(new Event("error"));
		await flush();
		expect(tileState(s, 0)).toBe("error");
	});

	test("reset aborts in-flight coverage fetch", () => {
		const calls = [];
		// @ts-ignore
		window.fetch = (url, opts) => {
			calls.push({ url, opts });
			return new Promise(() => {});
		};
		// @ts-ignore
		window.HTMLMediaElement.prototype.play = () => {};
		const s = newMultiPlay(uiData, ["m1"], windowStart, windowEnd);
		s.reset();
		expect(calls[0].opts.signal.aborted).toBe(true);
	});

	test("failed coverage fetch paints an error band on the strip", async () => {
		const s = newSession(
			["m1"],
			[
				{ status: 404, body: "x" },
				{ status: 500, body: "err" },
			],
		);
		await flush();
		const band = s.elem.querySelector(
			".js-multiplay-strips div[style*='--color-red']",
		);
		expect(band).not.toBeNull();
	});
});

describe("master clock", () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	const uiData = /** @type {any} */ ({
		csrfToken: "",
		isAdmin: false,
		monitorsInfo: {},
		tz: "utc",
	});

	/**
	 * @param {String[]} [monitors]
	 * @param {any[]} [responses]
	 */
	const newS = (monitors = ["m1"], responses = [{ body: [] }, { body: [] }]) => {
		mockFetchSeq(responses);
		// @ts-ignore
		window.HTMLMediaElement.prototype.play = () => Promise.resolve();
		// @ts-ignore
		window.HTMLMediaElement.prototype.pause = () => {};
		document.body.innerHTML = "<div></div>";
		return newMultiPlay(uiData, monitors, windowStart, windowEnd);
	};

	test("buffered-ahead band paints from video.buffered", async () => {
		const s = newS();
		await flush();
		const t = s.testing.tiles[0];
		const ranges = {
			length: 1,
			start: () => 4,
			end: () => 40,
		};
		Object.defineProperty(t.video, "buffered", { value: ranges });
		jest.advanceTimersByTime(500);
		const band = t.elem.parentElement.parentElement.querySelector(
			".js-multiplay-strips div[style*='color-green']",
		);
		expect(band).not.toBeNull();
		// @ts-ignore
		expect(band.style.left).toBe("0.111%");
		// @ts-ignore
		expect(band.style.width).toBe("1.000%");
	});

	test("strip playhead tracks masterT", async () => {
		const s = newS();
		await flush();
		jest.advanceTimersByTime(2000);
		const track = s.elem.querySelector(".js-mp-playhead");
		expect(track).not.toBeNull();
		// masterT ~2s of a 3600s window ≈ 0.056%.
		// @ts-ignore
		expect(track.style.left).toBe("0.056%");
	});

	describe("computeWindowEnd", () => {
		const start = windowStart;
		const hour = 3600 * NS_SECOND;

		test("span under cap and before now", () => {
			expect(computeWindowEnd(start, hour, start + 2 * hour)).toBe(start + hour);
		});
		test("span over 12h clamps at 12h margin", () => {
			expect(computeWindowEnd(start, 24 * hour, start + 30 * hour)).toBe(
				start + 12 * hour - NS_SECOND,
			);
		});
		test("exactly-12h span clamps at margin", () => {
			expect(computeWindowEnd(start, 12 * hour, start + 30 * hour)).toBe(
				start + 12 * hour - NS_SECOND,
			);
		});
		test("start+span past now clamps at now", () => {
			expect(computeWindowEnd(start, 2 * hour, start + hour / 2)).toBe(
				start + hour / 2,
			);
		});
		test("end <= start refused", () => {
			expect(computeWindowEnd(start, hour, start - 1)).toBeUndefined();
		});
		test("start < 1e9 refused", () => {
			expect(computeWindowEnd(0, hour, hour * 2)).toBeUndefined();
		});
	});

	test("reslave: drift > 0.5s seeks tile to masterT", async () => {
		const s = newS();
		const t = s.testing.tiles[0];
		await flush();
		t.state = "playing";
		jest.advanceTimersByTime(3000);
		expect(t.video.currentTime).toBe(3);
	});

	test("tick performs no seeks while transport paused", async () => {
		const s = newS();
		await flush();
		s.pause();
		const t = s.testing.tiles[0];
		t.state = "playing";
		t.video.currentTime = 0;
		jest.advanceTimersByTime(3000);
		expect(t.video.currentTime).toBe(0);
		expect(s.testing.masterT).toBe(0);
	});

	test("stalled tile reslaves on canplay", async () => {
		const s = newS();
		await flush();
		const t = s.testing.tiles[0];
		t.state = "playing";
		jest.advanceTimersByTime(2000);
		t.video.dispatchEvent(new Event("waiting"));
		expect(t.state).toBe("stalled");
		jest.advanceTimersByTime(1000);
		t.video.dispatchEvent(new Event("canplay"));
		expect(t.state).toBe("playing");
		expect(t.video.currentTime).toBe(3);
	});

	test("stalled > 30s escalates to error tile", async () => {
		const s = newS(
			["m1"],
			[{ body: [] }, { body: [] }, { status: 500, body: "oops" }],
		);
		await flush();
		const t = s.testing.tiles[0];
		t.state = "playing";
		t.video.dispatchEvent(new Event("waiting"));
		jest.advanceTimersByTime(31000);
		await flush();
		expect(t.state).toBe("error");
	});

	test("halts when all tiles ended", async () => {
		const s = newS();
		await flush();
		s.testing.tiles[0].state = "ended";
		jest.advanceTimersByTime(600);
		expect(s.testing.halted).toBe(true);
	});

	test("in-window seek on halted session resumes clock", async () => {
		const s = newS();
		await flush();
		s.testing.tiles[0].state = "ended";
		jest.advanceTimersByTime(600);
		expect(s.testing.halted).toBe(true);
		s.seek(100);
		expect(s.testing.masterT).toBe(100);
		expect(s.testing.halted).toBe(false);
	});

	test("autoplay rejection boots session paused", async () => {
		// @ts-ignore
		window.HTMLMediaElement.prototype.play = () =>
			Promise.reject(new DOMException("x", "NotAllowedError"));
		mockFetchSeq([{ body: [] }, { body: [] }]);
		document.body.innerHTML = "<div></div>";
		const s = newMultiPlay(uiData, ["m1"], windowStart, windowEnd);
		await flush();
		expect(s.testing.transportPlaying).toBe(false);
	});

	test("ended tile revived by in-window seek while playing", async () => {
		const s = newS(
			["m1"],
			[
				{
					body: [
						{
							id: "x",
							state: "finalized",
							data: { start: windowStart, end: windowEnd, events: [] },
						},
					],
				},
				{ body: [] },
			],
		);
		await flush();
		const t = s.testing.tiles[0];
		t.state = "ended";
		let played = 0;
		// @ts-ignore
		t.video.play = () => {
			played++;
			return Promise.resolve();
		};
		s.seek(10);
		expect(t.video.currentTime).toBe(10);
		expect(played).toBe(1);
		expect(t.state).toBe("playing");
	});

	test("ended tile stays paused on seek while transport paused", async () => {
		const s = newS();
		await flush();
		s.pause();
		const t = s.testing.tiles[0];
		t.state = "ended";
		let played = 0;
		// @ts-ignore
		t.video.play = () => {
			played++;
			return Promise.resolve();
		};
		s.seek(10);
		expect(t.video.currentTime).toBe(10);
		expect(played).toBe(0);
	});

	test("seek to window end skips ended tiles", async () => {
		const s = newS();
		await flush();
		const t = s.testing.tiles[0];
		t.state = "ended";
		t.video.currentTime = 50;
		s.seek(3600);
		expect(t.video.currentTime).toBe(50);
		expect(t.state).toBe("ended");
	});

	test("halted play() does not propagate to ended tiles", async () => {
		const s = newS();
		await flush();
		const t = s.testing.tiles[0];
		t.state = "ended";
		jest.advanceTimersByTime(600);
		expect(s.testing.halted).toBe(true);
		let played = 0;
		// @ts-ignore
		t.video.play = () => {
			played++;
			return Promise.resolve();
		};
		s.play();
		expect(played).toBe(0);
	});

	test("seek into gap marks no-footage", async () => {
		const s = newS(
			["m1"],
			[
				{
					body: [
						{
							id: "x",
							state: "finalized",
							data: {
								start: windowStart,
								end: windowStart + 10 * NS_SECOND,
								events: [],
							},
						},
					],
				},
				{ body: [] },
			],
		);
		await flush();
		const t = s.testing.tiles[0];
		t.state = "playing";
		s.seek(30);
		expect(t.state).toBe("gap");
		expect(t.marks.has("no-footage")).toBe(true);
	});

	test("seek while stalled writes currentTime", async () => {
		const s = newS();
		await flush();
		const t = s.testing.tiles[0];
		t.state = "stalled";
		s.seek(42);
		expect(t.video.currentTime).toBe(42);
	});

	test("seek rebases anchor — no snap-back", async () => {
		const s = newS();
		await flush();
		const t = s.testing.tiles[0];
		t.state = "playing";
		s.seek(10);
		jest.advanceTimersByTime(2000);
		expect(s.testing.masterT).toBeCloseTo(12, 1);
	});
});

describe("events", () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	const uiData = /** @type {any} */ ({
		csrfToken: "",
		isAdmin: false,
		monitorsInfo: {},
		tz: "utc",
	});

	const finalizedWithEvents = (events) => {
		return [
			{
				body: [
					{
						id: "x",
						state: "finalized",
						data: {
							start: windowStart,
							end: windowStart + 10 * NS_SECOND,
							events,
						},
					},
				],
			},
			{ body: [] },
		];
	};

	test("event markers land on the coverage strip", async () => {
		mockFetchSeq(
			finalizedWithEvents([
				{
					time: windowStart + 5 * NS_SECOND,
					duration: NS_SECOND,
					detections: [],
				},
			]),
		);
		// @ts-ignore
		window.HTMLMediaElement.prototype.play = () => Promise.resolve();
		document.body.innerHTML = "<div></div>";
		const s = newMultiPlay(uiData, ["m1"], windowStart, windowEnd);
		await flush();
		const track = s.elem.querySelector(".js-multiplay-strips .relative");
		expect(track.querySelector("svg rect")).not.toBeNull();
	});

	test("detection rects render at masterT inside event window", async () => {
		mockFetchSeq(
			finalizedWithEvents([
				{
					time: windowStart + 2 * NS_SECOND,
					duration: 5 * NS_SECOND,
					detections: [
						{
							label: "person",
							score: 90,
							region: {
								rectangle: {
									x: 500000,
									y: 500000,
									width: 200000,
									height: 200000,
								},
							},
						},
					],
				},
			]),
		);
		// @ts-ignore
		window.HTMLMediaElement.prototype.play = () => Promise.resolve();
		document.body.innerHTML = "<div></div>";
		const s = newMultiPlay(uiData, ["m1"], windowStart, windowEnd);
		await flush();
		const t = s.testing.tiles[0];
		t.state = "playing";
		// masterT = 3s — inside the [2s, 7s) event window.
		jest.advanceTimersByTime(3000);
		const svg = t.elem.querySelector(".js-detections");
		expect(svg.innerHTML).toContain("<rect");
		expect(svg.innerHTML).toContain("person");
	});

	test("no rects outside event window", async () => {
		mockFetchSeq(
			finalizedWithEvents([
				{
					time: windowStart + 2 * NS_SECOND,
					duration: 5 * NS_SECOND,
					detections: [
						{
							label: "person",
							score: 90,
							region: {
								rectangle: {
									x: 500000,
									y: 500000,
									width: 200000,
									height: 200000,
								},
							},
						},
					],
				},
			]),
		);
		// @ts-ignore
		window.HTMLMediaElement.prototype.play = () => Promise.resolve();
		document.body.innerHTML = "<div></div>";
		const s = newMultiPlay(uiData, ["m1"], windowStart, windowEnd);
		await flush();
		const t = s.testing.tiles[0];
		t.state = "playing";
		// masterT = 8s — past the [2s, 7s) event window.
		jest.advanceTimersByTime(8000);
		const svg = t.elem.querySelector(".js-detections");
		expect(svg.innerHTML).toBe("");
	});
});

describe("recordings multiplay mode", () => {
	/** @type {import("./libs/common.js").UiData} */
	const uiData = {
		tz: "utc",
		csrfToken: "csrf",
		isAdmin: false,
		flags: { weekStartSunday: false, streamer: "hls" },
		monitorGroups: {},
		monitorsInfo: {
			a: { id: "a", name: "Cam A", enable: true, hasSubStream: false },
			b: { id: "b", name: "Cam B", enable: true, hasSubStream: false },
		},
		logSources: [],
		currentPage: "recordings",
	};

	const setupDom = () => {
		// Bridge queue persists on window across tests — reset so registrations
		// resolve to this test's own init closures.
		delete window.chromeOptions;
		document.body.innerHTML = /* HTML */ `
			<button id="topbar-options-btn"></button>
			<div id="options-menu"></div>
			<div id="js-content-grid-wrapper">
				<div id="js-content-grid"></div>
			</div>
		`;
	};

	const hashWindow = "#monitors=a&mp-start=1577839800000000000&mp-span=3600000000000";

	// Post-cutover the film button is a typed chrome row — toggle via the
	// bridge registration, the same path the svelte click takes.
	const filmBtn = () => ({
		click() {
			const item = window.chromeOptions.queue.find((i) => i.id === "multiplay");
			item.onAction();
		},
	});

	test("restores session from hash params and hides the grid", async () => {
		setupDom();
		window.location.hash = hashWindow;
		mockFetchSeq([
			{ body: {} }, // grid recording query.
			{ status: 404, body: "not found" }, // vod probe.
			{ body: [] }, // coverage backwards probe.
			{ body: [] }, // coverage forward scan.
		]);
		init(uiData);
		await flush();

		expect(document.querySelector(".multiplay")).not.toBeNull();
		expect(document.getElementById("js-content-grid").style.display).toBe("none");
		expect(getHashParam("mp-start")).toBe("1577839800000000000");
		expect(getHashParam("mp-span")).toBe("3600000000000");
	});

	test("toggle exits session, restores the grid, clears the hash", async () => {
		setupDom();
		window.location.hash = hashWindow;
		mockFetchSeq([
			{ body: {} },
			{ status: 404, body: "x" },
			{ body: [] },
			{ body: [] },
		]);
		init(uiData);
		await flush();

		filmBtn().click();
		await flush();

		expect(document.querySelector(".multiplay")).toBeNull();
		expect(document.getElementById("js-content-grid").style.display).toBe("");
		expect(getHashParam("mp-start")).toBe("");
		expect(getHashParam("mp-span")).toBe("");
	});

	test("empty monitor entries filtered", async () => {
		setupDom();
		window.location.hash =
			"#monitors=a,,&mp-start=1577839800000000000&mp-span=3600000000000";
		mockFetchSeq([
			{ body: {} },
			{ status: 404, body: "x" },
			{ body: [] },
			{ body: [] },
		]);
		init(uiData);
		await flush();

		expect(document.querySelectorAll(".multiplay-grid > *")).toHaveLength(1);
	});

	test("modal: pick monitor + duration, start enters session", async () => {
		setupDom();
		window.location.hash = "#monitors=a";
		mockFetchSeq([
			{ body: {} }, // grid query.
			{ status: 404, body: "x" }, // vod probe.
			{ body: [] }, // coverage backwards.
			{ body: [] }, // coverage forward.
		]);
		init(uiData);
		await flush();
		expect(document.querySelector(".multiplay")).toBeNull();

		filmBtn().click();
		await flush();
		const modal = document.querySelector(".modal-open");
		expect(modal).not.toBeNull();

		// Modal holds camera chips, duration presets, a window readout,
		// and a collapsed specific-time disclosure.
		expect(modal.querySelector(".js-mp-monitors")).not.toBeNull();
		expect(modal.querySelector(".js-mp-durations")).not.toBeNull();
		expect(modal.querySelector(".js-mp-window")).not.toBeNull();
		expect(modal.querySelector(".js-mp-specific")).not.toBeNull();
		expect(modal.querySelector(".js-mp-window").textContent).toContain("Window:");
		expect(
			// @ts-ignore
			modal.querySelector(".date-picker-day-btn").offsetParent,
		).toBeNull(); // calendar collapsed.

		// "a" pre-selected from the hash; select "b" too, pick 10 minutes.
		const chips = modal.querySelectorAll(".js-mp-monitor");
		expect(chips[0].classList.contains("modal-select-option-selected")).toBe(true);
		chips[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		const option = modal.querySelector(".js-mp-durations .js-option");
		option.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		modal
			.querySelector(".js-mp-start")
			.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();

		expect(getHashParam("monitors")).toBe("a,b");
		expect(document.querySelector(".multiplay")).not.toBeNull();
		expect(getHashParam("mp-span")).toBe("600000000000");
		expect(Number(getHashParam("mp-start"))).toBeGreaterThan(0);
	});
});
