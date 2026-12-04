<script lang="ts">
	// Smoke scaffold — replaced by the settings tab shell in later tasks.
	let { message = "svelte settings scaffold" }: { message?: string } = $props();
</script>

<div class="settings-scaffold">{message}</div>
