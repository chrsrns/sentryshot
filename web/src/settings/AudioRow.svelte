<script lang="ts">
	// Audio test row — listen (PCM playback), hold-to-talk (mic capture),
	// mic gain. Wire protocol: POST api/monitor/audio-session → token →
	// WS api/monitor/audio?token=. JSON ctrl frames both ways; binary
	// inbound = camera→client PCM (8 kHz mono s16). Capability marks
	// from `caps` ctrl frames disable listen/talk; a `talkBusy` server
	// state means another session holds the talk lock.
	import { newApiClient } from "../lib/api/client";
	import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
	import { onDestroy, untrack } from "svelte";

	let { monitorId, disabled = false }: { monitorId: string; disabled?: boolean } =
		$props();
	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	let listening = $state(false);
	let talking = $state(false);
	let capturePending = $state(false);
	let captureEpoch = 0;
	let micGain = $state(1);
	let error = $state<string | undefined>(undefined);
	let marks = $state<Set<string>>(
		new Set(
			monitorsStore.monitors[untrack(() => monitorId)]?.audio?.unsupported ?? [],
		),
	);
	let talkBusy = $state(false);

	function clampGain(value: unknown): number {
		const n = Number(value);
		if (!Number.isFinite(n)) return 1;
		return Math.min(4, Math.max(0.25, n));
	}

	function gainKey(): string {
		return `audioGain-${monitorId}`;
	}

	function loadGain(): number {
		const stored = localStorage.getItem(gainKey());
		if (stored === null) return 1;
		return clampGain(stored);
	}

	$effect(() => {
		micGain = loadGain();
	});

	function gainInput(ev: Event) {
		micGain = clampGain((ev.currentTarget as HTMLInputElement).value);
		localStorage.setItem(gainKey(), String(micGain));
	}

	let ws: WebSocket | undefined;
	let wsPromise: Promise<WebSocket | undefined> | undefined;
	let talkStarting = false;
	let talkEpoch = 0;
	let talkPointerId: number | undefined;
	let playbackCtx: AudioContext | undefined;
	let playbackTime = 0;
	let captureCtx: AudioContext | undefined;
	let micStream: MediaStream | undefined;

	function wsUrl(token: string): string {
		const scheme = location.protocol === "https:" ? "wss:" : "ws:";
		return `${scheme}//${location.host}/api/monitor/audio?token=${token}`;
	}

	function sendCtrl(type: string) {
		if (ws?.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify({ type }));
		}
	}

	function playPcm(data: ArrayBuffer) {
		const samples = new Int16Array(data);
		playbackCtx ??= new AudioContext({ sampleRate: 8000 });
		const buf = playbackCtx.createBuffer(1, samples.length, 8000);
		const chan = buf.getChannelData(0);
		for (let i = 0; i < samples.length; i++) chan[i] = samples[i]! / 32768;
		const src = playbackCtx.createBufferSource();
		src.buffer = buf;
		src.connect(playbackCtx.destination);
		playbackTime = Math.max(playbackTime, playbackCtx.currentTime);
		src.start(playbackTime);
		playbackTime += buf.duration;
	}

	function onMessage(ev: MessageEvent) {
		if (typeof ev.data !== "string") {
			if (listening && ev.data instanceof ArrayBuffer) playPcm(ev.data);
			return;
		}
		const ctrl = JSON.parse(ev.data) as {
			type?: string;
			unsupported?: string[];
			talkFree?: boolean;
			message?: string;
			direction?: string;
		};
		if (ctrl.type === "caps") {
			marks = new Set(ctrl.unsupported ?? []);
			if (ctrl.talkFree === true) talkBusy = false;
		} else if (ctrl.type === "busy") {
			// Another session holds the talk lock — the server drops our
			// PCM as non-owner, so the talking state is a lie without
			// this unwind.
			talkBusy = true;
			unwindTalk(true);
		} else if (ctrl.type === "error") {
			error = ctrl.message ?? "audio error";
			if (ctrl.direction === "talk") unwindTalk(true);
		}
	}

	async function openWs(): Promise<WebSocket | undefined> {
		const res = await client
			.postJson<{ token?: string }>(`api/monitor/audio-session?id=${monitorId}`, {})
			.catch(() => undefined);
		if (res === undefined) {
			error = "network error";
			return undefined;
		}
		if (!res.ok) {
			error = `audio session failed (${res.error.status})`;
			return undefined;
		}
		if (!res.data.token) {
			error = "audio session failed (no token)";
			return undefined;
		}
		const sock = new WebSocket(wsUrl(res.data.token));
		ws = sock;
		sock.binaryType = "arraybuffer";
		sock.onmessage = onMessage;
		sock.onerror = () => {
			error = "audio socket error";
			talkBusy = false;
		};
		sock.onclose = () => {
			if (ws !== sock) return;
			listening = false;
			talking = false;
			talkBusy = false;
			stopCapture();
			ws = undefined;
		};
		await new Promise((resolve) => {
			sock.onopen = resolve;
			sock.addEventListener("error", resolve, { once: true });
		});
		if (sock.readyState !== WebSocket.OPEN) return undefined;
		return sock;
	}

	function ensureWs(): Promise<WebSocket | undefined> {
		if (ws?.readyState === WebSocket.OPEN) return Promise.resolve(ws);
		wsPromise ??= openWs().finally(() => {
			wsPromise = undefined;
		});
		return wsPromise;
	}

	async function toggleListen() {
		error = undefined;
		if (listening) {
			sendCtrl("listen-stop");
			listening = false;
			return;
		}
		if (!(await ensureWs())) return;
		sendCtrl("listen");
		listening = true;
	}

	async function startCapture(): Promise<boolean> {
		micGain = loadGain();
		const epoch = captureEpoch;
		capturePending = true;
		try {
			let stream: MediaStream;
			try {
				stream = await navigator.mediaDevices.getUserMedia({
					audio: {
						channelCount: 1,
						sampleRate: 8000,
						echoCancellation: true,
						noiseSuppression: true,
						autoGainControl: true,
					},
				});
			} catch (e) {
				if (epoch !== captureEpoch) return false;
				throw e;
			}
			if (epoch !== captureEpoch) {
				for (const track of stream.getTracks()) track.stop();
				return false;
			}
			micStream = stream;
			captureCtx = new AudioContext({ sampleRate: 8000 });
			const source = captureCtx.createMediaStreamSource(micStream);
			const rate = captureCtx.sampleRate;
			const decimation = Math.round(rate / 8000);
			// ScriptProcessor is deprecated but universally available; an
			// AudioWorklet needs a separate served asset. Frames on the wire
			// are always a full 20 ms (160 samples @ 8 kHz).
			const node = captureCtx.createScriptProcessor(512, 1, 1);
			let pending = new Int16Array(0);
			node.onaudioprocess = (ev) => {
				if (ws?.readyState !== WebSocket.OPEN) return;
				const input = ev.inputBuffer.getChannelData(0);
				const merged = new Int16Array(
					pending.length + Math.floor(input.length / decimation),
				);
				merged.set(pending);
				const gain = micGain;
				for (let i = pending.length; i < merged.length; i++) {
					const s = Math.max(
						-1,
						Math.min(1, input[(i - pending.length) * decimation]! * gain),
					);
					merged[i] = s < 0 ? s * 32768 : s * 32767;
				}
				let off = 0;
				for (; off + 160 <= merged.length; off += 160) {
					ws.send(merged.buffer.slice(off * 2, (off + 160) * 2));
				}
				pending = merged.slice(off);
			};
			source.connect(node);
			node.connect(captureCtx.destination);
			return true;
		} finally {
			capturePending = false;
		}
	}

	function stopCapture() {
		captureEpoch += 1;
		if (micStream) {
			for (const track of micStream.getTracks()) track.stop();
			micStream = undefined;
		}
		if (captureCtx) {
			void captureCtx.close().catch(() => {});
			captureCtx = undefined;
		}
	}

	function unwindTalk(emitEnd: boolean) {
		if (emitEnd) sendCtrl("talk-end");
		talkEpoch += 1;
		stopCapture();
		talking = false;
		talkStarting = false;
		talkPointerId = undefined;
	}

	async function talkStart(pointerId: number) {
		error = undefined;
		if (!window.isSecureContext || talking || capturePending || talkStarting) return;
		const attempt = ++talkEpoch;
		talkStarting = true;
		talkPointerId = pointerId;
		const sock = await ensureWs();
		if (attempt !== talkEpoch) return;
		talkStarting = false;
		if (!sock) {
			talkPointerId = undefined;
			return;
		}
		sendCtrl("talk-start");
		talking = true;
		try {
			if (!(await startCapture())) return;
		} catch {
			error = "microphone unavailable";
			unwindTalk(true);
		}
	}

	function talkEnd(pointerId?: number) {
		if (!talking && !capturePending && !talkStarting) return;
		if (
			pointerId !== undefined &&
			talkPointerId !== undefined &&
			pointerId !== talkPointerId
		) {
			return;
		}
		if (talking) sendCtrl("talk-end");
		talkEpoch += 1;
		stopCapture();
		talking = false;
		talkStarting = false;
		talkPointerId = undefined;
	}

	function blurEnd() {
		talkEnd();
	}

	onDestroy(() => {
		stopCapture();
		ws?.close();
		void playbackCtx?.close().catch(() => {});
	});

	const listenMarked = $derived(marks.has("listen"));
	const talkMarked = $derived(marks.has("talk"));
	const listenDisabled = $derived(disabled || listenMarked);
	const talkDisabled = $derived(
		disabled || talkMarked || talkBusy || !window.isSecureContext,
	);
	const listenTitle = $derived(listenMarked ? "unsupported on this camera" : "listen");
	const talkTitle = $derived(
		talkMarked
			? "unsupported on this camera"
			: talkBusy
			? "another session is talking"
			: !window.isSecureContext
			? "requires a secure context"
			: "hold to talk",
	);
