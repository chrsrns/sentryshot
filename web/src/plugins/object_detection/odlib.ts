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

// Crop editor contract — matches vanilla: x/y clamp 0-99, size 1-100,
// size shrunk so max(x,y)+size never exceeds 100. Crop crosses the
// wire in millionths of percent like zone areas.

export interface CropEditor {
	x: number;
	y: number;
	size: number;
}

export function clampCrop(crop: CropEditor): CropEditor {
	const x = Math.max(0, Math.min(99, Math.round(crop.x)));
	const y = Math.max(0, Math.min(99, Math.round(crop.y)));
	let size = Math.max(1, Math.min(100, Math.round(crop.size)));
	const max = Math.max(x, y);
	if (max + size > 100) size = 100 - max;
	return { x, y, size };
}

const MILLION = 1_000_000;

export function cropToWire(crop: CropEditor, existing?: Record<string, unknown>): Record<string, unknown> {
	return {
		...(existing ?? {}),
		x: Math.round((crop.x / 100) * MILLION),
		y: Math.round((crop.y / 100) * MILLION),
		size: Math.round((crop.size / 100) * MILLION),
	};
}

export function cropFromWire(wire: Record<string, unknown>): CropEditor {
	const num = (v: unknown): number => (typeof v === "number" ? v : 0);
	return {
		x: Math.round((num(wire.x) / MILLION) * 100),
		y: Math.round((num(wire.y) / MILLION) * 100),
		size: Math.round((num(wire.size) / MILLION) * 100),
	};
}

// Thresholds keyed by label name — the server looks up
// `thresholds.get(&detection.label)`; index keys are dead config.
export function readThresholds(
	wire: Record<string, unknown>,
	labels: string[],
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const label of labels) {
		const v = wire[label];
		if (typeof v === "number") out[label] = v;
	}
	return out;
}
