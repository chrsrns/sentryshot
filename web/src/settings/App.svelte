<script lang="ts">
	// Settings page shell — top-level tabs Monitors | Groups | Accounts.
	// Admin-gated: non-admin renders a notice, never a partial UI.
	import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
	import { newApiClient } from "../lib/api/client";
	import MonitorsTab from "./MonitorsTab.svelte";
	import ScanWizard from "./ScanWizard.svelte";
	import GroupsTab from "./GroupsTab.svelte";
	import AccountsTab from "./AccountsTab.svelte";
	import Toasts from "../lib/components/Toasts.svelte";

	type Tab = "monitors" | "groups" | "accounts";
	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");
	let tab = $state<Tab>("monitors");
	let selectedMonitor = $state<string | undefined>(undefined);

	const isAdmin = $derived(uiDataStore.data?.isAdmin ?? false);

	let wizardOpen = $state(false);
	let rescanTarget = $state<string | undefined>(undefined);

	function addMonitor() {
		selectedMonitor = undefined;
		rescanTarget = undefined;
		wizardOpen = true;
	}

	function oncreated(id: string) {
		// reload monitors so the new one appears in the list.
		void client.get<Record<string, never>>("api/monitors").then((res) => {
			if (res.ok) monitorsStore.monitors = res.data;
		});
		selectedMonitor = id;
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
		<GroupsTab />
	{:else}
		<AccountsTab />
	{/if}
	{#if wizardOpen}
		<ScanWizard
			mode={rescanTarget === undefined ? "create" : "rescan"}
			monitorId={rescanTarget}
			onclose={() => (wizardOpen = false)}
			{oncreated}
		/>
	{/if}
	<Toasts />
{/if}
