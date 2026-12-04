<script lang="ts">
	let {
		label,
		error,
		children,
	}: {
		label: string;
		error?: string | undefined;
		children: import("svelte").Snippet;
	} = $props();
</script>

<label class="form-field" class:form-field-error={error !== undefined}>
	<span class="form-label">{label}</span>
	{@render children()}
	{#if error !== undefined}
		<span class="form-error">{error}</span>
	{/if}
</label>
