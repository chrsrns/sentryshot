<script lang="ts">
	// SVG polygon editor — percentage-space coordinates (0-100).
	// Click empty space to append a point, drag a vertex to move it,
	// shift-click a vertex to delete it.
	let {
		points = $bindable<[number, number][]>([]),
		disabled = false,
		color = "red",
		onchange,
	}: {
		points?: [number, number][];
		disabled?: boolean;
		color?: string;
		onchange?: (points: [number, number][]) => void;
	} = $props();

	let svg: SVGSVGElement | undefined = $state(undefined);
	let dragIndex = $state<number | undefined>(undefined);

	function toPercent(e: PointerEvent): [number, number] {
		const rect = svg!.getBoundingClientRect();
		const x = Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100));
		const y = Math.min(100, Math.max(0, ((e.clientY - rect.top) / rect.height) * 100));
		return [Math.round(x), Math.round(y)];
	}

	function backgroundClick(e: PointerEvent) {
		if (disabled || dragIndex !== undefined) return;
		points = [...points, toPercent(e)];
		onchange?.(points);
	}

	function vertexDown(index: number) {
		return (e: PointerEvent) => {
			if (disabled) return;
			e.stopPropagation();
			if (e.shiftKey) {
				points = points.filter((_, i) => i !== index);
				onchange?.(points);
				return;
			}
			dragIndex = index;
		};
	}

	function pointerMove(e: PointerEvent) {
		if (dragIndex === undefined) return;
		const next = [...points];
		next[dragIndex] = toPercent(e);
		points = next;
	}

	function pointerUp() {
		if (dragIndex !== undefined) {
			dragIndex = undefined;
			onchange?.(points);
		}
	}

	const path = $derived(points.map(([x, y]) => `${x},${y}`).join(" "));
</script>

<svg
	bind:this={svg}
	class="polygon-editor"
	viewBox="0 0 100 100"
	preserveAspectRatio="none"
	onpointerdown={backgroundClick}
	onpointermove={pointerMove}
	onpointerup={pointerUp}
	role="application"
	aria-label="zone editor"
>
	{#if points.length > 2}
		<polygon points={path} fill={color} fill-opacity="0.25" stroke={color} stroke-width="0.5" />
	{/if}
	{#each points as [x, y], i (i)}
		<circle
			cx={x}
			cy={y}
			r="1.5"
			fill={color}
			class="polygon-vertex"
			onpointerdown={vertexDown(i)}
		/>
	{/each}
</svg>
