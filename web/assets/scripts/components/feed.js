// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import { uniqueID, htmlToElem, sleep } from "../libs/common.js";

const hlsConfig = {
	maxDelaySec: 2,
	maxRecoveryAttempts: -1,
};

/**
 * @typedef {typeof import("../vendor/hls.js").default} HLS
 * @typedef {Object} Monitor
 */

/**
 * @typedef {Object} Button
 * @property {Element} elem
 * @property {($parent: Element, $video: HTMLVideoElement) => void=} init
 */

/**
 * @typedef {Object} Feed
 * @property {Element} elem
 * @property {() => void=} enableDebugging
 * @property {() => void} destroy
 */

/**
 * @param {HLS} Hls
 * @param {Monitor} monitor
 * @param {boolean} preferLowRes
 * @param {Button[]} buttons
 * @param {number=} startDelayMs
 * @param {boolean=} debugEnabled
 * @return {Feed}
 */
function newFeed(
	Hls,
	monitor,
	preferLowRes,
	buttons = [],
	startDelayMs = 0,
	debugEnabled = false,
) {
	if (debugEnabled) {
		// Diagnostics are SP-only; HLS accepts and ignores the flag.
	}
	const id = monitor["id"];

	let res = "";
	if (monitor.hasSubStream && preferLowRes) {
		res = "_sub";
	}

	const stream = `hls/${id}${res}/stream.m3u8`;
	const index = `hls/${id}${res}/index.m3u8`;

	let hls;
	const checkboxID = uniqueID();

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
			muted
			disablepictureinpicture
			playsinline
		></video>
	`);
	// Firefox does not honor the muted content attribute on dynamically
	// created video elements; without the property autoplay is treated as
	// audible and blocked.
	$video.muted = true;
	const elem = htmlToElem(
		//
		`<div class="flex justify-center"></div>`,
		[
			htmlToElem(
				/* HTML */ `
					<div
						class="relative flex justify-center items-center w-full"
						style="max-height: 100vh; align-self: center; --player-timeline-width: 90%;"
					></div>
				`,
				[
					htmlToElem(/* HTML */ `
						<input
							id="${checkboxID}"
							class="js-checkbox player-overlay-checkbox absolute"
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
					$overlay,
					$video,
				],
			),
		],
	);

	for (const button of buttons) {
		if (button.init) {
			button.init($overlay, $video);
		}
	}

	let destroyed = false;
	const abort = new AbortController();
	// Autoplay can be blocked: retry play() on the first user gesture.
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
					!destroyed &&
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
	const begin = () => {
		if (destroyed) {
			return;
		}
		try {
			if (Hls.isSupported()) {
				const initHls = () => {
					hls = new Hls(hlsConfig);
					hls.onError = (error) => {
						console.log(error);
					};
					hls.init($video, index);
					tryPlay();
				};
				// Gate on the playlist-declared codec; hls.js would hit an
				// unsupported MSE error it can only log. Fails open on
				// fetch/parse failure to preserve the down-monitor path.
				fetch(index)
					.then((response) => response.text())
					.then((playlist) => {
						const match = playlist.match(/CODECS="([^"]+)"/);
						const codec = match === null ? undefined : match[1];
						/** @type {typeof MediaSource | undefined} */
						// @ts-ignore
						const SourceApi = window.ManagedMediaSource || window.MediaSource;
						if (
							codec !== undefined &&
							SourceApi !== undefined &&
							!SourceApi.isTypeSupported(`video/mp4; codecs="${codec}"`)
						) {
							alert(`codec unsupported by this browser: ${codec}`);
							return;
						}
						initHls();
					})
					.catch(initHls);
			} else if ($video.canPlayType("application/vnd.apple.mpegurl")) {
				// since it's not possible to detect timeout errors in iOS,
				// wait for the playlist to be available before starting the stream
				// eslint-disable-next-line promise/always-return,promise/catch-or-return
				fetch(stream).then(() => {
					$video.controls = true;
					$video.src = index;
					tryPlay();
				});
			} else {
				alert("unsupported browser");
			}
		} catch (error) {
			alert(`error: ${error}`);
		}
	};
	if (startDelayMs > 0 && Hls.isSupported()) {
		sleep(abort.signal, startDelayMs)
			.then((aborted) => {
				if (!aborted && !destroyed) {
					begin();
				}
				return aborted;
			})
			.catch((error) => {
				return error;
			});
	} else {
		begin();
	}

	return {
		elem,
		destroy() {
			destroyed = true;
			if (gestureArmed) {
				gestureArmed = false;
				document.removeEventListener("pointerdown", onGesture);
			}
			abort.abort("cancelled");
			hls?.destroy();
		},
	};
}

export { newFeed };
