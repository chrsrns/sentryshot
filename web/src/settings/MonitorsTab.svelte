<script lang="ts">
	import { monitorsStore } from "../lib/state/stores.svelte";
	import { uiDataStore } from "../lib/state/stores.svelte";
	import type { Monitor } from "../lib/wire-types";
	import MonitorForm from "./MonitorForm.svelte";
	import ConfirmNavigation from "../lib/ConfirmNavigation.svelte";
	import { checkNavigation } from "../lib/navigation-guard.svelte";
	import { pushToast } from "../lib/toasts.svelte";
	import { laneMode } from "../lib/lanewidth.svelte";
	import { focusDetailBack, focusMasterRow } from "../lib/focus";
	import {
		enterDetail,
		clearDetail,
		invalidateDetail,
		requestDecision,
		registerTab,
	} from "../lib/narrowhistory.svelte";
	import { onMount } from "svelte";
	import DetailHeader from "../lib/components/DetailHeader.svelte";

	let {
		selected = $bindable<string | undefined>(undefined),
		onadd,
	}: {
		selected?: string | undefined;
		onadd: () => void;
	} = $props();

	let filter = $state("");
	let pendingSwitch = $state<string | undefined>(undefined);

	// Valid selection = id present in the store — an externally deleted
	// monitor is unsavable, so narrow visibility follows validity with no
	// dirty-guard interference.
	const hasSelection = $derived(
		selected !== undefined && monitorsStore.monitors[selected] !== undefined,
	);

	onMount(() =>
		registerTab("monitors", {
			select: (entity) => {
				selected = entity;
			},
			clear: () => {
				selected = undefined;
			},
			// Monitors form state dies with the detail on clear — the
			// discard reset is structural, nothing to reimpose here.
			resetWorking: () => {},
			selected: () => (hasSelection ? selected : undefined),
		}),
	);

	// History session lifecycle: valid narrow selection owns exactly one
	// entry; invalidation (delete/external removal) terminates it.
	$effect(() => {
		if (laneMode.current === "narrow" && hasSelection && selected !== undefined) {
			enterDetail({ tab: "monitors", entity: selected });
		}
	});

	$effect(() => {
		if (selected !== undefined && monitorsStore.monitors[selected] === undefined) {
			invalidateDetail("invalid-selection");
		}
	});

	function backToList() {
		const decision = checkNavigation();
		if (decision === "blocked-saving") {
			pushToast("error", "save in flight — wait for it to finish");
		} else if (decision === "allow") {
			const id = selected;
			clearDetail({ consumeEntry: true });
			focusMasterRow(id);
		} else if (selected !== undefined) {
			requestDecision("monitors", selected);
		}
	}

	// Focus contract — declarative so user clicks, programmatic selection
	// (wizard create), deletion/invalid fallback and lane-mode flips all
	// funnel through one correction path. Focus changes themselves are not
	// reactive inputs here, so no loop.
	$effect(() => {
		const narrow = laneMode.current === "narrow";
		const hs = hasSelection;
		if (!narrow) return;
		const active = document.activeElement as HTMLElement | null;
		if (!active) return;
		const inMaster = active.closest(".master-pane") !== null;
		const inDetail = active.closest(".detail-pane") !== null;
		if (hs && (inMaster || active === document.body)) focusDetailBack();
		else if (!hs && inDetail) focusMasterRow();
	});

	function trySwitch(id: string) {
		const decision = checkNavigation();
		if (decision === "allow") {
			selected = id;
		} else if (decision === "blocked-saving") {
			pushToast("error", "save in flight — wait for it to finish");
		} else {
			pendingSwitch = id;
		}
	}

	// Boot-time snapshot — labels render codec/sub as known at page load,
	// never as live running state (there is no refresh endpoint).
	let monitorsInfo = $derived(uiDataStore.data?.monitorsInfo ?? {});

	let rows = $derived(
		Object.values(monitorsStore.monitors)
			.filter(
				(m: Monitor) =>
					filter === "" ||
					m.name.toLowerCase().includes(filter.toLowerCase()) ||
					m.id.toLowerCase().includes(filter.toLowerCase()),
			)
			.sort((a: Monitor, b: Monitor) => a.name.localeCompare(b.name)),
	);
</script>

<div class="master-detail" class:has-selection={hasSelection}>
	<div class="master-pane">
		<div class="master-toolbar">
			<input
				type="text"
				class="monitor-filter"
				placeholder="filter"
				bind:value={filter}
			/>
			<button type="button" class="monitor-add" onclick={onadd}>+ Add</button>
		</div>
		<ul class="master-list">
			{#each rows as monitor (monitor.id)}
				{@const info = monitorsInfo[monitor.id]}
				<li>
					<button
						type="button"
						class="master-row"
						data-entity={monitor.id}
						class:selected={selected === monitor.id}
						aria-current={selected === monitor.id ? "page" : undefined}
						class:monitor-disabled={!monitor.enable}
						onclick={() => trySwitch(monitor.id)}
					>
						<span class="row-name">{monitor.name}</span>
						<span class="row-badges">
							{#if !monitor.enable}
								<span class="badge badge-disabled">disabled</span>
							{/if}
							{#if info?.codec}
								<span class="badge badge-codec">{info.codec}</span>
							{/if}
							{#if info?.hasSubStream}
								<span class="badge badge-sub">sub</span>
							{/if}
						</span>
					</button>
				</li>
			{/each}
		</ul>
	</div>
	{#if pendingSwitch !== undefined}
		<ConfirmNavigation
			ondiscard={() => {
				selected = pendingSwitch;
				pendingSwitch = undefined;
			}}
			onstay={() => (pendingSwitch = undefined)}
		/>
	{/if}
	<div class="detail-pane">
		{#if !selected || monitorsStore.monitors[selected] === undefined}
			<!-- selected id not yet in the store (create-reload race or a
			     concurrent deletion) — never mount the form on undefined -->
			<div class="detail-empty">select a monitor</div>
		{:else}
			<DetailHeader onback={backToList} />
			{#key selected}
				<MonitorForm
					monitorId={selected}
					ondeleted={() => {
						invalidateDetail("delete");
						selected = undefined;
					}}
				/>
			{/key}
		{/if}
	</div>
</div>
