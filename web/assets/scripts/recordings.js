// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import {
	newMonitorNameByID,
	getHashParam,
	setHashParam,
	removeEmptyValues,
	relativePathname,
	htmlToElem,
} from "./libs/common.js";
import { NS_MILLISECOND, newTime } from "./libs/time.js";
import { newPlayer } from "./components/player.js";
import {
	newOptionsMenu,
	newOptionsBtn,
	newOptionsMenuBtn,
	newDatePicker,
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

	// Composite multiplay modal: monitor picker + start picker +
	// duration preset + start button.
	const $mpMonitorList = htmlToElem(
		`<div class="js-mp-monitors flex flex-col text-color px-2"></div>`,
	);
	const mpSectionLabel = (text) => {
		const el = htmlToElem(`<span class="px-2 text-2 text-color"></span>`);
		el.textContent = text;
		return el;
	};
	const mpDatePicker = newDatePicker(
		uiData.tz,
		{
			/** @param {UnixNano} date */
			setDate(date) {
				mpStart = date;
			},
		},
		uiData.flags.weekStartSunday,
		minTime,
	);
	// The picker ships its own Apply/Reset pair; the modal auto-commits
	// the picked time on Start instead.
	mpDatePicker.testing.$apply.style.display = "none";
	mpDatePicker.testing.$reset.style.display = "none";
	let mpDateTouched = false;
	for (const eventName of ["click", "change", "input"]) {
		mpDatePicker.elems[0].addEventListener(eventName, () => {
			mpDateTouched = true;
		});
	}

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
		}
	});
	const $mpStart = htmlToElem(/* HTML */ `
		<button
			class="js-mp-start m-auto p-1 text-1.5 text-color bg-color2 hover:bg-color3"
		>
			Start
		</button>
	`);
	const mpModal = newModal("Multiplay", [
		mpSectionLabel("Monitors"),
		$mpMonitorList,
		mpSectionLabel("Start"),
		...mpDatePicker.elems,
		mpSectionLabel("Duration"),
		$mpDurationList,
		$mpStart,
	]);

	let mpModalRendered = false;
	const openMpModal = () => {
		if (!mpModalRendered) {
			document.body.append(mpModal.elem);
			mpModalRendered = true;
		}
		// Rebuild the checklist each open; pre-check the current
		// `monitors` hash selection.
		const selected = getHashParam("monitors").split(",");
		$mpMonitorList.replaceChildren(
			...Object.values(uiData.monitorsInfo).map((monitor) => {
				/** @type {HTMLInputElement} */
				// @ts-ignore
				const $box = htmlToElem(
					`<input class="js-mp-monitor" type="checkbox" data="${monitor.id}" />`,
				);
				if (selected.includes(monitor.id)) {
					$box.checked = true;
				}
				const $label = htmlToElem(
					`<label class="flex items-center text-1.5 text-color px-2"></label>`,
					[$box],
				);
				$label.append(document.createTextNode(monitor.name));
				return $label;
			}),
		);
		mpModal.open();
	};

	$mpStart.addEventListener("click", () => {
		if (mpDateTouched) {
			mpDatePicker.apply();
		}
		const ids = [];
		for (const $box of $mpMonitorList.querySelectorAll(".js-mp-monitor")) {
			// @ts-ignore
			if ($box.checked) {
				ids.push($box.attributes["data"].value);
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
	const optionsMenu = newOptionsMenu(buttons);
	document.getElementById("options-menu").replaceChildren(...optionsMenu.elems);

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
