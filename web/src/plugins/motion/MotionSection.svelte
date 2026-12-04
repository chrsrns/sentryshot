<script lang="ts">
	// Motion detection section — enable/feedRate/duration plus the zone
	// editor. Zones cross the wire in millionths-of-percent; the editor
	// works in percentage space. Feed preview uses the sub stream when
	// the monitor has one.
	import type { SectionProps } from "../../lib/pluginapi";
	import { uiDataStore } from "../../lib/state/stores.svelte";
	import PolygonEditor from "../../lib/components/PolygonEditor.svelte";
	import VideoPreview from "../../lib/components/VideoPreview.svelte";
	import {
		defaultZone,
		denormalizeZones,
		normalizeZones,
		motionDefaults,
		type ZoneEditor,
	} from "./motionlib";

	let { form, disabled }: SectionProps = $props();

	interface MotionForm {
		enable: boolean;
		feedRate: number;
		duration: number;
		zones?: unknown;
	}

	function readMotion(): MotionForm {
		const m = (form.motion ?? motionDefaults()) as MotionForm;
		return m;
	}

	let motion = $derived(readMotion());
	let zones = $state<ZoneEditor[]>([]);
	let zonesLoaded = false;
	let selectedZone = $state(0);

	$effect(() => {
		// first render: denormalize wire zones once.
		motion;
		if (!zonesLoaded) {
			zonesLoaded = true;
			const wire = (motion.zones ?? []) as never[];
			zones = denormalizeZones(wire);
		}
	});

	function writeBack() {
		// Spread the live wire object first — unknown plugin keys
		// round-trip; the known keys overwrite them below.
		form.motion = {
			...(form.motion as object),
			enable: motion.enable,
			feedRate: motion.feedRate,
			duration: motion.duration,
			zones: normalizeZones(zones),
		};
	}

	function update(patch: Partial<MotionForm>) {
		motion = { ...motion, ...patch };
		writeBack();
	}

	function mutateZone(index: number, patch: Partial<ZoneEditor>) {
		zones = zones.map((z, i) => (i === index ? { ...z, ...patch } : z));
		writeBack();
	}

	function addZone() {
		zones = [...zones, defaultZone()];
		selectedZone = zones.length - 1;
		writeBack();
	}

	function removeZone() {
		if (zones.length <= 1) return;
		zones = zones.filter((_, i) => i !== selectedZone);
		selectedZone = Math.max(0, selectedZone - 1);
		writeBack();
	}

	const monitorId = $derived(form.id);
	const hasSub = $derived(uiDataStore.data?.monitorsInfo?.[monitorId]?.hasSubStream === true);
	const zone = $derived(zones[selectedZone]);
	const colorMap = ["red", "green", "blue", "yellow", "purple", "orange", "grey", "cyan"];
</script>

<div class="motion-section">
	<label>
		<input
			type="checkbox"
			checked={motion.enable}
			{disabled}
			onchange={(e) => update({ enable: e.currentTarget.checked })}
		/>
		Enable motion detection
	</label>
	<label>
		Feed rate (fps)
		<input
			type="number"
			value={motion.feedRate}
			{disabled}
			oninput={(e) => update({ feedRate: Number(e.currentTarget.value) })}
		/>
	</label>
	<label>
		Trigger duration (sec)
		<input
			type="number"
			value={motion.duration}
			{disabled}
			oninput={(e) => update({ duration: Number(e.currentTarget.value) })}
		/>
	</label>

	{#if motion.enable}
		<div class="zones-editor">
			<div class="zone-toolbar">
				<select bind:value={selectedZone} {disabled}>
					{#each zones as _, i (i)}
						<option value={i}>zone {i}</option>
					{/each}
				</select>
				<button type="button" {disabled} onclick={addZone}>+ zone</button>
				<button type="button" disabled={disabled || zones.length <= 1} onclick={removeZone}>
					− zone
				</button>
			</div>
			{#if zone}
				<label>
					<input
						type="checkbox"
						checked={zone.enable}
						{disabled}
						onchange={(e) => mutateZone(selectedZone, { enable: e.currentTarget.checked })}
					/>
					zone enabled
				</label>
				<label>
					Sensitivity
					<input
						type="number"
						min="0"
						max="100"
						value={zone.sensitivity}
						{disabled}
						oninput={(e) => mutateZone(selectedZone, { sensitivity: Number(e.currentTarget.value) })}
					/>
				</label>
				<label>
					Threshold min
					<input
						type="number"
						value={zone.thresholdMin}
						{disabled}
						oninput={(e) => mutateZone(selectedZone, { thresholdMin: Number(e.currentTarget.value) })}
					/>
				</label>
				<label>
					Threshold max
					<input
						type="number"
						value={zone.thresholdMax}
						{disabled}
						oninput={(e) => mutateZone(selectedZone, { thresholdMax: Number(e.currentTarget.value) })}
					/>
				</label>
			{/if}
			<div class="zone-preview">
				<VideoPreview {monitorId} preferLowRes={hasSub} />
				{#each zones as z, i (i)}
					<div class="zone-overlay" class:zone-selected={i === selectedZone}>
						<PolygonEditor
							points={z.area}
							color={colorMap[i % colorMap.length] ?? "#ff0000"}
							{disabled}
							onchange={(pts) => mutateZone(i, { area: pts })}
						/>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>
