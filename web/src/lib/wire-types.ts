// SPDX-License-Identifier: GPL-2.0-or-later

// Wire types matching the server JSON shapes (camelCase serde).
// Monitor/plugin configs carry unknown keys — typed fields are the
// known surface, index signatures preserve the passthrough posture.

export interface SourceRtsp {
	protocol: string;
	mainStream: string;
	subStream?: string;
	[key: string]: unknown;
}

export interface PtzConfig {
	enable: boolean;
	onvifAddr: string;
	unsupported?: string[];
	[key: string]: unknown;
}

export interface AudioConfig {
	enable: boolean;
	unsupported?: string[];
	[key: string]: unknown;
}

export interface Monitor {
	id: string;
	name: string;
	enable: boolean;
	source: string;
	sourcertsp?: SourceRtsp;
	alwaysRecord: boolean;
	videoLength: number;
	ptz: PtzConfig;
	audio?: AudioConfig;
	[key: string]: unknown;
}

export type MonitorMap = Record<string, Monitor>;

export interface MonitorGroup {
	id: string;
	name: string;
	monitors: Record<string, boolean>;
}

export type MonitorGroupMap = Record<string, MonitorGroup>;

export interface Account {
	id: string;
	username: string;
	isAdmin: boolean;
	plainPassword?: string;
}

export type AccountMap = Record<string, Omit<Account, "plainPassword">>;

export interface MonitorInfo {
	codec?: string;
	audioCodec?: string;
	hasSubStream?: boolean;
	enable?: boolean;
	id?: string;
	name?: string;
	[key: string]: unknown;
}

export interface UiData {
	csrfToken: string;
	currentPage: string;
	isAdmin: boolean;
	monitors?: MonitorMap;
	monitorsInfo?: Record<string, MonitorInfo>;
	monitorGroups?: MonitorGroupMap;
	accounts?: AccountMap;
	plugins?: string[];
	[key: string]: unknown;
}

// Scan types — POST /api/scan result shape.
export interface ScanStream {
	rtspUrl: string;
	videoCodec: string;
	width: number;
	height: number;
	fps?: number;
	live: boolean;
	profileName?: string;
	role?: string;
	[key: string]: unknown;
}

export interface DiscoveredCamera {
	name: string;
	hardware?: string;
	xaddrs?: string;
	streams: ScanStream[];
	onvifAddr?: string;
	username?: string;
	password?: string;
	hasPtz?: boolean;
	hasAudio?: boolean;
	[key: string]: unknown;
}