</script>

<svelte:window onblur={blurEnd} />

<div class="audio-row">
	<span class="audio-control-wrap" data-hint="listen" title={listenTitle}>
		<button
			type="button"
			disabled={listenDisabled}
			class:ptz-unsupported={listenMarked}
			onclick={toggleListen}
		>
			{listening ? "stop listening" : "listen"}
		</button>
	</span>
	<span class="audio-control-wrap" data-hint="hold to talk" title={talkTitle}>
		<button
			type="button"
			disabled={talkDisabled}
			class:talking
			class:ptz-unsupported={talkMarked || talkBusy}
			onpointerdown={(e) => {
				if (e.button !== 0) return;
				e.preventDefault();
				void talkStart(e.pointerId);
			}}
			onpointerup={(e) => talkEnd(e.pointerId)}
			onpointercancel={(e) => talkEnd(e.pointerId)}
			onpointerleave={(e) => talkEnd(e.pointerId)}
		>
			hold to talk
		</button>
	</span>
	<label>
		mic gain
		<input
			type="range"
			min="0.25"
			max="4"
			step="0.05"
			value={micGain}
			oninput={gainInput}
			{disabled}
		/>
		<span class="audio-gain-val">×{micGain}</span>
	</label>
	{#if error}
		<span class="audio-error">{error}</span>
	{/if}
</div>
