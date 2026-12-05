<script lang="ts">
	import type { Snippet } from "svelte";

	// Detail-pane header hosting the narrow-only back control. The button
	// is always rendered when a detail is open; lane.css hides it in
	// medium/wide lanes, so keyboard users in narrow always have the
	// explicit return path the system Back gesture mirrors.
	let {
		onback,
		children,
	}: {
		onback: () => void;
		children?: Snippet;
	} = $props();
</script>

<div class="detail-header">
	<button
		type="button"
		class="detail-back"
		aria-label="back to list"
		onclick={onback}
	>
		← <span class="detail-back-label">back to list</span>
	</button>
	{#if children}
		<span class="detail-title">{@render children()}</span>
	{/if}
</div>
