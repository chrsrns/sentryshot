<script lang="ts">
	import type { Snippet } from "svelte";

	let {
		title,
		onclose,
		children,
	}: {
		title: string;
		onclose: () => void;
		children: Snippet;
	} = $props();

	function onBackdropClick(e: MouseEvent) {
		if (e.target === e.currentTarget) onclose();
	}
	function onKeydown(e: KeyboardEvent) {
		if (e.key === "Escape") onclose();
	}
</script>

<svelte:window onkeydown={onKeydown} />

<div class="modal-backdrop" onclick={onBackdropClick} role="presentation">
	<div class="modal-panel" role="dialog" aria-label={title}>
		<div class="modal-header">
			<span>{title}</span>
			<button type="button" class="modal-close" onclick={onclose}>✕</button>
		</div>
		<div class="modal-body">
			{@render children()}
		</div>
	</div>
</div>
