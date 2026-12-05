// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import AudioRow from "./AudioRow.svelte";

// Minimal media/websocket seam: enough for the component to reach the
// talking state, then ctrl frames are injected through the socket mock.
class MockSocket {
	static instances: MockSocket[] = [];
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
		queueMicrotask(() => this.open());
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

function mockMedia() {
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
		vi.fn().mockResolvedValue(new Response(JSON.stringify({ token: "tok" }), { status: 200 })),
	);
	return { track };
}

async function reachTalking() {
	render(AudioRow, { props: { monitorId: "m1" } });
	const btn = screen.getByText("hold to talk");
	await fireEvent.pointerDown(btn);
	await waitFor(() => expect(btn.classList.contains("talking")).toBe(true));
	const sock = MockSocket.instances.at(-1);
	if (!sock) throw new Error("no socket");
	return { btn, sock };
}

describe("audio ctrl frames", () => {
	beforeEach(() => {
		MockSocket.instances = [];
		mockMedia();
	});

	it("busy frame stops capture, clears talking state, disables button with reason", async () => {
		const { btn, sock } = await reachTalking();
		sock!.ctrl({ type: "busy", command: "talk-start" });
		await waitFor(() => expect(btn.classList.contains("talking")).toBe(false));
		expect((btn as HTMLButtonElement).disabled).toBe(true);
		expect(btn.getAttribute("title")).toMatch(/another session/i);
	});

	it("error frame renders the server message in the error span", async () => {
		const { sock } = await reachTalking();
		sock!.ctrl({ type: "error", message: "talk claim lost" });
		await waitFor(() => expect(document.querySelector(".audio-error")?.textContent).toContain("talk claim lost"));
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
