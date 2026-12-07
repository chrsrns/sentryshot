// SPDX-License-Identifier: GPL-2.0-or-later

// Tooltip primitive — single shared hover/focus tooltip. Never uses the
// title attribute (unstyled native popup the design cannot control).

const DELAY_MS = 400;
const VIEWPORT_MARGIN = 8;
const POINTER_FOCUS_WINDOW_MS = 250;
const TOOLTIP_ID = "tt-global";
const COORDINATOR_KEY = "__sentryshotTooltipCoordinatorV1";

type Timer = ReturnType<typeof setTimeout>;

interface Suppression {
	hover: boolean;
	focus: boolean;
}

interface TargetState {
	node: HTMLElement;
	text: string;
	hover: boolean;
	focus: boolean;
	suppression: Suppression | null;
	cycleSeq: number | undefined;
	cycleTimer: Timer | undefined;
	matured: boolean;
	pointerDownAt: number;
	registered: boolean;
}

interface Coordinator {
	seq: number;
	targets: Set<TargetState>;
	visible: TargetState | undefined;
	tip: HTMLDivElement | undefined;
	evaluate: () => void;
	suppressOwner: () => void;
	startCycle: (target: TargetState) => void;
	endCycle: (target: TargetState) => void;
	suppress: (target: TargetState) => void;
	unregister: (target: TargetState) => void;
}

interface Placement {
	top: number;
	left: number;
	placement: "top" | "bottom";
}

function newTipElement(): HTMLDivElement {
	const tip = document.createElement("div");
	tip.setAttribute("role", "tooltip");
	tip.className = "tt";
	tip.id = TOOLTIP_ID;
	tip.style.position = "fixed";
	tip.style.pointerEvents = "none";
	tip.style.zIndex = "96";
	return tip;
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
	left = Math.max(
		VIEWPORT_MARGIN,
		Math.min(left, window.innerWidth - tipRect.width - VIEWPORT_MARGIN),
	);
	return { top, left, placement };
}

function hasActiveReason(target: TargetState): boolean {
	return target.hover || target.focus;
}

function eligible(target: TargetState): boolean {
	return (
		target.registered &&
		target.text !== "" &&
		target.suppression === null &&
		hasActiveReason(target) &&
		target.cycleSeq !== undefined
	);
}

function newestOwner(coordinator: Coordinator): TargetState | undefined {
	let owner: TargetState | undefined;
	for (const target of coordinator.targets) {
		if (!eligible(target)) continue;
		if (owner === undefined || (target.cycleSeq ?? 0) > (owner.cycleSeq ?? 0)) {
			owner = target;
		}
	}
	return owner;
}

function retractAria(target: TargetState) {
	if (target.node.getAttribute("aria-describedby") === TOOLTIP_ID) {
		target.node.removeAttribute("aria-describedby");
	}
}

function detachVisible(coordinator: Coordinator) {
	if (coordinator.visible) {
		retractAria(coordinator.visible);
	}
	coordinator.visible = undefined;
	coordinator.tip?.remove();
	coordinator.tip = undefined;
}

function render(coordinator: Coordinator, target: TargetState) {
	if (coordinator.visible !== target) {
		detachVisible(coordinator);
	}
	if (!coordinator.tip) {
		coordinator.tip = newTipElement();
		document.body.append(coordinator.tip);
	}
	coordinator.tip.textContent = target.text;
	const { top, left, placement } = place(coordinator.tip, target.node);
	coordinator.tip.style.top = `${top}px`;
	coordinator.tip.style.left = `${left}px`;
	coordinator.tip.dataset.placement = placement;
	target.node.setAttribute("aria-describedby", TOOLTIP_ID);
	coordinator.visible = target;
}

function evaluateCoordinator(coordinator: Coordinator) {
	const owner = newestOwner(coordinator);
	if (coordinator.visible && coordinator.visible !== owner) {
		detachVisible(coordinator);
	}
	if (!owner || !owner.matured) {
		return;
	}
	render(coordinator, owner);
}

function startCycle(coordinator: Coordinator, target: TargetState) {
	if (
		target.cycleSeq !== undefined ||
		target.text === "" ||
		target.suppression !== null ||
		!hasActiveReason(target)
	) {
		return;
	}
	target.cycleSeq = ++coordinator.seq;
	target.matured = false;
	target.cycleTimer = setTimeout(() => {
		target.cycleTimer = undefined;
		target.matured = true;
		coordinator.evaluate();
	}, DELAY_MS);
	coordinator.evaluate();
}

