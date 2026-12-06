<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import { onMount, tick } from "svelte";
	import type { UiData } from "../lib/wire-types";
	import type { LogEntry as LogEntryType, LogFilters } from "./types";
	import { newLogFeed } from "./logfeed";
	import { newFilterState } from "./filterstate.svelte";
	import { newFeedStatus } from "./feedstatus.svelte";
	import { pushToast } from "../lib/toasts.svelte";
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
	const feedStatus = newFeedStatus();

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
	let filterBtn: HTMLButtonElement | undefined = $state();

	onMount(() => {
		const feed = newLogFeed();
		feedRef = feed;
		const ensureFilled = async () => {
			// Vanilla loader parity: short lists must keep pulling pages until
			// scrollable — no scrollbar means no scroll events otherwise.
			await tick();
			if (!listEl || !feedRef) return;
			if (listEl.scrollHeight <= listEl.clientHeight + 200) feedRef.lazyLoad();
		};
		feed.onEntries((es) => {
			sortInsert(es);
			void ensureFilled();
		});
		const toasted = new Set<string>();
		feed.onError((err) => {
			feedStatus.failure({ status: err.status, body: err.body });
			const key = `${err.status}:${err.body ?? ""}`;
			if (err.status !== 0 && !toasted.has(key)) {
				toasted.add(key);
				pushToast("error", `Log feed error (${err.status}) — retrying`);
			}
		});
		// Dedup is permanent per signature: clearing on success would
		// re-toast every flap cycle — the unbounded stack V387 prohibits.
		feed.onSuccess(() => feedStatus.success());
		filterState.applyNow();

		const onScroll = () => {
			if (!listEl) return;
			const nearBottom = listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 200;
			if (nearBottom) feed.lazyLoad();
		};
		listEl?.addEventListener("scroll", onScroll);
		window.addEventListener("resize", ensureFilled);
		window.addEventListener("orientationchange", ensureFilled);
		return () => {
			listEl?.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", ensureFilled);
			window.removeEventListener("orientationchange", ensureFilled);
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
		<span class="logs-title">Logs</span>
		<span class="logs-filter-control" role="group" aria-label="Log filters">
			<button class="logs-filter-icon-segment" aria-label="Open filters" bind:this={filterBtn} onclick={() => (drawerOpen = true)}>
				<img class="icon-filter" src="assets/icons/feather/sliders.svg" alt="" />
			</button>
			<button class="logs-chip" onclick={() => (drawerOpen = true)}><span class="chip-prefix">level: </span>{filterState.chips().level}</button>
			<button class="logs-chip" onclick={() => (drawerOpen = true)}><span class="chip-prefix">monitor: </span>{filterState.chips().monitors}</button>
			<button class="logs-chip" onclick={() => (drawerOpen = true)}><span class="chip-prefix">sources: </span>{filterState.chips().sources}</button>
		</span>
		{#if feedStatus.state() === "sustained"}
			<button
				class="logs-status-indicator sustained"
				onclick={() => { feedStatus.retry(); filterState.applyNow(); }}
			>Connection trouble — tap to retry</button>
		{:else if feedStatus.state() === "degraded"}
			<span class="logs-status-indicator">Reconnecting…</span>
		{/if}
	</div>
	<div class="logs-list" bind:this={listEl}>
		{#each entries as entry (entry.time + entry.source + entry.message + (entry.monitorID ?? ""))}
			<LogEntryRow {entry} timeZone={uiData.tz as string} {monitorName} />
		{/each}
	</div>
	{#if feedStatus.state() === "disconnected"}
		<div class="logs-disconnected">
			<p>Disconnected from the server. Your session may have expired.</p>
			<button class="filter-clear" onclick={() => { feedStatus.retry(); filterState.applyNow(); }}>Retry</button>
		</div>
	{/if}
	<FilterDrawer
		open={drawerOpen}
		invoker={filterBtn}
		{filterState}
		monitors={monitorList}
		sources={(uiData.logSources as string[]) ?? []}
		onclose={() => (drawerOpen = false)}
	/>
</div>

