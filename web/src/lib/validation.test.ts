// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { combine, idCharset, maxLen, numberInRange, required, rtspUrl, usernameChars, byteLen } from "./validation";

describe("validation rules", () => {
	it("required", () => {
		expect(required()("")).toBeTruthy();
		expect(required()("  ")).toBeTruthy();
		expect(required()("x")).toBeUndefined();
	});
	it("maxLen", () => {
		expect(maxLen(3)("abcd")).toBeTruthy();
		expect(maxLen(3)("abc")).toBeUndefined();
	});
	it("idCharset alphanumeric incl unicode", () => {
		expect(idCharset()("abc123")).toBeUndefined();
		expect(idCharset()("äöü")).toBeUndefined();
		expect(idCharset()("a-b")).toBeTruthy();
		expect(idCharset()("a_b")).toBeTruthy();
	});
	it("numberInRange", () => {
		expect(numberInRange(1, 15)("x")).toBeTruthy();
		expect(numberInRange(1, 15)("0")).toBeTruthy();
		expect(numberInRange(1, 15)("10")).toBeUndefined();
	});
	it("rtspUrl", () => {
		expect(rtspUrl()("rtsp://cam/x")).toBeUndefined();
		expect(rtspUrl()("http://cam")).toBeTruthy();
		expect(rtspUrl()("not a url")).toBeTruthy();
		expect(rtspUrl()("")).toBeUndefined();
	});
	it("combine short-circuits in order", () => {
		const r = combine(required(), maxLen(2));
		expect(r("")).toBe("required");
		expect(r("abc")).toBe("max 2 characters");
		expect(r("ab")).toBeUndefined();
	});
});

describe("monitorNameChars", () => {
	it("rejects spaces — server charset is alnum+underscore+dash only", async () => {
		const { monitorNameChars } = await import("./validation");
		expect(monitorNameChars()("has space")).toBeDefined();
	});
	it("accepts alnum, dash, underscore, unicode letters", async () => {
		const { monitorNameChars } = await import("./validation");
		expect(monitorNameChars()("VIGI-C340_W")).toBeUndefined();
		expect(monitorNameChars()("kamera-ü")).toBeUndefined();
	});
	it("rejects other punctuation", async () => {
		const { monitorNameChars } = await import("./validation");
		expect(monitorNameChars()("cam.1")).toBeDefined();
		expect(monitorNameChars()("cam!")).toBeDefined();
	});
});

describe("byte-aware length", () => {
	it("maxLen counts utf-8 bytes, not utf-16 units — server .len() is bytes", () => {
		const name = "\u4e2d".repeat(30);
		expect(name.length).toBe(30);
		expect(byteLen(name)).toBe(90);
		expect(maxLen(64)(name)).toBeTruthy();
		expect(maxLen(64)("a".repeat(64))).toBeUndefined();
		expect(maxLen(64)("a".repeat(65))).toBeTruthy();
	});
});

describe("username charset — server mirrored", () => {
	it("rejects uppercase, spaces, punctuation; allows lowercase alnum + dash underscore", () => {
		expect(usernameChars()("alpha-1_x")).toBeUndefined();
		expect(usernameChars()("Alpha")).toBeTruthy();
		expect(usernameChars()("has space")).toBeTruthy();
		expect(usernameChars()("bad!char")).toBeTruthy();
	});

	it("username length limit is 64 bytes", () => {
		expect(usernameChars()("a".repeat(64))).toBeUndefined();
		expect(usernameChars()("a".repeat(65))).toBeTruthy();
		expect(usernameChars()("")).toBeTruthy();
	});
});
