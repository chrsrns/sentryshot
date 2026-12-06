// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import { sortByName } from "./libs/common.js";
import {
	newOptionsMenu,
	newOptionsBtn,
	newOptionsMenuBtn,
	chromeRegister,
	chromeUpdate,
	chromeRegisterGridSize,
	chromeRegisterGroups,
} from "./components/optionsMenu.js";
import { newStreamer, newStreamerBtn } from "./components/streamer.js";
import { newLivePtz } from "./components/ptz.js";
import { applyAudioMarks, newLiveAudio } from "./components/audio.js";

/**
 * @typedef {import("./libs/common.js").MonitorInfo} MonitorInfo
 * @typedef {import("./libs/common.js").MonitorsInfo} MonitorsInfo
 * @typedef {import("./components/optionsMenu.js").Button} Button
 * @typedef {import("./components/streamer.js").Feed} Feed
 * @typedef {import("./components/streamer.js").FullscreenButton} FullscreenButton
 */

/**
 * @typedef {Object} LivePtzOptions
 * @property {boolean} isAdmin
 * @property {string} csrfToken
 * @property {{[x: string]: any}} configs
 */

/**
 * @param {Element} $parent
 * @param {MonitorsInfo} monitors
 * @param {"hls" | "sp"} streamer
 * @param {LivePtzOptions=} ptz
 */
function newViewer($parent, monitors, streamer, ptz) {
	/** @type {string[]} */
	let selectedMonitors = [];
	/** @type {Array<{detach(): void}>} */
	const audioControllers = [];
	/** @param {MonitorInfo} monitor */
	const isMonitorSelected = (monitor) => {
		if (selectedMonitors.length === 0) {
			return true;
		}
		return selectedMonitors.includes(monitor.id);
	};

	const sortedMonitors = sortByName(monitors);
	let preferLowRes = false;
	/** @type {Feed[]} */
	let feeds = [];

	/** @type {FullscreenButton[]} */
	const fullscreenButtons = [];

	return {
		/**
		 * @param {string[]} input
		 */
		setMonitors(input) {
			selectedMonitors = input;
		},
		/** @param {boolean} value */
		setPreferLowRes(value) {
			preferLowRes = value;
		},
		reset() {
			for (const feed of feeds) {
				feed.destroy();
			}
			feeds = [];
			for (const controller of audioControllers) {
				controller.detach();
			}
			audioControllers.length = 0;
			for (const monitor of Object.values(sortedMonitors)) {
				if (!isMonitorSelected(monitor)) {
					continue;
				}
				if (monitor.enable !== true) {
					continue;
				}

				const fullscreenBtn = newStreamerBtn.fullscreen();
				fullscreenButtons.push(fullscreenBtn);
				const buttons = [
					newStreamerBtn.recordings(monitor["id"]),
					fullscreenBtn,
					//newMp4StreamBtn.mute(monitor),
				];
				if (ptz !== undefined && ptz.isAdmin) {
					const cfg = ptz.configs[monitor.id];
					if (
						cfg !== undefined &&
						cfg["ptz"] !== undefined &&
						cfg["ptz"]["enable"] === true
					) {
						buttons.push(newLivePtz(ptz.csrfToken, monitor.id));
					}
					if (
						cfg !== undefined &&
						cfg["audio"] !== undefined &&
						cfg["audio"]["enable"] === true
					) {
						const audio = newLiveAudio(ptz.csrfToken, monitor.id);
						buttons.push({ elem: audio.elem });
						applyAudioMarks(audio.elem, cfg["audio"]["unsupported"] || []);
						audioControllers.push(audio.controller);
					}
				}
				feeds.push(newStreamer(monitor, preferLowRes, streamer, buttons));
			}

			const fragment = new DocumentFragment();
			for (const feed of feeds) {
				fragment.append(feed.elem);
			}
			$parent.replaceChildren(fragment);
		},
		exitFullscreen() {
			for (const btn of fullscreenButtons) {
				btn.exitFullscreen();
			}
		},
		enableDebugging() {
			console.log("enabling debugging");
			for (const feed of feeds) {
				if (feed.enableDebugging !== undefined) {
					feed.enableDebugging();
				}
			}
		},
	};
}

