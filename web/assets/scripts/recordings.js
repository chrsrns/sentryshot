// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import {
	newMonitorNameByID,
	getHashParam,
	setHashParam,
	removeEmptyValues,
	relativePathname,
	htmlToElem,
	sortByName,
} from "./libs/common.js";
import { NS_MILLISECOND, newTime } from "./libs/time.js";
import { newPlayer } from "./components/player.js";
import {
	newOptionsMenu,
	newOptionsBtn,
	newOptionsMenuBtn,
	newDatePicker,
	chromeRegister,
	chromeRegisterGridSize,
	chromeRegisterGroups,
} from "./components/optionsMenu.js";
import { newModal } from "./components/modal.js";
import { newMultiPlay, computeWindowEnd } from "./multiplay.js";

/**
 * @typedef {import("./components/player.js").Player} Player
 * @typedef {import("./components/player.js").RecordingData} RecordingData
 * @typedef {import("./components/player.js").Event} Event
 * @typedef {import("./libs/time.js").UnixNano} UnixNano
 */

/**
 * @typedef RecData
 * @property {number} start
 * @property {number} end
 * @property {Event[]} events
 */

/**
 * @typedef Recording
 * @property {String} state
 * @property {String} id
 * @property {RecData} data
 */

/**
 * @typedef {Object.<string, Recording>} Recordings
 */

/**
 * @param {(id: String) => String} monitorNameByID
 * @param {Element} element
 * @param {String} timeZone
 * @param {boolean} isAdmin
 * @param {String} token
 */
function newViewer(monitorNameByID, element, timeZone, isAdmin, token) {
	const [IDLE, FETCHING, DONE] = [0, 1, 2];
	let state = IDLE;

	let abort = new AbortController();

	/** @type {String[]} */
	let selectedMonitors = [];
	const maxPlayingVideos = 2;

	/** @type {Player[]} */
	let playingVideos;
	/** @param {Player} player */
	const addPlayingVideo = (player) => {
		while (playingVideos.length >= maxPlayingVideos) {
			playingVideos[0].reset();
			playingVideos.shift();
		}
		playingVideos.push(player);
	};

	/** @param {Recordings} recordings */
	const renderRecordings = (recordings) => {
		let current;
		/** @type {Player[]} */
		const players = [];
		for (const rec of Object.values(recordings)) {
			/** @type RecordingData */
			const d = {};
			d.id = rec.id;
			let videoPath = relativePathname(`api/recording/video/${d.id}`);
			if (rec.state === "active") {
				const random = Math.floor(Math.random() * 99999);
				videoPath += `?cache-id=${random}`;
			}
			d.videoPath = new URL(videoPath);
			d.thumbPath = new URL(relativePathname(`api/recording/thumbnail/${d.id}`));
			d.deletePath = new URL(relativePathname(`api/recording/delete/${d.id}`));
			d.name = monitorNameByID(d.id.slice(20));
			d.timeZone = timeZone;

			if (rec.data) {
				d.start = rec.data.start;
				d.end = rec.data.end;
				d.events = rec.data.events;
			} else {
				d.start = Date.parse(idToISOstring(d.id)) * 1000000;
			}

			const onVideoLoad = () => {
				addPlayingVideo(player);
			};
			const player = newPlayer(d, isAdmin, token, onVideoLoad);
			players.push(player);

			current = rec.id;
		}

		const fragment = new DocumentFragment();
		for (const player of players) {
			fragment.append(player.elem);
		}
		element.append(fragment);

		return current;
	};

	let gridSize, current;
	/** @param {AbortController} abort */
	const loadRecordings = async (abort) => {
		if (state !== FETCHING) {
			return;
		}

		const limit = gridSize;
		let recordings;
		try {
			recordings = await fetchRecordings(
				abort.signal,
				current,
				limit,
				selectedMonitors,
			);
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") {
				return;
			}
		}
		if (state !== FETCHING) {
			return;
		}

		if (recordings === undefined || Object.keys(recordings).length === 0) {
			state = DONE;
			console.log("last recording");
			return;
		}
		current = renderRecordings(recordings);
		state = IDLE;
	};

	const threeScreensLoadedAhead = () => {
		const lastChild = element.lastChild;
		return lastChild && lastChild instanceof HTMLSpanElement
			? lastChild.getBoundingClientRect().top > window.screen.height * 3
			: false;
	};

	const lazyLoadRecordings = async () => {
		while (state === IDLE && !threeScreensLoadedAhead()) {
			state = FETCHING;
			await loadRecordings(abort);
		}
	};

	let selectedDate;

	const reset = async () => {
		state = IDLE;
		abort.abort();
		abort = new AbortController();
		playingVideos = [];
		current = selectedDate ? selectedDate : "2200-12-28_23-59-59_x";
		element.innerHTML = "";

		gridSize = getComputedStyle(document.documentElement)
			.getPropertyValue("--gridsize")
			.trim();

		await lazyLoadRecordings();
	};

	return {
		reset,
		/** @param {UnixNano} date */
		setDate(date) {
			selectedDate = dateToID(date);
			reset();
		},
		/** @param {string[]} input */
		setMonitors(input) {
			selectedMonitors = input;
		},
		lazyLoadRecordings,
		exitFullscreen() {
			for (const player of playingVideos) {
				player.exitFullscreen();
			}
		},
	};
}

