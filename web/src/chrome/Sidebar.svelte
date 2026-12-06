<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import { tooltip } from "../lib/tooltip";
	import Drawer from "../lib/Drawer.svelte";
	import type { UiData } from "../lib/wire-types";
	import type { SidebarModeMachine } from "./sidebarmode.svelte";

	interface Props {
		uiData: UiData;
		machine: SidebarModeMachine;
	}

	let { uiData, machine }: Props = $props();

	let logoutArmed = $state(false);
	let logoutTimer: ReturnType<typeof setTimeout>;

	interface NavLink {
		page: string;
		href: string;
		label: string;
		icon: string;
		adminOnly: boolean;
	}

	const links: NavLink[] = [
		{ page: "live", href: "live", label: "Live", icon: "video", adminOnly: false },
		{ page: "recordings", href: "recordings", label: "Recordings", icon: "film", adminOnly: false },
		{ page: "settings", href: "settings", label: "Settings", icon: "settings", adminOnly: true },
		{ page: "logs", href: "logs", label: "Logs", icon: "book-open", adminOnly: true },
	];

	const visible = $derived(links.filter((l) => !l.adminOnly || uiData.isAdmin));
	const mode = $derived(machine.mode());
	const overlayOpen = $derived(mode === "overlay-open");

	function iconSrc(icon: string): string {
		return `assets/icons/feather/${icon}.svg`;
	}
</script>

{#snippet logoutControl()}
	{#if uiData.logout}
		<a
			href="logout"
			class="chrome-logout"
			class:armed={logoutArmed}
			onclick={(e) => {
				if (!logoutArmed) {
					e.preventDefault();
					logoutArmed = true;
					clearTimeout(logoutTimer);
					logoutTimer = setTimeout(() => (logoutArmed = false), 3000);
				}
			}}
		>
			{logoutArmed ? "Confirm logout?" : "Logout"}
		</a>
	{/if}
{/snippet}

{#snippet navLinks(rail: boolean)}
	<nav aria-label="Main" class="chrome-nav">
		{#each visible as link (link.page)}
			<a
				href={link.href}
				class="chrome-nav-link"
				class:active={uiData.currentPage === link.page}
				aria-current={uiData.currentPage === link.page ? "page" : undefined}
				use:tooltip={rail ? link.label : ""}
			>
				<img class="icon-filter chrome-nav-icon" src={iconSrc(link.icon)} alt="" />
				{#if !rail}
					<span class="chrome-nav-label">{link.label}</span>
				{/if}
			</a>
		{/each}
	</nav>
{/snippet}

{#if mode === "expanded"}
	<aside class="chrome-sidebar chrome-sidebar-expanded">
		{@render navLinks(false)}
		{@render logoutControl()}
	</aside>
{:else if mode === "rail"}
	<aside class="chrome-sidebar chrome-sidebar-rail">
		{@render navLinks(true)}
		{@render logoutControl()}
	</aside>
{:else}
	<Drawer
		open={overlayOpen}
		side="left"
		label="Main navigation"
		invoker={machine.invoker()}
		onclose={() => machine.closeOverlay()}
	>
		{@render navLinks(false)}
		{@render logoutControl()}
	</Drawer>
{/if}
