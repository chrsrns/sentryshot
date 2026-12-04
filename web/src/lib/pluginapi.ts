// SPDX-License-Identifier: GPL-2.0-or-later

// Typed plugin monitor-section API — replaces the edit_assets
// string-splice ABI. Plugins register a section at module scope; the
// Detection host region renders registered sections as collapsible
// cards, gated by uiData.plugins membership. Sections own disjoint
// subtrees of the monitor config (ownedPaths) and validate at
// save-click only — they are exempt from the built-in as-you-type
// validation.

import type { Component } from "svelte";
import type { Monitor } from "./wire-types";

export interface SectionProps {
	// The live form object — sections read/write only their owned keys.
	form: Monitor;
	// Whole-form save lock — every section input honors it.
	disabled: boolean;
}

export interface MonitorSectionRegistration {
	// Plugin name as it appears in the server config [[plugin]] tables
	// and uiData.plugins.
	plugin: string;
	title: string;
	// Monitor-config leaf paths this section owns. Paths must be
	// disjoint across registrations.
	ownedPaths: string[][];
	component: Component<SectionProps>;
	// Save-click validation. Return an error string or undefined.
	validate?: (form: Monitor) => string | undefined;
}

const registrations: MonitorSectionRegistration[] = [];

export function registerMonitorSection(reg: MonitorSectionRegistration): void {
	if (registrations.some((r) => r.plugin === reg.plugin)) {
		throw new Error(`duplicate monitor section registration: ${reg.plugin}`);
	}
	// Overlapping ownership = silent-clobber hazard — registration is
	// startup-only, so the check is cost-free.
	for (const other of registrations) {
		for (const path of reg.ownedPaths) {
			if (other.ownedPaths.some((p) => p.join("\x1f") === path.join("\x1f"))) {
				throw new Error(
					`overlapping ownedPaths: ${reg.plugin} and ${other.plugin} both own ${path.join(".")}`,
				);
			}
		}
	}
	registrations.push(reg);
}

// Sections render in registration order, filtered to active plugins.
export function activeSections(activePlugins: string[]): MonitorSectionRegistration[] {
	return registrations.filter((r) => activePlugins.includes(r.plugin));
}

// All registered validate hooks for the given active set — invoked at
// save-click; first error wins.
export function validateSections(
	form: Monitor,
	activePlugins: string[],
): { plugin: string; error: string } | undefined {
	for (const reg of activeSections(activePlugins)) {
		const error = reg.validate?.(form);
		if (error !== undefined) return { plugin: reg.plugin, error };
	}
	return undefined;
}

// Test-only registry reset.
export function resetRegistrationsForTest(): void {
	registrations.length = 0;
}
