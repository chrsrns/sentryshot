<script lang="ts">
	// Centralized narrow-history decision confirm — system Back, the
	// detail-back button and tab switches all funnel dirty back-off
	// decisions here so copy and focus behavior exist exactly once.
	import ConfirmNavigation from "../ConfirmNavigation.svelte";
	import { pendingDecision, resolveDecision } from "../narrowhistory.svelte";
</script>

{#if pendingDecision.current !== undefined}
	<ConfirmNavigation
		kind="back"
		ondiscard={() => resolveDecision("discard")}
		onstay={() => resolveDecision("stay")}
	/>
{/if}
