<script lang="ts">
	import { toastStore, dismissToast } from "../toasts.svelte";
</script>

<div class="toast-stack">
	{#each toastStore.toasts as toast (toast.id)}
		<div class="toast toast-{toast.kind}" role="status">
			<span>{toast.text}</span>
			<button type="button" onclick={() => dismissToast(toast.id)}>✕</button>
		</div>
	{/each}
</div>
