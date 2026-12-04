// SPDX-License-Identifier: GPL-2.0-or-later

import { render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import App from "./App.svelte";

describe("scaffold", () => {
	it("renders the smoke component", () => {
		render(App);
		expect(screen.getByText("svelte settings scaffold")).toBeTruthy();
	});
});
