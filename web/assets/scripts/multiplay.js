// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import { removeEmptyValues, relativePathname } from "./libs/common.js";
import { NS_MILLISECOND } from "./libs/time.js";

/**
 * @typedef {import("./libs/time.js").UnixNano} UnixNano
 */

/**
 * @typedef RecData
 * @property {number} start
 * @property {number} end
 * @property {import("./components/player.js").Event[]} events
 */

/**
 * @typedef Recording
 * @property {String} state
 * @property {String} id
 * @property {?RecData} data
 */

/**
 * Span bounds are epoch milliseconds (f64): nanosecond timestamps exceed
 * 2^53 and lose sub-microsecond precision, so maps work at ms like the
 * player.js `startTimeMs` convention.
 * @typedef CoverageSpan
 * @property {number} start
 * @property {number} end
 * @property {import("./components/player.js").Event[]} [events]
 */

/**
 * @typedef CoverageMap
 * @property {CoverageSpan[]} finalized
 * @property {CoverageSpan[]} active
 * @property {boolean} unknown
 */

/**
 * RecordingId wire format `{UTC ts}_{monitorId}`, floored to the second.
 * The `_x` sentinel is only used for the year-1700 fallback anchor.
 * @param {String} monitorId
 * @param {UnixNano} t
 * @return {String}
 */
function recordingId(monitorId, t) {
	const d = new Date(Math.floor(t / NS_MILLISECOND));
	/** @param {number} n */
	const pad = (n) => {
		return n < 10 ? `0${n}` : n;
	};
	return (
		`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
		`_${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())}` +
		`_${monitorId}`
	);
}

/**
 * @param {String} id
 * @return {UnixNano}
 */
function idToUnixNano(id) {
	// Input  0000-00-00_00-00-00_x
	const iso = id.replace(
		/(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_.*/,
		"$1-$2-$3T$4:$5:$6+00:00",
	);
	return Date.parse(iso) * NS_MILLISECOND;
}

/**
 * @param {AbortSignal} abortSignal
 * @param {Object} params
 * @return {Promise<Recording[]|undefined>}
 */
async function queryRecordings(abortSignal, params) {
	const query = new URLSearchParams(removeEmptyValues(params));
	const url = `${relativePathname("api/recording/query")}?${query}`;
	let response;
	try {
		response = await fetch(url, { signal: abortSignal });
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError") {
			throw error;
		}
		return;
	}
	if (response.status !== 200) {
		return;
	}
	return await response.json();
}

/**
 * Per-monitor coverage over the window via the vod `execute_query`
 * two-step anchor posture: backwards probe one second before the window
 * (`limit:1`) to catch a recording straddling the start, then a forward
 * scan from that recording's id to one second after the window.
 * Returns undefined on fetch failure (unknown coverage).
 * @param {AbortSignal} abortSignal
 * @param {String} monitorId
 * @param {UnixNano} windowStart
 * @param {UnixNano} windowEnd
 * @return {Promise<Recording[]|undefined>}
 */
async function fetchCoverage(abortSignal, monitorId, windowStart, windowEnd) {
	const common = {
		monitors: monitorId,
		"include-data": true,
	};

	const probe = await queryRecordings(
		abortSignal,
		Object.assign({}, common, {
			"recording-id": recordingId(monitorId, windowStart - 1000000000),
			reverse: false,
			limit: 1,
		}),
	);
	if (probe === undefined) {
		return;
	}

	// Forward anchor is exclusive; the probe row is merged back in below.
	const anchor = probe.length === 0 ? "1700-01-01_00-00-00_x" : probe[0].id;

	const forward = await queryRecordings(
		abortSignal,
		Object.assign({}, common, {
			"recording-id": anchor,
			reverse: true,
			end: recordingId(monitorId, windowEnd + 1000000000),
			limit: 100000,
		}),
	);
	if (forward === undefined) {
		return;
	}
	if (probe.length > 0) {
		return [probe[0], ...forward];
	}
	return forward;
}

/**
 * Builds the per-monitor coverage map: Finalized spans = coverage,
 * Active spans = "still recording" marks, everything else = gap.
 * Spans clip to the window; `data:null` Finalized contributes nothing
 * and sole `data:null` evidence marks the whole map unknown.
 * @param {Recording[]|undefined} recordings
 * @param {UnixNano} windowStart
 * @param {UnixNano} windowEnd
 * @return {CoverageMap}
 */
function newCoverageMap(recordings, windowStart, windowEnd) {
	/** @type {CoverageMap} */
	const map = { finalized: [], active: [], unknown: false };
	if (recordings === undefined) {
		map.unknown = true;
		return map;
	}
	if (recordings.length === 0) {
		return map;
	}

	const wStartMs = windowStart / NS_MILLISECOND;
	const wEndMs = windowEnd / NS_MILLISECOND;
	let evidenced = false;
	for (const r of recordings) {
		if (r.data) {
			evidenced = true;
		}
		if (!r.data) {
			if (r.state === "active") {
				// Degenerate point mark at the id timestamp
				// (wire-unreachable: the crawler synthesizes Active data).
				const t = idToUnixNano(r.id) / NS_MILLISECOND;
				if (t >= wStartMs && t < wEndMs) {
					map.active.push({ start: t, end: t + 1 });
					evidenced = true;
				}
			}
			continue;
		}
		if (r.state === "incomplete") {
			// Vod skips it: neither coverage nor mark.
			continue;
		}
		const start = Math.max(r.data.start / NS_MILLISECOND, wStartMs);
		const end = Math.min(r.data.end / NS_MILLISECOND, wEndMs);
		if (end <= start) {
			continue;
		}
		if (r.state === "finalized") {
			map.finalized.push({ start, end, events: r.data.events });
		} else {
			map.active.push({ start, end });
		}
	}
	map.unknown = !evidenced;
	return map;
}

/**
 * @param {CoverageMap} map
 * @param {UnixNano} t
 * @return {"finalized"|"active"|"gap"|"unknown"}
 */
function coverageState(map, t) {
	t /= NS_MILLISECOND;
	if (map.unknown) {
		return "unknown";
	}
	for (const s of map.finalized) {
		if (t >= s.start && t < s.end) {
			return "finalized";
		}
	}
	for (const s of map.active) {
		if (t >= s.start && t < s.end) {
			return "active";
		}
	}
	return "gap";
}

/**
 * Vod-failure classification per the coverage precedence: a 404 with
 * Finalized evidence is a stream error (recordings went unserved), a 404
 * with only Active evidence is "still recording", a 404 over empty
 * coverage is "no recordings in range". Unknown coverage and non-404
 * statuses are error tiles.
 * @param {number} httpStatus
 * @param {CoverageMap} map
 * @return {"error"|"still-recording"|"no-recordings"}
 */
function classifyVodFailure(httpStatus, map) {
	if (map.unknown) {
		return "error";
	}
	if (httpStatus !== 404) {
		return "error";
	}
	if (map.finalized.length > 0) {
		return "error";
	}
	if (map.active.length > 0) {
		return "still-recording";
	}
	return "no-recordings";
}

export { fetchCoverage, newCoverageMap, coverageState, classifyVodFailure };
