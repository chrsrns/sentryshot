// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import AudioRow from "./AudioRow.svelte";
import { monitorsStore } from "../lib/state/stores.svelte";

// Minimal media/websocket seam: enough for the component to reach the
// talking state, then ctrl frames are injected through the socket mock.
class MockSocket {
	static instances: MockSocket[] = [];
	static autoOpen = true;
	readyState = 0;
	binaryType = "";
	onmessage: ((ev: { data: unknown }) => void) | undefined;
	onerror: (() => void) | undefined;
	onclose: (() => void) | undefined;
	onopen: (() => void) | undefined;
	sent: unknown[] = [];
	listeners: Record<string, (() => void)[]> = {};
	constructor(public url: string) {
		MockSocket.instances.push(this);
		// component assigns onopen synchronously after construction;
		// microtask auto-open mirrors the real handshake completing.
		if (MockSocket.autoOpen) queueMicrotask(() => this.open());
	}
	send(data: unknown) {
		this.sent.push(data);
	}
	close() {
		this.readyState = 3;
		this.onclose?.();
	}
	addEventListener(type: string, fn: () => void) {
		(this.listeners[type] ??= []).push(fn);
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	ctrl(obj: object) {
		this.onmessage?.({ data: JSON.stringify(obj) });
	}
	static OPEN = 1;
}

class MockPointerEvent extends MouseEvent {
	readonly pointerId: number;
	constructor(type: string, init: PointerEventInit = {}) {
		super(type, init);
		this.pointerId = init.pointerId ?? 0;
	}
}

function mockMedia() {
	vi.stubGlobal("PointerEvent", MockPointerEvent);
	Object.defineProperty(window, "isSecureContext", {
		configurable: true,
		value: true,
	});
	const track = { stop: vi.fn() };
	const stream = { getTracks: () => [track] };
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: { getUserMedia: vi.fn().mockResolvedValue(stream) },
	});
	class MockAudioContext {
		sampleRate = 8000;
		currentTime = 0;
		destination = {};
		createMediaStreamSource() {
			return { connect: vi.fn() };
		}
		createScriptProcessor() {
			return { connect: vi.fn(), onaudioprocess: null };
		}
		createBuffer() {
			return { getChannelData: () => new Float32Array(160), duration: 0.02 };
		}
		createBufferSource() {
			return { connect: vi.fn(), start: vi.fn(), buffer: null };
		}
		close() {
			return Promise.resolve();
		}
	}
	vi.stubGlobal("AudioContext", MockAudioContext);
	vi.stubGlobal("WebSocket", MockSocket);
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockImplementation(() =>
				Promise.resolve(
					new Response(JSON.stringify({ token: "tok" }), { status: 200 }),
				),
			),
	);
	return { track };
}

async function reachTalking() {
	const view = render(AudioRow, { props: { monitorId: "m1" } });
	const btn = screen.getByText("hold to talk");
	await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
	await waitFor(() => expect(btn.classList.contains("talking")).toBe(true));
	const sock = MockSocket.instances.at(-1);
	if (!sock) throw new Error("no socket");
	return { btn, sock, unmount: view.unmount };
}

describe("audio ctrl frames", () => {
	beforeEach(() => {
		MockSocket.instances = [];
		MockSocket.autoOpen = true;
		mockMedia();
	});

	it("busy frame stops capture, clears talking state, disables button with reason", async () => {
		const { btn, sock } = await reachTalking();
		sock!.ctrl({ type: "busy", command: "talk-start" });
		await waitFor(() => expect(btn.classList.contains("talking")).toBe(false));
		expect((btn as HTMLButtonElement).disabled).toBe(true);
		expect(btn.closest(".audio-control-wrap")?.getAttribute("title")).toMatch(
			/another session/i,
		);
	});

	it("error frame renders the server message in the error span", async () => {
		const { sock } = await reachTalking();
		sock!.ctrl({ type: "error", message: "talk claim lost" });
		await waitFor(() =>
			expect(document.querySelector(".audio-error")?.textContent).toContain(
				"talk claim lost",
			),
		);
	});

	it("caps talkFree re-enables the talk button after busy", async () => {
		const { btn, sock } = await reachTalking();
		sock!.ctrl({ type: "busy", command: "talk-start" });
		await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(true));
		sock!.ctrl({ type: "caps", unsupported: [], talkFree: true });
		await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
	});

	it("busy does not leave mic capture running", async () => {
		const { track } = mockMedia();
		track.stop.mockClear();
		const { sock } = await reachTalking();
		track.stop.mockClear();
		sock!.ctrl({ type: "busy", command: "talk-start" });
		await waitFor(() => expect(track.stop).toHaveBeenCalled());
	});
});

