<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import { onMount } from "svelte";
	import type { UiData } from "../lib/wire-types";
	import type { LogEntry as LogEntryType, LogFilters } from "./types";
	import { newLogFeed } from "./logfeed";
	import { newFilterState } from "./filterstate.svelte";
	import LogEntryRow from "./LogEntry.svelte";
	import FilterDrawer from "./FilterDrawer.svelte";

	interface Props {
		uiData: UiData;
	}

	let { uiData }: Props = $props();

	// List-primary: entries are the surface at every width; filters live in
	// the drawer (T234) — until then the session runs with all levels and
	// every source/monitor unfiltered.
	let entries = $state<LogEntryType[]>([]);
	let listEl: HTMLDivElement;
	let drawerOpen = $state(false);

	const monitorName = (id: string): string => {
		return uiData.monitorsInfo?.[id]?.name ?? id;
	};

	function sortInsert(batch: LogEntryType[]) {
		// Entries arrive feed-first (newest) and loader pages (older). Keep a
		// single descending-time list; dedupe is upstream in the feed.
		const all = [...entries, ...batch];
		all.sort((a, b) => b.time - a.time);
		entries = all;
	}

	const filterState = newFilterState({
		allSources: (uiData.logSources as string[]) ?? [],
		allMonitors: Object.keys(uiData.monitorsInfo ?? {}),
		onApply(filters) {
			entries = [];
			feedRef?.set(filters);
		},
	});

	let feedRef: ReturnType<typeof newLogFeed> | undefined;

	onMount(() => {
		const feed = newLogFeed();
		feedRef = feed;
		feed.onEntries(sortInsert);
		filterState.applyNow();

		const onScroll = () => feed.lazyLoad();
		listEl?.addEventListener("scroll", onScroll);
		return () => {
			listEl?.removeEventListener("scroll", onScroll);
			feed.cancel();
		};
	});

	const monitorList = $derived(
		Object.entries(uiData.monitorsInfo ?? {}).map(([id, info]) => ({
			id,
			name: (info as { name?: string }).name ?? id,
		})),
	);
</script>

<div class="logs-app">
	<div class="logs-toolbar">
		<button class="logs-chip" onclick={() => (drawerOpen = true)}>level: {filterState.chips().level}</button>
		<button class="logs-chip" onclick={() => (drawerOpen = true)}>monitors: {filterState.chips().monitors}</button>
		<button class="logs-chip" onclick={() => (drawerOpen = true)}>sources: {filterState.chips().sources}</button>
		<button class="logs-filter-btn" aria-label="Open filters" onclick={() => (drawerOpen = true)}>
			<img class="icon-filter" src="assets/icons/feather/sliders.svg" alt="" />
		</button>
	</div>
	<div class="logs-list" bind:this={listEl}>
		{#each entries as entry (entry.time + entry.source + entry.message)}
			<LogEntryRow {entry} timeZone={uiData.tz as string} {monitorName} />
		{/each}
	</div>
	<FilterDrawer
		open={drawerOpen}
		{filterState}
		monitors={monitorList}
		sources={(uiData.logSources as string[]) ?? []}
		onclose={() => (drawerOpen = false)}
	/>
</div>

<style>
	.logs-app {
		display: flex;
		flex-direction: column;
		height: 100%;
	}

	.logs-toolbar {
		display: flex;
		align-items: center;
		gap: calc(var(--scale, 1) * 0.5rem);
		padding: calc(var(--scale, 1) * 0.5rem);
		background: var(--color1);
		flex-wrap: wrap;
	}

	.logs-chip {
		background: var(--color2);
		color: var(--color-text, white);
		border: none;
		border-radius: var(--radius-lg, 4px);
		padding: calc(var(--scale, 1) * 0.35rem) calc(var(--scale, 1) * 0.6rem);
		font-size: calc(var(--scale, 1) * 0.95rem);
		cursor: pointer;
		min-height: 44px;
		font-family: inherit;
	}

	.logs-filter-btn {
		margin-left: auto;
		background: transparent;
		border: none;
		cursor: pointer;
		min-width: 44px;
		min-height: 44px;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.logs-filter-btn img {
		width: calc(var(--scale, 1) * 1.5rem);
		height: calc(var(--scale, 1) * 1.5rem);
	}

	.logs-list {
		flex: 1;
		overflow-y: auto;
		font-family: monospace;
		padding: calc(var(--scale, 1) * 0.5rem);
	}

	:global(.log-entry) {
		padding: calc(var(--scale, 1) * 0.15rem) calc(var(--scale, 1) * 0.25rem);
		white-space: pre-wrap;
		word-break: break-word;
		color: var(--color-text, white);
	}

	:global(.log-level-error) {
		color: var(--color-red2, #f66);
	}

	:global(.log-level-warning) {
		color: var(--color-yellow, #fc6);
	}

	:global(.log-level-debug) {
		opacity: 0.7;
	}

	:global(.log-prefix) {
		opacity: 0.85;
	}
</style>
