<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import { onMount } from "svelte";
	import type { UiData } from "../lib/wire-types";
	import type { LogEntry as LogEntryType, LogFilters } from "./types";
	import { newLogFeed } from "./logfeed";
	import LogEntryRow from "./LogEntry.svelte";

	interface Props {
		uiData: UiData;
	}

	let { uiData }: Props = $props();

	// List-primary: entries are the surface at every width; filters live in
	// the drawer (T234) — until then the session runs with all levels and
	// every source/monitor unfiltered.
	let entries = $state<LogEntryType[]>([]);
	let listEl: HTMLDivElement;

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

	onMount(() => {
		const feed = newLogFeed();
		feed.onEntries(sortInsert);
		const filters: LogFilters = {
			levels: ["error", "warning", "info", "debug"],
			sources: uiData.logSources as string[] ?? [],
			monitors: [],
		};
		feed.set(filters);

		const onScroll = () => feed.lazyLoad();
		listEl?.addEventListener("scroll", onScroll);
		return () => {
			listEl?.removeEventListener("scroll", onScroll);
			feed.cancel();
		};
	});
</script>

<div class="logs-app">
	<div class="logs-list" bind:this={listEl}>
		{#each entries as entry (entry.time + entry.source + entry.message)}
			<LogEntryRow {entry} timeZone={uiData.tz as string} {monitorName} />
		{/each}
	</div>
</div>

<style>
	.logs-app {
		display: flex;
		flex-direction: column;
		height: 100%;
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
