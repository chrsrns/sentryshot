// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from "vitest";
import { combine, idCharset, maxLen, numberInRange, required, rtspUrl } from "./validation";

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