async function flushMicrotasks() {
	await new Promise((resolve) => {
		setTimeout(resolve, 0);
	});
}

function mockDeferredMedia() {
	const track = { stop: vi.fn() };
	const stream = { getTracks: () => [track] };
	let resolveGum: ((s: unknown) => void) | undefined;
	const gum = new Promise((resolve) => {
		resolveGum = resolve;
	});
	const getUserMedia = vi.fn().mockReturnValue(gum);
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: { getUserMedia },
	});
	class MockAudioContext {
		sampleRate = 8000;
		currentTime = 0;
		destination = {};
		createMediaStreamSource() {
			return { connect: vi.fn() };
		}
		createScriptProcessor() {
			return { connect: vi.fn(), onaudioprocess: null };
		}
		createBuffer() {
			return { getChannelData: () => new Float32Array(160), duration: 0.02 };
		}
		createBufferSource() {
			return { connect: vi.fn(), start: vi.fn(), buffer: null };
		}
		close() {
			return Promise.resolve();
		}
	}
	vi.stubGlobal("AudioContext", MockAudioContext);
	return { track, getUserMedia, resolveGum: () => resolveGum?.(stream) };
}

async function pressForPendingCapture() {
	const view = render(AudioRow, { props: { monitorId: "m1" } });
	const btn = screen.getByText("hold to talk");
	await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
	await waitFor(() => expect(MockSocket.instances.length).toBeGreaterThan(0));
	const sock = MockSocket.instances.at(-1);
	if (!sock) throw new Error("no socket");
	return { btn, sock, unmount: view.unmount };
}

function ctrlSent(sock: MockSocket, type: string) {
	return sock.sent
		.filter((f): f is string => typeof f === "string")
		.map((f) => JSON.parse(f) as { type?: string })
		.filter((o) => o.type === type);
}

