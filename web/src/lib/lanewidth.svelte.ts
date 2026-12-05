// SPDX-License-Identifier: GPL-2.0-or-later

// Lane-width measurement — the settings lane classifies its own inline
// size, never the viewport: the server sidebar steals a variable chunk
// of viewport width, so viewport breakpoints would misclassify the lane.
// ResizeObserver rather than css container queries — the browser floor
// (Firefox 101) predates container-query support.

export type LaneMode = "narrow" | "medium" | "wide";

export function laneWidthMode(widthPx: number): LaneMode {
	if (widthPx < 621) return "narrow";
	if (widthPx < 840) return "medium";
	return "wide";
}

export const laneMode = $state<{ current: LaneMode }>({ current: "wide" });
export const coarsePointer = $state<{ current: boolean }>({ current: false });

// Width source is contentRect (content-box) — never border-box
// getBoundingClientRect. `.settings-app` carries no padding/border today,
// so clientWidth equals content-box width for the synchronous initial
// measurement; introducing padding on the lane element must revisit this.
export function observeLaneWidth(
	el: Element,
	cb: (mode: LaneMode) => void,
): () => void {
	let active = true;
	const publish = (width: number) => {
		if (!active) return;
		const mode = laneWidthMode(width);
		laneMode.current = mode;
		cb(mode);
	};

	publish((el as HTMLElement).clientWidth);

	const observer = new ResizeObserver((entries) => {
		for (const entry of entries) publish(entry.contentRect.width);
	});
	observer.observe(el);

	return () => {
		active = false;
		observer.disconnect();
	};
}

// Coarse-pointer detection is matchMedia-driven rather than a pure css
// media query so the branch is unit-testable (headless Firefox cannot
// emulate pointer modality). Publishes into `coarsePointer`.
export function watchCoarsePointer(): () => void {
	const mq = window.matchMedia("(any-pointer: coarse)");
	coarsePointer.current = mq.matches;
	const onChange = (e: MediaQueryListEvent) => {
		coarsePointer.current = e.matches;
	};
	mq.addEventListener("change", onChange);
	return () => mq.removeEventListener("change", onChange);
}
