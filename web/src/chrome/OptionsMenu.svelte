<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import { eggCallback } from "./adapter";
	import { tooltip } from "../lib/tooltip";
	import { newPopover } from "../lib/popover";
	import type { OptionsRegistry, OptionsItem } from "./options-registry.svelte";

	interface Props {
		registry: OptionsRegistry;
		page: string;
		coarse?: boolean;
	}

	let { registry, page, coarse = false }: Props = $props();

	const items = $derived(registry.itemsFor(page));

	let btn: HTMLButtonElement;
	let menu: HTMLDivElement;
	let popover: ReturnType<typeof newPopover> | undefined;
	let expandedSelect = $state<string | undefined>();

	function iconSrc(icon: string): string {
		return `assets/icons/feather/${icon}.svg`;
	}

	const clickTimes: number[] = [];
	function toggle() {
		const now = Date.now();
		clickTimes.push(now);
		if (clickTimes.length >= 6) {
			const oldest = clickTimes.shift() as number;
			if (now - oldest < 2000) {
				eggCallback?.();
			}
		}
		if (!popover) {
			popover = newPopover(btn, menu);
		}
		if (popover.isOpen()) {
			popover.close();
		} else {
			popover.open();
		}
	}

	// Row expansion grows the panel downward — re-clamp against viewport.
	$effect(() => {
		void expandedSelect;
		if (popover?.isOpen()) popover.reposition();
	});

	function closeAll() {
		expandedSelect = undefined;
		popover?.close();
	}

	function onRowClick(item: OptionsItem) {
		if (item.kind === "action") {
			// Close before callback: a handler opening a modal never fights
			// stacking with its own host popover.
			closeAll();
			item.onAction?.();
		} else if (item.kind === "select") {
			expandedSelect = expandedSelect === item.id ? undefined : item.id;
		} else if (item.kind === "popover") {
			expandedSelect = expandedSelect === item.id ? undefined : item.id;
		}
	}

	function onSelectOption(item: OptionsItem, value: string) {
		closeAll();
		item.onSelect?.(value);
	}
</script>

{#if items.length > 0}
	<button
		bind:this={btn}
		class="chrome-options-btn"
		aria-label="Options"
		use:tooltip={"Options"}
		aria-haspopup="menu"
		onclick={toggle}
	>
		<img class="icon-filter" src="assets/icons/feather/sliders.svg" alt="" />
	</button>

	<div bind:this={menu} class="chrome-options-menu" class:coarse role="menu" hidden>
		{#each items as item (item.id)}
			<button
				class="chrome-options-row"
				role="menuitem"
				onclick={() => onRowClick(item)}
			>
				<img class="icon-filter chrome-options-icon" src={iconSrc(item.icon)} alt="" />
				<span class="chrome-options-label">{item.label}</span>
				{#if item.state}
					<span class="chrome-options-state">{item.state}</span>
				{/if}
			</button>
			{#if item.kind === "select" && expandedSelect === item.id}
				{#each item.options ?? [] as opt (opt.value)}
					<button
						class="chrome-options-row chrome-options-choice"
						class:selected={item.state === opt.value}
						role="menuitem"
						onclick={() => onSelectOption(item, opt.value)}
					>
						<span class="chrome-options-label">{opt.label}</span>
					</button>
				{/each}
			{/if}
			{#if item.kind === "popover" && expandedSelect === item.id && item.panel}
				<div
					class="chrome-options-panel"
					{@attach (node) => {
						node.appendChild(item.panel!);
					}}
				></div>
			{/if}
		{/each}
	</div>
{/if}