describe("ghost talk unwind", () => {
	beforeEach(() => {
		MockSocket.instances = [];
		MockSocket.autoOpen = true;
		mockMedia();
	});

	it("busy emits talk-end clears talking and stops active capture", async () => {
		const { btn, sock } = await reachTalking();
		sock!.ctrl({ type: "busy", command: "talk-start" });
		await waitFor(() => expect(ctrlSent(sock!, "talk-end")).toHaveLength(1));
		await waitFor(() => expect(btn.classList.contains("talking")).toBe(false));
	});

	it("talk scoped error emits talk-end and unwinds capture", async () => {
		const { btn, sock } = await reachTalking();
		sock!.ctrl({ type: "error", direction: "talk", message: "claim lost" });
		await waitFor(() => expect(ctrlSent(sock!, "talk-end")).toHaveLength(1));
		await waitFor(() => expect(btn.classList.contains("talking")).toBe(false));
	});

	it("listen scoped and untagged errors preserve a valid talk hold", async () => {
		const { btn, sock } = await reachTalking();
		sock!.ctrl({ type: "error", direction: "listen", message: "listen bad" });
		sock!.ctrl({ type: "error", message: "session advisory" });
		await flushMicrotasks();
		expect(ctrlSent(sock!, "talk-end")).toHaveLength(0);
		expect(btn.classList.contains("talking")).toBe(true);
	});

	it("repeat presses during capture pending emit one talk-start", async () => {
		const media = mockDeferredMedia();
		const { btn, sock } = await pressForPendingCapture();
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
		media.resolveGum();
		await flushMicrotasks();
		expect(ctrlSent(sock!, "talk-start")).toHaveLength(1);
		expect(media.getUserMedia).toHaveBeenCalledTimes(1);
	});

	it("release during websocket handshake invalidates late talk grant", async () => {
		MockSocket.autoOpen = false;
		const media = mockDeferredMedia();
		render(AudioRow, { props: { monitorId: "m1" } });
		const btn = screen.getByText("hold to talk");
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
		await waitFor(() => expect(MockSocket.instances.length).toBe(1));
		const sock = MockSocket.instances[0]!;
		await fireEvent.pointerUp(btn, { pointerId: 1 });
		sock.open();
		await flushMicrotasks();
		expect(ctrlSent(sock, "talk-start")).toHaveLength(0);
		expect(media.getUserMedia).not.toHaveBeenCalled();
	});

	it("repeat presses during websocket handshake mint one socket and talk start", async () => {
		MockSocket.autoOpen = false;
		const media = mockDeferredMedia();
		render(AudioRow, { props: { monitorId: "m1" } });
		const btn = screen.getByText("hold to talk");
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
		await waitFor(() => expect(MockSocket.instances.length).toBe(1));
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 2 });
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 3 });
		await flushMicrotasks();
		expect(MockSocket.instances).toHaveLength(1);
		const sock = MockSocket.instances[0]!;
		sock.open();
		await flushMicrotasks();
		media.resolveGum();
		await flushMicrotasks();
		expect(ctrlSent(sock, "talk-start")).toHaveLength(1);
		expect(media.getUserMedia).toHaveBeenCalledTimes(1);
	});

	it("non primary pointerdown does not start talk", async () => {
		render(AudioRow, { props: { monitorId: "m1" } });
		const btn = screen.getByText("hold to talk");
		await fireEvent.pointerDown(btn, { button: 2, pointerId: 9 });
		await flushMicrotasks();
		expect(MockSocket.instances).toHaveLength(0);
		expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
	});

	it("second pointer release does not end first pointer hold", async () => {
		render(AudioRow, { props: { monitorId: "m1" } });
		const btn = screen.getByText("hold to talk");
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
		await waitFor(() => expect(btn.classList.contains("talking")).toBe(true));
		const sock = MockSocket.instances.at(-1)!;
		await fireEvent.pointerUp(btn, { pointerId: 2 });
		await flushMicrotasks();
		expect(ctrlSent(sock, "talk-end")).toHaveLength(0);
		expect(btn.classList.contains("talking")).toBe(true);
		await fireEvent.pointerUp(btn, { pointerId: 1 });
		await flushMicrotasks();
		expect(ctrlSent(sock, "talk-end")).toHaveLength(1);
		expect(btn.classList.contains("talking")).toBe(false);
	});

	it("release during pending capture invalidates late microphone resolution", async () => {
		const media = mockDeferredMedia();
		const { btn, sock } = await pressForPendingCapture();
		await fireEvent.pointerUp(btn, { pointerId: 1 });
		expect(ctrlSent(sock!, "talk-end")).toHaveLength(1);
		media.resolveGum();
		await flushMicrotasks();
		expect(media.track.stop).toHaveBeenCalled();
	});

	it("busy during pending capture invalidates late microphone resolution", async () => {
		const media = mockDeferredMedia();
		const { sock } = await pressForPendingCapture();
		sock!.ctrl({ type: "busy", command: "talk-start" });
		expect(ctrlSent(sock!, "talk-end")).toHaveLength(1);
		media.resolveGum();
		await flushMicrotasks();
		expect(media.track.stop).toHaveBeenCalled();
	});

	it("pointercancel and window blur end talk during pending capture", async () => {
		const first = mockDeferredMedia();
		const firstPress = await pressForPendingCapture();
		await fireEvent(
			firstPress.btn,
			new MockPointerEvent("pointercancel", { bubbles: true, pointerId: 1 }),
		);
		expect(ctrlSent(firstPress.sock!, "talk-end")).toHaveLength(1);
		first.resolveGum();
		await flushMicrotasks();
		expect(first.track.stop).toHaveBeenCalled();
		firstPress.unmount();

		MockSocket.instances = [];
		MockSocket.autoOpen = true;
		const second = mockDeferredMedia();
		const secondPress = await pressForPendingCapture();
		window.dispatchEvent(new Event("blur"));
		expect(ctrlSent(secondPress.sock!, "talk-end")).toHaveLength(1);
		second.resolveGum();
		await flushMicrotasks();
		expect(second.track.stop).toHaveBeenCalled();
	});

	it("unmount emits talk-end before closing the socket", async () => {
		const { sock, unmount } = await reachTalking();
		unmount!();
		expect(ctrlSent(sock!, "talk-end")).toHaveLength(1);
	});

	it("busy mark clears on websocket close and error", async () => {
		const { btn, sock } = await reachTalking();
		sock!.ctrl({ type: "busy", command: "talk-start" });
		await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(true));
		sock!.onerror?.();
		await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
		sock!.ctrl({ type: "busy", command: "talk-start" });
		await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(true));
		sock!.close();
		await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
	});
});

