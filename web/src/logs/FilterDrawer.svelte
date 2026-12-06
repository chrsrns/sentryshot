<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import Drawer from "../lib/Drawer.svelte";
	import type { FilterState } from "./filterstate.svelte";

	interface Props {
		open: boolean;
		filterState: FilterState;
		monitors: Array<{ id: string; name: string }>;
		sources: string[];
		onclose: () => void;
	}

	let { open, filterState, monitors, sources, onclose }: Props = $props();
</script>

<Drawer {open} side="right" label="Log filters" {onclose}>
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

<style>
	.filter-drawer {
		padding: calc(var(--scale, 1) * 1rem);
		display: flex;
		flex-direction: column;
		gap: calc(var(--scale, 1) * 1rem);
		color: var(--color-text, white);
	}

	.filter-heading {
		margin: 0;
		font-size: calc(var(--scale, 1) * 1.5rem);
	}

	.filter-field {
		display: flex;
		flex-direction: column;
		gap: calc(var(--scale, 1) * 0.5rem);
		border: none;
		padding: 0;
		margin: 0;
	}

	.filter-label {
		font-size: calc(var(--scale, 1) * 1.1rem);
		opacity: 0.8;
	}

	.filter-select {
		background: var(--color2);
		color: var(--color-text, white);
		border: 1px solid var(--color3, #444);
		border-radius: var(--radius-lg, 4px);
		padding: calc(var(--scale, 1) * 0.5rem);
		font-size: calc(var(--scale, 1) * 1rem);
		min-height: 44px;
	}

	.filter-check {
		display: flex;
		align-items: center;
		gap: calc(var(--scale, 1) * 0.5rem);
		min-height: 44px;
		cursor: pointer;
	}

	.filter-check input {
		width: calc(var(--scale, 1) * 1.25rem);
		height: calc(var(--scale, 1) * 1.25rem);
		accent-color: var(--color2);
	}

	.filter-clear {
		background: var(--color2);
		color: var(--color-text, white);
		border: none;
		border-radius: var(--radius-lg, 4px);
		padding: calc(var(--scale, 1) * 0.5rem);
		min-height: 44px;
		cursor: pointer;
	}

	.filter-clear:hover {
		background: var(--color3);
	}
</style>
