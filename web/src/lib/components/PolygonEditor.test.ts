// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { render, fireEvent } from "@testing-library/svelte";
import PolygonEditor from "./PolygonEditor.svelte";

const quad: [number, number][] = [
	[10, 10],
	[90, 10],
	[90, 90],
	[10, 90],
];

describe("polygon editor precision controls", () => {
	it("clicking a vertex selects it", async () => {
		let selected = -1;
		render(PolygonEditor, {
			props: { points: structuredClone(quad), onselect: (i: number) => (selected = i) },
		});
		const vertices = document.querySelectorAll(".polygon-vertex");
		await fireEvent.pointerDown(vertices[2]!);
		expect(selected).toBe(2);
	});

	it("arrow keys nudge the selected vertex by stepSize, clamped 0-100", async () => {
		const pts = structuredClone(quad);
		let current: [number, number][] = [];
		render(PolygonEditor, {
			props: { points: pts, stepSize: 10, onchange: (p: [number, number][]) => (current = p) },
		});
		const svg = document.querySelector(".polygon-editor") as SVGElement;
		// vertex 0 selected by default; ArrowRight +10 x, ArrowDown +10 y
		await fireEvent.keyDown(svg, { key: "ArrowRight" });
		await fireEvent.keyDown(svg, { key: "ArrowDown" });
		expect(current[0]).toEqual([20, 20]);
	});

	it("nudge clamps at 0 and 100", async () => {
		let current: [number, number][] = [];
		render(PolygonEditor, {
			props: { points: structuredClone(quad), stepSize: 20, onchange: (p: [number, number][]) => (current = p) },
		});
		const svg = document.querySelector(".polygon-editor") as SVGElement;
		await fireEvent.keyDown(svg, { key: "ArrowLeft" });
		expect(current[0]![0]).toBe(0);
	});

	it("enabled=false blocks editing interactions", async () => {
		let changed = false;
		render(PolygonEditor, {
			props: { points: structuredClone(quad), enabled: false, onchange: () => (changed = true) },
		});
		const svg = document.querySelector(".polygon-editor") as SVGElement;
		await fireEvent.keyDown(svg, { key: "ArrowRight" });
		expect(changed).toBe(false);
	});
});
