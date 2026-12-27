// SPDX-License-Identifier: GPL-2.0-or-later

// @ts-check

/* eslint-disable require-await */

import { uidReset } from "../libs/common.js";
import { newSlowPollStream, newStreamerBtn } from "./streamer.js";
import { jest } from "@jest/globals";

describe("feed", () => {
	const originalPlay = HTMLMediaElement.prototype.play;
	/** @type {any} */
	let playMock;
	beforeEach(() => {
		playMock = jest.fn(() => Promise.resolve());
		HTMLMediaElement.prototype.play = playMock;
	});
	afterEach(() => {
		HTMLMediaElement.prototype.play = originalPlay;
	});

	test("unsupported codec surfaces a fatal error without retrying", async () => {
		const fetches = [];
		global.fetch = (url) => {
			fetches.push(String(url));
			return Promise.resolve({
				status: 200,
				json: () =>
					Promise.resolve({
						startTimeNs: "0",
						codecs: "hvc1.1.6.L93.B0",
					}),
			});
		};
		const isTypeSupported = jest.fn(() => false);
		// @ts-ignore
		function FakeMediaSource() {}
		FakeMediaSource.isTypeSupported = (mime) => isTypeSupported(mime);
		window.MediaSource = FakeMediaSource;
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await new Promise((resolve) => { setTimeout(resolve, 10); });
		feed.destroy();

		// The fatal path surfaces the error via console.error; a returned
		// (retried) error never reaches it.
		expect(consoleError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: expect.stringContaining("codec unsupported"),
			}),
		);
		consoleError.mockRestore();
		// @ts-ignore
		delete window.MediaSource;

		expect(isTypeSupported).toHaveBeenCalledWith(
			'video/mp4; codecs="hvc1.1.6.L93.B0"',
		);
		// Only the start-session fetch; play was never reached.
		expect(fetches.filter((u) => u.includes("start-session"))).toHaveLength(1);
		expect(fetches.filter((u) => u.includes("/play"))).toHaveLength(0);
		// The fatal gate surfaces an on-tile hint naming the codec family.
		const hint = feed.elem.querySelector(".js-media-unsupported");
		expect(hint && hint.textContent).toContain("hvc1");
	});

	test("play error status is not appended and restarts the session", async () => {
		const fetches = [];
		global.fetch = (url) => {
			fetches.push(String(url));
			if (String(url).includes("start-session")) {
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			// play -> error status; its body must never reach appendBuffer.
			return Promise.resolve({
				status: 410,
				arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
				text: () => Promise.resolve("frames expired"),
			});
		};
		const appendBuffer = jest.fn();
		// @ts-ignore
		function FakeMediaSource() {}
		FakeMediaSource.isTypeSupported = () => true;
		FakeMediaSource.prototype.addEventListener = (type, fn) => {
			if (type === "sourceopen") queueMicrotask(fn);
		};
		FakeMediaSource.prototype.addSourceBuffer = () => ({
			buffered: { length: 0 },
			addEventListener() {},
			appendBuffer,
			remove() {},
		});
		window.MediaSource = FakeMediaSource;
		// @ts-ignore
		URL.createObjectURL = () => "blob:x";

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await new Promise((resolve) => { setTimeout(resolve, 30); });
		feed.destroy();
		// @ts-ignore
		delete window.MediaSource;
		// @ts-ignore
		delete URL.createObjectURL;

		expect(appendBuffer).not.toHaveBeenCalled();
		expect(fetches.filter((u) => u.includes("/play")).length).toBeGreaterThan(0);
	});

	test("prune keeps the playhead inside the buffered range", async () => {
		global.fetch = (url) => {
			if (String(url).includes("start-session")) {
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			return Promise.resolve({
				status: 200,
				arrayBuffer: () =>
					new Promise((resolve) => {
						setTimeout(() => resolve(new ArrayBuffer(4)), 0);
					}),
			});
		};
		// SourceBuffer with real MSE semantics: append/remove mutate the
		// buffered ranges asynchronously, on the updateend event.
		let ranges = [[0, 0]];
		const listeners = [];
		const fire = () =>
			queueMicrotask(() => {
				for (const f of listeners.splice(0)) f();
			});
		const sourceBuffer = {
			get buffered() {
				return {
					length: ranges.length,
					start: (i) => ranges[i][0],
					end: (i) => ranges[i][1],
				};
			},
			addEventListener(type, fn) {
				if (type === "updateend") listeners.push(fn);
			},
			appendBuffer() {
				const [start, end] = ranges.at(-1);
				ranges = [[start, end + 8]];
				fire();
			},
			remove(_start, end) {
				const bufferEnd = ranges.at(-1)[1];
				// The range mutates when the remove completes (updateend),
				// not when remove() is called.
				queueMicrotask(() => {
					ranges = [[end, bufferEnd]];
				});
				fire();
			},
		};
		// @ts-ignore
		function FakeMediaSource() {}
		FakeMediaSource.isTypeSupported = () => true;
		FakeMediaSource.prototype.addEventListener = (type, fn) => {
			if (type === "sourceopen") queueMicrotask(fn);
		};
		FakeMediaSource.prototype.addSourceBuffer = () => sourceBuffer;
		window.MediaSource = FakeMediaSource;
		// @ts-ignore
		URL.createObjectURL = () => "blob:x";

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		const $video = feed.elem.querySelector("video");
		// Playhead lags behind a long catch-up backlog.
		$video.currentTime = 3;
		await new Promise((resolve) => { setTimeout(resolve, 100); });
		feed.destroy();
		// @ts-ignore
		delete window.MediaSource;
		// @ts-ignore
		delete URL.createObjectURL;

		// Buffer exceeded 15s so the front was pruned; the playhead must
		// have been moved into the remaining range, not left in the hole.
		expect(ranges[0][0]).toBeGreaterThan(0);
		expect($video.currentTime).toBeGreaterThanOrEqual(ranges[0][0]);
	});

	test("supported codec passes the gate", async () => {
		global.fetch = () =>
			Promise.resolve({
				status: 200,
				json: () =>
					Promise.resolve({
						startTimeNs: "0",
						codecs: "avc1.64001E",
					}),
			});
		const isTypeSupported = jest.fn(() => true);
		// @ts-ignore
		window.MediaSource = class {
			static isTypeSupported(mime) {
				return isTypeSupported(mime);
			}
			addEventListener() {}
		};
		// @ts-ignore
		URL.createObjectURL = () => "blob:x";

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await new Promise((resolve) => { setTimeout(resolve, 10); });
		feed.destroy();
		// @ts-ignore
		delete window.MediaSource;
		// @ts-ignore
		delete URL.createObjectURL;

		expect(isTypeSupported).toHaveBeenCalledWith('video/mp4; codecs="avc1.64001E"');
	});

	test("rendering", () => {
		uidReset();
		const monitor = { id: "a", name: "my-monitor" };
		const buttons = [newStreamerBtn.fullscreen()];
		const feed = newSlowPollStream(monitor, true, buttons);

		expect(feed.elem.outerHTML).toMatchInlineSnapshot(`
<div class="flex justify-center">
  <div class="relative flex justify-center items-center w-full"
       style="max-height: 100vh; align-self: center; --player-timeline-width: 90%; overflow: hidden;"
  >
    <input id="uid1"
           class="player-overlay-checkbox absolute"
           style="opacity: 0;"
           type="checkbox"
    >
    <label for="uid1"
           class="absolute w-full h-full"
           style="z-index: 1; opacity: 0.5;"
    >
    </label>
    <div class="player-overlay absolute flex bg-color1 text-color text-1.3 px-1"
         style="z-index: 2; left: 0; top: 0; border: none; border-bottom-right-radius: var(--radius-md);"
    >
      my-monitor
    </div>
    <div class="player-overlay absolute flex justify-center rounded-md bg-color1"
         style="z-index: 2; bottom: 0; margin-bottom: 5%; border: none;"
    >
      <button class="js-fullscreen-btn feed-btn p-1 bg-transparent">
        <img class="icon-filter"
             style="height: calc(var(--scale) * 1.5rem); aspect-ratio: 1;"
             src="assets/icons/feather/maximize.svg"
        >
      </button>
    </div>
    <video class="w-full h-full"
           style="max-height: 100vh; object-fit: contain;"
           autoplay
           muted
           disablepictureinpicture
           playsinline
           type="video/mp4"
    >
    </video>
  </div>
</div>
`);
	});

	test("codec badge shows the sub-stream codec when preferring low res", () => {
		global.fetch = () => new Promise(() => {});
		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "hvc1.1.6.L93.B0",
				subCodec: "avc1.42E01E",
			},
			true,
			[],
		);
		const badge = feed.elem.querySelector(".player-overlay-codec");
		expect(badge && badge.textContent).toBe("avc1");
		feed.destroy();
	});

	test("codec badge shows the main codec without preferLowRes", () => {
		global.fetch = () => new Promise(() => {});
		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "hvc1.1.6.L93.B0",
				subCodec: "avc1.42E01E",
			},
			false,
			[],
		);
		const badge = feed.elem.querySelector(".player-overlay-codec");
		expect(badge && badge.textContent).toBe("hvc1");
		feed.destroy();
	});

	test("codec badge falls back to main codec and is absent without codec", () => {
		global.fetch = () => new Promise(() => {});
		// Sub stream preferred but has no codec: fall back to main.
		const feed = newSlowPollStream(
			{ id: "a", name: "m", hasSubStream: true, codec: "avc1.42E01E" },
			true,
			[],
		);
		const badge3 = feed.elem.querySelector(".player-overlay-codec");
		expect(badge3 && badge3.textContent).toBe("avc1");
		feed.destroy();

		// No codec at all: no badge.
		const feed2 = newSlowPollStream({ id: "a", name: "m" }, true, []);
		expect(feed2.elem.querySelector(".player-overlay-codec")).toBeNull();
		feed2.destroy();
	});

	/**
	 * Install a fake MediaSource with controllable sourceopen/updateend.
	 * @param {{sourceOpen?: boolean, updateEnd?: boolean, isTypeSupported?: (mime: string) => boolean}} [opts]
	 */
	function installFakeMse(opts = {}) {
		const {
			sourceOpen = true,
			updateEnd = true,
			isTypeSupported = () => true,
		} = opts;
		// @ts-ignore
		function FakeMediaSource() {}
		FakeMediaSource.isTypeSupported = (mime) => isTypeSupported(mime);
		FakeMediaSource.prototype.addEventListener = (type, fn) => {
			if (type === "sourceopen" && sourceOpen) fn();
		};
		FakeMediaSource.prototype.addSourceBuffer = () => ({
			buffered: { length: 0 },
			addEventListener(type, fn) {
				if (type === "updateend" && updateEnd) fn();
			},
			appendBuffer() {},
			remove() {},
		});
		window.MediaSource = FakeMediaSource;
		// @ts-ignore
		URL.createObjectURL = () => "blob:x";
	}

	/**
	 * @param {Array<{status: number, text?: () => Promise<string>, arrayBuffer?: () => Promise<ArrayBuffer>}>} playResponses
	 * @param {string[]} fetches
	 */
	function installStartSessionFetch(fetches, playResponses = []) {
		let playIndex = 0;
		global.fetch = (url, opts = {}) => {
			const u = String(url);
			fetches.push(u);
			if (u.includes("start-session")) {
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			const next = playResponses[playIndex];
			playIndex += 1;
			if (next !== undefined) {
				return Promise.resolve(next);
			}
			return new Promise((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
			});
		};
	}

	function cleanupFakeMse(consoleError, consoleWarn) {
		jest.useRealTimers();
		// @ts-ignore
		delete window.MediaSource;
		// @ts-ignore
		delete URL.createObjectURL;
		consoleError.mockRestore();
		consoleWarn.mockRestore();
	}

	test("startup grace delays watchdog restart until 15s", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		await jest.advanceTimersByTimeAsync(9000);
		expect(fetches.filter((u) => u.includes("start-session"))).toHaveLength(1);
		expect(consoleWarn).not.toHaveBeenCalled();

		await jest.advanceTimersByTimeAsync(12000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect(
			fetches.filter((u) => u.includes("start-session")).length,
		).toBeGreaterThanOrEqual(2);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("playing stall aborts after 12s without timeupdate", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		const $video = feed.elem.querySelector("video");
		// A frame was presented: playing-phase stall window applies.
		// @ts-ignore
		$video.ontimeupdate();
		await jest.advanceTimersByTimeAsync(8000);
		expect(fetches.filter((u) => u.includes("start-session"))).toHaveLength(1);

		await jest.advanceTimersByTimeAsync(8000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect(
			fetches.filter((u) => u.includes("start-session")).length,
		).toBeGreaterThanOrEqual(2);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("startup phase resets on each attempt", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		await jest.advanceTimersByTimeAsync(16000);
		await jest.advanceTimersByTimeAsync(3000);
		const afterFirstRestart = fetches.filter((u) =>
			u.includes("start-session"),
		).length;
		expect(afterFirstRestart).toBeGreaterThanOrEqual(2);

		// Second attempt gets a fresh 15s startup grace.
		await jest.advanceTimersByTimeAsync(10000);
		expect(
			fetches.filter((u) => u.includes("start-session")),
		).toHaveLength(afterFirstRestart);

		await jest.advanceTimersByTimeAsync(10000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect(
			fetches.filter((u) => u.includes("start-session")).length,
		).toBeGreaterThan(afterFirstRestart);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("cancellation exits without restart or logging", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		feed.destroy();
		await jest.advanceTimersByTimeAsync(10000);
		cleanupFakeMse(consoleError, consoleWarn);

		expect(fetches.filter((u) => u.includes("start-session"))).toHaveLength(1);
		expect(consoleError).not.toHaveBeenCalled();
		expect(consoleWarn).not.toHaveBeenCalled();
	});

	test("session id stays stable across restarts", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		await jest.advanceTimersByTimeAsync(20000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions.length).toBeGreaterThanOrEqual(2);
		const ids = new Set(
			startSessions.map((u) => new URL(u).searchParams.get("session-id")),
		);
		expect(ids.size).toBe(1);
	});

	test("returned play fault surfaces as error and restarts", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches, [
			{
				status: 410,
				text: () => Promise.resolve("frames expired"),
			},
		]);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(1000);
		expect(consoleError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: expect.stringContaining("play failed"),
			}),
		);
		await jest.advanceTimersByTimeAsync(4000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect(
			fetches.filter((u) => u.includes("start-session")).length,
		).toBeGreaterThanOrEqual(2);
	});

	test("sourceopen wait is abortable by startup timeout", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: false, updateEnd: false });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(20000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect(
			fetches.filter((u) => u.includes("start-session")).length,
		).toBeGreaterThanOrEqual(2);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("updateend wait is abortable by startup timeout", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches, [
			{
				status: 200,
				arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
			},
		]);
		installFakeMse({ sourceOpen: true, updateEnd: false });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(20000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect(
			fetches.filter((u) => u.includes("start-session")).length,
		).toBeGreaterThanOrEqual(2);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("abort during stagger delay cancels without starting", async () => {
		jest.useFakeTimers();
		const fetches = [];
		global.fetch = (url) => {
			fetches.push(String(url));
			return new Promise(() => {});
		};
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, [], 400);
		await jest.advanceTimersByTimeAsync(100);
		feed.destroy();
		await jest.advanceTimersByTimeAsync(1000);
		cleanupFakeMse(consoleError, consoleWarn);

		expect(fetches).toHaveLength(0);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("slow startup switches the tile to its sub-stream", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "hvc1.1.6.L93.B0",
				subCodec: "avc1.42E01E",
			},
			false,
			[],
		);
		await jest.advanceTimersByTimeAsync(0);
		const $video = feed.elem.querySelector("video");
		// First frame presented 4s after start: over the 3s slow threshold.
		await jest.advanceTimersByTimeAsync(4000);
		// @ts-ignore
		$video.ontimeupdate();
		// Freeze -> 12s stall abort -> switch -> 3s sleep -> restart.
		await jest.advanceTimersByTimeAsync(17000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions.length).toBeGreaterThanOrEqual(2);
		expect(startSessions[0]).toContain("sub-stream=false");
		expect(startSessions.at(-1)).toContain("sub-stream=true");
		expect(consoleError).not.toHaveBeenCalled();
		const badge = feed.elem.querySelector(".player-overlay-codec");
		expect(badge && badge.textContent).toBe("avc1");
	});

	test("runtime subCodec gate blocks adaptive switch", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "hvc1.1.6.L93.B0",
			},
			false,
			[],
		);
		await jest.advanceTimersByTimeAsync(0);
		const $video = feed.elem.querySelector("video");
		await jest.advanceTimersByTimeAsync(4000);
		// @ts-ignore
		$video.ontimeupdate();
		await jest.advanceTimersByTimeAsync(17000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions.length).toBeGreaterThanOrEqual(2);
		expect(startSessions.every((u) => u.includes("sub-stream=false"))).toBe(
			true,
		);
	});

	test("browser codec gate blocks adaptive switch", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({
			sourceOpen: true,
			updateEnd: true,
			isTypeSupported: (mime) => !mime.includes("hvc1"),
		});
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "avc1.42E01E",
				subCodec: "hvc1.1.6.L93.B0",
			},
			false,
			[],
		);
		await jest.advanceTimersByTimeAsync(0);
		const $video = feed.elem.querySelector("video");
		await jest.advanceTimersByTimeAsync(4000);
		// @ts-ignore
		$video.ontimeupdate();
		await jest.advanceTimersByTimeAsync(17000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions.length).toBeGreaterThanOrEqual(2);
		expect(startSessions.every((u) => u.includes("sub-stream=false"))).toBe(
			true,
		);
	});

	test("switched-run 404 reverts to main and does not re-arm", async () => {
		jest.useFakeTimers();
		const fetches = [];
		let startCount = 0;
		global.fetch = (url, opts = {}) => {
			const u = String(url);
			fetches.push(u);
			if (u.includes("start-session")) {
				startCount += 1;
				if (startCount === 2) {
					return Promise.resolve({
						status: 404,
						text: () => Promise.resolve("muxer not exist"),
					});
				}
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			return new Promise((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
			});
		};
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "avc1.42E01E",
				subCodec: "avc1.64001E",
			},
			false,
			[],
		);
		await jest.advanceTimersByTimeAsync(0);
		const $video = feed.elem.querySelector("video");
		await jest.advanceTimersByTimeAsync(4000);
		// @ts-ignore
		$video.ontimeupdate();
		// First restart switches to sub (404), reverts, then runs main.
		await jest.advanceTimersByTimeAsync(24000);
		// Another main-stream startup timeout must not switch again.
		await jest.advanceTimersByTimeAsync(20000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions[0]).toContain("sub-stream=false");
		expect(startSessions[1]).toContain("sub-stream=true");
		expect(startSessions[2]).toContain("sub-stream=false");
		expect(startSessions.slice(2).every((u) => u.includes("sub-stream=false"))).toBe(
			true,
		);
		const badge = feed.elem.querySelector(".player-overlay-codec");
		expect(badge && badge.textContent).toBe("avc1");
	});

	test("switched-run codec failure reverts with no overlay", async () => {
		jest.useFakeTimers();
		const fetches = [];
		let startCount = 0;
		global.fetch = (url, opts = {}) => {
			const u = String(url);
			fetches.push(u);
			if (u.includes("start-session")) {
				startCount += 1;
				const codecs = startCount === 2 ? "vp9.00" : "avc1.42E01E";
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs,
						}),
				});
			}
			return new Promise((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
			});
		};
		installFakeMse({
			sourceOpen: true,
			updateEnd: true,
			isTypeSupported: (mime) => !mime.includes("vp9"),
		});
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
		const consoleInfo = jest.spyOn(console, "info").mockImplementation(() => {});

		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "avc1.42E01E",
				subCodec: "avc1.64001E",
			},
			false,
			[],
			0,
			true,
		);
		await jest.advanceTimersByTimeAsync(0);
		const $video = feed.elem.querySelector("video");
		await jest.advanceTimersByTimeAsync(4000);
		// @ts-ignore
		$video.ontimeupdate();
		await jest.advanceTimersByTimeAsync(24000);
		const pre = feed.elem.querySelector("pre");
		expect(pre && pre.textContent).toContain("restarts=2");
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);
		consoleInfo.mockRestore();

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions[0]).toContain("sub-stream=false");
		expect(startSessions[1]).toContain("sub-stream=true");
		expect(startSessions[2]).toContain("sub-stream=false");
		expect(feed.elem.querySelector(".js-media-unsupported")).toBeNull();
		const badge = feed.elem.querySelector(".player-overlay-codec");
		expect(badge && badge.textContent).toBe("avc1");
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("firstFrame uses first timeupdate even before append completes", async () => {
		jest.useFakeTimers();
		let playCalls = 0;
		const fetches = [];
		global.fetch = (url, opts = {}) => {
			const u = String(url);
			fetches.push(u);
			if (u.includes("start-session")) {
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			playCalls += 1;
			if (playCalls === 1) {
				return Promise.resolve({
					status: 200,
					arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
				});
			}
			return new Promise((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
			});
		};
		/** @type {(() => void) | undefined} */
		let pendingUpdateEnd;
		// @ts-ignore
		function FakeMediaSource() {}
		FakeMediaSource.isTypeSupported = () => true;
		FakeMediaSource.prototype.addEventListener = (type, fn) => {
			if (type === "sourceopen") fn();
		};
		FakeMediaSource.prototype.addSourceBuffer = () => ({
			buffered: { length: 0 },
			addEventListener(type, fn) {
				if (type === "updateend") pendingUpdateEnd = fn;
			},
			appendBuffer() {},
			remove() {},
		});
		window.MediaSource = FakeMediaSource;
		// @ts-ignore
		URL.createObjectURL = () => "blob:x";
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
		const consoleInfo = jest.spyOn(console, "info").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, [], 0, true);
		await jest.advanceTimersByTimeAsync(1000);
		const $video = feed.elem.querySelector("video");
		// First timeupdate arrives before append completes.
		// @ts-ignore
		$video.ontimeupdate();
		expect(pendingUpdateEnd).toBeDefined();
		if (pendingUpdateEnd !== undefined) {
			pendingUpdateEnd();
		}
		await jest.advanceTimersByTimeAsync(1000);
		// @ts-ignore
		$video.ontimeupdate();
		await jest.advanceTimersByTimeAsync(0);
		expect(consoleInfo).toHaveBeenCalledWith(
			expect.stringContaining("firstFrame=1000ms"),
		);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);
		consoleInfo.mockRestore();
	});

	test("badge element is created on switch and removed on revert without main codec", async () => {
		jest.useFakeTimers();
		const fetches = [];
		let startCount = 0;
		global.fetch = (url, opts = {}) => {
			const u = String(url);
			fetches.push(u);
			if (u.includes("start-session")) {
				startCount += 1;
				if (startCount === 2) {
					return Promise.resolve({
						status: 404,
						text: () => Promise.resolve("muxer not exist"),
					});
				}
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			return new Promise((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
			});
		};
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				subCodec: "avc1.42E01E",
			},
			false,
			[],
		);
		expect(feed.elem.querySelector(".player-overlay-codec")).toBeNull();
		await jest.advanceTimersByTimeAsync(0);
		const $video = feed.elem.querySelector("video");
		await jest.advanceTimersByTimeAsync(4000);
		// @ts-ignore
		$video.ontimeupdate();
		// Switch creates the badge, then 404 revert removes it (main codec absent).
		await jest.advanceTimersByTimeAsync(24000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions[1]).toContain("sub-stream=true");
		expect(feed.elem.querySelector(".player-overlay-codec")).toBeNull();
	});

	test("startDelayMs delays the first start-session", async () => {
		jest.useFakeTimers();
		const fetches = [];
		global.fetch = (url) => {
			fetches.push(String(url));
			return new Promise(() => {});
		};
		const feed = newSlowPollStream({ id: "a", name: "m" }, true, [], 400);
		await jest.advanceTimersByTimeAsync(300);
		expect(fetches).toHaveLength(0);
		await jest.advanceTimersByTimeAsync(200);
		expect(fetches.some((u) => u.includes("start-session"))).toBe(true);
		feed.destroy();
		jest.useRealTimers();
	});

	test("stagger delay is excluded from startup watchdog timing", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, [], 400);
		// 400ms stagger + 14000ms attempt is still inside the 15s grace.
		await jest.advanceTimersByTimeAsync(14400);
		expect(fetches.filter((u) => u.includes("start-session"))).toHaveLength(1);
		await jest.advanceTimersByTimeAsync(6000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect(
			fetches.filter((u) => u.includes("start-session")).length,
		).toBeGreaterThanOrEqual(2);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("two restarts trigger adaptive sub-stream switch", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream(
			{
				id: "a",
				name: "m",
				hasSubStream: true,
				codec: "hvc1.1.6.L93.B0",
				subCodec: "avc1.42E01E",
			},
			false,
			[],
		);
		await jest.advanceTimersByTimeAsync(40000);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		const startSessions = fetches.filter((u) => u.includes("start-session"));
		expect(startSessions.length).toBeGreaterThanOrEqual(3);
		expect(startSessions[0]).toContain("sub-stream=false");
		expect(startSessions.at(-1)).toContain("sub-stream=true");
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("video is muted via property and play is requested", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		const $video = feed.elem.querySelector("video");
		await jest.advanceTimersByTimeAsync(0);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);

		expect($video.muted).toBe(true);
		expect(playMock).toHaveBeenCalled();
	});

	test("blocked autoplay retries on the first pointerdown and disarms", async () => {
		jest.useFakeTimers();
		playMock.mockRejectedValueOnce(
			new DOMException("autoplay blocked", "NotAllowedError"),
		);
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(1);

		document.dispatchEvent(new Event("pointerdown"));
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(2);

		document.dispatchEvent(new Event("pointerdown"));
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(2);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);
	});

	test("AbortError play rejection does not arm pointerdown retry", async () => {
		jest.useFakeTimers();
		playMock.mockRejectedValueOnce(
			new DOMException("play interrupted", "AbortError"),
		);
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(1);

		document.dispatchEvent(new Event("pointerdown"));
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(1);
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);
	});

	test("destroy removes pointerdown retry listener", async () => {
		jest.useFakeTimers();
		playMock.mockRejectedValue(
			new DOMException("autoplay blocked", "NotAllowedError"),
		);
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(1);
		feed.destroy();
		document.dispatchEvent(new Event("pointerdown"));
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(1);
		cleanupFakeMse(consoleError, consoleWarn);
	});

	test("late play rejection after destroy does not re-arm retry", async () => {
		jest.useFakeTimers();
		/** @type {(error: Error) => void} */
		let rejectPlay;
		playMock.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectPlay = reject;
				}),
		);
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(1);
		feed.destroy();
		rejectPlay(new DOMException("autoplay blocked", "NotAllowedError"));
		await jest.advanceTimersByTimeAsync(0);
		document.dispatchEvent(new Event("pointerdown"));
		await jest.advanceTimersByTimeAsync(0);
		expect(playMock).toHaveBeenCalledTimes(1);
		cleanupFakeMse(consoleError, consoleWarn);
	});

	test("debug disabled suppresses startup info and restart warnings", async () => {
		jest.useFakeTimers();
		const fetches = [];
		installStartSessionFetch(fetches);
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
		const consoleInfo = jest.spyOn(console, "info").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(20000);
		expect(feed.elem.querySelector("pre")).toBeNull();
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);
		consoleInfo.mockRestore();

		expect(consoleInfo).not.toHaveBeenCalled();
		expect(consoleWarn).not.toHaveBeenCalled();
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("debug enabled emits startup info, restart warning, and overlay stats", async () => {
		jest.useFakeTimers();
		let playCalls = 0;
		const fetches = [];
		global.fetch = (url, opts = {}) => {
			const u = String(url);
			fetches.push(u);
			if (u.includes("start-session")) {
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			playCalls += 1;
			if (playCalls === 1) {
				return Promise.resolve({
					status: 200,
					arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
				});
			}
			return new Promise((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
			});
		};
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
		const consoleInfo = jest.spyOn(console, "info").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, [], 0, true);
		await jest.advanceTimersByTimeAsync(1000);
		const $video = feed.elem.querySelector("video");
		// @ts-ignore
		$video.ontimeupdate();

		expect(consoleInfo).toHaveBeenCalledWith(
			expect.stringContaining("stream a:"),
		);
		expect(consoleInfo).toHaveBeenCalledWith(
			expect.stringContaining("fetch="),
		);
		let pre = feed.elem.querySelector("pre");
		expect(pre && pre.textContent).toContain("restarts=0 fetch=");

		// Playing stall -> restart -> overlay refresh with restarts=1.
		await jest.advanceTimersByTimeAsync(14000);
		expect(consoleWarn).toHaveBeenCalledWith(
			expect.stringContaining("playback stalled"),
		);
		pre = feed.elem.querySelector("pre");
		expect(pre && pre.textContent).toContain("restarts=1");
		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);
		consoleInfo.mockRestore();
		expect(consoleError).not.toHaveBeenCalled();
	});

	test("enabling debug after an attempt does not retroactively emit startup info", async () => {
		jest.useFakeTimers();
		let playCalls = 0;
		const fetches = [];
		global.fetch = (url, opts = {}) => {
			const u = String(url);
			fetches.push(u);
			if (u.includes("start-session")) {
				return Promise.resolve({
					status: 200,
					json: () =>
						Promise.resolve({
							startTimeNs: "0",
							codecs: "avc1.42E01E",
						}),
				});
			}
			playCalls += 1;
			if (playCalls === 1) {
				return Promise.resolve({
					status: 200,
					arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
				});
			}
			return new Promise((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
			});
		};
		installFakeMse({ sourceOpen: true, updateEnd: true });
		const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
		const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
		const consoleInfo = jest.spyOn(console, "info").mockImplementation(() => {});

		const feed = newSlowPollStream({ id: "a", name: "m" }, true, []);
		await jest.advanceTimersByTimeAsync(1000);
		const $video = feed.elem.querySelector("video");
		// @ts-ignore
		$video.ontimeupdate();
		expect(consoleInfo).not.toHaveBeenCalled();

		feed.enableDebugging();
		// @ts-ignore
		$video.ontimeupdate();
		expect(consoleInfo).not.toHaveBeenCalled();
		const pre = feed.elem.querySelector("pre");
		expect(pre && pre.textContent).toContain("restarts=0");

		feed.destroy();
		cleanupFakeMse(consoleError, consoleWarn);
		consoleInfo.mockRestore();
	});
});