function endCycle(coordinator: Coordinator, target: TargetState) {
	if (target.cycleTimer) {
		clearTimeout(target.cycleTimer);
		target.cycleTimer = undefined;
	}
	target.cycleSeq = undefined;
	target.matured = false;
	if (coordinator.visible === target) {
		detachVisible(coordinator);
	}
	coordinator.evaluate();
}

function normalizeSuppression(target: TargetState) {
	if (target.suppression && !target.suppression.hover && !target.suppression.focus) {
		target.suppression = null;
	}
}

function suppressTarget(coordinator: Coordinator, target: TargetState) {
	const suppression = { hover: target.hover, focus: target.focus };
	target.suppression = suppression.hover || suppression.focus ? suppression : null;
	endCycle(coordinator, target);
}

function createCoordinator(): Coordinator {
	const coordinator: Coordinator = {
		seq: 0,
		targets: new Set(),
		visible: undefined,
		tip: undefined,
		evaluate: () => evaluateCoordinator(coordinator),
		suppressOwner: () => {
			const owner = newestOwner(coordinator);
			if (owner) suppressTarget(coordinator, owner);
		},
		startCycle: (target) => startCycle(coordinator, target),
		endCycle: (target) => endCycle(coordinator, target),
		suppress: (target) => suppressTarget(coordinator, target),
		unregister: (target) => {
			coordinator.targets.delete(target);
		},
	};
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			coordinator.suppressOwner();
		}
	});
	return coordinator;
}

function getCoordinator(): Coordinator {
	const host = window as unknown as Record<string, Coordinator | undefined>;
	let coordinator = host[COORDINATOR_KEY];
	if (!coordinator) {
		coordinator = createCoordinator();
		host[COORDINATOR_KEY] = coordinator;
	}
	return coordinator;
}

export function tooltip(node: HTMLElement, text: string) {
	const coordinator = getCoordinator();
	const state: TargetState = {
		node,
		text,
		hover: false,
		focus: false,
		suppression: null,
		cycleSeq: undefined,
		cycleTimer: undefined,
		matured: false,
		pointerDownAt: Number.NEGATIVE_INFINITY,
		registered: true,
	};
	coordinator.targets.add(state);

	function finishHover() {
		state.hover = false;
		if (state.suppression) {
			state.suppression.hover = false;
		}
		normalizeSuppression(state);
		if (hasActiveReason(state)) {
			coordinator.evaluate();
		} else {
			coordinator.endCycle(state);
		}
	}

	function finishFocus() {
		state.focus = false;
		if (state.suppression) {
			state.suppression.focus = false;
		}
		normalizeSuppression(state);
		if (hasActiveReason(state)) {
			coordinator.evaluate();
		} else {
			coordinator.endCycle(state);
		}
	}

	function onMouseEnter() {
		if (state.text === "" || state.suppression) return;
		if (!state.hover) {
			state.hover = true;
			coordinator.startCycle(state);
		}
	}

	function onMouseLeave() {
		finishHover();
	}

	function onFocusIn() {
		if (performance.now() - state.pointerDownAt <= POINTER_FOCUS_WINDOW_MS) return;
		if (state.text === "" || state.suppression) return;
		if (!state.focus) {
			state.focus = true;
			coordinator.startCycle(state);
		}
	}

	function onFocusOut() {
		finishFocus();
	}

	function onPointerDown() {
		state.pointerDownAt = performance.now();
	}

	function onClick() {
		coordinator.suppress(state);
	}

	node.addEventListener("mouseenter", onMouseEnter);
	node.addEventListener("mouseleave", onMouseLeave);
	node.addEventListener("focusin", onFocusIn);
	node.addEventListener("focusout", onFocusOut);
	node.addEventListener("pointerdown", onPointerDown);
	node.addEventListener("mousedown", onPointerDown);
	node.addEventListener("click", onClick);

	return {
		update(newText: string) {
			state.text = newText;
			if (newText === "") {
				state.hover = false;
				state.focus = false;
				state.suppression = null;
				coordinator.endCycle(state);
				return;
			}
			coordinator.evaluate();
		},
		destroy() {
			node.removeEventListener("mouseenter", onMouseEnter);
			node.removeEventListener("mouseleave", onMouseLeave);
			node.removeEventListener("focusin", onFocusIn);
			node.removeEventListener("focusout", onFocusOut);
			node.removeEventListener("pointerdown", onPointerDown);
			node.removeEventListener("mousedown", onPointerDown);
			node.removeEventListener("click", onClick);
			state.registered = false;
			state.hover = false;
			state.focus = false;
			state.suppression = null;
			coordinator.endCycle(state);
			coordinator.unregister(state);
		},
	};
}
