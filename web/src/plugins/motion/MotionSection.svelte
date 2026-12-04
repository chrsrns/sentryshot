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
	let stepSize = $state(4);
	let selectedVertex = $state(0);
	let deleteArmed = $state(false);
	let shiftHeld = false;
	let ctrlHeld = false;

	function keyModifiers(e: KeyboardEvent) {
		if (e.key === "Shift") shiftHeld = e.type === "keydown";
		if (e.key === "Control") ctrlHeld = e.type === "keydown";
		if (e.key !== "Shift" && e.key !== "Control") return;
		// modifier chords scale nudge step: ctrl fine, shift coarse, both coarsest.
		stepSize = ctrlHeld && shiftHeld ? 20 : shiftHeld ? 10 : ctrlHeld ? 1 : 4;
	}

	function setStepSize(v: number) {
		stepSize = v;
	}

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
		if (!deleteArmed) {
			deleteArmed = true;
			return;
		}
		deleteArmed = false;
		zones = zones.filter((_, i) => i !== selectedZone);
		selectedZone = Math.max(0, selectedZone - 1);
		writeBack();
	}

	function selectZone(i: number) {
		selectedZone = i;
		selectedVertex = 0;
		deleteArmed = false;
	}

	function setVertexXY(axis: "x" | "y", raw: string) {
		const z = zones[selectedZone];
		if (!z || z.area.length === 0) return;
		const v = Math.min(100, Math.max(0, Number(raw) || 0));
		const index = Math.min(selectedVertex, z.area.length - 1);
		const next = z.area.map((pt, i) => {
			if (i !== index) return pt;
			return (axis === "x" ? [v, pt[1]] : [pt[0], v]) as [number, number];
		});
		mutateZone(selectedZone, { area: next });
	}

	const monitorId = $derived(form.id);
	const hasSub = $derived(uiDataStore.data?.monitorsInfo?.[monitorId]?.hasSubStream === true);
	const zone = $derived(zones[selectedZone]);
	const colorMap = ["red", "green", "blue", "yellow", "purple", "orange", "grey", "cyan"];
</script>

<svelte:window onkeydown={keyModifiers} onkeyup={keyModifiers} />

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
				<select
					value={selectedZone}
					{disabled}
					onchange={(e) => selectZone(Number(e.currentTarget.value))}
				>
					{#each zones as _, i (i)}
						<option value={i}>zone {i}</option>
					{/each}
				</select>
				<button type="button" {disabled} onclick={addZone}>+ zone</button>
				<button
					type="button"
					class="zone-delete"
					class:delete-armed={deleteArmed}
					disabled={disabled || zones.length <= 1}
					onclick={removeZone}
				>
					{deleteArmed ? "confirm delete?" : "− zone"}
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
				<label class="zone-preview-toggle">
					<input
						type="checkbox"
						checked={zone.preview}
						{disabled}
						onchange={(e) => mutateZone(selectedZone, { preview: e.currentTarget.checked })}
					/>
					preview zone overlay
				</label>
			{/if}
			<div class="zone-preview">
				<VideoPreview {monitorId} preferLowRes={hasSub} />
				{#each zones as z, i (i)}
					{#if z.preview}
						<div
							class="zone-overlay"
							class:zone-selected={i === selectedZone}
							class:zone-locked={i !== selectedZone}
							style:z-index={i === selectedZone ? 2 : 1}
						>
							<PolygonEditor
								points={z.area}
								color={colorMap[i % colorMap.length] ?? "#ff0000"}
								{disabled}
								enabled={i === selectedZone}
								{stepSize}
								onchange={(pts) => mutateZone(i, { area: pts })}
								onselect={(v) => {
									if (i === selectedZone) selectedVertex = v;
								}}
							/>
						</div>
					{/if}
				{/each}
			</div>
			<div class="zone-step-row">
				{#each [1, 4, 10, 20] as size (size)}
					<button
						type="button"
						class:step-selected={stepSize === size}
						{disabled}
						onclick={() => setStepSize(size)}>{size}x</button
					>
				{/each}
				<span class="zone-xy-inputs">
					<input
						type="number"
						class="xy-x"
						min="0"
						max="100"
						{disabled}
						value={zone?.area[Math.min(selectedVertex, (zone?.area.length ?? 1) - 1)]?.[0] ?? 0}
						onchange={(e) => setVertexXY("x", e.currentTarget.value)}
					/>
					<input
						type="number"
						class="xy-y"
						min="0"
						max="100"
						{disabled}
						value={zone?.area[Math.min(selectedVertex, (zone?.area.length ?? 1) - 1)]?.[1] ?? 0}
						onchange={(e) => setVertexXY("y", e.currentTarget.value)}
					/>
				</span>
			</div>
		</div>
	{/if}
</div>