/**
 * @param {AbortSignal} abortSignal
 * @param {string} recID
 * @param {number} limit
 * @param {string[]} monitors
 * @returns {Promise<Recordings>}
 */
async function fetchRecordings(abortSignal, recID, limit, monitors) {
	const query = new URLSearchParams(
		removeEmptyValues({
			"recording-id": recID,
			limit,
			reverse: false,
			monitors: monitors.join(","),
			"include-data": true,
		}),
	);

	const path = relativePathname("api/recording/query");
	const url = `${path}?${query}`;

	const response = await fetch(url, {
		signal: abortSignal,
	});

	if (response.status !== 200) {
		alert(`failed to fetch logs: ${response.status}, ${await response.text()}`);
		return;
	}
	return await response.json();
}

/**
 * @param {String} id
 * @return {String}
 */
function idToISOstring(id) {
	// Input  0000-00-00_00-00-00_x
	// Output 0000-00-00T00:00:00
	return id.replace(
		/(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_.*/,
		"$1-$2-$3T$4:$5:$6+00:00",
	);
}

/** @param {UnixNano} t */
function dateToID(t) {
	const d = new Date(t / NS_MILLISECOND);
	/** @param {number} n */
	const pad = (n) => {
		return n < 10 ? `0${n}` : n;
	};

	const YY = d.getUTCFullYear(),
		MM = pad(d.getUTCMonth() + 1),
		DD = pad(d.getUTCDate()), // Day.
		hh = pad(d.getUTCHours()),
		mm = pad(d.getUTCMinutes()),
		ss = pad(d.getUTCSeconds());

	return `${YY}-${MM}-${DD}_${hh}-${mm}-${ss}_x`;
}

/** @typedef {import("./libs/common.js").UiData} UiData */

/** @param {UiData} uiData */
function init(uiData) {
	const monitorNameByID = newMonitorNameByID(uiData.monitorsInfo);
	const $grid = document.getElementById("js-content-grid");
	const viewer = newViewer(
		monitorNameByID,
		$grid,
		uiData.tz,
		uiData.isAdmin,
		uiData.csrfToken,
	);

	const hashMonitors = getHashParam("monitors").split(",");
	if (hashMonitors) {
		viewer.setMonitors(hashMonitors);
	}

	let minTime;
	if (uiData.timeOfOldestRecording !== undefined) {
		minTime = newTime(uiData.timeOfOldestRecording / NS_MILLISECOND, uiData.tz);
	}

	// Multiplay mode.
	/** @typedef {{elem: Element, reset: () => void, exitFullscreen: () => void}} MultiPlaySession */
	/** @type {MultiPlaySession|undefined} */
	let session;
	/** @type {UnixNano|undefined} */
	let mpStart;
	const mpSpanNames = {
		"10 minutes": 10 * 60 * 1000 * NS_MILLISECOND,
		"30 minutes": 30 * 60 * 1000 * NS_MILLISECOND,
		"1 hour": 60 * 60 * 1000 * NS_MILLISECOND,
		"6 hours": 6 * 60 * 60 * 1000 * NS_MILLISECOND,
		"12 hours": 12 * 60 * 60 * 1000 * NS_MILLISECOND,
	};
	let mpSpan = mpSpanNames["1 hour"];

	const exitMultiplay = () => {
		if (session === undefined) {
			return;
		}
		session.reset();
		session.elem.remove();
		session = undefined;
		$grid.style.display = "";
		setHashParam("mp-start", "");
		setHashParam("mp-span", "");
	};

	const enterMultiplay = () => {
		if (session !== undefined) {
			return;
		}
		const monitors = getHashParam("monitors")
			.split(",")
			.filter((m) => m !== "");
		const now = Date.now() * NS_MILLISECOND;
		const start = mpStart === undefined ? now - mpSpan : mpStart;
		const end = computeWindowEnd(start, mpSpan, now);
		const s =
			end === undefined ? undefined : newMultiPlay(uiData, monitors, start, end);
		if (s === undefined) {
			console.warn("multiplay: select 1-4 monitors and a valid window");
			return;
		}
		session = s;
		viewer.exitFullscreen();
		$grid.style.display = "none";
		$grid.parentElement.append(session.elem);
		setHashParam("mp-start", String(Math.trunc(start)));
		setHashParam("mp-span", String(mpSpan));
	};

	// Composite multiplay modal, preset-first layout: camera chips,
	// "play last" duration presets, a verbatim window readout, a
	// collapsible calendar for a specific start time, and a Start CTA.
	const mpSectionLabel = (text) => {
		const el = htmlToElem(
			`<span class="px-2 text-color" style="font-size: calc(var(--scale) * 1.3rem); opacity: 0.7;"></span>`,
		);
		el.textContent = text;
		return el;
	};
	const $mpMonitorList = htmlToElem(
		`<div class="js-mp-monitors flex px-2" style="flex-wrap: wrap; gap: 4px;"></div>`,
	);

	const $mpWindow = htmlToElem(
		`<div class="js-mp-window m-2 p-1 bg-color0 text-color"></div>`,
	);
	const updateMpWindow = () => {
		const now = Date.now() * NS_MILLISECOND;
		const start = mpStart === undefined ? now - mpSpan : mpStart;
		const end = computeWindowEnd(start, mpSpan, now);
		if (end === undefined) {
			$mpWindow.textContent = "Window: invalid range";
			return;
		}
		const fmt = (ns) =>
			newTime(ns / NS_MILLISECOND, uiData.tz)
				.format()
				.slice(0, 19);
		const suffix = end === now ? " (ends at now)" : "";
		$mpWindow.textContent = `Window: ${fmt(start)} → ${fmt(end)}${suffix}`;
	};

	const mpDatePicker = newDatePicker(
		uiData.tz,
		{
			/** @param {UnixNano} date */
			setDate(date) {
				mpStart = date;
				updateMpWindow();
			},
		},
		uiData.flags.weekStartSunday,
		minTime,
	);
	// The picker ships its own Apply/Reset pair; the modal auto-commits
	// the picked time on Start instead.
	mpDatePicker.testing.$apply.style.display = "none";
	mpDatePicker.testing.$reset.style.display = "none";
	/** @type {HTMLElement} */
	// @ts-ignore
	const $mpCalendar = mpDatePicker.elems[0];
	$mpCalendar.style.display = "none";
	let mpDateTouched = false;
	for (const eventName of ["click", "change", "input"]) {
		$mpCalendar.addEventListener(eventName, () => {
			mpDateTouched = true;
		});
	}
	const $mpSpecificTime = htmlToElem(
		`<span class="js-mp-specific px-2 text-color" style="cursor: pointer; opacity: 0.85;"></span>`,
	);
	$mpSpecificTime.textContent = "▸ From a specific time…";
	$mpSpecificTime.addEventListener("click", () => {
		const hidden = $mpCalendar.style.display === "none";
		$mpCalendar.style.display = hidden ? "" : "none";
		$mpSpecificTime.textContent = hidden
			? "▾ From a specific time…"
			: "▸ From a specific time…";
	});

	const $mpDurationList = htmlToElem(
		`<div class="js-mp-durations flex px-2" style="flex-wrap: wrap;"></div>`,
	);
	for (const name of Object.keys(mpSpanNames)) {
		const $option = htmlToElem(
			`<span data="${name}" class="js-option px-2 border text-1.5 border-color1 text-color"></span>`,
		);
		$option.textContent = name;
		if (mpSpanNames[name] === mpSpan) {
			$option.classList.add("modal-select-option-selected");
		}
		$mpDurationList.append($option);
	}
	$mpDurationList.addEventListener("click", (e) => {
		const target = e.target;
		if (!(target instanceof HTMLElement) || !target.classList.contains("js-option")) {
			return;
		}
		for (const $option of $mpDurationList.querySelectorAll(".js-option")) {
			$option.classList.remove("modal-select-option-selected");
		}
		target.classList.add("modal-select-option-selected");
		const span = mpSpanNames[target.textContent];
		if (span !== undefined) {
			mpSpan = span;
			updateMpWindow();
		}
	});
	const $mpStart = htmlToElem(/* HTML */ `
		<button
			class="js-mp-start m-2 p-1 text-1.5 text-color bg-green hover:bg-green2"
			style="width: calc(100% - var(--scale) * 1.6rem);"
		>
			Start multiplay
		</button>
	`);
	const mpModal = newModal("Multiplay", [
		mpSectionLabel("CAMERAS"),
		$mpMonitorList,
		mpSectionLabel("PLAY LAST"),
		$mpDurationList,
		$mpWindow,
		$mpSpecificTime,
		$mpCalendar,
		$mpStart,
	]);

	let mpModalRendered = false;
	const openMpModal = () => {
		if (!mpModalRendered) {
			document.body.append(mpModal.elem);
			mpModalRendered = true;
		}
		// Rebuild the chips each open; pre-select the current `monitors`
		// hash selection.
		const selected = getHashParam("monitors").split(",");
		$mpMonitorList.replaceChildren(
			...Object.values(uiData.monitorsInfo).map((monitor) => {
				const $chip = htmlToElem(
					`<span class="js-mp-monitor js-option px-2 border text-1.5 border-color1 text-color" data="${monitor.id}"></span>`,
				);
				$chip.textContent = monitor.name;
				if (selected.includes(monitor.id)) {
					$chip.classList.add("modal-select-option-selected");
				}
				return $chip;
			}),
		);
		updateMpWindow();
		mpModal.open();
	};

	$mpMonitorList.addEventListener("click", (e) => {
		const target = e.target;
		if (target instanceof HTMLElement && target.classList.contains("js-mp-monitor")) {
			target.classList.toggle("modal-select-option-selected");
		}
	});

	$mpStart.addEventListener("click", () => {
		if (mpDateTouched) {
			mpDatePicker.apply();
		}
		const ids = [];
		for (const $chip of $mpMonitorList.querySelectorAll(".js-mp-monitor")) {
			if ($chip.classList.contains("modal-select-option-selected")) {
				ids.push($chip.attributes["data"].value);
			}
		}
		setHashParam("monitors", ids.join(","));
		mpModal.close();
		enterMultiplay();
	});

	const mpToggle = () => {
		if (session === undefined) {
			openMpModal();
		} else {
			exitMultiplay();
		}
	};

	/** @type {Element[]} */
	let buttons = [
		newOptionsMenuBtn(mpToggle, "assets/icons/feather/film.svg"),
		...newOptionsBtn.gridSize(viewer),
		...newOptionsBtn.date(uiData.tz, viewer, uiData.flags.weekStartSunday, minTime)
			.elems,
		newOptionsBtn.monitor(uiData.monitorsInfo, viewer),
	];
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

	chromeRegister({
		page: "recordings",
		id: "multiplay",
		kind: "action",
		icon: "film",
		label: "Multiplay",
		onAction: mpToggle,
	});
	chromeRegisterGridSize("recordings", viewer);
	const chromeDatePicker = newDatePicker(
		uiData.tz,
		viewer,
		uiData.flags.weekStartSunday,
		minTime,
	);
	chromeRegister({
		page: "recordings",
		id: "date-picker",
		kind: "popover",
		icon: "calendar",
		label: "Date",
		panel: chromeDatePicker.elems[0],
	});
	const monitorOptions = sortByName(uiData.monitorsInfo).map((m) => ({
		value: m.id,
		label: m.name,
	}));
	chromeRegister({
		page: "recordings",
		id: "monitor-picker",
		kind: "select",
		icon: "video",
		label: "Monitor",
		options: monitorOptions,
		onSelect(selected) {
			viewer.setMonitors([selected]);
			viewer.reset();
		},
	});
	if (Object.keys(uiData.monitorGroups).length > 0) {
		chromeRegisterGroups("recordings", uiData.monitorGroups, viewer);
	}

	viewer.reset();

	// Restore a multiplay session from shareable hash params.
	const mpStartHash = Number(getHashParam("mp-start"));
	if (mpStartHash > 0) {
		mpStart = mpStartHash;
		const span = Number(getHashParam("mp-span"));
		if (span > 0) {
			mpSpan = span;
		}
		enterMultiplay();
	}

	window.addEventListener("resize", viewer.lazyLoadRecordings);
	// Lazy-load on rotation too — no resize event fires.
	window.addEventListener("orientationchange", viewer.lazyLoadRecordings);
	document
		.querySelector("#js-content-grid-wrapper")
		.addEventListener("scroll", viewer.lazyLoadRecordings);

	window.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			viewer.exitFullscreen();
			if (session !== undefined) {
				session.exitFullscreen();
			}
		}
	});
}

export { init, newViewer };
