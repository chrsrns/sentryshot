// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import {
	removeEmptyValues,
	relativePathname,
	htmlToElem,
	newMonitorNameByID,
} from "./libs/common.js";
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

export { fetchCoverage, newCoverageMap, coverageState, classifyVodFailure, newMultiPlay };

/**
 * @typedef {import("./libs/common.js").UiData} UiData
 */

/**
 * Tile states: `loading` → `playing` | `placeholder` | `error`, plus the
 * tick-derived `stalled`/`gap`/`ended`. `placeholder`/`error` are
 * terminal and keep their grid slot.
 * @typedef {"loading"|"playing"|"stalled"|"gap"|"placeholder"|"error"|"ended"} TileState
 */

/**
 * @typedef Tile
 * @property {String} monitorId
 * @property {String} videoPath
 * @property {Element} elem
 * @property {HTMLVideoElement} video
 * @property {HTMLElement} overlay
 * @property {Element} badge
 * @property {TileState} state
 * @property {Set<String>} marks
 * @property {?CoverageMap} coverage
 * @property {Promise} coveragePromise
 */

const MAX_TILES = 4;

/**
 * One tile per monitor, all vod streams sharing t=0 = window start.
 * Refuses 0 or >4 monitors.
 * @param {UiData} uiData
 * @param {String[]} monitorIds
 * @param {UnixNano} start
 * @param {UnixNano} end
 * @return {undefined|{
 *   elem: Element,
 *   play: () => void,
 *   pause: () => void,
 *   exitFullscreen: () => void,
 *   seek: (sec: number) => void,
 *   reset: () => void,
 *   testing: {tiles: Tile[]},
 * }}
 */
