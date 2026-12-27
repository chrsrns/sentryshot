// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import {
	uniqueID,
	sleep,
	relativePathname,
	htmlToElem,
	escapeHtml,
} from "../libs/common.js";
import { newFeed } from "./feed.js";
import Hls from "../vendor/hls.js";

// A session that has not presented a frame yet gets a long grace: slow
// decoders on mobile can take several seconds, and aborting early only
// restarts the same slow init.
const STARTUP_DEADLINE_MS = 15000;
// Playing phase: abort only after this long without a timeupdate (~3 x 4s
// stall windows) so transient decoder starvation self-heals.
const STALL_ABORT_MS = 12000;
// Adaptive sub-stream fallback: switch a tile to its sub-stream when its
// startup is slow or it keeps restarting.
const SLOW_STARTUP_MS = 3000;
const SLOW_RESTARTS = 2;

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @return {Promise<T>}
 */
function raceWithSignal(promise, signal) {
	if (signal.aborted) {
		return Promise.reject(signal.reason);
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise
			.then((value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
				return value;
			})
			.catch((error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			});
	});
}

/**
 * @typedef {import("./feed.js").Monitor} Monitor
 * @typedef {import("./feed.js").Button} Button
 * @typedef {import("./feed.js").Feed} Feed
 */

/**
 * @param {Monitor} monitor
 * @param {boolean} preferLowRes
 * @param {"hls" | "sp"} streamer
 * @param {Button[]} buttons
 * @param {number=} startDelayMs
 * @param {boolean=} debugEnabled
 * @return {Feed}
 */
function newStreamer(
	monitor,
	preferLowRes,
	streamer,
	buttons = [],
	startDelayMs = 0,
	debugEnabled = false,
) {
	return streamer === "sp"
		? newSlowPollStream(
				monitor,
				preferLowRes,
				buttons,
				startDelayMs,
				debugEnabled,
			)
		: newFeed(Hls, monitor, preferLowRes, buttons, startDelayMs, debugEnabled);
}

/**
 * @param {Monitor} monitor
 * @param {boolean} preferLowRes
 * @param {Button[]} buttons
 * @param {number=} startDelayMs
 * @param {boolean=} debugEnabled
 * @return {Feed}
 */
