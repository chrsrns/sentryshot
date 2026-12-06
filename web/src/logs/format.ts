// SPDX-License-Identifier: GPL-2.0-or-later

// Log entry formatting — port of the vanilla formatter semantics.
// `[LEVEL] YY-MM-DD_hh:mm:ss source: monitorName: message`

import type { LogEntry } from "./types";

interface DateParts {
	YY: string;
	MM: string;
	DD: string;
	hh: string;
	mm: string;
	ss: string;
}

// Port of vanilla fromUTC2 — timezone-aware "MM/DD/YY, hh:mm:ss" slicing.
export function fromUTC2(date: Date, timeZone: string): DateParts {
	const str = date.toLocaleString("en-US", {
		timeZone,
		hour12: false,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
	const hh = str.slice(12, 14);
	return {
		YY: str.slice(6, 10),
		MM: str.slice(0, 2),
		DD: str.slice(3, 5),
		hh: hh === "24" ? "00" : hh,
		mm: str.slice(15, 17),
		ss: str.slice(18, 20),
	};
}

export function formatTimestamp(unixMicro: number, timeZone: string): string {
	const { YY, MM, DD, hh, mm, ss } = fromUTC2(new Date(unixMicro / 1000), timeZone);
	return `${YY}-${MM}-${DD}_${hh}:${mm}:${ss}`;
}

export function levelTag(level: string): string {
	switch (level) {
		case "error":
			return "[ERROR]";
		case "warning":
			return "[WARNING]";
		case "info":
			return "[INFO]";
		case "debug":
			return "[DEBUG]";
		default:
			return `[${level}]`;
	}
}