/*
describe("muteBtn", () => {
	test("rendering", async () => {
		const monitor = { audioEnabled: "true" };
		const actual = newFeedBtn.mute(monitor).html.replaceAll(/\s/g, "");
		const expected = `
			<button class="js-mute-btn feed-btn">
				<img
					class="feed-btn-img icon"
					src="assets/icons/feather/volume.svg"
				/>
			</button>`.replaceAll(/\s/g, "");
		expect(actual).toBe(expected);
	});
	test("logic", async () => {
		document.body.innerHTML = "<div><video></video</div>";
		const element = document.querySelector("div");
		const $video = element.querySelector("video");
		$video.muted = true;

		const monitor = { audioEnabled: "true" };
		const btn = newFeedBtn.mute(monitor);
		element.innerHTML += btn.html;
		btn.init(element, $video);
		const $btn = element.querySelector("button");
		const $img = element.querySelector("img");

		expect($img.src).toBe("http://localhost/assets/icons/feather/volume.svg");
		expect($video.muted).toBe(true);

		$btn.click();
		expect($img.src).toBe("http://localhost/assets/icons/feather/volume-x.svg");
		expect($video.muted).toBe(false);

		$btn.click();
		expect($img.src).toBe("http://localhost/assets/icons/feather/volume.svg");
		expect($video.muted).toBe(true);
	});
});
*/

test("recordingsBtn", async () => {
	expect(newStreamerBtn.recordings("b").elem.outerHTML).toMatchInlineSnapshot(`
<a href="http://test.com/recordings#monitors=b"
   class="feed-btn p-1 bg-transparent"
>
  <img class="icon-filter"
       style="height: calc(var(--scale) * 1.5rem); aspect-ratio: 1;"
       src="assets/icons/feather/film.svg"
  >
</a>
`);
});

test("fullscreenBtn", () => {
	expect(newStreamerBtn.fullscreen().elem.outerHTML).toMatchInlineSnapshot(`
<button class="js-fullscreen-btn feed-btn p-1 bg-transparent">
  <img class="icon-filter"
       style="height: calc(var(--scale) * 1.5rem); aspect-ratio: 1;"
       src="assets/icons/feather/maximize.svg"
  >
</button>
`);
});
