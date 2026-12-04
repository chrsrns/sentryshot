<script lang="ts">
	// Settings page shell — top-level tabs Monitors | Groups | Accounts.
	// Admin-gated: non-admin renders a notice, never a partial UI.
	import { uiDataStore } from "../lib/state/stores.svelte";
	import MonitorsTab from "./MonitorsTab.svelte";
	import Toasts from "../lib/components/Toasts.svelte";

	type Tab = "monitors" | "groups" | "accounts";
	let tab = $state<Tab>("monitors");
	let selectedMonitor = $state<string | undefined>(undefined);

	const isAdmin = $derived(uiDataStore.data?.isAdmin ?? false);

	function addMonitor() {
		// scan-wizard entry lands in the wizard task.
		selectedMonitor = undefined;
	}
</script>

{#if !isAdmin}
	<div class="admin-required">settings require an admin account</div>
{:else}
	<nav class="settings-tabs" aria-label="settings categories">
		{#each ["monitors", "groups", "accounts"] as t (t)}
			<button
				type="button"
				class="settings-tab"
				class:tab-active={tab === t}
				onclick={() => (tab = t)}
			>
				{t}
			</button>
		{/each}
	</nav>
	{#if tab === "monitors"}
		<MonitorsTab bind:selected={selectedMonitor} onadd={addMonitor} />
	{:else if tab === "groups"}
		<div class="tab-placeholder">groups</div>
	{:else}
		<div class="tab-placeholder">accounts</div>
	{/if}
	<Toasts />
{/if}
