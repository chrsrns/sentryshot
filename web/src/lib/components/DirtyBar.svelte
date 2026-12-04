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

<div class="dirty-bar">
	<span class="dirty-count">
		{count === 0 ? "no unsaved changes" : `${count} unsaved ${count === 1 ? "change" : "changes"}`}
	</span>
	<button type="button" class="dirty-discard" onclick={ondiscard} disabled={disabled || count === 0}>
		Discard
	</button>
	<button type="button" class="dirty-save" onclick={onsave} disabled={disabled || count === 0}>
		Save &amp; restart
	</button>
</div>
