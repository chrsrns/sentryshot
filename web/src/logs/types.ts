// SPDX-License-Identifier: GPL-2.0-or-later

export interface LogEntry {
	level: string;
	source: string;
	monitorID?: string | undefined;
	message: string;
	/** Unix timestamp in microseconds — Number is barely large enough. */
	time: number;
}

export interface LogFilters {
	levels: string[];
	sources: string[];
	monitors: string[];
}