function newSlowPollStream(
	monitor,
	preferLowRes,
	buttons = [],
	startDelayMs = 0,
	debugEnabled = false,
) {
	const monitorId = monitor["id"];
	const subStream = monitor.hasSubStream && preferLowRes;
	const mainCodec = (monitor["codec"] || "").split(".")[0];
	const subCodec =
		monitor.hasSubStream === true && monitor["subCodec"]
			? monitor["subCodec"]
			: "";
	// Codec of the stream being played, from monitorsInfo (absent when the
	// stream is down). Badge shows the codec family, e.g. "avc1"/"hvc1".
	const codec = ((subStream && subCodec) || monitor["codec"] || "").split(".")[0];

	const buttonElems = [];
	for (const button of buttons) {
		buttonElems.push(button.elem);
	}

	const $overlay = htmlToElem(
		/* HTML */ `
			<div
				class="player-overlay absolute flex justify-center rounded-md bg-color1"
				style="z-index: 2; bottom: 0; margin-bottom: 5%; border: none;"
			></div>
		`,
		buttonElems,
	);
	/** @type {HTMLVideoElement} */
	// @ts-ignore
	const $video = htmlToElem(/* HTML */ `
		<video
			class="w-full h-full"
			style="max-height: 100vh; object-fit: contain;"
			autoplay
			muted
			disablepictureinpicture
			playsinline
			type="video/mp4"
		></video>
	`);
	// Firefox does not honor the muted content attribute on dynamically
	// created video elements; without the property autoplay is treated as
	// audible and blocked.
	$video.muted = true;
	const checkboxID = uniqueID();
	const elem = htmlToElem(
		/* HTML */ `
			<div
				class="relative flex justify-center items-center w-full"
				style="max-height: 100vh; align-self: center; --player-timeline-width: 90%; overflow: hidden;"
			></div>
		`,
		[
			htmlToElem(/* HTML */ `
				<input
					id="${checkboxID}"
					class="player-overlay-checkbox absolute"
					style="opacity: 0;"
					type="checkbox"
				/>
			`),
			htmlToElem(/* HTML */ `
				<label
					for="${checkboxID}"
					class="absolute w-full h-full"
					style="z-index: 1; opacity: 0.5;"
				></label>
			`),
			htmlToElem(
				/* HTML */ ` <div
					class="player-overlay absolute flex bg-color1 text-color text-1.3 px-1"
					style="z-index: 2; left: 0; top: 0; border: none; border-bottom-right-radius: var(--radius-md);"
				>
					${escapeHtml(monitor.name)}${codec === ""
						? ""
						: `<span class="player-overlay-codec" style="margin-left: 0.4em; opacity: 0.7;">${escapeHtml(codec)}</span>`}
				</div>`,
			),
			$overlay,
			$video,
		],
	);

	const $wrapper = htmlToElem(`<div class="flex justify-center"></div>`, [elem]);

	for (const button of buttons) {
		if (button.init) {
			button.init($overlay, $video);
		}
	}
	const abort = new AbortController();
	const debugOverlay = newDebugOverlay(elem);
	if (debugEnabled) {
		debugOverlay.enable();
	}
	const $nameOverlay = elem.querySelector(".player-overlay");
	/** @param {string} family */
	const setBadge = (family) => {
		if ($nameOverlay === null) {
			return;
		}
		let $badge = $nameOverlay.querySelector(".player-overlay-codec");
		if (family === "") {
			if ($badge !== null) {
				$badge.remove();
			}
			return;
		}
		if ($badge === null) {
			$badge = htmlToElem(
				`<span class="player-overlay-codec" style="margin-left: 0.4em; opacity: 0.7;"></span>`,
			);
			$nameOverlay.append($badge);
		}
		$badge.textContent = family;
	};
	const canSwitchToSub =
		monitor.hasSubStream === true && !preferLowRes && subCodec !== "";
	newStream(abort.signal, $video, debugOverlay, monitorId, subStream, elem, {
		startDelayMs,
		canSwitchToSub,
		subCodec,
		mainCodec,
		onBadge: setBadge,
	});

	return {
		elem: $wrapper,
		enableDebugging() {
			debugOverlay.enable();
		},
		destroy() {
			abort.abort("cancelled");
		},
	};
}

const newStreamerBtn = {
	fullscreen: newFullscreenBtn,
	recordings: newRecordingsBtn,
};

const iconMaximizePath = "assets/icons/feather/maximize.svg";
const iconMinimizePath = "assets/icons/feather/minimize.svg";

/**
 * @typedef {Object} FullscreenButton
 * @property {Element} elem
 * @property {($parent: Element, $video: HTMLVideoElement) => void} init
 * @property {() => void} exitFullscreen
 */

/** @return {FullscreenButton} */
function newFullscreenBtn() {
	let $wrapper;

	/** @type {HTMLImageElement} */
	// @ts-ignore
	const $img = htmlToElem(/* HTML */ `
		<img
			class="icon-filter"
			style="height: calc(var(--scale) * 1.5rem); aspect-ratio: 1;"
			src="${iconMaximizePath}"
		/>
	`);

	/** @type {HTMLButtonElement} */
	// @ts-ignore
	const elem = htmlToElem(
		`<button class="js-fullscreen-btn feed-btn p-1 bg-transparent"></button>`,
		[$img],
	);
	elem.onclick = () => {
		if ($wrapper.classList.contains("grid-fullscreen")) {
			$img.src = iconMaximizePath;
			$wrapper.classList.remove("grid-fullscreen");
		} else {
			$img.src = iconMinimizePath;
			$wrapper.classList.add("grid-fullscreen");
		}
	};

	return {
		elem,
		init($parent) {
			$wrapper = $parent.parentElement.parentElement;
		},
		exitFullscreen() {
			if ($wrapper && $wrapper.classList.contains("grid-fullscreen")) {
				$img.src = iconMaximizePath;
				$wrapper.classList.remove("grid-fullscreen");
			}
		},
	};
}

const iconRecordingsPath = "assets/icons/feather/film.svg";

