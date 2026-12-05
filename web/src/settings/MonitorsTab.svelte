<script lang="ts">
	import { monitorsStore } from "../lib/state/stores.svelte";
	import { uiDataStore } from "../lib/state/stores.svelte";
	import type { Monitor } from "../lib/wire-types";
	import MonitorForm from "./MonitorForm.svelte";
	import ConfirmNavigation from "../lib/ConfirmNavigation.svelte";
	import { checkNavigation } from "../lib/navigation-guard.svelte";
	import { pushToast } from "../lib/toasts.svelte";

	let {
		selected = $bindable<string | undefined>(undefined),
		onadd,
	}: {
		selected?: string | undefined;
		onadd: () => void;
	} = $props();

	let filter = $state("");
	let pendingSwitch = $state<string | undefined>(undefined);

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

<div class="master-detail">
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
			{#key selected}
				<MonitorForm
					monitorId={selected}
					ondeleted={() => (selected = undefined)}
				/>
			{/key}
		{/if}
	</div>
</div>
