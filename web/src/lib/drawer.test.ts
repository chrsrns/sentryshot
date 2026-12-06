// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, it, expect, beforeEach } from "vitest";
import { newDrawer, resetDrawerRegistry } from "./drawer";

function panel(focusables = 2): HTMLDivElement {
	const p = document.createElement("div");
	for (let i = 0; i < focusables; i++) {
		const b = document.createElement("button");
		b.textContent = `b${i}`;
		p.appendChild(b);
	}
	document.body.appendChild(p);
	return p;
}

function tick(): Promise<void> {
	return new Promise((r) => setTimeout(r, 10));
}

function ownEntries(): number {
	const st = history.state as { drawer?: number } | null;
	return st?.drawer === 1 ? 1 : 0;
}

describe("drawer", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
		resetDrawerRegistry();
		// Drain any entries pushed by prior tests so each test starts from a
		// clean foreign-free history top.
		history.replaceState(null, "");
	});

	it("pushes exactly one history entry on open, none on double-open", () => {
		const d = newDrawer(panel());
		d.open();
		expect(history.state).toMatchObject({ drawer: 1 });
		const stateAfterFirst = history.state;
		d.open();
		expect(history.state).toBe(stateAfterFirst);
		d.close();
	});

	it("close consumes own entry via exactly one back() when own on top", async () => {
		const d = newDrawer(panel());
		d.open();
		expect(ownEntries()).toBe(1);
		d.close();
		await tick();
		expect(d.isOpen()).toBe(false);
		expect(ownEntries()).toBe(0);
	});

	it("browser back closes drawer without further navigation", async () => {
		const d = newDrawer(panel());
		d.open();
		history.back();
		await tick();
		expect(d.isOpen()).toBe(false);
		expect(ownEntries()).toBe(0);
	});

	it("double-close is safe and consumes at most one entry", async () => {
		const d = newDrawer(panel());
		d.open();
		d.close();
		d.close();
		await tick();
		expect(d.isOpen()).toBe(false);
		expect(ownEntries()).toBe(0);
	});

	it("foreign entry on top: close pops nothing (leaves debris posture)", async () => {
		const d = newDrawer(panel());
		d.open();
		history.pushState({ other: 1 }, "");
		d.close();
		await tick();
		expect(d.isOpen()).toBe(false);
		// Foreign entry must still be on top — close did not consume it.
		expect(history.state).toMatchObject({ other: 1 });
		history.back();
		await tick();
	});

	it("foreign entry popped by browser while open: drawer stays open", async () => {
		const d = newDrawer(panel());
		d.open();
		history.pushState({ other: 1 }, "");
		history.back(); // pops the foreign entry, lands on own shape
		await tick();
		expect(d.isOpen()).toBe(true);
		expect(history.state).toMatchObject({ drawer: 1 });
		d.close();
		await tick();
	});

	it("debris after close is inert: landing on leftover own-shape does nothing", async () => {
		const d = newDrawer(panel());
		d.open();
		history.pushState({ other: 1 }, "");
		d.close(); // debris: own entry below foreign
		await tick();
		history.back(); // pop foreign — lands on debris own-shape
		await tick();
		expect(d.isOpen()).toBe(false);
		history.back();
		await tick();
	});

	it("strict LIFO: closing lower drawer cascades drawers above it", async () => {
		const a = newDrawer(panel());
		const b = newDrawer(panel());
		a.open();
		b.open();
		a.close();
		await tick();
		expect(a.isOpen()).toBe(false);
		expect(b.isOpen()).toBe(false);
	});

	it("focus moves into panel on open, returns to invoker on close", async () => {
		const inv = document.createElement("button");
		document.body.appendChild(inv);
		inv.focus();
		const p = panel();
		const d = newDrawer(p, { invoker: inv });
		d.open();
		expect(p.contains(document.activeElement)).toBe(true);
		d.close();
		await tick();
		expect(document.activeElement).toBe(inv);
	});

	it("Tab trap: focus outside panel is redirected inside", async () => {
		const outside = document.createElement("button");
		document.body.appendChild(outside);
		const p = panel();
		const d = newDrawer(p);
		d.open();
		outside.focus();
		const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
		document.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(true);
		expect(p.contains(document.activeElement)).toBe(true);
		d.close();
		await tick();
	});

	it("Escape consumed in capture phase: bubble listeners never fire", async () => {
		const p = panel();
		const d = newDrawer(p);
		d.open();
		let bubbleFired = false;
		const bubbleSpy = () => {
			bubbleFired = true;
		};
		document.addEventListener("keydown", bubbleSpy);
		const first = p.querySelector("button")!;
		const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		first.dispatchEvent(ev);
		document.removeEventListener("keydown", bubbleSpy);
		expect(bubbleFired).toBe(false);
		expect(ev.defaultPrevented).toBe(true);
		expect(d.isOpen()).toBe(false);
		await tick();
	});

	it("Escape inert when closed", () => {
		const p = panel();
		const d = newDrawer(p);
		document.body.appendChild(p);
		const first = p.querySelector("button")!;
		const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		first.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(false);
	});

	it("panel hidden syncs with open state", async () => {
		const p = panel();
		p.hidden = true;
		const d = newDrawer(p);
		d.open();
		expect(p.hidden).toBe(false);
		d.close();
		await tick();
		expect(p.hidden).toBe(true);
	});

	it("backdrop click closes and backdrop visibility syncs", async () => {
		const p = panel();
		const bd = document.createElement("div");
		bd.hidden = true;
		document.body.appendChild(bd);
		const d = newDrawer(p, { backdrop: bd });
		d.open();
		expect(bd.hidden).toBe(false);
		bd.click();
		await tick();
		expect(d.isOpen()).toBe(false);
		expect(bd.hidden).toBe(true);
	});

	it("onclose fires on browser-back close, not just programmatic", async () => {
		const p = panel();
		let calls = 0;
		const d = newDrawer(p, { onclose: () => calls++ });
		d.open();
		history.back();
		await tick();
		expect(calls).toBe(1);
	});

	it("shape-clone discrimination: cloned own-shape above pops first, own entry second", async () => {
		// Hash assignment navigation (recordings setHashParam) clones the
		// current state into the new entry — including the drawer's own
		// shape. Outcome contract: no dead end, no resurrection; the clone
		// costs exactly one extra Back before the drawer entry is consumed.
		const d = newDrawer(panel());
		d.open();
		// Simulate hash-assignment clone: identical shape pushed above.
		history.pushState({ ...(history.state as object) }, "", "#monitors=m1");
		history.back(); // pops the clone, lands on true own shape
		await tick();
		expect(d.isOpen()).toBe(true);
		history.back(); // consumes the own entry
		await tick();
		expect(d.isOpen()).toBe(false);
	});

	it("cohabitation: foreign machine entry below survives drawer cycle unpolluted", async () => {
		// Simulates narrowhistory having pushed its own session entry: the
		// drawer opens above it, cycles, and the foreign shape below must be
		// neither duplicated nor resurrected into a discarded session.
		history.pushState({ nh: "session" }, "");
		const d = newDrawer(panel());
		d.open();
		history.back(); // browser back pops drawer entry, lands on foreign
		await tick();
		expect(d.isOpen()).toBe(false);
		expect(history.state).toMatchObject({ nh: "session" });
		history.back();
		await tick();
	});
});
