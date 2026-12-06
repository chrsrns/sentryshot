<!-- SPDX-License-Identifier: GPL-2.0-or-later -->

<script lang="ts">
	// Minimal scaffold shell — topbar/sidebar/content layout lands in the
	// sidebar task. The content slot is deliberately empty in template:
	// the server-rendered #content subtree is adopted into it post-mount
	// and must never hold svelte-managed children (reconciliation wipes).
	let mode = $state<"expanded" | "rail" | "overlay-closed" | "overlay-open">(
		"expanded",
	);
	void mode;
</script>

<div class="chrome-shell">
	<div class="chrome-content-slot"></div>
</div>
