<!-- SPDX-License-Identifier: GPL-2.0-or-later -->

<script lang="ts">
	import type { UiData } from "../lib/wire-types";
	import { onMount } from "svelte";
	import { newSidebarMode } from "./sidebarmode.svelte";
	import { newOptionsRegistry } from "./options-registry.svelte";
	import { drainChromeOptions } from "./adapter";
	import Sidebar from "./Sidebar.svelte";
	import Toasts from "../lib/components/Toasts.svelte";
	import Topbar from "./Topbar.svelte";

	interface Props {
		uiData: UiData;
	}

	let { uiData }: Props = $props();

	const machine = newSidebarMode();
	const registry = newOptionsRegistry();
	const mode = $derived(machine.mode());

	onMount(() => {
		drainChromeOptions(registry);
	});
</script>

<div class="chrome-shell chrome-mode-{mode}" class:chrome-coarse={machine.coarse()}>
	<Topbar {uiData} {machine} {registry} />
	<Sidebar {uiData} {machine} />
	<!-- The content slot is deliberately empty in template: the
	     server-rendered #content subtree is adopted into it post-mount and
	     must never hold svelte-managed children (reconciliation wipes). -->
	<div class="chrome-content-slot"></div>
	<Toasts />
</div>
