<script lang="ts">
	// Scan wizard — 3 steps: Discover → Streams → Review.
	// Create mode seeds a complete monitor and PUTs with expect=create.
	// Rescan mode patches a persisted monitor's streams/caps into its
	// form state; the user saves through the normal pipeline. Warnings
	// are inline and non-blocking; rendering is text-only.
	import { newApiClient } from "../lib/api/client";
	import { uiDataStore, monitorsStore } from "../lib/state/stores.svelte";
	import { pushToast } from "../lib/toasts.svelte";
	import { combine, idCharset, maxLen, monitorNameChars, required, rtspUrl } from "../lib/validation";
	import {
		computePrefill,
		maskUrlPassword,
		randomString,
		rescanPatch,
		seedNewMonitor,
		streamWarnings,
		SUPPORTED_SCAN_CODECS,
		type ScanCamera,
		type ScanResult,
		type ScanStream,
	} from "./scanwizard";
	import Modal from "../lib/components/Modal.svelte";

	let {
		mode,
		monitorId,
		onclose,
		oncreated,
		onpatch,
	}: {
		mode: "create" | "rescan";
		monitorId?: string | undefined;
		onclose: () => void;
		oncreated: (id: string) => void;
		onpatch?: (patch: Record<string, unknown>) => void;
	} = $props();

	const client = newApiClient(uiDataStore.data?.csrfToken ?? "");

	type Step = "discover" | "streams" | "review";
	let step = $state<Step>("discover");

	let host = $state("");
	let scanUser = $state("");
	let scanPass = $state("");
	let scanning = $state(false);
	let scanStatus = $state<string | undefined>(undefined);
	let cameras = $state<ScanCamera[]>([]);
	let truncated = $state(false);

	// picked camera + stream assignment
	let pickedCam = $state<ScanCamera | undefined>(undefined);
	let selMain = $state<ScanStream | undefined>(undefined);
	let selSub = $state<ScanStream | undefined>(undefined);

	// review state
	let newId = $state(randomString(5));
	const initialId = newId;
	const idRule = combine(required(), idCharset(), maxLen(24));
	const idError = $derived(mode === "create" ? idRule(newId) : undefined);
	let reviewName = $state("");
	let reviewMain = $state("");
	let reviewSub = $state("");
	let reviewAudio = $state(false);
	let reviewPtz = $state(false);
	let reviewOnvif = $state("");
	let warnings = $state<string[]>([]);
	let creating = $state(false);

	let confirmClose = $state(false);

	// seeded-at-review-entry snapshot — reviewDirty means the user
	// actually deviated from the prefill, not just that fields hold text.
	// In create mode the user-editable id counts too.
	let reviewSeed = $state<[string, string, string, boolean, boolean, string] | undefined>(undefined);

	const reviewDirty = $derived(
		step === "review" &&
			reviewSeed !== undefined &&
			(reviewName !== reviewSeed[0] ||
				reviewMain !== reviewSeed[1] ||
				reviewSub !== reviewSeed[2] ||
				reviewAudio !== reviewSeed[3] ||
				reviewPtz !== reviewSeed[4] ||
				reviewOnvif !== reviewSeed[5] ||
				(mode === "create" && newId !== initialId)),
	);

	function requestClose() {
		if (creating || scanInProgressLive()) {
			pushToast("error", "operation in flight — wait for it to finish");
			return;
		}
		if (reviewDirty) {
			confirmClose = true;
			return;
		}
		onclose();
	}

	function scanInProgressLive(): boolean {
		return scanning && !scanAborted;
	}


	let scanAborted = false;

	function cancelScan() {
		scanAborted = true;
		scanning = false;
		scanStatus = "scan cancelled";
	}

	async function scan() {
		scanAborted = false;
		scanning = true;
		scanStatus = "scanning…";
		cameras = [];
		const res = await client
			.postJson<ScanResult>("/api/scan", {
				host,
				username: scanUser,
				password: scanPass,
			})
			.catch(() => undefined);
		scanning = false;
		if (scanAborted) return;
		if (res === undefined) {
			scanStatus = "network error";
			return;
		}
		if (!res.ok) {
			scanStatus =
				res.error.status === 409
					? "a scan is already in progress — retry shortly"
					: `scan failed (${res.error.status})`;
			return;
		}
		cameras = res.data.cameras ?? [];
		truncated = res.data.truncated === true;
		scanStatus = truncated
			? "scan timed out — partial results"
			: `${cameras.length} camera(s) found`;
		if (cameras.length > 0) step = "streams";
	}

	function manualEntry() {
		// off-LAN/nonstandard-path cameras: skip scan, empty editable review.
		pickedCam = undefined;
		reviewName = "";
		reviewMain = "";
		reviewSub = "";
		reviewAudio = false;
		reviewPtz = false;
		reviewOnvif = "";
		reviewSeed = ["", "", "", false, false, ""];
		warnings = [];
		step = "review";
	}

	function pickCamera(cam: ScanCamera) {
		pickedCam = cam;
		selMain = cam.streams.find((st) => st.role === "main");
		selSub = cam.streams.find((st) => st.role === "sub");
	}

	function toReview() {
		if (pickedCam === undefined) return;
		const prefill = computePrefill(pickedCam, selMain, selSub, scanUser, scanPass);
		reviewName = prefill.name;
		reviewMain = prefill.sourcertsp.mainStream;
		reviewSub = prefill.sourcertsp.subStream;
		reviewAudio = prefill.audio?.enable ?? false;
		reviewPtz = prefill.ptz?.enable ?? false;
		reviewOnvif = prefill.ptz?.onvifAddr ?? "";
		reviewSeed = [reviewName, reviewMain, reviewSub, reviewAudio, reviewPtz, reviewOnvif];
		warnings = streamWarnings([selMain, selSub]);
		step = "review";
	}

	// keys slated for overwrite — user-confirmed-only writes.
	const reviewKeys = $derived(
		mode === "create"
			? ["id", "name", "enable", "source", "alwaysRecord", "videoLength", "sourcertsp", "ptz", "audio"]
			: ["sourcertsp", ...(reviewAudio ? ["audio"] : []), ...(reviewPtz ? ["ptz"] : [])],
	);

	async function confirmCreate() {
		// server-side charset rules — a space in the name or a malformed
		// main url is a bare 422 without these guards.
		const nameErr = combine(required(), monitorNameChars(), maxLen(64))(reviewName);
		if (nameErr !== undefined) {
			pushToast("error", `name: ${nameErr}`);
			return;
		}
		const mainErr = combine(required(), rtspUrl())(reviewMain);
		if (mainErr !== undefined) {
			pushToast("error", `main stream: ${mainErr}`);
			return;
		}
		const subErr = rtspUrl()(reviewSub);
		if (subErr !== undefined) {
			pushToast("error", `sub stream: ${subErr}`);
			return;
		}
		creating = true;
		const prefill = {
			name: reviewName,
			sourcertsp: { protocol: "tcp", mainStream: reviewMain, subStream: reviewSub },
			audio: { enable: reviewAudio },
			ptz: { enable: reviewPtz, onvifAddr: reviewOnvif },
		};
		const obj = seedNewMonitor(newId, prefill);
		obj.name = reviewName;
		const res = await client.put(`api/monitor?expect=create`, obj);
		creating = false;
		if (res.ok) {
			pushToast("success", "monitor created");
			oncreated(newId);
			onclose();
		} else {
			pushToast(
				"error",
				res.error.status === 409
					? `monitor "${newId}" already exists — pick a different id`
					: `create failed (${res.error.status})${res.error.body ? ` — ${res.error.body}` : ""}`,
			);
		}
	}

	function confirmRescanPatch() {
		const prefill = {
			name: reviewName,
			sourcertsp: { protocol: "tcp", mainStream: reviewMain, subStream: reviewSub },
			...(reviewAudio ? { audio: { enable: true } } : {}),
			...(reviewPtz ? { ptz: { enable: true, onvifAddr: reviewOnvif } } : {}),
		};
		onpatch?.(rescanPatch(prefill));
		pushToast("success", "scan applied — review and save");
		onclose();
	}

	// monitor deleted concurrently mid-wizard → close with notice —
	// patch must not be written into the void. Latch: fire once even if
	// the parent's unmount is delayed.
	let deleteCloseFired = false;
	$effect(() => {
		if (mode !== "rescan" || monitorId === undefined || deleteCloseFired) return;
		if (monitorsStore.monitors[monitorId] === undefined) {
			deleteCloseFired = true;
			pushToast("error", `monitor "${monitorId}" was deleted — closing wizard`);
			onclose();
		}
	});

	// navigation guard: scan in flight, review-step edits, and the
	// create flight all lose work silently on page exit.
	$effect(() => {
		if (!scanning && !creating && !reviewDirty) return;
		const handler = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener("beforeunload", handler);
		return () => window.removeEventListener("beforeunload", handler);
	});

	function streamLabel(st: ScanStream): string {
		const codec = SUPPORTED_SCAN_CODECS.has(st.videoCodec ?? "") ? "" : ` [${st.videoCodec} — unsupported]`;
		const dead = st.live === false ? " [dead — no media]" : "";
		const profile = st.profileName ? ` (${st.profileName})` : "";
		return `${st.role}: ${maskUrlPassword(st.rtspUrl)}${profile}${dead}${codec}`;
	}
