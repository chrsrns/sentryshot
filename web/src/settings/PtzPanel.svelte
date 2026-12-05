<script lang="ts">
	// PTZ test panel — direction pad with hold-to-move, zoom, presets.
	// Live control surface: every command is POST api/monitor/ptz with a
	// JSON command body, queued so a release `stop` can never overtake
	// its `move` on the wire. Capability marks (server-probed
	// `unsupported` command names) disable the matching controls.
	import { newApiClient } from "../lib/api/client";
	import { uiDataStore } from "../lib/state/stores.svelte";
	import { onMount, onDestroy } from "svelte";
	import { newPtzController } from "../lib/ptz-controller";

	let { monitorId, disabled = false }: { monitorId: string; disabled?: boolean } = $props();
	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	let error = $state<string | undefined>(undefined);
	let marks = $state<Set<string>>(new Set());
	let presets = $state<{ token: string; name: string }[]>([]);
	let presetName = $state("");

	// Per-surface send queue: each command dispatches only after the
	// prior one settles.
	let queue: Promise<unknown> = Promise.resolve();

	function send(cmd: object): Promise<number> {
		const result = queue.then(async () => {
			const res = await client
				.postJson<{ unsupported?: string[] }>(`api/monitor/ptz?id=${monitorId}`, cmd)
				.catch(() => undefined);
			if (res === undefined) {
				error = "network error";
				return 0;
			}
			if (!res.ok) {
				error = `${res.error.status}${res.error.body ? `: ${res.error.body}` : ""}`;
				return res.error.status;
			}
			error = undefined;
			return 200;
		});
		queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	type Axis = { pan?: number; tilt?: number; zoom?: number };

	// Hold-to-move semantics (tap-pulse/upgrade/heartbeat, blur-stop)
	// live in the controller; the panel supplies the transport.
	const ctl = newPtzController((cmd) => send(cmd));

	async function probeCaps() {
		const status = await send({ command: "capabilities" });
		void status;
		// capabilities response body carries unsupported — refetch via a
		// second explicit call is not needed; marks update from body in
		// send callers below. For the probe we reissue capturing the body.
		const res = await client.postJson<{ unsupported?: string[] }>(
			`api/monitor/ptz?id=${monitorId}`,
			{ command: "capabilities" },
		);
		if (res.ok) {
		marks = new Set(res.data.unsupported ?? []);
		ctl.updateMarks(marks);
	}
	}

	async function loadPresets() {
		const res = await client.postJson<{ presets?: { token: string; name: string }[] }>(
			`api/monitor/ptz?id=${monitorId}`,
			{ command: "getPresets" },
		);
		if (res.ok) presets = res.data.presets ?? [];
	}

	async function savePreset() {
		if (!presetName) {
			error = "preset name required";
			return;
		}
		if (presetName.length > 64) {
			error = "preset name must be 64 characters or less";
			return;
		}
		const status = await send({ command: "setPreset", presetName });
		if (status === 200) {
			presetName = "";
			await loadPresets();
		}
	}

	async function recallPreset(token: string) {
		await send({ command: "gotoPreset", presetToken: token });
	}

	async function removePreset(token: string) {
		const status = await send({ command: "removePreset", presetToken: token });
		if (status === 200) await loadPresets();
	}

	onMount(() => {
		ctl.attach();
		void probeCaps();
		void loadPresets();
	});

	onDestroy(() => {
		ctl.detach();
	});

	const moveMarked = $derived(marks.has("move") || marks.has("stop"));
	const padDisabled = $derived(disabled || moveMarked);

	// hold-to-move: press starts tap-pulse upgrading to continuous
	// move; release ends with stop (skipped when marked unsupported).
	function press(vel: Axis) {
		return (e: PointerEvent) => {
			if (e.button !== 0) return; // aux presses don't actuate
			e.preventDefault();
			ctl.press(vel, e.pointerId);
		};
	}

	function release(e: PointerEvent) {
		ctl.release(e.pointerId);
	}

	// 3×3 grid — center cell is a spacer, not a button. Without it the
	// eighth button wraps into the wrong row and the pad reads misaligned.
	const pad: ({ vel: Axis; glyph: string; label: string } | null)[] = [
		{ vel: { pan: -1, tilt: 1 }, glyph: "↖", label: "upleft" },
		{ vel: { tilt: 1 }, glyph: "↑", label: "up" },
		{ vel: { pan: 1, tilt: 1 }, glyph: "↗", label: "upright" },
		{ vel: { pan: -1 }, glyph: "←", label: "left" },
		null,
		{ vel: { pan: 1 }, glyph: "→", label: "right" },
		{ vel: { pan: -1, tilt: -1 }, glyph: "↙", label: "downleft" },
		{ vel: { tilt: -1 }, glyph: "↓", label: "down" },
		{ vel: { pan: 1, tilt: -1 }, glyph: "↘", label: "downright" },
	];
</script>

<div class="ptz-panel">
	<div class="ptz-pad" role="group" aria-label="direction pad">
		{#each pad as cell, i (i)}
			{#if cell === null}
				<span class="ptz-spacer"></span>
			{:else}
				<button
					type="button"
					class="ptz-btn"
					disabled={padDisabled}
					aria-label={cell.label}
					onpointerdown={press(cell.vel)}
					onpointerup={release}
					onpointerleave={release}
					onpointercancel={release}
				>
					{cell.glyph}
				</button>
			{/if}
		{/each}
	</div>
	<div class="ptz-zoom">
		<button
			type="button"
			class="ptz-btn"
			disabled={padDisabled}
			onpointerdown={press({ zoom: 1 })}
			onpointerup={release}>zoom in</button
		>
		<button
			type="button"
			class="ptz-btn"
			disabled={padDisabled}
			onpointerdown={press({ zoom: -1 })}
			onpointerup={release}>zoom out</button
		>
	</div>
	<div class="ptz-presets">
		<input type="text" placeholder="preset name" bind:value={presetName} {disabled} />
		<button type="button" {disabled} onclick={savePreset}>save preset</button>
		{#each presets as preset (preset.token)}
			<div class="ptz-preset-row">
				<span>{preset.name}</span>
				<button type="button" {disabled} onclick={() => recallPreset(preset.token)}>recall</button>
				<button type="button" {disabled} onclick={() => removePreset(preset.token)}>delete</button>
			</div>
		{/each}
	</div>
	{#if error}
		<div class="ptz-error">{error}</div>
	{/if}
</div>
