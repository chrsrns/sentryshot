<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import { onMount } from "svelte";
	import { newDrawer, type Drawer } from "./drawer";

	interface Props {
		open?: boolean;
		invoker?: HTMLElement | undefined;
		side?: "left" | "right";
		label?: string;
		children?: import("svelte").Snippet;
		onclose?: () => void;
	}

	let { open = false, invoker, side = "left", label = "", children, onclose }: Props = $props();

	let panel: HTMLDivElement;
	let backdrop: HTMLDivElement;
	let drawer: Drawer | undefined;

	onMount(() => {
		drawer = newDrawer(panel, { invoker: () => invoker, backdrop, onclose });
		return () => {
			drawer?.close();
		};
	});

	$effect(() => {
		if (!drawer) return;
		if (open && !drawer.isOpen()) drawer.open();
		else if (!open && drawer.isOpen()) drawer.close();
	});
</script>

<div bind:this={backdrop} class="drawer-backdrop" hidden></div>
<div
	bind:this={panel}
	class="drawer drawer-{side}"
	role="dialog"
	aria-modal="true"
	aria-label={label}
	hidden
>
	{@render children?.()}
</div>
