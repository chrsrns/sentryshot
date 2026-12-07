// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { tooltip } from "./tooltip";

type Handle = ReturnType<typeof tooltip>;

const handles: Handle[] = [];

function target(): HTMLButtonElement {
	const el = document.createElement("button");
	el.textContent = "x";
	document.body.append(el);
	return el;
}

function mount(el: HTMLElement, text: string): Handle {
	const handle = tooltip(el, text);
	handles.push(handle);
	return handle;
}

function tips(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role=tooltip]")];
}

function mouseenter(el: HTMLElement) {
	el.dispatchEvent(new MouseEvent("mouseenter"));
}

function mouseleave(el: HTMLElement) {
	el.dispatchEvent(new MouseEvent("mouseleave"));
}

function focusin(el: HTMLElement) {
	el.dispatchEvent(new FocusEvent("focusin"));
}

function focusout(el: HTMLElement) {
	el.dispatchEvent(new FocusEvent("focusout"));
}

function pointerdown(el: HTMLElement) {
	el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
}

function pointerup(el: HTMLElement) {
	el.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
}

function click(el: HTMLElement) {
	el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

function escape() {
	document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
}

describe("tooltip action", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		document.body.innerHTML = "";
		handles.length = 0;
	});

	afterEach(() => {
		for (const handle of handles.splice(0)) {
			handle?.destroy?.();
		}
		document.body.innerHTML = "";
		vi.useRealTimers();
	});

	it("shows after hover delay, not before", () => {
		const el = target();
		mount(el, "tip text");
		mouseenter(el);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(450);
		expect(tips()).toHaveLength(1);
		expect(tips()[0]?.textContent).toBe("tip text");
	});

	it("hides on mouseleave when hover is the only reason", () => {
		const el = target();
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(450);
		expect(tips()).toHaveLength(1);
		mouseleave(el);
		expect(tips()).toHaveLength(0);
	});

	it("shows on keyboard focus and hides on blur", () => {
		const el = target();
		mount(el, "tip");
		focusin(el);
		vi.advanceTimersByTime(450);
		expect(tips()).toHaveLength(1);
		focusout(el);
		expect(tips()).toHaveLength(0);
	});

	it("hides on Escape while open", () => {
		const el = target();
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(450);
		expect(tips()).toHaveLength(1);
		escape();
		expect(tips()).toHaveLength(0);
	});

	it("never writes a title attribute", () => {
		const el = target();
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(450);
		expect(el.getAttribute("title")).toBeNull();
	});

	it("wires aria-describedby to the live tooltip element", () => {
		const el = target();
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(450);
		const tip = tips()[0];
		expect(tip).toBeDefined();
		expect(el.getAttribute("aria-describedby")).toBe(tip?.id);
	});

	it("flips below when insufficient space above", () => {
		const el = target();
		el.getBoundingClientRect = () =>
			({
				top: 4,
				bottom: 24,
				left: 100,
				right: 140,
				width: 40,
				height: 20,
				x: 100,
				y: 4,
				toJSON: () => ({}),
			}) as DOMRect;
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(450);
		expect(tips()[0]?.dataset.placement).toBe("bottom");
	});

	it("destroy removes listeners, live tooltip, and aria ownership", () => {
		const el = target();
		const handle = mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(450);
		expect(tips()).toHaveLength(1);
		handle?.destroy?.();
		expect(tips()).toHaveLength(0);
		expect(el.getAttribute("aria-describedby")).toBeNull();
	});

	it("overlapping hover and focus share the first cycle and stay until both end", () => {
		const el = target();
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(200);
		focusin(el);
		vi.advanceTimersByTime(199);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(tips()).toHaveLength(1);
		mouseleave(el);
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(1);
		focusout(el);
		expect(tips()).toHaveLength(0);
	});

	it("pointer-created focus alone does not count as an active reason", () => {
		const el = target();
		mount(el, "tip");
		pointerdown(el);
		focusin(el);
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
	});

	it("keyboard focus is independent from hover", () => {
		const el = target();
		mount(el, "tip");
		focusin(el);
		vi.advanceTimersByTime(400);
		expect(tips()).toHaveLength(1);
		mouseenter(el);
		mouseleave(el);
		expect(tips()).toHaveLength(1);
		focusout(el);
		expect(tips()).toHaveLength(0);
	});

	it("pointer activation suppresses until hover ends and requires fresh hover", () => {
		const el = target();
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(400);
		expect(tips()).toHaveLength(1);
		pointerdown(el);
		focusin(el);
		pointerup(el);
		click(el);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(600);
		expect(tips()).toHaveLength(0);
		mouseleave(el);
		mouseenter(el);
		vi.advanceTimersByTime(399);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(tips()).toHaveLength(1);
	});

	it("activation suppression lasts until keyboard focus also ends", () => {
		const el = target();
		mount(el, "tip");
		focusin(el);
		vi.advanceTimersByTime(400);
		mouseenter(el);
		click(el);
		expect(tips()).toHaveLength(0);
		mouseleave(el);
		mouseenter(el);
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
		focusout(el);
		mouseleave(el);
		mouseenter(el);
		vi.advanceTimersByTime(400);
		expect(tips()).toHaveLength(1);
	});

	it("Escape cancels a pending cycle and requires a fresh trigger after suppression", () => {
		const el = target();
		mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(200);
		escape();
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
		mouseleave(el);
		mouseenter(el);
		vi.advanceTimersByTime(399);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(tips()).toHaveLength(1);
	});

	it("empty label never arms and restoration does not re-arm the same trigger", () => {
		const el = target();
		const handle = mount(el, "");
		mouseenter(el);
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
		handle?.update?.("tip");
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
		mouseleave(el);
		mouseenter(el);
		vi.advanceTimersByTime(400);
		expect(tips()).toHaveLength(1);
	});

	it("emptying a label cancels a pending cycle without later re-arming", () => {
		const el = target();
		const handle = mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(200);
		handle?.update?.("");
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
		handle?.update?.("tip");
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
	});

	it("emptying a label hides a visible tooltip", () => {
		const el = target();
		const handle = mount(el, "tip");
		mouseenter(el);
		vi.advanceTimersByTime(400);
		expect(tips()).toHaveLength(1);
		handle?.update?.("");
		expect(tips()).toHaveLength(0);
		handle?.update?.("tip");
		vi.advanceTimersByTime(500);
		expect(tips()).toHaveLength(0);
	});

	it("second target displaces immediately then follows its own delay", () => {
		const first = target();
		const second = target();
		mount(first, "first");
		mount(second, "second");
		focusin(first);
		vi.advanceTimersByTime(400);
		expect(tips()[0]?.textContent).toBe("first");
		mouseenter(second);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(399);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(tips()).toHaveLength(1);
		expect(tips()[0]?.textContent).toBe("second");
	});

	it("mature displaced target resumes immediately when newer target ends", () => {
		const first = target();
		const second = target();
		mount(first, "first");
		mount(second, "second");
		focusin(first);
		vi.advanceTimersByTime(400);
		mouseenter(second);
		vi.advanceTimersByTime(400);
		expect(tips()[0]?.textContent).toBe("second");
		mouseleave(second);
		expect(tips()).toHaveLength(1);
		expect(tips()[0]?.textContent).toBe("first");
	});

	it("immature displaced target resumes at its original maturity", () => {
		const first = target();
		const second = target();
		mount(first, "first");
		mount(second, "second");
		mouseenter(first);
		vi.advanceTimersByTime(100);
		mouseenter(second);
		vi.advanceTimersByTime(50);
		mouseleave(second);
		vi.advanceTimersByTime(249);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(tips()).toHaveLength(1);
		expect(tips()[0]?.textContent).toBe("first");
	});

	it("two module copies arbitrate one document-wide owner", async () => {
		vi.resetModules();
		const firstModule = await import("./tooltip");
		vi.resetModules();
		const secondModule = await import("./tooltip");
		expect(firstModule.tooltip).not.toBe(secondModule.tooltip);
		const first = target();
		const second = target();
		handles.push(
			firstModule.tooltip(first, "first"),
			secondModule.tooltip(second, "second"),
		);
		focusin(first);
		vi.advanceTimersByTime(400);
		expect(tips()).toHaveLength(1);
		mouseenter(second);
		expect(tips()).toHaveLength(0);
		vi.advanceTimersByTime(400);
		expect(tips()).toHaveLength(1);
		expect(tips()[0]?.textContent).toBe("second");
	});

	it("aria ownership transfers and retracts with ownership", () => {
		const first = target();
		const second = target();
		mount(first, "first");
		mount(second, "second");
		focusin(first);
		vi.advanceTimersByTime(400);
		const id = tips()[0]?.id;
		expect(first.getAttribute("aria-describedby")).toBe(id);
		mouseenter(second);
		expect(first.getAttribute("aria-describedby")).toBeNull();
		vi.advanceTimersByTime(400);
		expect(second.getAttribute("aria-describedby")).toBe(id);
		expect(first.getAttribute("aria-describedby")).toBeNull();
		mouseleave(second);
		expect(second.getAttribute("aria-describedby")).toBeNull();
		expect(first.getAttribute("aria-describedby")).toBe(id);
		click(first);
		expect(first.getAttribute("aria-describedby")).toBeNull();
		expect(tips()).toHaveLength(0);
	});
});
