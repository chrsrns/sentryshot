<script lang="ts">
	// Thin adapter over the vendored feed machinery — the ingest/MSE
	// pipeline is not rewritten in this lane. Dynamic import keeps the
	// vanilla streamer+hls out of the initial parse.
	import { onDestroy } from "svelte";
	import { uiDataStore } from "../state/stores.svelte";

	let { monitorId, preferLowRes = false }: { monitorId: string; preferLowRes?: boolean } = $props();

	let container: HTMLDivElement | undefined = $state(undefined);
	let feed: { destroy?: () => void; elem?: Element } | undefined;

	$effect(() => {
		if (container === undefined) return;
		const el = container;
		let cancelled = false;
		void (async () => {
			try {
				const mod = await import("../../vendor-streamer");
				if (cancelled) return;
				const monitor = { id: monitorId, hasSubStream: preferLowRes };
				feed = mod.newStreamer(monitor, preferLowRes, "hls") as never;
				const elem = (feed as { elem?: Element })?.elem;
				if (elem instanceof Element) el.append(elem);
			} catch {
				el.textContent = "preview unavailable";
			}
		})();
		return () => {
			cancelled = true;
			feed?.destroy?.();
			el.replaceChildren();
		};
	});

	void uiDataStore;
</script>

<div class="video-preview" bind:this={container}></div>