/**
 * @param {String} monitorIds,
 * @return {Button}
 */
function newRecordingsBtn(monitorIds) {
	const recordingsPath = `${relativePathname("recordings")}#monitors=${monitorIds}`;
	return {
		elem: htmlToElem(/* HTML */ `
			<a href="${recordingsPath}" class="feed-btn p-1 bg-transparent">
				<img
					class="icon-filter"
					style="height: calc(var(--scale) * 1.5rem); aspect-ratio: 1;"
					src="${iconRecordingsPath}"
				/>
			</a>
		`),
	};
}

/**
 * @typedef StartSessionResponse
 * @property {String} startTimeNs
 * @property {String} codecs
 */

/**
 * @typedef StreamOptions
 * @property {number=} startDelayMs
 * @property {boolean=} canSwitchToSub
 * @property {string=} subCodec
 * @property {string=} mainCodec
 * @property {(family: string) => void=} onBadge
 */

/**
 * @param {AbortSignal} parentSignal
 * @param {HTMLVideoElement} $video
 * @param {DebugOvelay} debugOverlay
 * @param {String} monitorId
 * @param {boolean} subStream
 * @param {Element} elem
 * @param {StreamOptions=} options
 */
async function newStream(
	parentSignal,
	$video,
	debugOverlay,
	monitorId,
	subStream,
	elem,
	options = {},
) {
	const {
		startDelayMs = 0,
		canSwitchToSub = false,
		subCodec = "",
		mainCodec = "",
		onBadge,
	} = options;
	/** @type {number} */
	let targetDelayMs = 0;
	$video.onwaiting = () => {
		targetDelayMs = Math.min(targetDelayMs + 50, 1500);
	};

	let abort = new AbortController();
	let cancelled = false;
	/** @type {string} */
	let lastError;
	/** @type {Error | undefined} */
	let fatalError;
	let nRestartCount = 0;
	let startupStats = "";
	// Stable across restarts: the server re-anchors this session instead of
	// allocating a new slot, so restart storms don't churn the session table.
	const sessionId = Math.floor(Math.random() * 99999);
	let useSubStream = subStream;
	let maySwitchToSub = canSwitchToSub && !subStream;
	let didSwitch = false;
	let startupTooSlow = false;

	const revertToMain = () => {
		useSubStream = false;
		maySwitchToSub = false;
		didSwitch = false;
		for (const overlay of elem.querySelectorAll(".js-media-unsupported")) {
			overlay.remove();
		}
		if (onBadge) {
			onBadge(mainCodec);
		}
	};

	const refreshOverlayStats = () => {
		if (!debugOverlay.enabled()) {
			return;
		}
		const stats =
			nRestartCount > 0 || startupStats !== ""
				? `restarts=${nRestartCount} ${startupStats}`.trim()
				: "";
		debugOverlay.setStats(stats);
	};

	// Autoplay can be blocked (e.g. Firefox Android treating the element as
	// audible): retry play() on the first user gesture anywhere on the page.
	let gestureArmed = false;
	function onGesture() {
		gestureArmed = false;
		document.removeEventListener("pointerdown", onGesture);
		tryPlay();
	}
	function tryPlay() {
		if (!$video.paused || typeof $video.play !== "function") {
			return;
		}
		const promise = $video.play();
		if (promise === undefined || typeof promise.then !== "function") {
			return;
		}
		promise
			.then(() => {
				if (gestureArmed) {
					gestureArmed = false;
					document.removeEventListener("pointerdown", onGesture);
				}
				return true;
			})
			.catch((error) => {
				if (
					!cancelled &&
					error instanceof DOMException &&
					error.name === "NotAllowedError" &&
					!gestureArmed
				) {
					gestureArmed = true;
					document.addEventListener("pointerdown", onGesture);
				}
				return false;
			});
	}

	/** @param {AbortSignal} signal */
	const run = async (signal) => {
		const t0 = performance.now();
		let tFirstResponse = -1;
		let tFirstAppend = -1;
		let firstTimeUpdateAt = -1;
		let startupLogged = false;
		let hasPresentedFrame = false;
		let lastTimeUpdateAt = 0;
		let startTimeMs = 0;
		let hasStartTime = false;
		startupTooSlow = false;

		// One second loop. Starts before any awaited work so a hung
		// sourceopen/updateend cannot defeat the watchdog.
		(async () => {
			while (!signal.aborted) {
				let aborted;
				try {
					aborted = await sleep(signal, 1000);
				} catch (error) { // eslint-disable-line unicorn/prefer-optional-catch-binding
					return;
				}

				if (aborted) {
					return;
				}
				if (hasStartTime) {
					targetDelayMs = Math.max(targetDelayMs - 10, 0);
					const currentTimeMs = $video.currentTime * 1000;
					const delayMs = Date.now() - (startTimeMs + currentTimeMs);
					$video.playbackRate =
						delayMs - targetDelayMs < 0
							? 1
							: Math.min(1.0002 ** (delayMs - targetDelayMs), 1.5);
				}

				const now = performance.now();
				if (!hasPresentedFrame) {
					if (now - t0 > STARTUP_DEADLINE_MS) {
						abort.abort("startup-timeout");
						return;
					}
				} else if (now - lastTimeUpdateAt > STALL_ABORT_MS) {
					abort.abort("stalled");
					return;
				}
			}
		})();

		const query = new URLSearchParams({
			"session-id": String(sessionId),
			"monitor-id": monitorId,
			"sub-stream": String(useSubStream),
		});
		const startSessionUrl = new URL(
			`${relativePathname("api/streamer/start-session")}?${query}`,
		);
		const playUrl = new URL(`${relativePathname("api/streamer/play")}?${query}`);

		/** @type {Response} */
		const response = await raceWithSignal(
			fetch(startSessionUrl, { method: "post", signal }),
			signal,
		);
		if (response.status !== 200) {
			const body = await raceWithSignal(response.text(), signal);
			if (didSwitch) {
				revertToMain();
			}
			throw new Error(`failed to start session: ${response.status}, ${body}`);
		}

		/** @type {StartSessionResponse} */
		const { startTimeNs, codecs } = await raceWithSignal(
			response.json(),
			signal,
		);

		startTimeMs = Number(BigInt(startTimeNs) / BigInt(1000000));
		hasStartTime = true;

		const mimeCodec = `video/mp4; codecs="${codecs}"`;

		$video.disableRemotePlayback = true;

		// https://github.com/w3c/media-source/issues/320
		/** @type {typeof MediaSource | undefined} */
		// @ts-ignore
		const SourceApi = window.ManagedMediaSource || window.MediaSource;
		if (SourceApi === undefined) {
			throw new Error("no media source api available");
		}
		// Unsupported codec would throw in addSourceBuffer and retry
		// forever; codec support is static per browser so retrying
		// is pointless.
		if (!SourceApi.isTypeSupported(mimeCodec)) {
			if (didSwitch) {
				nRestartCount += 1;
				revertToMain();
				refreshOverlayStats();
				return;
			}
			fatalError = new Error(`codec unsupported by this browser: ${codecs}`);
			// On-tile hint so the failure isn't a silent black tile.
			elem.append(
				htmlToElem(/* HTML */ `
					<div
						class="js-media-unsupported absolute flex justify-center items-center w-full h-full text-color"
						style="z-index: 3; top: 0; left: 0; background: rgb(0 0 0 / 60%);"
					>
						<span class="p-1"
							>live stream uses a codec this browser can't play:
							${escapeHtml(codecs.split(".")[0])}</span
						>
					</div>
				`),
			);
			return;
		}

		const mediaSource = new SourceApi();

		const waitForSourceOpen = new Promise((resolve) => {
			mediaSource.addEventListener("sourceopen", resolve, { once: true });
		});
		$video.src = URL.createObjectURL(mediaSource);
		tryPlay();
		await raceWithSignal(waitForSourceOpen, signal);

		const sourceBuffer = mediaSource.addSourceBuffer(mimeCodec);

		const logStartup = () => {
			if (startupLogged || tFirstAppend < 0 || firstTimeUpdateAt < 0) {
				return;
			}
			startupLogged = true;
			startupStats = `fetch=${Math.round(tFirstResponse - t0)}ms append=${Math.round(tFirstAppend - tFirstResponse)}ms firstFrame=${Math.round(firstTimeUpdateAt - t0)}ms`;
			if (debugOverlay.enabled()) {
				console.info(
					`stream ${monitorId}: ${startupStats} (stall restarts: ${nRestartCount})`,
				);
				refreshOverlayStats();
			}
		};

		$video.ontimeupdate = () => {
			if (
				!hasPresentedFrame &&
				maySwitchToSub &&
				performance.now() - t0 > SLOW_STARTUP_MS
			) {
				startupTooSlow = true;
			}
			hasPresentedFrame = true;
			if (firstTimeUpdateAt < 0) {
				firstTimeUpdateAt = performance.now();
			}
			lastTimeUpdateAt = performance.now();
			logStartup();
			if (debugOverlay.enabled()) {
				const currentTimeMs = $video.currentTime * 1000;
				const delayMs = Date.now() - (startTimeMs + currentTimeMs);
				let endMs = 0;
				try {
					const ranges = sourceBuffer.buffered;
					endMs = ranges.length > 0 ? ranges.end(0) * 1000 : 0;
				} catch (error) {
					lastError = String(error);
					endMs = 0;
				}
				const bufferMs = endMs - currentTimeMs;
				const playbackRate = $video.playbackRate;
				const stats =
					nRestartCount > 0 || startupStats !== ""
						? `restarts=${nRestartCount} ${startupStats}`.trim()
						: "";
				debugOverlay.update(
					playbackRate,
					targetDelayMs,
					delayMs,
					bufferMs,
					lastError,
					stats,
				);
			}
		};

		// Fetch loop. Source buffers should not be updated from different loops at the same time.
		let nUnchangedAppendsInARow = 0;
		while (!cancelled) {
			const response = await raceWithSignal(
				fetch(playUrl, { signal }),
				signal,
			);
			if (response.status !== 200) {
				throw new Error(
					`play failed: ${response.status}, ${await raceWithSignal(response.text(), signal)}`,
				);
			}
			const buf = await raceWithSignal(response.arrayBuffer(), signal);
			if (tFirstResponse < 0) {
				tFirstResponse = performance.now();
			}

			let prevEnd;
			if (sourceBuffer.buffered.length > 0) {
				prevEnd = sourceBuffer.buffered.end(0);
			}

			const waitForUpdateEnd = new Promise((resolve) => {
				sourceBuffer.addEventListener("updateend", resolve, { once: true });
			});
			if ($video.error) {
				throw $video.error;
			}
			sourceBuffer.appendBuffer(buf);
			await raceWithSignal(waitForUpdateEnd, signal);
			if (tFirstAppend < 0) {
				tFirstAppend = performance.now();
				logStartup();
			}

			const end =
				sourceBuffer.buffered.length > 0 ? sourceBuffer.buffered.end(0) : 0;
			const endUnchanged = end === prevEnd;
			if (endUnchanged) {
				nUnchangedAppendsInARow += 1;
				if (nUnchangedAppendsInARow > 30) {
					throw new Error("buffer end didn't change after 30 appends");
				}
			} else {
				nUnchangedAppendsInARow = 0;
			}

			// Prune.
			if (end > 0 && end - sourceBuffer.buffered.start(0) > 15) {
				const waitForRemove = new Promise((resolve) => {
					sourceBuffer.addEventListener("updateend", resolve, { once: true });
				});
				sourceBuffer.remove(0, end - 10);
				await raceWithSignal(waitForRemove, signal);

				if (sourceBuffer.buffered.length > 0) {
					const start = sourceBuffer.buffered.start(0);
					if (start > $video.currentTime) {
						$video.currentTime = start;
					}
				}
			}
		}
	};

	if (parentSignal.aborted) {
		return;
	}
	parentSignal.addEventListener("abort", () => {
		cancelled = true;
		if (gestureArmed) {
			gestureArmed = false;
			document.removeEventListener("pointerdown", onGesture);
		}
		abort.abort("parent aborted");
	});

	// Stagger tile starts so simultaneous decoder inits don't starve each
	// other on mobile.
	if (startDelayMs > 0) {
		try {
			if (await sleep(parentSignal, startDelayMs)) {
				return;
			}
		} catch (error) { // eslint-disable-line unicorn/prefer-optional-catch-binding
			return;
		}
	}
	if (cancelled) {
		return;
	}

	while (!cancelled) {
		abort = new AbortController();
		try {
			await run(abort.signal);
		} catch (error) {
			// fetch rejects with signal.reason itself: abort("stalled")
			// surfaces as the string "stalled", not an AbortError.
			const reason = abort.signal.reason;
			if (reason === "cancelled" || reason === "parent aborted") {
				return;
			}
			if (reason === "stalled" || reason === "startup-timeout") {
				nRestartCount += 1;
				if (debugOverlay.enabled()) {
					const what =
						reason === "stalled" ? "playback stalled" : "startup timed out";
					console.warn(
						`stream ${monitorId}: ${what}, restarting session (restart #${nRestartCount})`,
					);
				}
			} else if (error instanceof DOMException && error.name === "AbortError") {
				nRestartCount += 1;
			} else {
				nRestartCount += 1;
				const noVideoError = !$video.error || $video.error === undefined;
				lastError = noVideoError ? error.message : $video.error.message;
				console.error(error);
			}
		}
		abort.abort();
		refreshOverlayStats();
		if (cancelled) {
			return;
		}
		if (fatalError !== undefined) {
			lastError = fatalError.message;
			console.error(fatalError);
			return;
		}
		// Slow tile: fall back to the sub-stream once it has proven slow.
		if (
			maySwitchToSub &&
			(startupTooSlow || nRestartCount >= SLOW_RESTARTS)
		) {
			maySwitchToSub = false;
			// @ts-ignore
			const SourceApi = window.ManagedMediaSource || window.MediaSource;
			const subMime = `video/mp4; codecs="${subCodec}"`;
			if (
				subCodec !== "" &&
				SourceApi !== undefined &&
				SourceApi.isTypeSupported(subMime)
			) {
				useSubStream = true;
				didSwitch = true;
				if (onBadge) {
					onBadge(subCodec.split(".")[0]);
				}
			}
		}
		await sleep(parentSignal, 3000);
	}
}

