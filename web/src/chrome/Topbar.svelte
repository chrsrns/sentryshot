<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import type { UiData } from "../lib/wire-types";
	import { tooltip } from "../lib/tooltip";
	import type { SidebarModeMachine } from "./sidebarmode.svelte";
	import type { OptionsRegistry } from "./options-registry.svelte";
	import OptionsMenu from "./OptionsMenu.svelte";

	interface Props {
		uiData: UiData;
		machine: SidebarModeMachine;
		registry: OptionsRegistry;
	}

	let { uiData, machine, registry }: Props = $props();
	const mode = $derived(machine.mode());
	const wide = $derived(machine.isWide());

	const pageNames: Record<string, string> = {
		live: "Live",
		recordings: "Recordings",
		settings: "Settings",
		logs: "Logs",
	};
</script>

<header class="chrome-topbar">
	{#if !wide}
		<button
			class="chrome-topbar-btn"
			aria-label="Open navigation"
			use:tooltip={"Open navigation"}
			onclick={(e) => machine.openOverlay(e.currentTarget)}
		>
			<img class="icon-filter" src="assets/icons/feather/menu.svg" alt="" />
		</button>
	{:else}
		<button
			class="chrome-topbar-btn"
			aria-label={mode === "rail" ? "Expand sidebar" : "Collapse sidebar"}
			use:tooltip={mode === "rail" ? "Expand sidebar" : "Collapse sidebar"}
			onclick={() => (mode === "rail" ? machine.expand() : machine.collapse())}
		>
			<img class="icon-filter" src="assets/icons/feather/menu.svg" alt="" />
		</button>
	{/if}
	{#if !wide}
		<h1 class="chrome-topbar-page">{pageNames[uiData.currentPage] ?? uiData.currentPage}</h1>
	{/if}
	<OptionsMenu {registry} page={uiData.currentPage} coarse={machine.coarse() || !wide} />
</header>
