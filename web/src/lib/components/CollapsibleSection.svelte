<script lang="ts">
	import type { Snippet } from "svelte";

	let {
		title,
		open = $bindable(false),
		children,
	}: {
		title: string;
		open?: boolean;
		children: Snippet;
	} = $props();
</script>

<section class="collapsible-section">
	<button type="button" class="section-header" onclick={() => (open = !open)}>
		<span class="section-caret">{open ? "▾" : "▸"}</span>
		{title}
	</button>
	{#if open}
		<div class="section-body">
			{@render children()}
		</div>
	{/if}
</section>
