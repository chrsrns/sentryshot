<script lang="ts">
	import { onMount } from "svelte";
	import { TOAST_EVENT, type Toast } from "../toasts.svelte";

	let toasts = $state<Toast[]>([]);
	let nextId = 0;

	function dismiss(id: number) {
		const i = toasts.findIndex((t) => t.id === id);
		if (i >= 0) toasts.splice(i, 1);
	}

	onMount(() => {
		const onToast = (e: Event) => {
			const { kind, text } = (e as CustomEvent).detail;
			toasts.push({ id: nextId++, kind, text });
		};
		window.addEventListener(TOAST_EVENT, onToast);
		return () => window.removeEventListener(TOAST_EVENT, onToast);
	});
</script>

<div class="toast-stack">
	{#each toasts as toast (toast.id)}
		<div class="toast toast-{toast.kind}" role="status">
			<span>{toast.text}</span>
			<button type="button" onclick={() => dismiss(toast.id)}>✕</button>
		</div>
	{/each}
</div>
