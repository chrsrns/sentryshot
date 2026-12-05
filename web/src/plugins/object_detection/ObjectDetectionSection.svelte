<script lang="ts">
	// Object detection section — detector list fetched live from the
	// plugin endpoint when active (never asset-injected), thresholds per
	// detector label, crop and mask editing over the feed preview.
	import type { SectionProps } from "../../lib/pluginapi";
	import { newApiClient } from "../../lib/api/client";
	import { uiDataStore } from "../../lib/state/stores.svelte";
	import PolygonEditor from "../../lib/components/PolygonEditor.svelte";
	import VideoPreview from "../../lib/components/VideoPreview.svelte";
	import {
		odDefaults,
		patchOdConfig,
		clampCrop,
		cropToWire,
		cropFromWire,
		type OdConfig,
		type CropEditor,
	} from "./odlib";

	let { form, disabled }: SectionProps = $props();
	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	type DetectorMap = Record<string, { width?: number; height?: number; labels?: string[] }>;

	let detectors = $state<DetectorMap | undefined>(undefined);
	let detectorsError = $state<string | undefined>(undefined);

	$effect(() => {
		void (async () => {
			// route_admin layers CSRF on every method including GET.
			const res = await client.get<DetectorMap>("api/object-detection/detectors", { csrf: true });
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

	// Crop editor state — wire values are millionths; editor works in
	// percent, clamped per vanilla.
	const cropEditor = $derived(cropFromWire(od.crop as Record<string, unknown>));

	function setCrop(patch: Partial<CropEditor>) {
		// Read the live wire value, not the derived — successive edits in
		// the same flush would otherwise clobber each other.
		const current = readOd().crop as Record<string, unknown>;
		const next = clampCrop({ ...cropFromWire(current), ...patch });
		update({ crop: cropToWire(next, current) });
	}

	const cropPath = $derived.by(() => {
		const { x, y, size } = cropEditor;
		return (
			"m 0 0 L 100 0 L 100 100 L 0 100 L 0 0" +
			` M ${x} ${y} L ${x + size} ${y} L ${x + size} ${y + size} L ${x} ${y + size} L ${x} ${y}`
		);
	});

	// mask precision controls — same contract as the motion zone editor.
	let maskStep = $state(4);
	let maskVertex = $state(0);

	function setMaskVertexXY(axis: "x" | "y", raw: string) {
		if (maskArea.length === 0) return;
		const v = Math.min(100, Math.max(0, Number(raw) || 0));
		const index = Math.min(maskVertex, maskArea.length - 1);
		const next = maskArea.map((pt, i) =>
			i === index ? ((axis === "x" ? [v, pt[1]] : [pt[0], v]) as [number, number]) : pt,
		);
		setMaskArea(next);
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
							value={(od.thresholds as Record<string, number>)[label] ?? 0}
							{disabled}
							oninput={(e) => setThreshold(label, Number(e.currentTarget.value))}
						/>
					</label>
				{/each}
			</div>
			<div class="crop-editor">
				<div class="zone-preview">
					<VideoPreview {monitorId} preferLowRes={hasSub && od.useSubStream} />
					<svg
						class="crop-overlay"
						viewBox="0 0 100 100"
						preserveAspectRatio="none"
						style="position: absolute; top: 0; width: 100%; height: 100%; opacity: 0.7;"
					>
						<path fill-rule="evenodd" d={cropPath} />
					</svg>
				</div>
				<div class="crop-inputs">
					<label>X<input class="crop-x" type="number" min="0" max="99" value={cropEditor.x} {disabled}
						onchange={(e) => setCrop({ x: Number(e.currentTarget.value) })} /></label>
					<label>Y<input class="crop-y" type="number" min="0" max="99" value={cropEditor.y} {disabled}
						onchange={(e) => setCrop({ y: Number(e.currentTarget.value) })} /></label>
					<label>size<input class="crop-size" type="number" min="1" max="100" value={cropEditor.size} {disabled}
						onchange={(e) => setCrop({ size: Number(e.currentTarget.value) })} /></label>
				</div>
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
						<PolygonEditor
							points={maskArea}
							color="cyan"
							{disabled}
							stepSize={maskStep}
							onchange={setMaskArea}
							onselect={(v) => (maskVertex = v)}
						/>
					</div>
				</div>
				<div class="zone-step-row">
					{#each [1, 4, 10, 20] as size (size)}
						<button
							type="button"
							class:step-selected={maskStep === size}
							{disabled}
							onclick={() => (maskStep = size)}>{size}x</button
						>
					{/each}
					<span class="zone-xy-inputs">
						<input
							type="number"
							class="xy-x"
							min="0"
							max="100"
							{disabled}
							value={maskArea[Math.min(maskVertex, Math.max(0, maskArea.length - 1))]?.[0] ?? 0}
							onchange={(e) => setMaskVertexXY("x", e.currentTarget.value)}
						/>
						<input
							type="number"
							class="xy-y"
							min="0"
							max="100"
							{disabled}
							value={maskArea[Math.min(maskVertex, Math.max(0, maskArea.length - 1))]?.[1] ?? 0}
							onchange={(e) => setMaskVertexXY("y", e.currentTarget.value)}
						/>
					</span>
				</div>
			{/if}
		{/if}
	{/if}
</div>
