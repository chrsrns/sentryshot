// SPDX-License-Identifier: GPL-2.0-or-later

/* eslint-disable require-await */

import { uidReset } from "../libs/common.js";
import { newFeed } from "./feed.js";
import { newStreamerBtn } from "./streamer.js";
import { jest } from "@jest/globals";

class MockHls {
	static isSupported() {
		return true;
	}
	static instances = [];
	constructor() {
		MockHls.instances.push(this);
		this.onError = undefined;
		this.destroyed = false;
	}
	init($video, url) {
		this.initUrl = url;
	}
	destroy() {
		this.destroyed = true;
	}
}

const playlistWithCodec = (codec) => `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="${codec}"
stream.m3u8
`;

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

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

	test("unsupported playlist codec alerts and skips hls", async () => {
		MockHls.instances = [];
		global.fetch = () =>
			Promise.resolve({
				text: () => Promise.resolve(playlistWithCodec("hvc1.1.6.L93.B0")),
			});
		// @ts-ignore
		window.MediaSource = { isTypeSupported: () => false };
		global.alert = jest.fn();

		const feed = newFeed(MockHls, { id: "a" }, false, []);
		await flush();
		feed.destroy();
		// @ts-ignore
		delete window.MediaSource;

		expect(global.alert).toHaveBeenCalledWith(
			expect.stringContaining("hvc1.1.6.L93.B0"),
		);
		expect(MockHls.instances.length).toBe(0);
	});

	test("supported playlist codec starts hls", async () => {
		MockHls.instances = [];
		global.fetch = () =>
			Promise.resolve({
				text: () => Promise.resolve(playlistWithCodec("avc1.64001E")),
			});
		// @ts-ignore
		window.MediaSource = { isTypeSupported: () => true };
		global.alert = jest.fn();

		const feed = newFeed(MockHls, { id: "a" }, false, []);
		await flush();
		// @ts-ignore
		delete window.MediaSource;

		expect(global.alert).not.toHaveBeenCalled();
		expect(MockHls.instances.length).toBe(1);
		expect(MockHls.instances[0].initUrl).toBe("hls/a/index.m3u8");
		feed.destroy();
		expect(MockHls.instances[0].destroyed).toBe(true);
	});

	test("playlist fetch failure falls through to hls", async () => {
		MockHls.instances = [];
		global.fetch = () => Promise.reject(new Error("no network"));

		newFeed(MockHls, { id: "a" }, false, []);
		await flush();

		expect(MockHls.instances.length).toBe(1);
	});

	test("playlist without CODECS attribute proceeds", async () => {
		MockHls.instances = [];
		global.fetch = () =>
			Promise.resolve({
				text: () => Promise.resolve("#EXTM3U\nstream.m3u8\n"),
			});

		newFeed(MockHls, { id: "a" }, false, []);
		await flush();

		expect(MockHls.instances.length).toBe(1);
	});

	test("rendering", () => {
		uidReset();
		const monitor = { id: "a" };
		const buttons = [newStreamerBtn.fullscreen()];
		const feed = newFeed(undefined, monitor, true, buttons);

		expect(feed.elem.outerHTML).toMatchInlineSnapshot(`
<div class="flex justify-center">
  <div class="relative flex justify-center items-center w-full"
       style="max-height: 100vh; align-self: center; --player-timeline-width: 90%;"
  >
    <input id="uid1"
           class="js-checkbox player-overlay-checkbox absolute"
           style="opacity: 0;"
           type="checkbox"
    >
    <label for="uid1"
           class="absolute w-full h-full"
           style="z-index: 1; opacity: 0.5;"
    >
    </label>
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
           muted
           disablepictureinpicture
           playsinline
    >
    </video>
  </div>
</div>
`);
	});

	test("startDelayMs delays HLS playlist fetch and init", async () => {
		jest.useFakeTimers();
		MockHls.instances = [];
		const fetches = [];
		global.fetch = (url) => {
			fetches.push(String(url));
			return Promise.resolve({
				text: () => Promise.resolve(playlistWithCodec("avc1.64001E")),
			});
		};
		// @ts-ignore
		window.MediaSource = { isTypeSupported: () => true };
		global.alert = jest.fn();

		const feed = newFeed(MockHls, { id: "a" }, false, [], 400);
		await jest.advanceTimersByTimeAsync(300);
		expect(fetches).toHaveLength(0);
		expect(MockHls.instances.length).toBe(0);

		await jest.advanceTimersByTimeAsync(200);
		expect(fetches).toHaveLength(1);
		expect(MockHls.instances.length).toBe(1);
		feed.destroy();
		// @ts-ignore
		delete window.MediaSource;
		jest.useRealTimers();
	});

	test("destroy during delay cancels HLS start", async () => {
		jest.useFakeTimers();
		MockHls.instances = [];
		const fetches = [];
		global.fetch = (url) => {
			fetches.push(String(url));
			return Promise.resolve({
				text: () => Promise.resolve(playlistWithCodec("avc1.64001E")),
			});
		};
		// @ts-ignore
		window.MediaSource = { isTypeSupported: () => true };

		const feed = newFeed(MockHls, { id: "a" }, false, [], 400);
		feed.destroy();
		await jest.advanceTimersByTimeAsync(500);
		expect(fetches).toHaveLength(0);
		expect(MockHls.instances.length).toBe(0);
		// @ts-ignore
		delete window.MediaSource;
		jest.useRealTimers();
	});

	test("native HLS path ignores startDelayMs", async () => {
		MockHls.instances = [];
		const originalIsSupported = MockHls.isSupported;
		const originalCanPlayType = HTMLMediaElement.prototype.canPlayType;
		MockHls.isSupported = () => false;
		HTMLMediaElement.prototype.canPlayType = () => "maybe";
		const fetches = [];
		global.fetch = (url) => {
			fetches.push(String(url));
			return Promise.resolve({});
		};

		const feed = newFeed(MockHls, { id: "a" }, false, [], 400);
		await flush();
		feed.destroy();
		MockHls.isSupported = originalIsSupported;
		HTMLMediaElement.prototype.canPlayType = originalCanPlayType;

		expect(fetches.some((u) => u.includes("stream.m3u8"))).toBe(true);
		expect(playMock).toHaveBeenCalled();
	});

	test("HLS video is muted via property and play requested after init", async () => {
		MockHls.instances = [];
		global.fetch = () =>
			Promise.resolve({
				text: () => Promise.resolve(playlistWithCodec("avc1.64001E")),
			});
		// @ts-ignore
		window.MediaSource = { isTypeSupported: () => true };

		const feed = newFeed(MockHls, { id: "a" }, false, []);
		const $video = feed.elem.querySelector("video");
		await flush();
		feed.destroy();
		// @ts-ignore
		delete window.MediaSource;

		expect($video.muted).toBe(true);
		expect(MockHls.instances.length).toBe(1);
		expect(playMock).toHaveBeenCalled();
	});

	test("blocked HLS autoplay retries on pointerdown and destroy removes listener", async () => {
		MockHls.instances = [];
		playMock.mockRejectedValueOnce(
			new DOMException("autoplay blocked", "NotAllowedError"),
		);
		global.fetch = () =>
			Promise.resolve({
				text: () => Promise.resolve(playlistWithCodec("avc1.64001E")),
			});
		// @ts-ignore
		window.MediaSource = { isTypeSupported: () => true };

		const feed = newFeed(MockHls, { id: "a" }, false, []);
		await flush();
		expect(playMock).toHaveBeenCalledTimes(1);

		document.dispatchEvent(new Event("pointerdown"));
		await flush();
		expect(playMock).toHaveBeenCalledTimes(2);

		playMock.mockRejectedValue(
			new DOMException("autoplay blocked", "NotAllowedError"),
		);
		document.dispatchEvent(new Event("pointerdown"));
		await flush();
		feed.destroy();
		const callsAfterDestroy = playMock.mock.calls.length;
		document.dispatchEvent(new Event("pointerdown"));
		await flush();
		expect(playMock.mock.calls.length).toBe(callsAfterDestroy);
		// @ts-ignore
		delete window.MediaSource;
	});

	test("late HLS play rejection after destroy does not re-arm retry", async () => {
		MockHls.instances = [];
		/** @type {(error: Error) => void} */
		let rejectPlay;
		playMock.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectPlay = reject;
				}),
		);
		global.fetch = () =>
			Promise.resolve({
				text: () => Promise.resolve(playlistWithCodec("avc1.64001E")),
			});
		// @ts-ignore
		window.MediaSource = { isTypeSupported: () => true };

		const feed = newFeed(MockHls, { id: "a" }, false, []);
		await flush();
		expect(playMock).toHaveBeenCalledTimes(1);
		feed.destroy();
		rejectPlay(new DOMException("autoplay blocked", "NotAllowedError"));
		await flush();
		document.dispatchEvent(new Event("pointerdown"));
		await flush();
		expect(playMock).toHaveBeenCalledTimes(1);
		// @ts-ignore
		delete window.MediaSource;
	});
});
