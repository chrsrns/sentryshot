<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
	import type { LogEntry } from "./types";
	import { formatTimestamp, levelTag } from "./format";

	interface Props {
		entry: LogEntry;
		timeZone: string;
		monitorName: (id: string) => string;
	}

	let { entry, timeZone, monitorName }: Props = $props();

	// All strings render as text — svelte escapes by default, and device or
	// user strings must never become markup.
	const parts = $derived.by(() => {
		let prefix = `${levelTag(entry.level)} ${formatTimestamp(entry.time, timeZone)}`;
		if (entry.source) prefix += ` ${entry.source}:`;
		if (entry.monitorID) prefix += ` ${monitorName(entry.monitorID)}:`;
		return prefix;
	});
</script>

<div class="log-entry log-level-{entry.level}">
	<span class="log-prefix">{parts}</span>
	<span class="log-message">{entry.message}</span>
</div>
