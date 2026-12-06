// SPDX-License-Identifier: GPL-2.0-or-later

// Logs filter state — cumulative level threshold, multi-select monitors
// and sources, 300ms debounced live-apply. Wire omission semantics are
// load-bearing: an empty or fully-checked monitor/source set omits the
// param, because an explicit full-id list drops monitor_id=None entries.

import type { LogFilters } from "./types";

const LEVELS = ["error", "warning", "info", "debug"];

export interface FilterInput {
	level: string;
	monitors: string[];
	sources: string[];
}

export function wireParams(
	input: FilterInput,
	allSources: string[],
	allMonitors: string[] = [],
): LogFilters {
	const idx = LEVELS.indexOf(input.level);
	const levels = idx >= 0 ? LEVELS.slice(0, idx + 1) : LEVELS.slice(0, 3);
	return {
		levels,
		monitors:
			input.monitors.length === 0 || input.monitors.length === allMonitors.length
				? (undefined as unknown as string[])
				: input.monitors,
		sources:
			input.sources.length === 0 || input.sources.length === allSources.length
				? (undefined as unknown as string[])
				: input.sources,
	};
}

interface Opts {
	allSources: string[];
	allMonitors: string[];
	onApply: (filters: LogFilters) => void;
}

export function newFilterState(opts: Opts) {
	let level = $state("info");
	let monitors = $state<string[]>([]);
	let sources = $state<string[]>([...opts.allSources]);
	let timer: ReturnType<typeof setTimeout> | undefined;

	function apply() {
		const params = wireParams(
			{ level, monitors, sources },
			opts.allSources,
			opts.allMonitors,
		);
		// Normalize omission: undefined → empty array for the feed layer,
		// which itself omits empty arrays from the wire query.
		opts.onApply({
			levels: params.levels,
			monitors: params.monitors ?? [],
			sources: params.sources ?? [],
		});
	}

	function debounce() {
		if (timer) clearTimeout(timer);
		timer = setTimeout(apply, 300);
	}

	return {
		level: () => level,
		monitors: () => monitors,
		sources: () => sources,
		setLevel(l: string) {
			level = l;
			debounce();
		},
		toggleMonitor(id: string) {
			monitors = monitors.includes(id) ? monitors.filter((m) => m !== id) : [...monitors, id];
			debounce();
		},
		toggleSource(s: string) {
			sources = sources.includes(s) ? sources.filter((x) => x !== s) : [...sources, s];
			debounce();
		},
		clear() {
			level = "info";
			monitors = [];
			sources = [...opts.allSources];
			debounce();
		},
		chips() {
			return {
				level: `${level}+`,
				monitors: monitors.length === 0 || monitors.length === opts.allMonitors.length ? "all" : `${monitors.length}/${opts.allMonitors.length}`,
				sources: `${sources.length}/${opts.allSources.length}`,
			};
		},
		applyNow: apply,
	};
}

export type FilterState = ReturnType<typeof newFilterState>;
