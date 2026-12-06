// SPDX-License-Identifier: GPL-2.0-or-later

// Sidebar mode machine. One meaning everywhere: wide viewports offer a
// persisted expanded|rail choice; narrow viewports offer a transient
// overlay open|closed. The two never mix — persistence only ever records
// the wide preference.

export const MODE_KEY = "chrome-sidebar-mode";

export type SidebarMode = "expanded" | "rail" | "overlay-open" | "overlay-closed";

export function newSidebarMode() {
	const wideMQ = window.matchMedia("(width >= 48em)");
	const coarseMQ = window.matchMedia("(any-pointer: coarse)");

	let wide = $state(wideMQ.matches);
	let coarseNow = $state(coarseMQ.matches);
	let widePref = $state<"expanded" | "rail">(
		localStorage.getItem(MODE_KEY) === "rail" ? "rail" : "expanded",
	);
	let overlayOpen = $state(false);
	const crossingListeners: Array<() => void> = [];

	function onWideChange() {
		const crossing = wideMQ.matches !== wide;
		wide = wideMQ.matches;
		if (crossing) {
			overlayOpen = false;
			for (const cb of crossingListeners) cb();
		}
	}
	function onCoarseChange() {
		coarseNow = coarseMQ.matches;
	}
	wideMQ.addEventListener("change", onWideChange);
	coarseMQ.addEventListener("change", onCoarseChange);

	return {
		mode(): SidebarMode {
			if (!wide) return overlayOpen ? "overlay-open" : "overlay-closed";
			return widePref;
		},
		coarse: () => coarseNow,
		isWide: () => wide,
		collapse() {
			if (!wide) return;
			widePref = "rail";
			localStorage.setItem(MODE_KEY, "rail");
		},
		expand() {
			if (!wide) return;
			widePref = "expanded";
			localStorage.setItem(MODE_KEY, "expanded");
		},
		openOverlay() {
			if (wide) return;
			overlayOpen = true;
		},
		closeOverlay() {
			overlayOpen = false;
		},
		onCrossing(cb: () => void) {
			crossingListeners.push(cb);
		},
		destroy() {
			wideMQ.removeEventListener("change", onWideChange);
			coarseMQ.removeEventListener("change", onCoarseChange);
		},
	};
}

export type SidebarModeMachine = ReturnType<typeof newSidebarMode>;
