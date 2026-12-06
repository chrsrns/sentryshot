<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import Drawer from "../lib/Drawer.svelte";
	import type { FilterState } from "./filterstate.svelte";

	interface Props {
		open: boolean;
		filterState: FilterState;
		monitors: Array<{ id: string; name: string }>;
		sources: string[];
		invoker?: HTMLElement | undefined;
		onclose: () => void;
	}

	let { open, filterState, monitors, sources, invoker, onclose }: Props = $props();
</script>

<Drawer {open} side="right" label="Log filters" {invoker} {onclose}>
	<div class="filter-drawer">
		<h2 class="filter-heading">Filters</h2>

		<label class="filter-field">
			<span class="filter-label">Level</span>
			<select
				class="filter-select"
				value={filterState.level()}
				onchange={(e) => filterState.setLevel((e.target as HTMLSelectElement).value)}
			>
				{#each ["error", "warning", "info", "debug"] as l (l)}
					<option value={l}>{l}</option>
				{/each}
			</select>
		</label>

		<fieldset class="filter-field">
			<legend class="filter-label">Monitors</legend>
			{#each monitors as m (m.id)}
				<label class="filter-check">
					<input
						type="checkbox"
						checked={filterState.monitors().includes(m.id)}
						onchange={() => filterState.toggleMonitor(m.id)}
					/>
					<span>{m.name}</span>
				</label>
			{/each}
		</fieldset>

		<fieldset class="filter-field">
			<legend class="filter-label">Sources</legend>
			{#each sources as s (s)}
				<label class="filter-check">
					<input
						type="checkbox"
						checked={filterState.sources().includes(s)}
						onchange={() => filterState.toggleSource(s)}
					/>
					<span>{s}</span>
				</label>
			{/each}
		</fieldset>

		<button class="filter-clear" onclick={() => filterState.clear()}>Clear filters</button>
	</div>
</Drawer>

