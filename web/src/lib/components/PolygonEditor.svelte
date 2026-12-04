<script lang="ts">
	// SVG polygon editor — percentage-space coordinates (0-100).
	// Click empty space to append a point, drag a vertex to move it,
	// shift-click a vertex to delete it. Clicking a vertex also selects
	// it; arrow keys nudge the selected vertex by `stepSize`.
	// `enabled` is the zone-selection edit lock, distinct from the
	// form-level `disabled`: a non-enabled editor renders but never
	// mutates.
	let {
		points = $bindable<[number, number][]>([]),
		disabled = false,
		enabled = true,
		stepSize = 1,
		color = "red",
		onchange,
		onselect,
	}: {
		points?: [number, number][];
		disabled?: boolean;
		enabled?: boolean;
		stepSize?: number;
		color?: string;
		onchange?: (points: [number, number][]) => void;
		onselect?: (index: number) => void;
	} = $props();

	let svg: SVGSVGElement | undefined = $state(undefined);
	let dragIndex = $state<number | undefined>(undefined);
	let selectedVertex = $state(0);

	const editable = $derived(!disabled && enabled);

	function toPercent(e: PointerEvent): [number, number] {
		const rect = svg!.getBoundingClientRect();
		const x = Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100));
		const y = Math.min(100, Math.max(0, ((e.clientY - rect.top) / rect.height) * 100));
		return [Math.round(x), Math.round(y)];
	}

	function backgroundClick(e: PointerEvent) {
		if (!editable || dragIndex !== undefined) return;
		points = [...points, toPercent(e)];
		onchange?.(points);
	}

	function vertexDown(index: number) {
		return (e: PointerEvent) => {
			if (!editable) return;
			e.stopPropagation();
			if (e.shiftKey) {
				points = points.filter((_, i) => i !== index);
				onchange?.(points);
				return;
			}
			selectedVertex = index;
			onselect?.(index);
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

	function keyDown(e: KeyboardEvent) {
		if (!editable) return;
		const deltas: Record<string, [number, number]> = {
			ArrowUp: [0, -stepSize],
			ArrowDown: [0, stepSize],
			ArrowLeft: [-stepSize, 0],
			ArrowRight: [stepSize, 0],
		};
		const delta = deltas[e.key];
		if (!delta || points.length === 0) return;
		e.preventDefault();
		const index = Math.min(selectedVertex, points.length - 1);
		const [x, y] = points[index]!;
		const next = [...points];
		next[index] = [
			Math.min(100, Math.max(0, x + delta[0])),
			Math.min(100, Math.max(0, y + delta[1])),
		];
		points = next;
		onchange?.(points);
	}

	const path = $derived(points.map(([x, y]) => `${x},${y}`).join(" "));
</script>

<!-- keyboard nudging is the editor's precision control: focus + keydown are intentional. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<svg
	bind:this={svg}
	class="polygon-editor"
	class:polygon-locked={!editable}
	viewBox="0 0 100 100"
	preserveAspectRatio="none"
	tabindex="0"
	onpointerdown={backgroundClick}
	onpointermove={pointerMove}
	onpointerup={pointerUp}
	onkeydown={keyDown}
	role="application"
	aria-label="zone editor"
>
	{#if points.length > 2}
		<polygon points={path} fill={color} fill-opacity="0.25" stroke={color} stroke-width="0.5" />
	{/if}
	{#each points as [x, y], i (i)}
		<!-- svg vertex drag handle — no meaningful ARIA role exists for it. -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<circle
			cx={x}
			cy={y}
			r={i === selectedVertex ? 2.2 : 1.5}
			fill={color}
			class="polygon-vertex"
			class:vertex-selected={i === selectedVertex}
			onpointerdown={vertexDown(i)}
		/>
	{/each}
</svg>
