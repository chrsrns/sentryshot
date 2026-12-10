<script lang="ts">
	import { saveMonitor, retryRestart, computeDirtyPaths, type SaveOutcome } from "../lib/savepipeline";
	import { newApiClient } from "../lib/api/client";
	import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
	import { pushToast } from "../lib/toasts.svelte";
	import { combine, idCharset, maxLen, monitorNameChars, numberInRange, required, rtspUrl } from "../lib/validation";
	import type { Monitor } from "../lib/wire-types";
	import { snapshot } from "./snapshot";
	import CollapsibleSection from "../lib/components/CollapsibleSection.svelte";
	import DirtyBar from "../lib/components/DirtyBar.svelte";
	import FormField from "../lib/components/FormField.svelte";
	import PtzPanel from "./PtzPanel.svelte";
	import ScanWizard from "./ScanWizard.svelte";
	import { activeSections, validateSections } from "../lib/pluginapi";
	import { navigationGuard } from "../lib/navigation-guard.svelte";
	import "../plugins/thumb_scale/register";
	import "../plugins/motion/register";
	import "../plugins/object_detection/register";
	import AudioRow from "./AudioRow.svelte";

	let {
		monitorId,
		ondeleted,
	}: {
		monitorId: string;
		ondeleted: () => void;
	} = $props();

	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	// Loaded base — the server-persisted config at load time. Form state
	// is a deep copy the inputs bind into; dirty is a pure comparison.
	function loadBase(): Monitor {
		return snapshot<Monitor>(monitorsStore.monitors[monitorId]!);
	}

	let base = $state<Monitor>(loadBase());
	let form = $state<Monitor>(snapshot(base));
	let saving = $state(false);
	let savedNotRunning = $state(false);
	let confirmingDelete = $state(false);
	let rescanOpen = $state(false);
	let submitAttempted = $state(false);

	const persisted = $derived(base?.enable !== undefined && monitorId in monitorsStore.monitors);

	const dirtyPaths = $derived(computeDirtyPaths(base, form));
	const dirtyCount = $derived(dirtyPaths.length);

	// Publish navigation-guard state; cleared on unmount (keyed remount
	// per monitor means the new instance republishes immediately).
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

	// --- validation, as-you-type ---
	const rules = {
		name: combine(required(), monitorNameChars(), maxLen(64)),
		videoLength: combine(required(), numberInRange(0, 1000000)),
		mainStream: combine(required(), rtspUrl()),
		subStream: rtspUrl(),
		onvifAddr: () => undefined as string | undefined,
	};

	type FieldName = keyof typeof rules;
	let touched = $state<Record<string, boolean>>({});

	function errorFor(field: FieldName, value: string): string | undefined {
		// inline as-you-type once the field has been edited, all fields
		// after a submit attempt.
		if (!touched[field] && !submitAttempted) return undefined;
		return rules[field](value);
	}

	const fieldMeta: { key: FieldName; label: string; value: () => string }[] = [
		{ key: "name", label: "Name", value: () => form.name },
		{ key: "videoLength", label: "Video length", value: () => String(form.videoLength) },
		{ key: "mainStream", label: "Main stream", value: () => form.sourcertsp?.mainStream ?? "" },
		{ key: "subStream", label: "Sub stream", value: () => form.sourcertsp?.subStream ?? "" },
	];

	// post-submit error summary — clicking scrolls to the field.
	const errorSummary = $derived(
		submitAttempted
			? fieldMeta
					.map((f) => ({ key: f.key, label: f.label, error: rules[f.key](f.value()) }))
					.filter((r) => r.error !== undefined)
			: [],
	);

	function scrollToField(key: string) {
		document
			.querySelector(`[data-anchor="${key}"]`)
			?.scrollIntoView({ behavior: "smooth", block: "center" });
	}

	function validateAll(): boolean {
		submitAttempted = true;
		return (
			rules.name(form.name) === undefined &&
			rules.videoLength(String(form.videoLength)) === undefined &&
			rules.mainStream(form.sourcertsp?.mainStream ?? "") === undefined &&
			rules.subStream(form.sourcertsp?.subStream ?? "") === undefined
		);
	}

	// --- save state machine (diagram 1) ---
	async function save() {
		if (saving || dirtyCount === 0) return;
		if (!validateAll()) {
			pushToast("error", "fix the validation errors first");
			return;
		}
		const sectionError = validateSections(form, uiDataStore.data?.plugins ?? []);
		if (sectionError !== undefined) {
			pushToast("error", `${sectionError.plugin}: ${sectionError.error}`);
			return;
		}
		saving = true;
		savedNotRunning = false;
		try {
			const outcome: SaveOutcome = await saveMonitor(client, monitorId, form, base);
			switch (outcome.type) {
				case "saved": {
					pushToast("success", "saved, restart initiated");
					base = snapshot(form);
					monitorsStore.monitors[monitorId] = snapshot(form);
					submitAttempted = false;
					break;
				}
				case "saveError": {
					pushToast(
						"error",
						`save failed${outcome.status ? ` (${outcome.status})` : ""}: ${outcome.cause}`,
					);
					break;
				}
				case "savedNotRunning": {
					if (outcome.deleted) {
						pushToast("error", "saved, but the monitor was deleted — it is gone");
						ondeleted();
					} else {
						savedNotRunning = true;
						pushToast("error", "saved, but the restart failed — camera still runs the old config");
						base = snapshot(form);
						monitorsStore.monitors[monitorId] = snapshot(form);
					}
					break;
				}
				case "abortedDeleted": {
					pushToast("error", "this monitor was deleted elsewhere — save aborted");
					ondeleted();
					break;
				}
			}
		} finally {
			saving = false;
		}
	}

	async function retry() {
		if (saving) return;
		saving = true;
		try {
			const result = await retryRestart(client, monitorId);
			if (result === "ok") {
				savedNotRunning = false;
				pushToast("success", "restart initiated");
			} else if (result === "deleted") {
				pushToast("error", "the monitor was deleted — it is gone");
				ondeleted();
			} else {
				pushToast("error", "restart failed again");
			}
		} finally {
			saving = false;
		}
	}

	function discard() {
		form = snapshot(base);
		submitAttempted = false;
		touched = {};
	}

	// --- delete ---
	async function deleteMonitor() {
		const res = await client.delete(`api/monitor?id=${monitorId}`);
		if (res.ok) {
			pushToast("success", "monitor deleted");
			delete monitorsStore.monitors[monitorId];
			ondeleted();
		} else {
			pushToast("error", `delete failed (${res.error.status})`);
		}
		confirmingDelete = false;
	}

	// --- navigation guards ---
	$effect(() => {
		if (dirtyCount === 0) return;
		const handler = (e: BeforeUnloadEvent) => {
			e.preventDefault();
		};
		window.addEventListener("beforeunload", handler);
		return () => window.removeEventListener("beforeunload", handler);
	});

	function edit(field: FieldName) {
		touched[field] = true;
	}
