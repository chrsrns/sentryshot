// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach } from "vitest";
import { newPopover } from "./popover";

function rect(r: Partial<DOMRect>): DOMRect {
	return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...r } as DOMRect;
}

function invokerAt(r: Partial<DOMRect>): HTMLButtonElement {
	const el = document.createElement("button");
	el.getBoundingClientRect = () => rect(r);
	document.body.appendChild(el);
	return el;
}

function panelWith(items: string[]): HTMLDivElement {
	const panel = document.createElement("div");
	panel.hidden = true;
	for (const label of items) {
		const it = document.createElement("button");
		it.setAttribute("role", "menuitem");
		it.textContent = label;
		panel.appendChild(it);
	}
	document.body.appendChild(panel);
	return panel;
}

describe("popover", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
	});

	it("opens anchored below invoker by default", () => {
		const inv = invokerAt({ top: 100, bottom: 130, left: 50, right: 100, width: 50, height: 30 });
		const pop = newPopover(inv, panelWith(["a"]));
		pop.open();
		expect(pop.isOpen()).toBe(true);
		expect(pop.panelElement().style.top).toBe("136px");
		expect(pop.panelElement().dataset.placement).toBe("bottom");
		pop.close();
	});

	it("flips above when insufficient space below", () => {
		const inv = invokerAt({ top: 690, bottom: 720, left: 50, width: 50, height: 30 });
		const panel = panelWith(["a"]);
		const pop = newPopover(inv, panel);
		pop.open();
		panel.getBoundingClientRect = () => rect({ height: 200, width: 100 });
		pop.reposition();
		expect(pop.panelElement().dataset.placement).toBe("top");
		expect(parseInt(pop.panelElement().style.top)).toBeLessThan(690);
		pop.close();
	});

	it("clamps horizontally inside viewport", () => {
		const inv = invokerAt({ top: 100, bottom: 130, left: 740, right: 790, width: 50 });
		const panel = panelWith(["a"]);
		panel.getBoundingClientRect = () => rect({ width: 200, height: 100 });
		const pop = newPopover(inv, panel);
		pop.open();
		pop.reposition();
		expect(parseInt(pop.panelElement().style.left)).toBeLessThanOrEqual(window.innerWidth - 200 - 8);
		pop.close();
	});

	it("closes on Escape and returns focus to invoker", () => {
		const inv = invokerAt({});
		const pop = newPopover(inv, panelWith(["a"]));
		inv.focus();
		pop.open();
		document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(pop.isOpen()).toBe(false);
		expect(document.activeElement).toBe(inv);
	});

	it("closes on outside click, not inside click", () => {
		const inv = invokerAt({});
		const panel = panelWith(["a"]);
		const pop = newPopover(inv, panel);
		pop.open();
		panel.firstElementChild!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(pop.isOpen()).toBe(true);
		document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(pop.isOpen()).toBe(false);
	});

	it("arrow keys walk menuitems in order", () => {
		const inv = invokerAt({});
		const panel = panelWith(["a", "b", "c"]);
		const pop = newPopover(inv, panel);
		pop.open();
		const items = [...panel.querySelectorAll("[role=menuitem]")] as HTMLElement[];
		expect(document.activeElement).toBe(items[0]);
		pop.panelElement().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
		expect(document.activeElement).toBe(items[1]);
		pop.panelElement().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
		expect(document.activeElement).toBe(items[0]);
		pop.close();
	});

	it("does not intercept arrows inside nested inputs", () => {
		const inv = invokerAt({});
		const panel = panelWith(["a"]);
		const input = document.createElement("input");
		panel.appendChild(input);
		const pop = newPopover(inv, panel);
		pop.open();
		input.focus();
		const ev = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
		input.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(false);
		expect(document.activeElement).toBe(input);
		pop.close();
	});

	it("moves focus into panel on open", () => {
		const inv = invokerAt({});
		const panel = panelWith(["a"]);
		const pop = newPopover(inv, panel);
		pop.open();
		expect(panel.contains(document.activeElement)).toBe(true);
		pop.close();
	});

	it("invoker mousedown does not close — the toggle owner owns invoker clicks", () => {
		// Closing here would race the owner's subsequent click handler into
		// reopening: mousedown-close then click-toggle = menu never closes.
		const inv = invokerAt({});
		const pop = newPopover(inv, panelWith(["a"]));
		pop.open();
		expect(pop.isOpen()).toBe(true);
		inv.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(pop.isOpen()).toBe(true);
	});

	it("outside mousedown still closes", () => {
		const inv = invokerAt({});
		const pop = newPopover(inv, panelWith(["a"]));
		pop.open();
		document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(pop.isOpen()).toBe(false);
	});

	it("activate closes before invoking callback", () => {
		const inv = invokerAt({});
		const panel = panelWith(["act"]);
		const pop = newPopover(inv, panel);
		const order: string[] = [];
		pop.open();
		pop.activate(panel.querySelector("[role=menuitem]") as HTMLElement, () => {
			order.push(pop.isOpen() ? "still-open" : "closed-first");
		});
		expect(order).toEqual(["closed-first"]);
	});

	it("double close is safe", () => {
		const inv = invokerAt({});
		const pop = newPopover(inv, panelWith(["a"]));
		pop.open();
		pop.close();
		pop.close();
		expect(pop.isOpen()).toBe(false);
	});
});
