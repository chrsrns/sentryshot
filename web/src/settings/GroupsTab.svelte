<script lang="ts">
	// Groups tab — master-detail. Save re-fetches the full map and
	// rebuilds onto the fresh base (see groups.ts); an edited group
	// absent from fresh means concurrent deletion — abort, never
	// resurrect.
	import { newApiClient } from "../lib/api/client";
	import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
	import { pushToast } from "../lib/toasts.svelte";
	import { pruneStaleMembers, rebuildGroupMap } from "./groups";
	import type { MonitorGroup, MonitorGroupMap } from "../lib/wire-types";
	import { snapshot } from "./snapshot";
	import DirtyBar from "../lib/components/DirtyBar.svelte";
	import { navigationGuard, checkNavigation } from "../lib/navigation-guard.svelte";
	import CollapsibleSection from "../lib/components/CollapsibleSection.svelte";
	import {
		enterDetail,
		clearDetail,
		invalidateDetail,
		requestDecision,
		registerTab,
	} from "../lib/narrowhistory.svelte";
	import { onMount } from "svelte";
	import DetailHeader from "../lib/components/DetailHeader.svelte";
	import { laneMode } from "../lib/lanewidth.svelte";
	import { focusDetailBack, focusMasterRow } from "../lib/focus";

	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	// prune stale member ids (deleted monitors) — picker can only render
	// existing monitors, and the save below prunes them server-side too.
	const initial = pruneStaleMembers(
		snapshot(uiDataStore.data?.monitorGroups ?? {}),
		monitorsStore.monitors,
	);
	let loaded = $state<MonitorGroupMap>(snapshot(initial));
	let working = $state<MonitorGroupMap>(snapshot(loaded));
	let selected = $state<string | undefined>(undefined);
	let saving = $state(false);
	let confirmingDelete = $state<string | undefined>(undefined);
	let newGroupId = $state("");
	let newGroupName = $state("");

	const hasSelection = $derived(selected !== undefined && working[selected] !== undefined);

	onMount(() =>
		registerTab("groups", {
			select: (entity) => {
				selected = entity;
			},
			clear: () => {
				selected = undefined;
			},
			resetWorking: () => {
				working = toWorking(snapshot(loaded));
			},
			selected: () => (hasSelection ? selected : undefined),
		}),
	);

	$effect(() => {
		if (laneMode.current === "narrow" && hasSelection && selected !== undefined) {
			enterDetail({ tab: "groups", entity: selected });
		}
	});

	$effect(() => {
		if (selected !== undefined && working[selected] === undefined) {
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
			requestDecision("groups", selected);
		}
	}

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

	const sortedRows = $derived(
		Object.values(working).sort((a, b) => a.name.localeCompare(b.name)),
	);
	const sortedMonitors = $derived(
		Object.values(monitorsStore.monitors).sort((a, b) => a.name.localeCompare(b.name)),
	);

	const dirty = $derived(JSON.stringify(working) !== JSON.stringify(loaded));
	const dirtyCount = $derived(dirty ? 1 : 0);

	// navigation guard: dirty edits survive neither tab switches nor
	// page exits without an explicit user choice.
	$effect(() => {
		navigationGuard.dirty = dirtyCount > 0;
	});
	$effect(() => {
		navigationGuard.saving = saving;
	});
	$effect(() => {
		return () => {
			navigationGuard.dirty = false;
			navigationGuard.saving = false;
		};
	});
	$effect(() => {
		if (dirtyCount === 0) return;
		const handler = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener("beforeunload", handler);
		return () => window.removeEventListener("beforeunload", handler);
	});


	async function save() {
		if (saving || !dirty) return;
		// Server-side charset rules — group ids alphanumeric-only, names
		// alphanumeric plus dash/underscore, both max 24 chars. Reject
		// client-side rather than fail the whole-map PUT on one bad row.
		for (const group of Object.values(working)) {
			if (!/^[a-zA-Z0-9]{1,24}$/.test(group.id)) {
				pushToast("error", `group id "${group.id}" — alphanumeric only, max 24 chars`);
				return;
			}
			if (!/^[a-zA-Z0-9_-]{1,24}$/.test(group.name)) {
				pushToast(
					"error",
					`group name "${group.name}" — letters, digits, dash, underscore only, max 24 chars`,
				);
				return;
			}
		}
		saving = true;
		try {
			const fresh = await client.get<MonitorGroupMap>("api/monitor-groups");
			if (!fresh.ok) {
				pushToast("error", `save failed — could not fetch fresh state (${fresh.error.status})`);
				return;
			}
			const result = rebuildGroupMap(loaded, working, fresh.data);
			if (result.type === "ok") {
				result.map = pruneStaleMembers(result.map, monitorsStore.monitors);
			}
			if (result.type === "aborted") {
				pushToast(
					"error",
					`group "${result.groupId}" was deleted elsewhere — save aborted`,
				);
				return;
			}
			const put = await client.put("api/monitor-groups", result.map);
			if (!put.ok) {
				pushToast("error", `save failed (${put.error.status})${put.error.body ? ` — ${put.error.body}` : ""}`);
				return;
			}
			pushToast("success", "groups saved");
			loaded = snapshot(result.map);
			working = snapshot(result.map);
		} finally {
			saving = false;
		}
	}

	function discard() {
		working = snapshot(loaded);
	}

	function createGroup() {
		if (!newGroupId || working[newGroupId] !== undefined) return;
		working[newGroupId] = { id: newGroupId, name: newGroupName || newGroupId, monitors: [] };
		selected = newGroupId;
		newGroupId = "";
		newGroupName = "";
	}

	function deleteGroup(id: string) {
		invalidateDetail("delete");
		delete working[id];
		if (selected === id) selected = undefined;
		confirmingDelete = undefined;
	}

	function toggleMonitor(group: MonitorGroup, monitorId: string) {
		group.monitors = group.monitors.includes(monitorId)
			? group.monitors.filter((id) => id !== monitorId)
			: [...group.monitors, monitorId];
	}
</script>

<div class="master-detail" class:has-selection={hasSelection}>
	<div class="master-pane">
		<div class="master-toolbar">
			<input type="text" placeholder="new group id" bind:value={newGroupId} />
			<input type="text" placeholder="name" bind:value={newGroupName} />
			<button type="button" class="group-add" onclick={createGroup}>+ Add</button>
		</div>
		<ul class="master-list">
			{#each sortedRows as group (group.id)}
				<li>
					<button
						type="button"
						class="master-row"
						data-entity={group.id}
						class:selected={selected === group.id}
						aria-current={selected === group.id ? "page" : undefined}
						onclick={() => (selected = group.id)}
					>
						<span class="row-name">{group.name}</span>
						<span class="badge">{group.monitors.length} monitors</span>
					</button>
				</li>
			{/each}
		</ul>
	</div>
	<div class="detail-pane">
		{#if !selected}
			<div class="detail-empty">select a group</div>
		{:else if working[selected]}
			{@const group = working[selected]!}
			<DetailHeader onback={backToList} />
			<CollapsibleSection title="Group" open>
				<label>
					name
					<input type="text" bind:value={group.name} disabled={saving} />
				</label>
			</CollapsibleSection>
			<CollapsibleSection title="Monitors" open>
				{#each sortedMonitors as monitor (monitor.id)}
					<label class="monitor-checkbox">
						<input
							type="checkbox"
							checked={group.monitors.includes(monitor.id)}
							disabled={saving}
							onchange={() => toggleMonitor(group, monitor.id)}
						/>
						{monitor.name}
					</label>
				{/each}
			</CollapsibleSection>
			<div class="form-footer">
				{#if confirmingDelete === selected}
					<span class="delete-confirm">
						Delete this group?
						<button type="button" onclick={() => deleteGroup(selected!)}>confirm</button>
						<button type="button" onclick={() => (confirmingDelete = undefined)}>cancel</button>
					</span>
				{:else}
					<button type="button" onclick={() => (confirmingDelete = selected)}>Delete</button>
				{/if}
			</div>
		{/if}
	</div>
</div>
<DirtyBar count={dirtyCount} disabled={saving} onsave={save} ondiscard={discard} />