function newMultiPlay(uiData, monitorIds, start, end) {
	const ids = [...new Set(monitorIds)];
	if (ids.length === 0 || ids.length > MAX_TILES) {
		return;
	}
	const monitorNameByID = newMonitorNameByID(uiData.monitorsInfo);

	let abort = new AbortController();
	let dead = false;
	/** Session transport flag: whether the user wants playback running. */
	let playing = false;

	const windowSpanSec = (end - start) / 1000000000;

	const columns = ids.length <= 2 ? ids.length : 2;
	const elem = htmlToElem(/* HTML */ `
		<div
			class="multiplay-grid"
			style="display: grid; grid-template-columns: repeat(${columns}, 1fr);"
		></div>
	`);

	/** @type {Tile[]} */
	const tiles = [];

	/** @param {Tile} tile @param {String} text */
	const setOverlay = (tile, text) => {
		tile.overlay.textContent = text;
		tile.overlay.style.display = text === "" ? "none" : "flex";
	};

	/**
	 * Post-await state check — TS narrowing can't see callbacks changing it.
	 * @param {TileState} state
	 */
	const isTerminal = (state) => {
		return state === "placeholder" || state === "error";
	};

	/** @param {Tile} tile */
	const renderBadge = (tile) => {
		const parts = [`${monitorNameByID(tile.monitorId)}`];
		if (tile.marks.has("still-recording")) {
			parts.push("still recording");
		}
		if (tile.marks.has("no-footage")) {
			parts.push("no footage");
		}
		tile.badge.textContent = parts.join(" — ");
	};

	/**
	 * Vod stream failed: probe the URL with a byte-range fetch to recover
	 * status + body, then classify via the coverage map.
	 * @param {Tile} tile
	 * @param {boolean} codecSuspect
	 */
	const onStreamError = async (tile, codecSuspect) => {
		// Classification waits for the coverage attempt to settle.
		await tile.coveragePromise;
		if (dead || isTerminal(tile.state)) {
			return;
		}

		let status, body;
		try {
			const response = await fetch(tile.videoPath, {
				headers: { Range: "bytes=0-0" },
				signal: abort.signal,
			});
			status = response.status;
			body = await response.text();
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") {
				return;
			}
		}
		if (dead || isTerminal(tile.state)) {
			return;
		}

		if (status === undefined) {
			tile.state = "error";
			setOverlay(tile, "stream failed");
			return;
		}
		if (status >= 200 && status < 300) {
			tile.state = "error";
			setOverlay(
				tile,
				codecSuspect
					? "recording may use a codec this browser can't play (e.g. h265)"
					: "stream failed",
			);
			return;
		}

		const coverage =
			tile.coverage === undefined
				? newCoverageMap(undefined, start, end)
				: tile.coverage;
		switch (classifyVodFailure(status, coverage)) {
			case "still-recording": {
				tile.state = "placeholder";
				tile.marks.add("still-recording");
				setOverlay(tile, "still recording");
				renderBadge(tile);
				break;
			}
			case "no-recordings": {
				tile.state = "placeholder";
				tile.marks.add("no-footage");
				setOverlay(tile, "no recordings in range");
				renderBadge(tile);
				break;
			}
			default: {
				tile.state = "error";
				setOverlay(tile, `error ${status}: ${body}`);
			}
		}
	};

	/** @param {String} monitorId @return {Tile} */
	const newTile = (monitorId) => {
		const query = new URLSearchParams({
			"monitor-id": monitorId,
			start: String(Math.trunc(start)),
			end: String(Math.trunc(end)),
			"cache-id": String(Math.floor(Math.random() * 4294967296)),
		});
		const videoPath = `${relativePathname("vod/vod.mp4")}?${query}`;

		/** @type {HTMLVideoElement} */
		// @ts-ignore
		const $video = htmlToElem(/* HTML */ `
			<video
				style="max-height: 100vh; min-width: 100%; min-height: 100%; object-fit: contain;"
				disablePictureInPicture
			>
				<source src="${videoPath}" type="video/mp4" />
			</video>
		`);

		/** @type {HTMLElement} */
		// @ts-ignore
		const $overlay = htmlToElem(/* HTML */ `
			<div
				class="js-multiplay-overlay absolute flex justify-center items-center w-full h-full text-color"
				style="z-index: 3; top: 0; left: 0; background: rgb(0 0 0 / 60%); display: none;"
			></div>
		`);
		const $badge = htmlToElem(/* HTML */ `
			<span
				class="js-multiplay-badge absolute px-1 text-color bg-color0"
				style="z-index: 2; top: 0; left: 0;"
			></span>
		`);

		// Per-tile controls allowed by the master-only posture: fullscreen
		// toggle + per-monitor download anchor.
		const timestamp = recordingId(monitorId, start).slice(0, 19);
		const $download = htmlToElem(/* HTML */ `
			<a
				href="${videoPath}"
				download="${monitorId}_${timestamp}.mp4"
				class="p-1 bg-transparent"
				style="z-index: 2;"
			>
				<img
					class="icon-filter"
					style="aspect-ratio: 1; height: calc(var(--scale) * 1.5rem);"
					src="assets/icons/feather/download.svg"
				/>
			</a>
		`);
		const $fullscreen = htmlToElem(/* HTML */ `
			<button class="p-1 bg-transparent" style="z-index: 2;">
				<img
					class="icon-filter"
					style="aspect-ratio: 1; height: calc(var(--scale) * 1.5rem);"
					src="assets/icons/feather/maximize.svg"
				/>
			</button>
		`);

		const $inner = htmlToElem(
			/* HTML */ `
				<div
					class="relative flex justify-center items-center w-full"
					style="max-height: 100vh; align-self: center;"
				></div>
			`,
			[
				$video,
				$badge,
				$overlay,
				htmlToElem(
					/* HTML */ `
						<div
							class="absolute flex"
							style="z-index: 2; right: 0; bottom: 0;"
						></div>
					`,
					[$download, $fullscreen],
				),
			],
		);
		const $wrapper = htmlToElem(`<div class="flex justify-center"></div>`, [$inner]);

		/** @type {Tile} */
		const tile = {
			monitorId,
			videoPath,
			elem: $wrapper,
			video: $video,
			overlay: $overlay,
			badge: $badge,
			state: "loading",
			marks: new Set(),
			coverage: undefined,
			coveragePromise: Promise.resolve(),
		};

		renderBadge(tile);

		$fullscreen.addEventListener("click", () => {
			$wrapper.classList.toggle("grid-fullscreen");
		});

		const $source = $video.querySelector("source");
		if ($source !== null) {
			$source.addEventListener("error", () => {
				onStreamError(tile, true);
			});
		}
		$video.addEventListener("error", () => {
			const err = $video.error;
			onStreamError(tile, err !== null && err !== undefined && err.code === 4);
		});

		$video.addEventListener("canplay", () => {
			if (dead) {
				return;
			}
			if (tile.state === "loading" || tile.state === "stalled") {
				tile.state = "playing";
			}
		});
		$video.addEventListener("waiting", () => {
			if (dead || (tile.state !== "playing" && tile.state !== "gap")) {
				return;
			}
			tile.state = "stalled";
		});
		$video.addEventListener("ended", () => {
			if (!dead && (tile.state === "playing" || tile.state === "gap")) {
				tile.state = "ended";
			}
		});

		tile.coveragePromise = fetchCoverage(abort.signal, monitorId, start, end).then(
			(recs) => {
				if (!dead) {
					tile.coverage = newCoverageMap(recs, start, end);
				}
				return recs;
			},
		);

		return tile;
	};

	for (const monitorId of ids) {
		const tile = newTile(monitorId);
		tiles.push(tile);
		elem.append(tile.elem);
	}

	/** Tiles backed by a vod stream — placeholder/error skipped. */
	const vodBacked = () => {
		return tiles.filter((t) => t.state !== "placeholder" && t.state !== "error");
	};

	const play = () => {
		playing = true;
		for (const tile of vodBacked()) {
			if (tile.state === "ended") {
				continue;
			}
			// Autoplay rejection (no user gesture yet) → session boots paused.
			Promise.resolve(tile.video.play()).catch(() => {
				playing = false;
			});
		}
	};

	const pause = () => {
		playing = false;
		for (const tile of vodBacked()) {
			tile.video.pause();
		}
	};

	/** @param {number} seconds */
	const seek = (seconds) => {
		const target = Math.max(0, Math.min(seconds, windowSpanSec));
		for (const tile of vodBacked()) {
			if (tile.state === "ended" && target >= windowSpanSec) {
				continue;
			}
			tile.video.currentTime = target;
			if (tile.state === "ended" && playing) {
				// currentTime clears `ended` ⊥ `paused` — replay needed.
				Promise.resolve(tile.video.play()).catch(() => {});
			}
			if (tile.state === "ended") {
				tile.state = "playing";
			}
		}
	};

	const exitFullscreen = () => {
		for (const tile of tiles) {
			tile.elem.classList.remove("grid-fullscreen");
		}
	};

	const reset = () => {
		dead = true;
		abort.abort();
		abort = new AbortController();
		for (const tile of tiles) {
			tile.video.pause();
			tile.video.removeAttribute("src");
			tile.video.remove();
		}
	};

	return {
		elem,
		play,
		pause,
		exitFullscreen,
		seek,
		reset,
		testing: { tiles },
	};
}