/**
 * @typedef DebugOvelay
 * @property {(playbackRate: number, targetDelay: number, delayMs: number, bufferMs: number, error: String, stats?: String) => void} update
 * @property {(stats: String) => void} setStats
 * @property {() => void} enable
 * @property {() => boolean} enabled
 */

/**
 * @param {Element} element
 * @returns {DebugOvelay}
 */
function newDebugOverlay(element) {
	let enabled = false;
	const id = uniqueID();
	/** @type {HTMLPreElement} */
	let $pre;

	let rendered = false;
	let playbackRate = 0;
	let targetDelay = 0;
	let delayMs = 0;
	let bufferMs = 0;
	let error = "";
	let stats = "";
	const render = () => {
		if (!rendered) {
			$pre = document.createElement("pre");
			$pre.id = id;
			$pre.style.cssText =
				"position: absolute; top: 0; left: 1em; font-size: 0.6em; background: white; opacity: 0.5;";
			element.append($pre);
			rendered = true;
		}
		const errorLine = error === "" ? "" : `error: ${error}`;
		const statsLine = stats === "" ? "" : `\n${stats}`;
		$pre.textContent = `playbackRate: ${playbackRate.toFixed(2)}
targetDelay: ${targetDelay}ms
delay: ${Math.round(delayMs)}ms
buffer: ${Math.round(bufferMs)}ms
${errorLine}${statsLine}`;
	};

	return {
		update(pr, td, dm, bm, err = "", st = "") {
			if (!enabled) {
				return;
			}
			playbackRate = pr;
			targetDelay = td;
			delayMs = dm;
			bufferMs = bm;
			error = err;
			stats = st;
			render();
		},
		setStats(st) {
			stats = st;
			if (!enabled) {
				return;
			}
			render();
		},
		enable() {
			enabled = true;
		},
		enabled() {
			return enabled;
		},
	};
}

export { newStreamer, newSlowPollStream, newStreamerBtn };
