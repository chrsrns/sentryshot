// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi, beforeEach } from "vitest";
import {
	computePrefill,
	injectCreds,
	maskUrlPassword,
	randomString,
	rescanPatch,
	sanitizeMonitorName,
	seedNewMonitor,
	streamWarnings,
	type ScanCamera,
} from "./scanwizard";

const cam: ScanCamera = {
	ip: "192.168.1.5",
	name: "front door",
	ptz: true,
	backchannel: true,
	xaddrs: ["http://192.168.1.5/onvif"],
	streams: [
		{ role: "main", rtspUrl: "rtsp://192.168.1.5/main", videoCodec: "h264", live: true },
		{ role: "sub", rtspUrl: "rtsp://192.168.1.5/sub", videoCodec: "h265", live: true },
	],
};

describe("randomString", () => {
	it("5 chars from the vanilla charset", () => {
		const s = randomString(5);
		expect(s).toHaveLength(5);
		expect(s).toMatch(/^[2-9a-hjkmnp-z]+$/);
	});
});

describe("injectCreds", () => {
	it("injects into creds-free url", () => {
		expect(injectCreds("rtsp://h/x", "u", "p")).toBe("rtsp://u:p@h/x");
	});
	it("skips url already carrying creds", () => {
		expect(injectCreds("rtsp://a:b@h/x", "u", "p")).toBe("rtsp://a:b@h/x");
	});
	it("empty creds pass through", () => {
		expect(injectCreds("rtsp://h/x", "", "")).toBe("rtsp://h/x");
	});
	it("encodes special chars", () => {
		expect(injectCreds("rtsp://h/x", "u@x", "p/w")).toBe("rtsp://u%40x:p%2Fw@h/x");
	});
});

describe("maskUrlPassword", () => {
	it("masks the password", () => {
		expect(maskUrlPassword("rtsp://u:secret@h/x")).toBe("rtsp://u:•••@h/x");
	});
});

describe("sanitizeMonitorName", () => {
	it("strips punct and whitespace", () => {
		expect(sanitizeMonitorName("front door!", "1.2.3.4")).toBe("frontdoor");
	});
	it("falls back to ip-derived name", () => {
		expect(sanitizeMonitorName("", "192.168.1.5")).toBe("Camera-192-168-1-5");
	});
});

describe("computePrefill", () => {
	it("streams, audio and ptz caps prefill", () => {
		const p = computePrefill(cam, cam.streams[0], cam.streams[1], "u", "p");
		expect(p.sourcertsp.mainStream).toBe("rtsp://u:p@192.168.1.5/main");
		expect(p.sourcertsp.subStream).toBe("rtsp://u:p@192.168.1.5/sub");
		expect(p.sourcertsp.protocol).toBe("tcp");
		expect(p.audio).toEqual({ enable: true });
		expect(p.ptz).toEqual({ enable: true, onvifAddr: "http://192.168.1.5/onvif" });
		expect(p.name).toBe("frontdoor");
	});

	it("no caps = no prefill keys", () => {
		const bare: ScanCamera = { ip: "1.1.1.1", streams: [] };
		const p = computePrefill(bare, undefined, undefined, "", "");
		expect(p.audio).toBeUndefined();
		expect(p.ptz).toBeUndefined();
		expect(p.sourcertsp.mainStream).toBe("");
	});
});

describe("streamWarnings", () => {
	it("unsupported codec warning inline", () => {
		const w = streamWarnings([{ role: "main", rtspUrl: "x", videoCodec: "mjpeg" }]);
		expect(w[0]).toMatch(/mjpeg/);
	});
	it("dead stream warning", () => {
		const w = streamWarnings([{ role: "main", rtspUrl: "x", videoCodec: "h264", live: false }]);
		expect(w[0]).toMatch(/dead/);
	});
	it("clean picks produce no warnings", () => {
		expect(streamWarnings([cam.streams[0]])).toEqual([]);
	});
});

describe("seedNewMonitor", () => {
	it("seeds a complete monitor object with spec defaults", () => {
		const m = seedNewMonitor("abc12", computePrefill(cam, cam.streams[0], undefined, "", "")) as Record<
			string,
			unknown
		>;
		expect(m.enable).toBe(true);
		expect(m.alwaysRecord).toBe(false);
		expect(m.videoLength).toBe(15);
		expect(m.source).toBe("rtsp");
		expect((m.sourcertsp as Record<string, unknown>).protocol).toBe("tcp");
		expect(m.ptz).toBeDefined();
		expect(m.audio).toBeDefined();
	});

	it("cap-absent camera seeds disabled ptz/audio skeletons", () => {
		const bare: ScanCamera = { ip: "1.1.1.1", streams: [] };
		const m = seedNewMonitor("x", computePrefill(bare, undefined, undefined, "", "")) as Record<
			string,
			never
		>;
		expect((m.ptz as unknown as Record<string, unknown>).enable).toBe(false);
		expect((m.audio as unknown as Record<string, unknown>).enable).toBe(false);
	});
});

describe("rescanPatch", () => {
	it("patches streams and caps only — never id or untouched keys", () => {
		const patch = rescanPatch(computePrefill(cam, cam.streams[0], cam.streams[1], "", ""));
		expect(patch.id).toBeUndefined();
		expect(patch.enable).toBeUndefined();
		expect(patch.name).toBeUndefined();
		expect(patch.alwaysRecord).toBeUndefined();
		expect(patch.sourcertsp).toBeDefined();
		expect(patch.ptz).toBeDefined();
		expect(patch.audio).toBeDefined();
	});
});

describe("monitor wire sanitization", () => {
	it("seedNewMonitor omits subStream when empty — empty string 422s server-side", async () => {
		const { seedNewMonitor } = await import("./scanwizard");
		const obj = seedNewMonitor("abc12", {
			name: "x",
			sourcertsp: { protocol: "tcp", mainStream: "rtsp://a", subStream: "" },
		}) as { sourcertsp: Record<string, string> };
		expect("subStream" in obj.sourcertsp).toBe(false);
	});

	it("seedNewMonitor keeps subStream when set", async () => {
		const { seedNewMonitor } = await import("./scanwizard");
		const obj = seedNewMonitor("abc12", {
			name: "x",
			sourcertsp: { protocol: "tcp", mainStream: "rtsp://a", subStream: "rtsp://b" },
		}) as { sourcertsp: Record<string, string> };
		expect(obj.sourcertsp.subStream).toBe("rtsp://b");
	});

	it("sanitizeMonitor strips empty subStream at any depth of the edit flow", async () => {
		const { sanitizeMonitor } = await import("./scanwizard");
		const obj = sanitizeMonitor({
			id: "x",
			sourcertsp: { protocol: "tcp", mainStream: "rtsp://a", subStream: "" },
		}) as { sourcertsp: Record<string, string> };
		expect("subStream" in obj.sourcertsp).toBe(false);
		expect(obj.sourcertsp.mainStream).toBe("rtsp://a");
	});
});