const preferLowResByDefault = false;

/**
 * @typedef {Object} ResBtnContent
 * @property {() => void} reset
 * @property {(v: boolean) => void} setPreferLowRes
 */

/**
 * Resolution ops — single behavior source shared by the legacy button and
 * the chrome adapter registration.
 *
 * @param {ResBtnContent} content
 * @param {(preferLow: boolean) => void=} onchange
 */
function newResOps(content, onchange) {
	const getRes = () => {
		const saved = localStorage.getItem("preferLowRes");
		if (saved) {
			return saved === "true";
		}
		return preferLowResByDefault;
	};
	/** @param {boolean} preferLow */
	const setRes = (preferLow, notify = true) => {
		localStorage.setItem("preferLowRes", String(preferLow));
		content.setPreferLowRes(preferLow);
		if (notify && onchange) onchange(preferLow);
	};
	// Initial application: listeners initialize themselves from getRes, so
	// the hook stays silent here.
	setRes(getRes(), false);
	return {
		getRes,
		setRes,
		toggle() {
			setRes(!getRes());
			content.reset();
		},
	};
}

/**
 * @param {ResBtnContent} content
 */
function resBtn(content) {
	const ops = newResOps(content, (preferLow) => {
		elem.textContent = preferLow ? "SD" : "HD";
		chromeUpdate("resolution", { state: preferLow ? "SD" : "HD" });
	});
	const elem = newOptionsMenuBtn(ops.toggle);
	elem.textContent = ops.getRes() ? "SD" : "HD";
	elem.resOps = ops;
	return elem;
}

/** @typedef {import("./libs/common.js").UiData} UiData */

/** @param {UiData} uiData */
function init(uiData) {
	const $contentGrid = document.getElementById("js-content-grid");
	const viewer = newViewer($contentGrid, uiData.monitorsInfo, uiData.flags.streamer, {
		isAdmin: uiData.isAdmin,
		csrfToken: uiData.csrfToken,
		configs: uiData.monitors,
	});

	const resolutionBtn = resBtn(viewer);
	const resBtnSharedOps = resolutionBtn.resOps;
	/** @type {Element[]} */
	let buttons = [...newOptionsBtn.gridSize(viewer), resolutionBtn];
	// Add the group picker if there are any groups.
	if (Object.keys(uiData.monitorGroups).length > 0) {
		const group = newOptionsBtn.monitorGroup(uiData.monitorGroups, viewer);
		buttons = [...buttons, ...group.elems];
	}

	// Dual-write: legacy rows populate the checkbox chrome while it exists;
	// typed registrations mirror into the svelte chrome bridge.
	const optionsMenu = newOptionsMenu(buttons);
	const $legacyMenu = document.getElementById("options-menu");
	if ($legacyMenu) {
		$legacyMenu.replaceChildren(...optionsMenu.elems);
	}

	chromeRegisterGridSize("live", viewer);
	const res = resBtnSharedOps;
	chromeRegister({
		page: "live",
		id: "resolution",
		kind: "action",
		icon: "video",
		label: "Resolution",
		state: res.getRes() ? "SD" : "HD",
		onAction: res.toggle,
	});
	if (Object.keys(uiData.monitorGroups).length > 0) {
		chromeRegisterGroups("live", uiData.monitorGroups, viewer);
	}

	/** @type {number[]} */
	const clicks = [];
	optionsMenu.onMenuBtnclick(() => {
		const now = Date.now();
		clicks.push(now);
		if (clicks.length >= 6) {
			const timeOfOldestClick = clicks.shift();
			if (now - timeOfOldestClick < 2000) {
				viewer.enableDebugging();
			}
		}
	});

	viewer.reset();

	window.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			viewer.exitFullscreen();
		} else if (e.key === "m") {
			viewer.enableDebugging();
		}
	});
}

export { init, newViewer, resBtn };
