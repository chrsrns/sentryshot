<script lang="ts">
	// Object detection section — detector list fetched live from the
	// plugin endpoint when active (never asset-injected), thresholds per
	// detector label, crop and mask editing over the feed preview.
	import type { SectionProps } from "../../lib/pluginapi";
	import { newApiClient } from "../../lib/api/client";
	import { uiDataStore } from "../../lib/state/stores.svelte";
	import PolygonEditor from "../../lib/components/PolygonEditor.svelte";
	import VideoPreview from "../../lib/components/VideoPreview.svelte";
	import { odDefaults, patchOdConfig, type OdConfig } from "./odlib";

	let { form, disabled }: SectionProps = $props();
	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	type DetectorMap = Record<string, { width?: number; height?: number; labels?: string[] }>;

	let detectors = $state<DetectorMap | undefined>(undefined);
	let detectorsError = $state<string | undefined>(undefined);

	$effect(() => {
		void (async () => {
			const res = await client.get<DetectorMap>("api/object-detection/detectors");
			if (res.ok) {
				detectors = res.data;
			} else {
				detectorsError = `detector list failed (${res.error.status})`;
			}
		})();
	});

	function readOd(): OdConfig {
		const existing = form.objectDetection as OdConfig | undefined;
		if (existing !== undefined) return existing;
		const names = Object.keys(detectors ?? {});
		return odDefaults(names.at(-1) ?? "");
	}

	let od = $derived(readOd());

	function update(patch: object) {
		form.objectDetection = patchOdConfig(readOd(), patch);
	}

	const detectorNames = $derived(Object.keys(detectors ?? {}));
	const labels = $derived(detectors?.[od.detectorName]?.labels ?? []);
	const monitorId = $derived(form.id);
	const hasSub = $derived(uiDataStore.data?.monitorsInfo?.[monitorId]?.hasSubStream === true);

	const maskArea = $derived(((od.mask as { area?: [number, number][] }).area ?? []) as [number, number][]);
	const maskEnabled = $derived((od.mask as { enable?: boolean }).enable === true);

	function setMaskArea(area: [number, number][]) {
		update({ mask: { ...(od.mask as object), area } });
	}

	function setThreshold(label: string, value: number) {
		update({ thresholds: { ...(od.thresholds as object), [label]: value } });
	}
</script>

<div class="od-section">
	{#if detectorsError}
		<div class="od-error">{detectorsError}</div>
	{:else if detectors === undefined}
		<div class="od-loading">loading detectors…</div>
	{:else}
		<label>
			<input
				type="checkbox"
				checked={od.enable}
				{disabled}
				onchange={(e) => update({ enable: e.currentTarget.checked })}
			/>
			Enable object detection
		</label>
		<label>
			Detector
			<select
				value={od.detectorName}
				{disabled}
				onchange={(e) => update({ detectorName: e.currentTarget.value })}
			>
				{#each detectorNames as name (name)}
					<option value={name}>{name}</option>
				{/each}
			</select>
		</label>
		<label>
			Feed rate (fps)
			<input
				type="number"
				min="0"
				step="0.1"
				value={od.feedRate}
				{disabled}
				oninput={(e) => update({ feedRate: Number(e.currentTarget.value) })}
			/>
		</label>
		<label>
			Trigger duration (sec)
			<input
				type="number"
				value={od.duration}
				{disabled}
				oninput={(e) => update({ duration: Number(e.currentTarget.value) })}
			/>
		</label>
		<label>
			<input
				type="checkbox"
				checked={od.useSubStream}
				{disabled}
				onchange={(e) => update({ useSubStream: e.currentTarget.checked })}
			/>
			Use sub stream
		</label>

		{#if od.enable}
			<div class="od-thresholds">
				{#each labels as label, i (i)}
					<label>
						{label} threshold
						<input
							type="number"
							min="0"
							max="100"
							value={(od.thresholds as Record<string, number>)[String(i)] ?? 0}
							{disabled}
							oninput={(e) => setThreshold(String(i), Number(e.currentTarget.value))}
						/>
					</label>
				{/each}
			</div>
			<label>
				<input
					type="checkbox"
					checked={maskEnabled}
					{disabled}
					onchange={(e) => update({ mask: { ...(od.mask as object), enable: e.currentTarget.checked } })}
				/>
				mask enabled
			</label>
			{#if maskEnabled}
				<div class="zone-preview">
					<VideoPreview {monitorId} preferLowRes={hasSub && od.useSubStream} />
					<div class="zone-overlay">
						<PolygonEditor points={maskArea} color="cyan" {disabled} onchange={setMaskArea} />
					</div>
				</div>
			{/if}
		{/if}
	{/if}
</div>
