<script lang="ts">
	// Settings page shell — top-level tabs Monitors | Groups | Accounts.
	// Admin-gated: non-admin renders a notice, never a partial UI.
	import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
	import { newApiClient } from "../lib/api/client";
	import MonitorsTab from "./MonitorsTab.svelte";
	import ScanWizard from "./ScanWizard.svelte";
	import GroupsTab from "./GroupsTab.svelte";
	import AccountsTab from "./AccountsTab.svelte";
	import ConfirmNavigation from "../lib/ConfirmNavigation.svelte";
	import { checkNavigation } from "../lib/navigation-guard.svelte";
	import { pushToast } from "../lib/toasts.svelte";
	import { onMount } from "svelte";
	import {
		observeLaneWidth,
		watchCoarsePointer,
		laneMode,
		coarsePointer,
	} from "../lib/lanewidth.svelte";
	import {
		installPopstateRouter,
		onLaneMode,
		clearDetail,
		activeSession,
		tabCallbacks,
		anySelection,
	} from "../lib/narrowhistory.svelte";
	import BackDecisionHost from "../lib/components/BackDecisionHost.svelte";
	import Toasts from "../lib/components/Toasts.svelte";

	type Tab = "monitors" | "groups" | "accounts";
	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");
	let tab = $state<Tab>("monitors");
	let selectedMonitor = $state<string | undefined>(undefined);

	const isAdmin = $derived(uiDataStore.data?.isAdmin ?? false);

	let wizardOpen = $state(false);
	let rescanTarget = $state<string | undefined>(undefined);

	let pendingTab = $state<Tab | undefined>(undefined);

	let rootEl: HTMLDivElement | undefined = $state(undefined);
	onMount(() => {
		if (!rootEl) return;
		const stopWidth = observeLaneWidth(rootEl, (m) => onLaneMode(m));
		const stopCoarse = watchCoarsePointer();
		const stopRouter = installPopstateRouter({
			guard: () => checkNavigation(),
			selectEntity: (t, entity) => {
				tab = t;
				tabCallbacks(t)?.select(entity);
			},
			clearSelection: (t) => tabCallbacks(t)?.clear(),
			resetWorking: (t) => tabCallbacks(t)?.resetWorking(),
			currentSelection: () => anySelection(),
			onBlocked: () => pushToast("error", "save in flight — wait for it to finish"),
		});
		return () => {
			stopWidth();
			stopCoarse();
			stopRouter();
		};
	});

	function tryTabSwitch(t: Tab) {
		if (t === tab) return;
		const decision = checkNavigation();
		if (decision === "allow") {
			if (activeSession.current !== undefined) clearDetail({ consumeEntry: true });
			selectedMonitor = undefined;
			tab = t;
		} else if (decision === "blocked-saving") {
			pushToast("error", "save in flight — wait for it to finish");
		} else {
			pendingTab = t;
		}
	}

	function addMonitor() {
		selectedMonitor = undefined;
		rescanTarget = undefined;
		wizardOpen = true;
	}

	async function oncreated(id: string) {
		// Reload monitors so the new one appears in the list — and only
		// select once the store actually holds it. Selecting first mounts
		// the form on an undefined monitor (snapshot JSON.parse crash).
		const res = await client.get<Record<string, never>>("api/monitors");
		if (res.ok) monitorsStore.monitors = res.data;
		if (monitorsStore.monitors[id] !== undefined) {
			selectedMonitor = id;
		}
	}
</script>

{#if !isAdmin}
	<div class="admin-required">settings require an admin account</div>
{:else}
<div
	class="settings-app"
	class:lane-narrow={laneMode.current === "narrow"}
	class:lane-medium={laneMode.current === "medium"}
	class:lane-wide={laneMode.current === "wide"}
	class:lane-touch={coarsePointer.current}
	bind:this={rootEl}
>
	<nav class="settings-tabs" aria-label="settings categories">
		{#each ["monitors", "groups", "accounts"] as const as t (t)}
			<button
				type="button"
				class="settings-tab"
				class:tab-active={tab === t}
				onclick={() => tryTabSwitch(t)}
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
	{#if pendingTab !== undefined}
		<ConfirmNavigation
			ondiscard={() => {
				if (activeSession.current !== undefined) clearDetail({ consumeEntry: true });
				selectedMonitor = undefined;
				tab = pendingTab!;
				pendingTab = undefined;
			}}
			onstay={() => (pendingTab = undefined)}
		/>
	{/if}
	<BackDecisionHost />
	{#if wizardOpen}
		<ScanWizard
			mode={rescanTarget === undefined ? "create" : "rescan"}
			monitorId={rescanTarget}
			onclose={() => (wizardOpen = false)}
			{oncreated}
		/>
	{/if}
	<Toasts />
</div>
{/if}
