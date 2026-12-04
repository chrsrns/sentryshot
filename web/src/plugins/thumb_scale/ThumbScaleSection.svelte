<script lang="ts">
	import type { SectionProps } from "../../lib/pluginapi";

	let { form, disabled }: SectionProps = $props();

	const options = ["full", "half", "third", "quarter", "sixth", "eighth"];

	const current = $derived((form.thumbScale as string | undefined) ?? "full");
</script>

<label>
	Thumbnail scale
	<select
		disabled={disabled}
		value={current}
		onchange={(e) => {
			form.thumbScale = e.currentTarget.value;
		}}
	>
		{#each options as option (option)}
			<option value={option}>{option}</option>
		{/each}
	</select>
</label>