function mockGainMedia() {
	const track = { stop: vi.fn() };
	const stream = { getTracks: () => [track] };
	const getUserMedia = vi.fn().mockResolvedValue(stream);
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: { getUserMedia },
	});
	const node: { connect: ReturnType<typeof vi.fn>; onaudioprocess: unknown } = {
		connect: vi.fn(),
		onaudioprocess: null,
	};
	class MockAudioContext {
		sampleRate = 8000;
		currentTime = 0;
		destination = {};
		createMediaStreamSource() {
			return { connect: vi.fn() };
		}
		createScriptProcessor() {
			return node;
		}
		createBuffer() {
			return { getChannelData: () => new Float32Array(160), duration: 0.02 };
		}
		createBufferSource() {
			return { connect: vi.fn(), start: vi.fn(), buffer: null };
		}
		close() {
			return Promise.resolve();
		}
	}
	vi.stubGlobal("AudioContext", MockAudioContext);
	return { track, getUserMedia, node };
}

async function reachCaptureProcessor() {
	render(AudioRow, { props: { monitorId: "m1" } });
	const btn = screen.getByText("hold to talk");
	await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
	await waitFor(() => expect(MockSocket.instances.length).toBeGreaterThan(0));
	const sock = MockSocket.instances.at(-1);
	if (!sock) throw new Error("no socket");
	return { btn, sock };
}

function emitCaptureInput(
	node: { onaudioprocess: unknown },
	values: (idx: number) => number,
) {
	const channel = new Float32Array(160);
	for (let i = 0; i < channel.length; i++) channel[i] = values(i);
	const process = node.onaudioprocess as
		| ((ev: { inputBuffer: { getChannelData: (n: number) => Float32Array } }) => void)
		| null;
	if (!process) throw new Error("capture processor not wired");
	process({ inputBuffer: { getChannelData: () => channel } });
}

function binaryFrames(sock: MockSocket) {
	return sock.sent.filter((f): f is ArrayBuffer => f instanceof ArrayBuffer);
}

describe("mic gain", () => {
	beforeEach(() => {
		MockSocket.instances = [];
		MockSocket.autoOpen = true;
		localStorage.clear();
		mockMedia();
		mockGainMedia();
	});

	it("loads stored per-monitor gain and renders multiplier readout", async () => {
		localStorage.setItem("audioGain-m1", "2");
		render(AudioRow, { props: { monitorId: "m1" } });
		const slider = screen.getByLabelText(/mic gain/i) as HTMLInputElement;
		await waitFor(() => expect(slider.value).toBe("2"));
		expect(document.querySelector(".audio-gain-val")?.textContent).toBe("×2");
	});

	it("corrupt or missing stored gain defaults to one", async () => {
		localStorage.setItem("audioGain-m1", "corrupt");
		const first = render(AudioRow, { props: { monitorId: "m1" } });
		const corruptSlider = screen.getByLabelText(/mic gain/i) as HTMLInputElement;
		await waitFor(() => expect(corruptSlider.value).toBe("1"));
		first.unmount();
		localStorage.clear();
		render(AudioRow, { props: { monitorId: "m1" } });
		const missingSlider = screen.getByLabelText(/mic gain/i) as HTMLInputElement;
		await waitFor(() => expect(missingSlider.value).toBe("1"));
		expect(document.querySelector(".audio-gain-val")?.textContent).toBe("×1");
	});

	it("gain input writes storage and scales later capture frames live", async () => {
		const media = mockGainMedia();
		render(AudioRow, { props: { monitorId: "m1" } });
		const slider = screen.getByLabelText(/mic gain/i);
		await fireEvent.input(slider, { target: { value: "2" } });
		expect(localStorage.getItem("audioGain-m1")).toBe("2");
		const btn = screen.getByText("hold to talk");
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
		await waitFor(() => expect(media.node.onaudioprocess).toBeTruthy());
		const sock = MockSocket.instances.at(-1);
		if (!sock) throw new Error("no socket");
		emitCaptureInput(media.node, () => 0.25);
		await waitFor(() => expect(binaryFrames(sock).length).toBeGreaterThan(0));
		const samples = new Int16Array(binaryFrames(sock)[0]!);
		expect(samples[0]).toBeGreaterThan(16000);
		expect(samples[0]).toBeLessThan(16500);
	});

	it("capture requests browser noise controls", async () => {
		const media = mockGainMedia();
		await reachCaptureProcessor();
		await waitFor(() => expect(media.getUserMedia).toHaveBeenCalled());
		expect(media.getUserMedia).toHaveBeenCalledWith({
			audio: {
				channelCount: 1,
				sampleRate: 8000,
				echoCancellation: true,
				noiseSuppression: true,
				autoGainControl: true,
			},
		});
	});

	it("gain frames hard clamp at full scale", async () => {
		const media = mockGainMedia();
		localStorage.setItem("audioGain-m1", "4");
		render(AudioRow, { props: { monitorId: "m1" } });
		const btn = screen.getByText("hold to talk");
		await fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
		await waitFor(() => expect(media.node.onaudioprocess).toBeTruthy());
		const sock = MockSocket.instances.at(-1);
		if (!sock) throw new Error("no socket");
		emitCaptureInput(media.node, (i) => (i < 80 ? 0.5 : -0.5));
		await waitFor(() => expect(binaryFrames(sock).length).toBeGreaterThan(0));
		const samples = new Int16Array(binaryFrames(sock)[0]!);
		expect(samples[0]).toBe(32767);
		expect(samples[100]).toBe(-32768);
	});
});