</script>

{#if base}
	<div class="monitor-form" class:form-locked={saving}>
		{#if errorSummary.length > 0}
			<div class="error-summary" role="alert">
				<span>{errorSummary.length} validation error(s):</span>
				<ul>
					{#each errorSummary as row (row.key)}
						<li>
							<button type="button" class="error-summary-link" onclick={() => scrollToField(row.key)}>
								{row.label}: {row.error}
							</button>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
		<CollapsibleSection title="General" open>
			<FormField label="ID" error={undefined}>
				<input type="text" value={monitorId} disabled />
			</FormField>
			<FormField label="Name" anchor="name" error={errorFor("name", form.name)}>
				<input
					type="text"
					bind:value={form.name}
					disabled={saving}
					oninput={() => edit("name")}
				/>
			</FormField>
			<FormField label="Enable" error={undefined}>
				<input type="checkbox" bind:checked={form.enable} disabled={saving} />
			</FormField>
		</CollapsibleSection>

		<CollapsibleSection title="Source">
			<FormField label="Protocol" error={undefined}>
				<select bind:value={form.sourcertsp!.protocol} disabled={saving}>
					<option value="tcp">tcp</option>
					<option value="udp">udp</option>
				</select>
			</FormField>
			<FormField label="Main stream" anchor="mainStream" error={errorFor("mainStream", form.sourcertsp?.mainStream ?? "")}>
				<input
					type="text"
					bind:value={form.sourcertsp!.mainStream}
					disabled={saving}
					oninput={() => edit("mainStream")}
				/>
			</FormField>
			<FormField label="Sub stream" anchor="subStream" error={errorFor("subStream", form.sourcertsp?.subStream ?? "")}>
				<input
					type="text"
					bind:value={form.sourcertsp!.subStream}
					disabled={saving}
					oninput={() => edit("subStream")}
				/>
			</FormField>
		</CollapsibleSection>

		<CollapsibleSection title="Recording">
			<FormField label="Always record" error={undefined}>
				<input type="checkbox" bind:checked={form.alwaysRecord} disabled={saving} />
			</FormField>
			<FormField label="Video length (min)" anchor="videoLength" error={errorFor("videoLength", String(form.videoLength))}>
				<input
					type="number"
					bind:value={form.videoLength}
					disabled={saving}
					oninput={() => edit("videoLength")}
				/>
			</FormField>
		</CollapsibleSection>

		<CollapsibleSection title="PTZ">
			<FormField label="Enable" error={undefined}>
				<input type="checkbox" bind:checked={form.ptz.enable} disabled={saving} />
			</FormField>
			<FormField label="ONVIF address" anchor="onvifAddr" error={errorFor("onvifAddr", form.ptz.onvifAddr)}>
				<input
					type="text"
					bind:value={form.ptz.onvifAddr}
					disabled={saving}
					oninput={() => edit("onvifAddr")}
				/>
			</FormField>
			{#if form.ptz.enable && persisted}
				<PtzPanel {monitorId} disabled={saving} />
			{/if}
		</CollapsibleSection>

		<CollapsibleSection title="Audio">
			<FormField label="Enable" error={undefined}>
				<input
					type="checkbox"
					checked={form.audio?.enable ?? false}
					disabled={saving}
					onchange={(e) => {
						form.audio = { ...(form.audio ?? {}), enable: e.currentTarget.checked };
					}}
				/>
			</FormField>
			{#if base.audio?.enable === true && persisted}
				<AudioRow {monitorId} disabled={saving} />
			{/if}
		</CollapsibleSection>

		<CollapsibleSection title="Detection">
			<div class="detection-host">
				{#each activeSections(uiDataStore.data?.plugins ?? []) as section (section.plugin)}
					{@const SectionComponent = section.component}
					<CollapsibleSection title={section.title}>
						<SectionComponent {form} disabled={saving} />
					</CollapsibleSection>
				{/each}
			</div>
		</CollapsibleSection>

		{#if rescanOpen}
			<ScanWizard
				mode="rescan"
				{monitorId}
				onclose={() => (rescanOpen = false)}
				oncreated={() => {}}
				onpatch={(patch) => {
					const p = patch as {
						sourcertsp?: Monitor["sourcertsp"];
						audio?: Monitor["audio"];
						ptz?: Monitor["ptz"];
					};
					if (p.sourcertsp !== undefined) form.sourcertsp = p.sourcertsp;
					if (p.audio !== undefined) form.audio = { ...(form.audio ?? {}), ...p.audio };
					if (p.ptz !== undefined) form.ptz = { ...form.ptz, ...p.ptz };
				}}
			/>
		{/if}
		<div class="form-footer">
			<button
				type="button"
				class="rescan-monitor"
				disabled={saving || dirtyCount > 0}
				title={dirtyCount > 0 ? "save or discard changes first" : ""}
				onclick={() => (rescanOpen = true)}
			>
				Rescan
			</button>
			{#if savedNotRunning}
				<button type="button" class="retry-restart" onclick={retry} disabled={saving}>
					Retry restart
				</button>
			{/if}
			{#if confirmingDelete}
				<span class="delete-confirm">
					Delete this monitor?
					<button type="button" onclick={deleteMonitor} disabled={saving}>confirm</button>
					<button type="button" onclick={() => (confirmingDelete = false)}>cancel</button>
				</span>
			{:else}
				<button type="button" class="delete-monitor" onclick={() => (confirmingDelete = true)} disabled={saving}>
					Delete
				</button>
			{/if}
		</div>

		<DirtyBar count={dirtyCount} disabled={saving} onsave={save} ondiscard={discard} />
	</div>
{/if}
