// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import {
	removeEmptyValues,
	relativePathname,
	htmlToElem,
	newMonitorNameByID,
} from "./libs/common.js";
import { NS_MILLISECOND } from "./libs/time.js";
import { newDetectionRenderer, renderEvents } from "./components/player.js";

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

export {
	fetchCoverage,
	newCoverageMap,
	coverageState,
	classifyVodFailure,
	computeWindowEnd,
	newMultiPlay,
};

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
 * @property {number} stalledSince
 * @property {boolean} probeRunning
 * @property {?Element} buffer
 * @property {String} bufferKey
 * @property {?Element} playhead
 * @property {?{elem: Element, set: (sec: number) => void}} detections
 */

const MAX_TILES = 4;
const HOUR_NS = 3600 * 1000000000;
const SECOND_NS = 1000000000;

/**
 * Effective window end: span clamped to the vod 12h cap with a 1s
 * margin (f64 ns-rounding could push an exactly-cap window over
 * MaxDuration) and to now (live edge — Finalized only). Returns
 * undefined for degenerate windows.
 * @param {UnixNano} start
 * @param {UnixNano} span
 * @param {UnixNano} now
 * @return {UnixNano|undefined}
 */
function computeWindowEnd(start, span, now) {
	const end = Math.trunc(Math.min(start + span, start + HOUR_NS * 12 - SECOND_NS, now));
	if (end <= start || start < 1e9) {
		return;
	}
	return end;
}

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
 *   testing: {
 *     tiles: Tile[],
 *     masterT: number,
 *     halted: boolean,
 *     transportPlaying: boolean,
 *   },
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
	let transportPlaying = false;
	/** Master clock state: seconds since window start + wall-clock anchor. */
	let masterT = 0;
	let anchorMs = performance.now();
	/** Display state: session reached data end (unlatched by seeks). */
	let halted = false;

	const windowSpanSec = (end - start) / 1000000000;

	const columns = ids.length <= 2 ? ids.length : 2;
	const elem = htmlToElem(/* HTML */ `<div class="multiplay"></div>`);
	const $grid = htmlToElem(/* HTML */ `
		<div
			class="multiplay-grid"
			style="display: grid; grid-template-columns: repeat(${columns}, 1fr);"
		></div>
	`);
	elem.append($grid);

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
		if (tile.probeRunning) {
			return;
		}
		tile.probeRunning = true;
		// Classification waits for the coverage attempt to settle.
		try {
			await tile.coveragePromise;
		} catch (error) {
			tile.probeRunning = false;
			return void error;
		}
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
				class="js-multiplay-badge player-overlay absolute px-1 text-color bg-color0"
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
				htmlToElem(/* HTML */ `
					<input
						id="mp-overlay-${monitorId}"
						class="player-overlay-checkbox absolute"
						style="opacity: 0;"
						type="checkbox"
					/>
				`),
				htmlToElem(/* HTML */ `
					<label
						for="mp-overlay-${monitorId}"
						class="absolute w-full h-full"
						style="z-index: 1; opacity: 0.5;"
					></label>
				`),
				$video,
				$badge,
				$overlay,
				htmlToElem(
					/* HTML */ `
						<div
							class="player-overlay absolute flex"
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
			stalledSince: 0,
			probeRunning: false,
			buffer: undefined,
			bufferKey: "",
			playhead: undefined,
			detections: undefined,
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
			if (dead || isTerminal(tile.state)) {
				return;
			}
			if (tile.state === "loading" || tile.state === "stalled") {
				// Reslave: skipped seconds are not replayed.
				tile.video.currentTime = masterT;
				tile.stalledSince = 0;
				tile.state = "playing";
				setOverlay(tile, "");
			}
		});
		$video.addEventListener("waiting", () => {
			if (dead || (tile.state !== "playing" && tile.state !== "gap")) {
				return;
			}
			tile.state = "stalled";
			tile.stalledSince = performance.now();
			setOverlay(tile, "stalled");
		});
		$video.addEventListener("ended", () => {
			if (!dead && (tile.state === "playing" || tile.state === "gap")) {
				tile.state = "ended";
			}
		});

		tile.coveragePromise = fetchCoverage(abort.signal, monitorId, start, end).then(
			(recs) => {
				if (dead) {
					return recs;
				}
				tile.coverage = newCoverageMap(recs, start, end);
				// Detection rects render from Finalized spans only, in
				// window-start epoch ms per the renderer contract.
				/** @type {import("./components/player.js").Event[]} */
				const events = [];
				for (const span of tile.coverage.finalized) {
					if (span.events) {
						events.push(...span.events);
					}
				}
				tile.detections = newDetectionRenderer(start / NS_MILLISECOND, events);
				$inner.append(tile.detections.elem);
				return recs;
			},
		);

		return tile;
	};

	for (const monitorId of ids) {
		const tile = newTile(monitorId);
		tiles.push(tile);
		$grid.append(tile.elem);
	}

	/** Tiles backed by a vod stream — placeholder/error skipped. */
	const vodBacked = () => {
		return tiles.filter((t) => t.state !== "placeholder" && t.state !== "error");
	};

	// Shared transport bar: play/pause + scrub + time label + per-monitor
	// coverage strips (gap shading).
	/** @type {HTMLImageElement} */
	// @ts-ignore
	const $playpauseImg = htmlToElem(/* HTML */ `
		<img
			style="aspect-ratio: 1; height: calc(var(--scale) * 1.5rem); filter: invert(90%);"
			src="assets/icons/feather/pause.svg"
		/>
	`);
	const $playpause = htmlToElem(`<button class="p-1 bg-transparent"></button>`, [
		$playpauseImg,
	]);
	/** @type {HTMLInputElement} */
	// @ts-ignore
	const $scrub = htmlToElem(/* HTML */ `
		<input
			type="range"
			min="0"
			max="${windowSpanSec}"
			step="0.01"
			value="0"
			class="js-multiplay-scrub w-full"
			style="flex-grow: 1;"
		/>
	`);
	const $time = htmlToElem(`<span class="js-multiplay-time px-1 text-color"></span>`);
	const $strips = htmlToElem(
		`<div class="js-multiplay-strips w-full px-1" style="padding-top: 2px;"></div>`,
	);
	elem.append(
		htmlToElem(
			/* HTML */ `
				<div
					class="multiplay-transport flex items-center"
					style="flex-direction: column; width: 100%;"
				></div>
			`,
			[
				htmlToElem(
					/* HTML */ `
						<div
							class="flex items-center w-full"
							style="align-items: center;"
						></div>
					`,
					[$playpause, $scrub, $time],
				),
				$strips,
			],
		),
	);

	/** @param {number} seconds */
	const formatClock = (seconds) => {
		const s = Math.max(0, Math.floor(seconds));
		const mm = String(Math.floor(s / 60)).padStart(2, "0");
		const ss = String(s % 60).padStart(2, "0");
		return `${mm}:${ss}`;
	};

	const renderStrips = () => {
		const spanStyle = (span, background) => {
			const left =
				((span.start - start / NS_MILLISECOND) / (windowSpanSec * 1000)) * 100;
			const width = ((span.end - span.start) / (windowSpanSec * 1000)) * 100;
			return `top: 0; height: 100%; background: ${background}; left: ${left.toFixed(
				3,
			)}%; width: ${width.toFixed(3)}%;`;
		};
		/** @type {Element[]} */
		const rows = [];
		for (const tile of tiles) {
			const $label = htmlToElem(
				`<span class="text-color px-1" style="font-size: calc(var(--scale) * 1.2rem); white-space: nowrap;"></span>`,
			);
			$label.textContent = monitorNameByID(tile.monitorId);
			const $track = htmlToElem(/* HTML */ `
				<div
					class="relative w-full"
					style="height: 8px; background: var(--color3);"
				></div>
			`);
			const $row = htmlToElem(`<div class="flex items-center w-full"></div>`, [
				$label,
				$track,
			]);
			if (tile.coverage !== undefined && !tile.coverage.unknown) {
				for (const span of tile.coverage.finalized) {
					$track.append(
						htmlToElem(
							`<div class="absolute" style="${spanStyle(
								span,
								"var(--color-green2)",
							)}"></div>`,
						),
					);
					// Event markers on the span's clipped region —
					// renderEvents maps the events over [start, end].
					if (span.events && span.events.length > 0) {
						const $markers = htmlToElem(
							`<div class="absolute" style="${spanStyle(
								span,
								"transparent",
							)}"></div>`,
						);
						$markers.append(
							...renderEvents({
								start: span.start * NS_MILLISECOND,
								end: span.end * NS_MILLISECOND,
								events: span.events,
							}),
						);
						$track.append($markers);
					}
				}
				for (const span of tile.coverage.active) {
					$track.append(
						htmlToElem(
							`<div class="absolute" style="${spanStyle(
								span,
								"var(--color1)",
							)}"></div>`,
						),
					);
				}
			}
			// Buffered-ahead band, repainted every tick from
			// `video.buffered` (vod timeline, t=0 = window start).
			tile.buffer = htmlToElem(
				`<div class="absolute" style="left: 0; right: 0; top: 0; bottom: 0;"></div>`,
			);
			$track.append(tile.buffer);
			// Playhead: aligns with the scrub thumb's masterT position.
			tile.playhead = htmlToElem(
				`<div class="js-mp-playhead absolute" style="top: 0; bottom: 0; width: 2px; background: var(--color-text);"></div>`,
			);
			$track.append(tile.playhead);
			if (tile.coverage !== undefined && tile.coverage.unknown) {
				// Coverage fetch failed — error badge across the track.
				$track.append(
					htmlToElem(
						`<div class="absolute" style="left: 0; right: 0; top: 0; bottom: 0; background: var(--color-red);"></div>`,
					),
				);
			}
			rows.push($row);
		}
		$strips.replaceChildren(...rows);
	};

	/** Region marks + overlay for non-terminal tiles. */
	const updateTileRegion = (tile) => {
		if (isTerminal(tile.state) || tile.coverage === undefined) {
			return;
		}
		const region = coverageState(tile.coverage, start + masterT * SECOND_NS);
		tile.marks.clear();
		switch (region) {
			case "gap": {
				tile.marks.add("no-footage");
				if (tile.state === "playing" || tile.state === "gap") {
					tile.state = "gap";
					setOverlay(tile, "no footage");
				}
				break;
			}
			case "active": {
				tile.marks.add("still-recording");
				if (tile.state === "gap") {
					tile.state = "playing";
				}
				if (tile.state === "playing") {
					setOverlay(tile, "");
				}
				break;
			}
			default: {
				// Finalized coverage, or unknown (never a gap).
				if (tile.state === "gap") {
					tile.state = "playing";
				}
				if (tile.state === "playing") {
					setOverlay(tile, "");
				}
			}
		}
		renderBadge(tile);
	};

	/** Move every track's playhead to masterT. */
	const paintPlayheads = () => {
		const left = `${((masterT / windowSpanSec) * 100).toFixed(3)}%`;
		for (const tile of tiles) {
			if (tile.playhead !== undefined) {
				// @ts-ignore
				tile.playhead.style.left = left;
			}
		}
	};

	/** Repaint one tile's buffered-ahead band from `video.buffered`. */
	const paintBuffered = (tile) => {
		if (tile.buffer === undefined) {
			return;
		}
		const ranges = tile.video.buffered;
		let key = "";
		const spans = [];
		for (let i = 0; i < ranges.length; i++) {
			const s0 = Math.max(0, ranges.start(i));
			const e0 = Math.min(windowSpanSec, ranges.end(i));
			if (e0 <= s0) {
				continue;
			}
			key += `${s0}-${e0},`;
			const left = (s0 / windowSpanSec) * 100;
			const width = ((e0 - s0) / windowSpanSec) * 100;
			spans.push(
				htmlToElem(
					`<div class="absolute" style="top: 0; height: 100%; background: var(--color-green); left: ${left.toFixed(
						3,
					)}%; width: ${width.toFixed(3)}%;"></div>`,
				),
			);
		}
		if (key === tile.bufferKey) {
			return;
		}
		tile.bufferKey = key;
		tile.buffer.replaceChildren(...spans);
	};

	const TICK_MS = 500;
	const RESLAVE_SEC = 0.5;
	const STALL_TIMEOUT_MS = 30000;

	const tick = () => {
		if (dead) {
			return;
		}
		if (transportPlaying && !halted) {
			masterT = Math.min((performance.now() - anchorMs) / 1000, windowSpanSec);
		}
		const allEnded =
			vodBacked().length === 0 || vodBacked().every((t) => t.state === "ended");
		halted = allEnded || masterT >= windowSpanSec;

		$scrub.value = String(masterT);
		$time.textContent = `${formatClock(masterT)} / ${formatClock(windowSpanSec)}`;
		paintPlayheads();

		for (const tile of tiles) {
			if (
				tile.state === "stalled" &&
				performance.now() - tile.stalledSince > STALL_TIMEOUT_MS
			) {
				// One-way escalation through the classification probe.
				onStreamError(tile, false);
				continue;
			}
			if (tile.state === "stalled" && tile.stalledSince !== 0) {
				setOverlay(tile, "stalled");
			}
			updateTileRegion(tile);
			paintBuffered(tile);
			if (
				(tile.state === "playing" || tile.state === "gap") &&
				tile.detections !== undefined
			) {
				tile.detections.set(masterT);
			}
			if (
				!transportPlaying ||
				halted ||
				(tile.state !== "playing" && tile.state !== "gap")
			) {
				continue;
			}
			if (Math.abs(tile.video.currentTime - masterT) > RESLAVE_SEC) {
				tile.video.currentTime = masterT;
			}
		}
	};

	const tickId = setInterval(tick, TICK_MS);

	const play = () => {
		transportPlaying = true;
		// Rebase the wall-clock anchor to the current masterT.
		anchorMs = performance.now() - masterT * 1000;
		$playpauseImg.src = "assets/icons/feather/pause.svg";
		for (const tile of vodBacked()) {
			// A halted session must not propagate play() to DOM-ended
			// tiles — ended-element play auto-seeks to 0.
			if (tile.state === "ended" || tile.state === "stalled") {
				continue;
			}
			// Autoplay rejection (no user gesture yet) → session boots
			// paused; the transport button stays the recovery path.
			Promise.resolve(tile.video.play()).catch(() => {
				transportPlaying = false;
				$playpauseImg.src = "assets/icons/feather/play.svg";
				for (const t of vodBacked()) {
					t.video.pause();
				}
			});
		}
	};

	const pause = () => {
		transportPlaying = false;
		masterT = Math.min((performance.now() - anchorMs) / 1000, windowSpanSec);
		$playpauseImg.src = "assets/icons/feather/play.svg";
		for (const tile of vodBacked()) {
			tile.video.pause();
		}
	};

	/** @param {number} seconds */
	const seek = (seconds) => {
		const target = Math.max(0, Math.min(seconds, windowSpanSec));
		masterT = target;
		// Rebase the anchor so the next tick derives masterT from the
		// target instead of snapping back.
		anchorMs = performance.now() - target * 1000;
		if (halted && target < windowSpanSec && transportPlaying) {
			halted = false;
		}
		paintPlayheads();
		for (const tile of vodBacked()) {
			if (tile.state === "ended" && target >= windowSpanSec) {
				continue;
			}
			tile.video.currentTime = target;
			if (tile.state === "ended" && transportPlaying) {
				// currentTime clears `ended` ⊥ `paused` — replay needed.
				Promise.resolve(tile.video.play()).catch(() => {});
			}
			if (tile.state === "ended") {
				tile.state = "playing";
			}
			if (tile.state !== "loading" && tile.state !== "stalled") {
				setOverlay(tile, "");
			}
			updateTileRegion(tile);
		}
	};

	$playpause.addEventListener("click", () => {
		if (transportPlaying) {
			pause();
		} else {
			play();
		}
	});
	$scrub.addEventListener("input", () => {
		seek(Number($scrub.value));
	});

	const exitFullscreen = () => {
		for (const tile of tiles) {
			tile.elem.classList.remove("grid-fullscreen");
		}
	};

	const reset = () => {
		dead = true;
		clearInterval(tickId);
		abort.abort();
		abort = new AbortController();
		for (const tile of tiles) {
			tile.video.pause();
			tile.video.removeAttribute("src");
			tile.video.remove();
		}
	};

	// Boot: attempt autoplay; rejection leaves the session paused.
	play();
	for (const tile of tiles) {
		tile.coveragePromise.then(renderStrips).catch(() => {});
	}

	return {
		elem,
		play,
		pause,
		exitFullscreen,
		seek,
		reset,
		testing: {
			tiles,
			get masterT() {
				return masterT;
			},
			get halted() {
				return halted;
			},
			get transportPlaying() {
				return transportPlaying;
			},
		},
	};
}
