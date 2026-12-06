// SPDX-License-Identifier: GPL-2.0-or-later

// Tooltip primitive — single shared hover/focus tooltip. Never uses the
// title attribute (unstyled native popup the design cannot control).

const DELAY_MS = 400;
const VIEWPORT_MARGIN = 8;

let counter = 0;

function newTipElement(): HTMLDivElement {
	const tip = document.createElement("div");
	tip.setAttribute("role", "tooltip");
	tip.className = "tt";
	tip.style.position = "fixed";
	tip.style.pointerEvents = "none";
	tip.style.zIndex = "96";
	return tip;
}

interface Placement {
	top: number;
	left: number;
	placement: "top" | "bottom";
}

function place(tip: HTMLElement, target: HTMLElement): Placement {
	const rect = target.getBoundingClientRect();
	const tipRect = tip.getBoundingClientRect();
	const gap = 6;
	let placement: "top" | "bottom" = "top";
	let top = rect.top - tipRect.height - gap;
	if (rect.top < tipRect.height + gap + VIEWPORT_MARGIN) {
		placement = "bottom";
		top = rect.bottom + gap;
	}
	let left = rect.left + rect.width / 2 - tipRect.width / 2;
	left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - tipRect.width - VIEWPORT_MARGIN));
	return { top, left, placement };
}

export function tooltip(node: HTMLElement, text: string) {
	const id = `tt-${++counter}`;
	let open = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	let tip: HTMLDivElement | undefined;

	function show() {
		tip = newTipElement();
		tip.id = id;
		tip.textContent = text;
		document.body.appendChild(tip);
		const { top, left, placement } = place(tip, node);
		tip.style.top = `${top}px`;
		tip.style.left = `${left}px`;
		tip.dataset.placement = placement;
		node.setAttribute("aria-describedby", id);
		open = true;
	}

	function hide() {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (!open) return;
		tip?.remove();
		tip = undefined;
		if (node.getAttribute("aria-describedby") === id) {
			node.removeAttribute("aria-describedby");
		}
		open = false;
	}

	function schedule() {
		if (!text) return; // empty label — action inert, allows conditional use
		if (timer) clearTimeout(timer);
		timer = setTimeout(show, DELAY_MS);
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === "Escape" && open) hide();
	}

	node.addEventListener("mouseenter", schedule);
	node.addEventListener("mouseleave", hide);
	node.addEventListener("focusin", schedule);
	node.addEventListener("focusout", hide);
	document.addEventListener("keydown", onKeydown);

	return {
		update(newText: string) {
			text = newText;
			if (!open) return;
			if (!text) {
				hide();
				return;
			}
			if (tip) {
				tip.textContent = text;
				const { top, left, placement } = place(tip, node);
				tip.style.top = `${top}px`;
				tip.style.left = `${left}px`;
				tip.dataset.placement = placement;
			}
		},
		destroy() {
			hide();
			node.removeEventListener("mouseenter", schedule);
			node.removeEventListener("mouseleave", hide);
			node.removeEventListener("focusin", schedule);
			node.removeEventListener("focusout", hide);
			document.removeEventListener("keydown", onKeydown);
		},
	};
}