describe("control contract", () => {
	beforeEach(() => {
		MockSocket.instances = [];
		MockSocket.autoOpen = true;
		monitorsStore.monitors = {};
		mockMedia();
	});

	it("initial unsupported marks disable controls with wrapper reasons", async () => {
		monitorsStore.monitors = {
			m1: {
				id: "m1",
				name: "cam",
				enable: true,
				source: "rtsp",
				alwaysRecord: false,
				videoLength: 15,
				ptz: { enable: false, onvifAddr: "" },
				audio: { enable: true, unsupported: ["listen", "talk"] },
			},
		};
		render(AudioRow, { props: { monitorId: "m1" } });
		const listen = screen.getByText("listen") as HTMLButtonElement;
		const talk = screen.getByText("hold to talk") as HTMLButtonElement;
		expect(listen.disabled).toBe(true);
		expect(talk.disabled).toBe(true);
		expect(listen.closest(".audio-control-wrap")?.getAttribute("title")).toBe(
			"unsupported on this camera",
		);
		expect(talk.closest(".audio-control-wrap")?.getAttribute("title")).toBe(
			"unsupported on this camera",
		);
		await waitFor(() => expect(MockSocket.instances.length).toBe(0));
	});

	it("insecure context disables talk before microphone access", async () => {
		Object.defineProperty(window, "isSecureContext", {
			configurable: true,
			value: false,
		});
		render(AudioRow, { props: { monitorId: "m1" } });
		const talk = screen.getByText("hold to talk") as HTMLButtonElement;
		expect(talk.disabled).toBe(true);
		expect(talk.closest(".audio-control-wrap")?.getAttribute("title")).toBe(
			"requires a secure context",
		);
		await fireEvent.pointerDown(talk, { button: 0, pointerId: 1 });
		await flushMicrotasks();
		expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
		expect(MockSocket.instances.length).toBe(0);
		expect((screen.getByText("listen") as HTMLButtonElement).disabled).toBe(false);
	});

	it("pointercancel ends talk and capture", async () => {
		const { track } = mockMedia();
		const { btn, sock } = await reachTalking();
		track.stop.mockClear();
		await fireEvent(
			btn,
			new MockPointerEvent("pointercancel", { bubbles: true, pointerId: 1 }),
		);
		expect(ctrlSent(sock!, "talk-end")).toHaveLength(1);
		expect(track.stop).toHaveBeenCalled();
		await waitFor(() => expect(btn.classList.contains("talking")).toBe(false));
	});

	it("window blur ends talk and capture", async () => {
		const { track } = mockMedia();
		const { btn, sock } = await reachTalking();
		track.stop.mockClear();
		window.dispatchEvent(new Event("blur"));
		expect(ctrlSent(sock!, "talk-end")).toHaveLength(1);
		expect(track.stop).toHaveBeenCalled();
		await waitFor(() => expect(btn.classList.contains("talking")).toBe(false));
	});
});
