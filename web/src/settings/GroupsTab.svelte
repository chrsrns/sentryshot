<script lang="ts">
	// Groups tab — master-detail. Save re-fetches the full map and
	// rebuilds onto the fresh base (see groups.ts); an edited group
	// absent from fresh means concurrent deletion — abort, never
	// resurrect.
	import { newApiClient } from "../lib/api/client";
	import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
	import { pushToast } from "../lib/toasts.svelte";
	import { rebuildGroupMap } from "./groups";
	import type { MonitorGroup, MonitorGroupMap } from "../lib/wire-types";
	import { snapshot } from "./snapshot";
	import DirtyBar from "../lib/components/DirtyBar.svelte";
	import CollapsibleSection from "../lib/components/CollapsibleSection.svelte";

	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	let loaded = $state<MonitorGroupMap>(snapshot(uiDataStore.data?.monitorGroups ?? {}));
	let working = $state<MonitorGroupMap>(snapshot(loaded));
	let selected = $state<string | undefined>(undefined);
	let saving = $state(false);
	let confirmingDelete = $state<string | undefined>(undefined);
	let newGroupId = $state("");
	let newGroupName = $state("");

	const sortedRows = $derived(
		Object.values(working).sort((a, b) => a.name.localeCompare(b.name)),
	);
	const sortedMonitors = $derived(
		Object.values(monitorsStore.monitors).sort((a, b) => a.name.localeCompare(b.name)),
	);

	const dirty = $derived(JSON.stringify(working) !== JSON.stringify(loaded));
	const dirtyCount = $derived(dirty ? 1 : 0);

	async function save() {
		if (saving || !dirty) return;
		saving = true;
		try {
			const fresh = await client.get<MonitorGroupMap>("api/monitor-groups");
			if (!fresh.ok) {
				pushToast("error", `save failed — could not fetch fresh state (${fresh.error.status})`);
				return;
			}
			const result = rebuildGroupMap(loaded, working, fresh.data);
			if (result.type === "aborted") {
				pushToast(
					"error",
					`group "${result.groupId}" was deleted elsewhere — save aborted`,
				);
				return;
			}
			const put = await client.put("api/monitor-groups", result.map);
			if (!put.ok) {
				pushToast("error", `save failed (${put.error.status})`);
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
		working[newGroupId] = { id: newGroupId, name: newGroupName || newGroupId, monitors: {} };
		selected = newGroupId;
		newGroupId = "";
		newGroupName = "";
	}

	function deleteGroup(id: string) {
		delete working[id];
		if (selected === id) selected = undefined;
		confirmingDelete = undefined;
	}

	function toggleMonitor(group: MonitorGroup, monitorId: string) {
		const monitors = { ...group.monitors };
		if (monitors[monitorId]) {
			delete monitors[monitorId];
		} else {
			monitors[monitorId] = true;
		}
		group.monitors = monitors;
	}
</script>

<div class="master-detail">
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
						class:selected={selected === group.id}
						onclick={() => (selected = group.id)}
					>
						<span class="row-name">{group.name}</span>
						<span class="badge">{Object.keys(group.monitors).length} monitors</span>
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
							checked={group.monitors[monitor.id] === true}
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
