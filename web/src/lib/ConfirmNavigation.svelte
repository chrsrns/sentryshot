<script lang="ts">
	// Modal shown when navigation would abandon unsaved changes.
	let {
		ondiscard,
		onstay,
	}: {
		ondiscard: () => void;
		onstay: () => void;
	} = $props();
</script>

<div class="confirm-nav-backdrop">
	<div class="confirm-nav" role="alertdialog" aria-label="unsaved changes">
		<p>You have unsaved changes.</p>
		<div class="confirm-nav-actions">
			<button type="button" class="confirm-discard" onclick={ondiscard}>
				Discard changes and switch
			</button>
			<button type="button" class="confirm-stay" onclick={onstay}>Stay</button>
		</div>
	</div>
</div>
