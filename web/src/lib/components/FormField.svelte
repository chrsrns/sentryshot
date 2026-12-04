<script lang="ts">
	let {
		label,
		error,
		anchor,
		children,
	}: {
		label: string;
		error?: string | undefined;
		anchor?: string | undefined;
		children: import("svelte").Snippet;
	} = $props();
</script>

<label class="form-field" class:form-field-error={error !== undefined} data-anchor={anchor}>
	<span class="form-label">{label}</span>
	{@render children()}
	{#if error !== undefined}
		<span class="form-error">{error}</span>
	{/if}
</label>
