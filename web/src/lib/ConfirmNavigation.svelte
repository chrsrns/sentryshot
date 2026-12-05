<script lang="ts">
	import { tick } from "svelte";

	// Modal shown when navigation would abandon unsaved changes. Copy
	// names the actual navigation kind — returning to a list is not
	// "switching". Focus moves into the dialog on open and cycles within
	// it; Stay returns focus to the control that opened the dialog.
	let {
		ondiscard,
		onstay,
		kind = "switch",
	}: {
		ondiscard: () => void;
		onstay: () => void;
		kind?: "switch" | "back";
	} = $props();

	const discardCopy = $derived(
		kind === "back" ? "Discard changes and return to list" : "Discard changes and switch",
	);

	let dialogEl: HTMLDivElement | undefined = $state(undefined);
	// Captured at component construction — before the autofocus below moves
	// it — so Stay can hand focus back to the invoking control.
	const returnFocus = document.activeElement as HTMLElement | null;

	$effect(() => {
		tick().then(() => {
			const stay = dialogEl?.querySelector<HTMLButtonElement>(".confirm-stay");
			stay?.focus();
		});
	});

	function onKeydown(e: KeyboardEvent) {
		if (e.key !== "Tab" || !dialogEl) return;
		const focusables = [...dialogEl.querySelectorAll<HTMLElement>("button")];
		if (focusables.length === 0) return;
		const first = focusables[0]!;
		const last = focusables[focusables.length - 1]!;
		if (e.shiftKey && document.activeElement === first) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && document.activeElement === last) {
			e.preventDefault();
			first.focus();
		}
	}

	function stay() {
		const target = returnFocus;
		onstay();
		tick().then(() => {
			if (target && document.contains(target) && target.offsetParent !== null) {
				target.focus();
			}
		});
	}
</script>

<div class="confirm-nav-backdrop">
	<div
		class="confirm-nav"
		role="alertdialog"
		aria-label="unsaved changes"
		tabindex="-1"
		onkeydown={onKeydown}
		bind:this={dialogEl}
	>
		<p>You have unsaved changes.</p>
		<div class="confirm-nav-actions">
			<button type="button" class="confirm-discard" onclick={ondiscard}>
				{discardCopy}
			</button>
			<button type="button" class="confirm-stay" onclick={stay}>Stay</button>
		</div>
	</div>
</div>
