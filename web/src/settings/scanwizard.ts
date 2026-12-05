// SPDX-License-Identifier: GPL-2.0-or-later

// Scan wizard logic — scan protocol types, prefill computation,
// warnings, and the create-mode object seeding. Component-independent.

export interface ScanStream {
	role: string;
	rtspUrl: string;
	profileName?: string;
	live?: boolean;
	videoCodec?: string;
}

export interface ScanCamera {
	ip: string;
	name?: string;
	hardware?: string;
	needsAuth?: boolean;
	ptz?: boolean;
	backchannel?: boolean;
	vigiTalk?: boolean;
	xaddrs?: string[];
	streams: ScanStream[];
}

export interface ScanResult {
	cameras: ScanCamera[];
	truncated?: boolean;
}

export const SUPPORTED_SCAN_CODECS = new Set(["h264", "h265"]);

export function randomString(length: number): string {
	const charSet = "23456789abcdefghjkmnpqrstuvwxyz";
	const values = new Uint32Array(length);
	crypto.getRandomValues(values);
	let output = "";
	for (const v of values) {
		output += charSet.charAt(v! % charSet.length);
	}
	return output;
}

export function maskUrlPassword(url: string): string {
	return url.replace(/^(rtsp:\/\/[^/:@]+:)[^@]*@/, "$1•••@");
}

// ASCII punct/whitespace strip; keeps unicode letters. 64-byte UTF-8
// boundary, no mid-character cuts.
export function sanitizeMonitorName(name: string | undefined, ip: string): string {
	const clean = (name ?? "").replaceAll(/[\s!-,./:-@[-^`{-~]/g, "");
	let out = "";
	let bytes = 0;
	for (const c of clean) {
		const n = new TextEncoder().encode(c).length;
		if (bytes + n > 64) break;
		out += c;
		bytes += n;
	}
	return out === "" ? `Camera-${ip.replaceAll(/[.:]/g, "-")}` : out;
}

// Inject scan creds into a creds-free rtsp url. Urls already carrying
// creds pass through verbatim.
export function injectCreds(url: string, user: string, pass: string): string {
	if (user === "" && pass === "") return url;
	if (/^rtsp:\/\/[^/@]*@/.test(url)) return url;
	return url.replace("rtsp://", `rtsp://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@`);
}

export interface WizardPrefill {
	name: string;
	sourcertsp: { protocol: string; mainStream: string; subStream: string };
	audio?: { enable: boolean };
	ptz?: { enable: boolean; onvifAddr: string };
}

export function computePrefill(
	cam: ScanCamera,
	main: ScanStream | undefined,
	sub: ScanStream | undefined,
	user: string,
	pass: string,
): WizardPrefill {
	const prefill: WizardPrefill = {
		name: sanitizeMonitorName(cam.name, cam.ip),
		sourcertsp: {
			protocol: "tcp",
			mainStream: main === undefined ? "" : injectCreds(main.rtspUrl, user, pass),
			subStream: sub === undefined ? "" : injectCreds(sub.rtspUrl, user, pass),
		},
	};
	if (cam.backchannel === true || cam.vigiTalk === true) {
		prefill.audio = { enable: true };
	}
	if (cam.ptz === true) {
		const httpXaddr = (cam.xaddrs ?? []).find((x) => x.startsWith("http://"));
		prefill.ptz = { enable: true, onvifAddr: httpXaddr ?? "" };
	}
	return prefill;
}

// Inline non-blocking warnings — never a confirm gate.
export function streamWarnings(picked: (ScanStream | undefined)[]): string[] {
	const present = picked.filter((st): st is ScanStream => st !== undefined);
	const unsupported = present.filter((st) => !SUPPORTED_SCAN_CODECS.has(st.videoCodec ?? ""));
	const dead = present.filter((st) => st.live === false);
	return [
		...(unsupported.length > 0
			? [
					`picked stream(s) use ${unsupported.map((st) => st.videoCodec).join(", ")} — SentryShot only supports h264 and h265`,
				]
			: []),
		...(dead.length > 0 ? ["picked stream(s) sent no media during the probe — dead"] : []),
	];
}

// The server deserializes subStream as a URL when the key is present —
// an empty string is a parse failure (422), not "unset". Omit the key.
export function sanitizeMonitor(obj: Record<string, unknown>): Record<string, unknown> {
	const out = JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
	const rtsp = out.sourcertsp as Record<string, unknown> | undefined;
	if (rtsp !== undefined && rtsp.subStream === "") {
		delete rtsp.subStream;
	}
	return out;
}

// Create mode seeds a COMPLETE monitor object — the server Config has
// no serde defaults, so a partial prefill PUT is rejected at extraction.
export function seedNewMonitor(
	id: string,
	prefill: WizardPrefill,
): Record<string, unknown> {
	return sanitizeMonitor({
		id,
		name: prefill.name,
		enable: true,
		source: "rtsp",
		alwaysRecord: false,
		videoLength: 15,
		sourcertsp: prefill.sourcertsp,
		ptz: prefill.ptz ?? { enable: false, onvifAddr: "" },
		audio: prefill.audio ?? { enable: false },
	});
}

// Rescan patch — streams/caps/prefills only. id and untouched config
// keys are never in the patch; the patch lands on a clean form base
// (rescan entry is disabled while dirty).
export function rescanPatch(prefill: WizardPrefill): Record<string, unknown> {
	return {
		sourcertsp: prefill.sourcertsp,
		...(prefill.audio === undefined ? {} : { audio: prefill.audio }),
		...(prefill.ptz === undefined ? {} : { ptz: prefill.ptz }),
	};
}
