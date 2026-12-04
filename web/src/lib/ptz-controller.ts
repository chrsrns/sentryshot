// SPDX-License-Identifier: GPL-2.0-or-later

// PTZ hold-to-move controller — port of the vanilla semantics.
// Every press starts as a tap-pulse at reduced velocity with a short
// camera-side timeout; a press still held at the upgrade threshold
// becomes a continuous move kept alive by heartbeat re-sends. Commands
// run through a per-surface queue so a release `stop` can never
// overtake its `move` on the wire; the heartbeat is droppable (skipped
// while anything is in flight) because it is redundant by design.
// Timeout values cross the wire as ISO-8601 duration strings — the
// server type is Option<String> and a JSON number never deserializes.

export const PTZ_HEARTBEAT_MS = 1500;
export const PTZ_UPGRADE_MS = 300;
const PULSE_VELOCITY = 0.25;

export interface Axis {
	pan?: number;
	tilt?: number;
	zoom?: number;
}

// Returns the http status (0 for network failure).
export type PtzPost = (cmd: object) => Promise<number>;

export interface PtzController {
	press(vel: Axis, pointerId: number): void;
	release(pointerId: number): void;
	updateMarks(marks: Set<string>): void;
	attach(): void;
	detach(): void;
}

export function newPtzController(post: PtzPost): PtzController {
	let queue: Promise<unknown> = Promise.resolve();
	let pending = 0;

	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let upgradeTimer: ReturnType<typeof setTimeout> | undefined;
	let holdPointerId: number | undefined;
	let moving = false;
	let attached = false;
	let marks = new Set<string>();

	function send(cmd: object): Promise<number> {
		pending++;
		const result = queue.then(() => post(cmd));
		queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result.finally(() => {
			pending--;
		});
	}

	function stop() {
		if (marks.has("stop")) return; // known-unsupported — skip the 502.
		void send({ command: "stop" });
	}

	function releaseHold(sendStop: boolean) {
		if (heartbeat !== undefined) {
			clearInterval(heartbeat);
			heartbeat = undefined;
		}
		if (upgradeTimer !== undefined) {
			clearTimeout(upgradeTimer);
			upgradeTimer = undefined;
		}
		holdPointerId = undefined;
		if (moving) {
			moving = false;
			if (sendStop) stop();
		}
	}

	// A faulted move may have actuated motion, so the release `stop`
	// still goes out.
	async function move(vel: Axis, timeout: string) {
		const status = await send({ command: "move", ...vel, timeout });
		if (status !== 200) releaseHold(true);
	}

	function press(vel: Axis, pointerId: number) {
		releaseHold(false); // clear stale state without a stop.
		moving = true;
		holdPointerId = pointerId;
		const pulse: Axis = {};
		for (const axis of ["pan", "tilt", "zoom"] as const) {
			if (vel[axis] !== undefined) pulse[axis] = Math.sign(vel[axis]!) * PULSE_VELOCITY;
		}
		void move(pulse, "PT0.5S");
		upgradeTimer = setTimeout(() => {
			upgradeTimer = undefined;
			void move(vel, "PT2S");
			heartbeat = setInterval(() => {
				if (pending === 0) void move(vel, "PT2S");
			}, PTZ_HEARTBEAT_MS);
		}, PTZ_UPGRADE_MS);
	}

	function release(pointerId: number) {
		if (holdPointerId !== undefined && pointerId !== holdPointerId) return;
		releaseHold(true);
	}

	const onBlur = () => releaseHold(true);

	return {
		press,
		release,
		updateMarks(m: Set<string>) {
			marks = new Set(m);
		},
		attach() {
			if (!attached) {
				attached = true;
				window.addEventListener("blur", onBlur);
			}
		},
		detach() {
			releaseHold(true);
			if (attached) {
				attached = false;
				window.removeEventListener("blur", onBlur);
			}
		},
	};
}
