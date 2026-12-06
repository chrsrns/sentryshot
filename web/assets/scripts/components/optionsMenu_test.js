// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

import { jest } from "@jest/globals";

import { NS_MILLISECOND, newTime } from "../libs/time.js";
import { uidReset, htmlToElem } from "../libs/common.js";
import { newDatePicker } from "./optionsMenu.js";

/** @typedef {import("./optionsMenu.js").Button} Button */

/**
 * @typedef {import("./optionsMenu.js").Time} Time
 * @typedef {import("./optionsMenu.js").DatePickerContent} DatePickerContent
 */

describe("optionsDate", () => {
	/**
	 * @param {DatePickerContent} content
	 * @param {boolean} weekStartSunday
	 * @param {Time=} minTime
	 */
	const setup = (content, weekStartSunday = false, minTime) => {
		// @ts-ignore
		jest.useFakeTimers("modern");
		jest.setSystemTime(Date.parse("2001-02-03T01:02:03Z"));

		document.body.innerHTML = `<div></div>`;
		const element = document.querySelector("div");

		const date = newDatePicker("utc", content, weekStartSunday, minTime);
		element.replaceChildren(...date.elems);

		return date;
	};
	test("monthBtn", () => {
		const date = setup({ setDate() {} });

		expect(date.testing.$month.textContent).toBe("2001 February");
		date.testing.$prevMonth.click();
		date.testing.$prevMonth.click();
		expect(date.testing.$month.textContent).toBe("2000 December");
		date.testing.$nextMonth.click();
		expect(date.testing.$month.textContent).toBe("2001 January");
	});
	test("dayBtn", () => {
		const date = setup({ setDate() {} });

		/** @param {string} n */
		const pad = (n) => {
			return Number(n) < 10 ? ` ${n}` : n;
		};

		const domState = () => {
			const state = [];
			for (const btn of date.testing.dayBtns) {
				if (btn.textContent === "") {
					state.push("  ");
					continue;
				}

				const text = pad(btn.textContent.trim());
				if (btn.classList.contains("date-picker-day-selected")) {
					state.push(`[${text}]`);
				} else {
					state.push(text);
				}
			}
			return state;
		};

		date.testing.dayBtns[0].click();
		// @ts-ignore
		date.testing.$calendar.click();

		// prettier-ignore
		expect(domState()).toEqual([
			"  ", "  ", "  ", " 1", " 2", "[ 3]", " 4",
			" 5", " 6", " 7", " 8", " 9", "10", "11",
			"12", "13", "14", "15", "16", "17", "18",
			"19", "20", "21", "22", "23", "24", "25",
			"26", "27", "28", "  ", "  ", "  ", "  ",
			"  ", "  ", "  ", "  ", "  ", "  ", "  ",
		]);

		// Check that there's no selected day button in months after max time.
		date.testing.$nextMonth.click();
		// prettier-ignore
		expect(domState()).toEqual([
			"  ", "  ", "  ", " 1", " 2", " 3", " 4",
			" 5", " 6", " 7", " 8", " 9", "10", "11",
			"12", "13", "14", "15", "16", "17", "18",
			"19", "20", "21", "22", "23", "24", "25",
			"26", "27", "28", "29", "30", "31", "  ",
			"  ", "  ", "  ", "  ", "  ", "  ", "  ",
		]);

		date.testing.$prevMonth.click();
		date.testing.$prevMonth.click();
		for (const btn of date.testing.dayBtns) {
			if (btn.textContent === "11") {
				btn.click();
			}
		}
		date.testing.$prevMonth.click();

		// prettier-ignore
		expect(domState()).toEqual([
			"  ", "  ", "  ", "  ", " 1", " 2", " 3",
			" 4", " 5", " 6", " 7", " 8", " 9", "10",
			"[11]", "12", "13", "14", "15", "16", "17",
			"18", "19", "20", "21", "22", "23", "24",
			"25", "26", "27", "28", "29", "30", "31",
			"  ", "  ", "  ", "  ", "  ", "  ", "  ",
		]);
	});
	test("weekStartSunday", () => {
		const date = setup({ setDate() {} }, true);

		/** @param {string} n */
		const pad = (n) => {
			return Number(n) < 10 ? ` ${n}` : n;
		};

		const domState = () => {
			const state = [];
			for (const btn of date.testing.dayBtns) {
				if (btn.textContent === "") {
					state.push("  ");
					continue;
				}

				const text = pad(btn.textContent.trim());
				if (btn.classList.contains("date-picker-day-selected")) {
					state.push(`[${text}]`);
				} else {
					state.push(text);
				}
			}
			return state;
		};

		date.testing.dayBtns[0].click();
		// @ts-ignore
		date.testing.$calendar.click();

		// prettier-ignore
		expect(domState()).toEqual([
			"  ", "  ", "  ", "  ", " 1", " 2", "[ 3]",
			" 4", " 5", " 6", " 7", " 8", " 9", "10",
			"11", "12", "13", "14", "15", "16", "17",
			"18", "19", "20", "21", "22", "23", "24",
			"25", "26", "27", "28", "  ", "  ", "  ",
			"  ", "  ", "  ", "  ", "  ", "  ", "  ",
		]);

		date.testing.$prevMonth.click();
		for (const btn of date.testing.dayBtns) {
			if (btn.textContent === "11") {
				btn.click();
			}
		}
		date.testing.$prevMonth.click();

		// prettier-ignore
		expect(domState()).toEqual([
			"  ", "  ", "  ", "  ", "  ", " 1", " 2",
			" 3", " 4", " 5", " 6", " 7", " 8", " 9",
			"10", "[11]", "12", "13", "14", "15", "16",
			"17", "18", "19", "20", "21", "22", "23",
			"24", "25", "26", "27", "28", "29", "30",
			"31", "  ", "  ", "  ", "  ", "  ", "  ",
		]);
	});
	test("maxTime", () => {
		const date = setup({ setDate() {} });

		/** @param {string} n */
		const pad = (n) => {
			return Number(n) < 10 ? ` ${n}` : n;
		};

		const domState = () => {
			const state = [];
			for (const btn of date.testing.dayBtns) {
				if (btn.textContent === "") {
					if (btn.disabled) {
						state.push("    ");
					} else {
						state.push("(  )");
					}
					continue;
				}

				const text = pad(btn.textContent.trim());
				if (btn.classList.contains("date-picker-day-selected")) {
					if (btn.disabled) {
						state.push(` [${text}] `);
					} else {
						state.push(`([${text}])`);
					}
				} else {
					if (btn.disabled) {
						state.push(` ${text} `);
					} else {
						state.push(`(${text})`);
					}
				}
			}
			return state;
		};

		date.testing.dayBtns[0].click();
		// @ts-ignore
		date.testing.$calendar.click();

		// prettier-ignore
		expect(domState()).toEqual([
			"    ", "    ", "    ", "( 1)", "( 2)", "([ 3])", "  4 ",
			"  5 ", "  6 ", "  7 ", "  8 ", "  9 ", " 10 ", " 11 ",
			" 12 ", " 13 ", " 14 ", " 15 ", " 16 ", " 17 ", " 18 ",
			" 19 ", " 20 ", " 21 ", " 22 ", " 23 ", " 24 ", " 25 ",
			" 26 ", " 27 ", " 28 ", "    ", "    ", "    ", "    ",
			"    ", "    ", "    ", "    ", "    ", "    ", "    ",
		]);

		date.testing.$prevMonth.click();
		for (const btn of date.testing.dayBtns) {
			if (btn.textContent === "11") {
				btn.click();
			}
		}
		date.testing.$prevMonth.click();

		// prettier-ignore
		expect(domState()).toEqual([
			"    ", "    ", "    ", "    ", "( 1)", "( 2)", "( 3)",
			"( 4)", "( 5)", "( 6)", "( 7)", "( 8)", "( 9)", "(10)",
			"([11])", "(12)", "(13)", "(14)", "(15)", "(16)", "(17)",
			"(18)", "(19)", "(20)", "(21)", "(22)", "(23)", "(24)",
			"(25)", "(26)", "(27)", "(28)", "(29)", "(30)", "(31)",
			"    ", "    ", "    ", "    ", "    ", "    ", "    ",
		]);
	});
	test("minTime", () => {
		const minTime = 981080000000; // 2001-02-02T02:13:20Z
		const date = setup({ setDate() {} }, false, newTime(minTime, "UTC"));

		/** @param {string} n */
		const pad = (n) => {
			return Number(n) < 10 ? ` ${n}` : n;
		};

		const domState = () => {
			const state = [];
			for (const btn of date.testing.dayBtns) {
				if (btn.textContent === "") {
					if (btn.disabled) {
						state.push("    ");
					} else {
						state.push("(  )");
					}
					continue;
				}

				const text = pad(btn.textContent.trim());
				if (btn.classList.contains("date-picker-day-selected")) {
					if (btn.disabled) {
						state.push(` [${text}] `);
					} else {
						state.push(`([${text}])`);
					}
				} else {
					if (btn.disabled) {
						state.push(` ${text} `);
					} else {
						state.push(`(${text})`);
					}
				}
			}
			return state;
		};

		date.testing.dayBtns[0].click();
		// @ts-ignore
		date.testing.$calendar.click();

		// prettier-ignore
		expect(domState()).toEqual([
			"    ", "    ", "    ", "  1 ", "( 2)", "([ 3])", "  4 ",
			"  5 ", "  6 ", "  7 ", "  8 ", "  9 ", " 10 ", " 11 ",
			" 12 ", " 13 ", " 14 ", " 15 ", " 16 ", " 17 ", " 18 ",
			" 19 ", " 20 ", " 21 ", " 22 ", " 23 ", " 24 ", " 25 ",
			" 26 ", " 27 ", " 28 ", "    ", "    ", "    ", "    ",
			"    ", "    ", "    ", "    ", "    ", "    ", "    ",
		]);

		date.testing.$prevMonth.click();
		// prettier-ignore
		expect(domState()).toEqual([
			"  1 ", "  2 ", "  3 ", "  4 ", "  5 ", "  6 ", "  7 ",
			"  8 ", "  9 ", " 10 ", " 11 ", " 12 ", " 13 ", " 14 ",
			" 15 ", " 16 ", " 17 ", " 18 ", " 19 ", " 20 ", " 21 ",
			" 22 ", " 23 ", " 24 ", " 25 ", " 26 ", " 27 ", " 28 ",
			" 29 ", " 30 ", " 31 ", "    ", "    ", "    ", "    ",
			"    ", "    ", "    ", "    ", "    ", "    ", "    ",
		]);
	});

	test("hourBtn", () => {
		const date = setup({ setDate() {} });

		expect(date.testing.$hour.value).toBe("01");
		date.testing.$prevHour.click();
		date.testing.$prevHour.click();
		expect(date.testing.$hour.value).toBe("23");
		date.testing.$nextHour.click();
		date.testing.$nextHour.click();
		expect(date.testing.$hour.value).toBe("01");
	});
	test("minuteBtn", () => {
		const date = setup({ setDate() {} });

		expect(date.testing.$minute.value).toBe("02");
		date.testing.$prevMinute.click();
		date.testing.$prevMinute.click();
		date.testing.$prevMinute.click();
		expect(date.testing.$minute.value).toBe("59");
		date.testing.$nextMinute.click();
		date.testing.$nextMinute.click();
		expect(date.testing.$minute.value).toBe("01");
	});
	test("applyAndReset", () => {
		let time;
		const content = {
			/** @param {number} t */
			setDate(t) {
				time = t;
			},
		};
		const date = setup(content); // 2001-02-03T01:02:03Z

		date.testing.$nextMonth.click();
		expect(time).toBeUndefined();

		date.testing.$apply.click();
		expect(time).toBe(983581323000 * NS_MILLISECOND); // 2001-03-03T01:02:03Z

		date.testing.$reset.click();
		expect(time).toBe(981162123000 * NS_MILLISECOND); // 2001-02-03T01:02:03Z
	});
});

/** @typedef {import("./modal.js").NewModalSelectFunc} NewModalSelectFunc */

