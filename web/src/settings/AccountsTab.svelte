<script lang="ts">
	// Accounts tab — master-detail, sorted by username. Saves are
	// per-account conditional PUTs: edits carry expect=update so a
	// concurrent deletion 409s instead of silently re-creating, creates
	// carry expect=create. An empty password is stripped — it never
	// overwrites the stored hash.
	import { newApiClient } from "../lib/api/client";
	import { uiDataStore } from "../lib/state/stores.svelte";
	import { pushToast } from "../lib/toasts.svelte";
	import { snapshot } from "./snapshot";
	import type { AccountMap } from "../lib/wire-types";
	import DirtyBar from "../lib/components/DirtyBar.svelte";
	import { navigationGuard, checkNavigation } from "../lib/navigation-guard.svelte";
	import { usernameChars } from "../lib/validation";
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

	interface WorkingAccount {
		id: string;
		username: string;
		isAdmin: boolean;
		password: string;
		isNew: boolean;
	}

	function toWorking(map: AccountMap): Record<string, WorkingAccount> {
		return Object.fromEntries(
			Object.entries(map).map(([id, a]) => [
				id,
				{ id, username: a.username, isAdmin: a.isAdmin, password: "", isNew: false },
			]),
		);
	}

	let loaded = $state<AccountMap>({});
	let working = $state<Record<string, WorkingAccount>>({});
	let loadError = $state<string | undefined>(undefined);
	let initialLoaded = $state(false);

	// Initial load only — re-fetching later would clobber unsaved edits,
	// and the conditional PUTs already guard concurrency server-side.
	async function load() {
		const res = await client.get<AccountMap>("api/accounts");
		if (res.ok) {
			loaded = res.data;
			working = toWorking(snapshot(res.data));
			loadError = undefined;
		} else {
			loadError = `failed to load accounts (${res.error.status})`;
		}
		initialLoaded = true;
	}

	$effect(() => {
		void load();
	});
	let selected = $state<string | undefined>(undefined);
	let saving = $state(false);
	let confirmingDelete = $state<string | undefined>(undefined);
	let newUsername = $state("");
	let newId = $state("");

	const hasSelection = $derived(selected !== undefined && working[selected] !== undefined);

	onMount(() =>
		registerTab("accounts", {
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
			enterDetail({ tab: "accounts", entity: selected });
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
			requestDecision("accounts", selected);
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
		Object.values(working).sort((a, b) => (a.username > b.username ? 1 : -1)),
	);

	function accountDirty(w: WorkingAccount): boolean {
		if (w.isNew) return true;
		const base = loaded[w.id];
		if (base === undefined) return true;
		return w.username !== base.username || w.isAdmin !== base.isAdmin || w.password !== "";
	}

	const dirtyCount = $derived(Object.values(working).filter(accountDirty).length);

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


	async function saveOne(w: WorkingAccount): Promise<boolean> {
		const body: Record<string, unknown> = {
			id: w.id,
			username: w.username,
			isAdmin: w.isAdmin,
		};
		// empty password stripped — never overwrites the stored hash.
		if (w.password !== "") body.plainPassword = w.password;
		const expect = w.isNew ? "create" : "update";
		const res = await client.put(`api/account?expect=${expect}`, body);
		if (!res.ok) {
			pushToast(
				"error",
				res.error.status === 409
					? w.isNew
						? `account "${w.id}" already exists`
						: `account "${w.username}" was deleted elsewhere — save aborted`
					: `save failed (${res.error.status})${res.error.body ? ` — ${res.error.body}` : ""}`,
			);
			return false;
		}
		return true;
	}

	async function save() {
		if (saving || dirtyCount === 0) return;
		const missingPassword = Object.values(working).filter(
			(w) => accountDirty(w) && w.isNew && w.password === "",
		);
		if (missingPassword.length > 0) {
			pushToast(
				"error",
				`password required for new account(s): ${missingPassword.map((w) => w.username).join(", ")}`,
			);
			return;
		}
		saving = true;
		try {
			for (const w of Object.values(working).filter(accountDirty)) {
				if (!(await saveOne(w))) return;
				if (loaded[w.id] !== undefined) {
					loaded[w.id] = { id: w.id, username: w.username, isAdmin: w.isAdmin };
				} else {
					loaded[w.id] = { id: w.id, username: w.username, isAdmin: w.isAdmin };
				}
				w.isNew = false;
				w.password = "";
			}
			pushToast("success", "accounts saved");
		} finally {
			saving = false;
		}
	}

	function discard() {
		working = toWorking(snapshot(loaded));
	}

	function randomId(length: number): string {
		const charSet = "23456789abcdefghjkmnpqrstuvwxyz";
		const values = new Uint32Array(length);
		crypto.getRandomValues(values);
		let out = "";
		for (const v of values) out += charSet.charAt(v! % charSet.length);
		return out;
	}

	function createAccount() {
		if (!newUsername) return;
		const id = randomId(16);
		working[id] = { id, username: newUsername, isAdmin: false, password: "", isNew: true };
		selected = id;
		newUsername = "";
	}

	async function deleteAccount(id: string) {
		const res = await client.delete(`api/account?id=${id}`);
		if (!res.ok) {
			pushToast("error", `delete failed (${res.error.status})`);
			confirmingDelete = undefined;
			return;
		}
		pushToast("success", "account deleted");
		invalidateDetail("delete");
		delete working[id];
		delete loaded[id];
		if (selected === id) selected = undefined;
		confirmingDelete = undefined;
	}
</script>

{#if loadError}
	<div class="accounts-error">{loadError}</div>
{/if}
<div class="master-detail" class:has-selection={hasSelection}>
	<div class="master-pane">
		<div class="master-toolbar">
			<input type="text" placeholder="new username" bind:value={newUsername} disabled={!initialLoaded} />
			<button type="button" class="account-add" onclick={createAccount} disabled={!initialLoaded}>+ Add</button>
		</div>
		<ul class="master-list">
			{#each sortedRows as account (account.id)}
				<li>
					<button
						type="button"
						class="master-row"
						data-entity={account.id}
						class:selected={selected === account.id}
						aria-current={selected === account.id ? "page" : undefined}
						onclick={() => (selected = account.id)}
					>
						<span class="row-name">{account.username}</span>
						{#if account.isAdmin}
							<span class="badge badge-admin">admin</span>
						{/if}
					</button>
				</li>
			{/each}
		</ul>
	</div>
	<div class="detail-pane">
		{#if !selected}
			<div class="detail-empty">select an account</div>
		{:else if working[selected]}
			{@const account = working[selected]!}
			<DetailHeader onback={backToList} />
			<label>
				username
				<input type="text" bind:value={account.username} disabled={saving} aria-invalid={usernameChars()(account.username) !== undefined} />
			</label>
			{@const usernameError = usernameChars()(account.username)}
			{#if usernameError}
				<div class="form-error">{usernameError}</div>
			{/if}
			<label>
				<input type="checkbox" bind:checked={account.isAdmin} disabled={saving} /> admin
			</label>
			<label>
				password
				<input
					type="password"
					placeholder={account.isNew ? "required" : "empty keeps current"}
					bind:value={account.password}
					disabled={saving}
				/>
			</label>
			<div class="form-footer">
				{#if confirmingDelete === selected}
					<span class="delete-confirm">
						Delete this account?
						<button type="button" onclick={() => deleteAccount(selected!)}>confirm</button>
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
