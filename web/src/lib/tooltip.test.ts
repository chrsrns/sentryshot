// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { tooltip } from "./tooltip";

function target(): HTMLButtonElement {
	const el = document.createElement("button");
	el.textContent = "x";
	document.body.appendChild(el);
	return el;
}

describe("tooltip action", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		document.body.innerHTML = "";
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("shows after hover delay, not before", () => {
		const el = target();
		tooltip(el, "tip text");
		el.dispatchEvent(new MouseEvent("mouseenter"));
		expect(document.querySelector("[role=tooltip]")).toBeNull();
		vi.advanceTimersByTime(450);
		const tip = document.querySelector("[role=tooltip]");
		expect(tip).not.toBeNull();
		expect(tip?.textContent).toBe("tip text");
	});

	it("hides on mouseleave", () => {
		const el = target();
		tooltip(el, "tip");
		el.dispatchEvent(new MouseEvent("mouseenter"));
		vi.advanceTimersByTime(450);
		expect(document.querySelector("[role=tooltip]")).not.toBeNull();
		el.dispatchEvent(new MouseEvent("mouseleave"));
		expect(document.querySelector("[role=tooltip]")).toBeNull();
	});

	it("shows on focus, hides on blur", () => {
		const el = target();
		tooltip(el, "tip");
		el.dispatchEvent(new FocusEvent("focusin"));
		vi.advanceTimersByTime(450);
		expect(document.querySelector("[role=tooltip]")).not.toBeNull();
		el.dispatchEvent(new FocusEvent("focusout"));
		expect(document.querySelector("[role=tooltip]")).toBeNull();
	});

	it("hides on Escape while open", () => {
		const el = target();
		tooltip(el, "tip");
		el.dispatchEvent(new MouseEvent("mouseenter"));
		vi.advanceTimersByTime(450);
		expect(document.querySelector("[role=tooltip]")).not.toBeNull();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(document.querySelector("[role=tooltip]")).toBeNull();
	});

	it("never writes a title attribute", () => {
		const el = target();
		tooltip(el, "tip");
		el.dispatchEvent(new MouseEvent("mouseenter"));
		vi.advanceTimersByTime(450);
		expect(el.getAttribute("title")).toBeNull();
	});

	it("wires aria-describedby to the tooltip element", () => {
		const el = target();
		tooltip(el, "tip");
		el.dispatchEvent(new MouseEvent("mouseenter"));
		vi.advanceTimersByTime(450);
		const tip = document.querySelector("[role=tooltip]");
		expect(el.getAttribute("aria-describedby")).toBe(tip?.id);
	});

	it("flips below when insufficient space above", () => {
		const el = target();
		el.getBoundingClientRect = () =>
			({ top: 4, bottom: 24, left: 100, right: 140, width: 40, height: 20, x: 100, y: 4, toJSON: () => ({}) }) as DOMRect;
		tooltip(el, "tip");
		el.dispatchEvent(new MouseEvent("mouseenter"));
		vi.advanceTimersByTime(450);
		const tip = document.querySelector("[role=tooltip]") as HTMLElement;
		expect(tip.dataset.placement).toBe("bottom");
	});

	it("destroy removes listeners and open tooltip", () => {
		const el = target();
		const handle = tooltip(el, "tip");
		el.dispatchEvent(new MouseEvent("mouseenter"));
		vi.advanceTimersByTime(450);
		expect(document.querySelector("[role=tooltip]")).not.toBeNull();
		handle?.destroy?.();
		expect(document.querySelector("[role=tooltip]")).toBeNull();
		expect(el.getAttribute("aria-describedby")).toBeNull();
	});
});
