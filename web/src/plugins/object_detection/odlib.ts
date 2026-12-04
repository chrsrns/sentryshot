// SPDX-License-Identifier: GPL-2.0-or-later

// object_detection config model. Detector entries carry unknown nested
// keys — the wire shape evolves with the plugin — so patching is a
// shallow top-level merge that never drops nested foreign keys.

export interface OdConfig {
	enable: boolean;
	detectorName: string;
	feedRate: number;
	duration: number;
	useSubStream: boolean;
	thresholds: Record<string, unknown>;
	crop: Record<string, unknown>;
	mask: Record<string, unknown>;
	[key: string]: unknown;
}

export function odDefaults(detectorName: string): OdConfig {
	return {
		enable: false,
		detectorName,
		feedRate: 0.2,
		duration: 120,
		useSubStream: true,
		thresholds: {},
		crop: { size: 100, x: 0, y: 0 },
		mask: { enable: false, area: [] },
	};
}

export function patchOdConfig(existing: Record<string, unknown>, patch: object): OdConfig {
	return { ...existing, ...patch } as OdConfig;
}
