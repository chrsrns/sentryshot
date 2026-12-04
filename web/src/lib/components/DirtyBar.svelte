<script lang="ts">
	let {
		count,
		disabled = false,
		onsave,
		ondiscard,
	}: {
		count: number;
		disabled?: boolean;
		onsave: () => void;
		ondiscard: () => void;
	} = $props();
</script>

{#if count > 0}
	<div class="dirty-bar">
		<span class="dirty-count">{count} unsaved {count === 1 ? "change" : "changes"}</span>
		<button type="button" class="dirty-discard" onclick={ondiscard} {disabled}>Discard</button>
		<button type="button" class="dirty-save" onclick={onsave} {disabled}>Save &amp; restart</button>
	</div>
{/if}