</script>

{#if confirmClose}
	<div class="wizard-close-confirm" role="alertdialog">
		<p>Discard review edits?</p>
		<button type="button" class="wizard-confirm-discard" onclick={() => { confirmClose = false; onclose(); }}>
			Discard and close
		</button>
		<button type="button" class="wizard-confirm-stay" onclick={() => (confirmClose = false)}>Stay</button>
	</div>
{/if}
<Modal title={mode === "create" ? "Add monitor" : `Rescan ${monitorId}`} onclose={requestClose}>
	{#if step === "discover"}
		<div class="wizard-step">
			<label>
				host
				<input type="text" placeholder="optional — empty scans LAN" bind:value={host} />
			</label>
			<label>
				username
				<input type="text" bind:value={scanUser} />
			</label>
			<label>
				password
				<input type="password" bind:value={scanPass} />
			</label>
			<div class="wizard-actions">
				{#if scanning}
					<button type="button" class="scan-cancel" onclick={cancelScan}>cancel scan</button>
				{:else}
					<button type="button" onclick={scan}>scan</button>
				{/if}
				{#if mode === "create"}
					<button type="button" class="manual-entry" onclick={manualEntry}>
						manual entry — skip scan
					</button>
				{/if}
			</div>
			{#if scanStatus && scanStatus !== "scanning…"}
				<div class="scan-status">{scanStatus}</div>
			{/if}
		</div>
	{:else if step === "streams"}
		<div class="wizard-step">
			<button type="button" class="wizard-back" onclick={() => (step = "discover")}>← back</button>
			{#if truncated}
				<div class="scan-warning">scan timed out — partial results</div>
			{/if}
			<div class="scan-hint">assign a main stream; sub is optional — click →sub again to unset</div>
			<ul class="scan-cameras">
				{#each cameras as cam (cam.ip)}
					<li class="scan-camera" class:camera-picked={pickedCam === cam}>
						<button type="button" class="camera-header" onclick={() => pickCamera(cam)}>
							{cam.ip}{cam.name ? ` — ${cam.name}` : ""}{cam.hardware ? ` (${cam.hardware})` : ""}
							[{cam.needsAuth ? "auth " : ""}{cam.ptz ? "ptz " : ""}{cam.backchannel || cam.vigiTalk ? "audio" : ""}]
						</button>
						{#if pickedCam === cam}
							<ul>
								{#each cam.streams as st, i (i)}
									<li class="scan-stream">
										<span class="stream-label">{streamLabel(st)}</span>
										<button
											type="button"
											class:slot-active={selMain === st}
											onclick={() => (selMain = st)}>→main</button
										>
										<button
											type="button"
											class:slot-active={selSub === st}
											onclick={() => (selSub = selSub === st ? undefined : st)}
											title="sub is optional — click again to unset">→sub</button
										>
									</li>
								{/each}
							</ul>
							<button type="button" class="use-camera" onclick={toReview}>Use</button>
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{:else}
		<div class="wizard-step">
			{#if mode === "create" && pickedCam !== undefined}
				<button type="button" class="wizard-back" onclick={() => (step = "streams")}>← back</button>
			{/if}
			{#each warnings as warning (warning)}
				<div class="scan-warning">{warning}</div>
			{/each}
			{#if mode === "create"}
				<label>
					id
					<input type="text" bind:value={newId} maxlength="24" aria-invalid={idError !== undefined} />
				</label>
				{#if idError}
					<div class="form-error">{idError}</div>
				{/if}
			{/if}
			<label>
				name
				<input type="text" bind:value={reviewName} />
			</label>
			<label>
				main stream
				<input type="text" bind:value={reviewMain} />
			</label>
			<label>
				sub stream
				<input type="text" bind:value={reviewSub} />
			</label>
			<label>
				<input type="checkbox" bind:checked={reviewAudio} /> audio
			</label>
			<label>
				<input type="checkbox" bind:checked={reviewPtz} /> ptz
			</label>
			{#if reviewPtz}
				<label>
					onvif address
					<input type="text" bind:value={reviewOnvif} />
				</label>
			{/if}
			<div class="review-keys">writes: {reviewKeys.join(", ")}</div>
			<div class="wizard-actions">
				{#if mode === "create"}
					<button type="button" class="confirm-create" disabled={creating || idError !== undefined} onclick={confirmCreate}>
						create monitor
					</button>
				{:else}
					<button type="button" class="confirm-patch" onclick={confirmRescanPatch}>
						apply to form
					</button>
				{/if}
			</div>
		</div>
	{/if}
</Modal>
