// SPDX-License-Identifier: GPL-2.0-or-later

// In-app navigation guard — the edit form publishes its dirty/saving
// state here; monitor switches and tab switches consult it. Mid-flight
// save blocks navigation outright (completion never lands on a hidden
// form); dirty state demands an explicit user choice.

export const navigationGuard = $state({
	dirty: false,
	saving: false,
});

export type NavDecision = "allow" | "blocked-saving" | "needs-confirm";

export function checkNavigation(): NavDecision {
	if (navigationGuard.saving) return "blocked-saving";
	if (navigationGuard.dirty) return "needs-confirm";
	return "allow";
}
