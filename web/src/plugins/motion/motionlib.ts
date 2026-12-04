// SPDX-License-Identifier: GPL-2.0-or-later

// Motion zone data model — millionths-of-percent wire contract.
// Zone areas cross the wire as integer millionths of a percent
// (normalize: floor(1e6 * pct / 100)); the editor works in 0-100
// percentage space.

export function normalizeMillionths(pct: number): number {
	return Math.floor((1_000_000 * pct) / 100);
}

export function denormalizeMillionths(millionths: number): number {
	return Math.round((millionths * 100) / 1_000_000);
}

export interface ZoneWire {
	area: [number, number][]; // millionths-of-percent pairs
	enable: boolean;
	preview: boolean;
	sensitivity: number;
	thresholdMin: number;
	thresholdMax: number;
	// Plugin config evolves — unknown keys must round-trip, not drop.
	[key: string]: unknown;
}

export interface ZoneEditor {
	area: [number, number][]; // 0-100 percentage space
	enable: boolean;
	preview: boolean;
	sensitivity: number;
	thresholdMin: number;
	thresholdMax: number;
	[key: string]: unknown;
}

export function denormalizeZones(zones: ZoneWire[]): ZoneEditor[] {
	return zones.map((z) => ({
		...z,
		area: z.area.map(([x, y]) => [denormalizeMillionths(x), denormalizeMillionths(y)]),
	}));
}

export function normalizeZones(zones: ZoneEditor[]): ZoneWire[] {
	return zones.map((z) => ({
		...z,
		area: z.area.map(([x, y]) => [normalizeMillionths(x), normalizeMillionths(y)]),
	}));
}

export function defaultZone(): ZoneEditor {
	return {
		area: [
			[10, 10],
			[90, 10],
			[90, 90],
			[10, 90],
		],
		enable: true,
		preview: false,
		sensitivity: 0,
		thresholdMin: 0,
		thresholdMax: 100,
	};
}

export interface MotionConfig {
	enable: boolean;
	feedRate: number;
	duration: number;
	zones: ZoneWire[];
}

export function motionDefaults(): MotionConfig {
	return {
		enable: false,
		feedRate: 2,
		duration: 120,
		zones: normalizeZones([defaultZone()]),
	};
}
