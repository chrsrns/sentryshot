// SPDX-License-Identifier: GPL-2.0-or-later

// Bridge into the vendored vanilla streamer/hls machinery. The vendored
// modules are plain ES modules; this re-export gives the svelte lane a
// single typed entry point without rewriting the ingest pipeline.

// @ts-expect-error — vendored vanilla module, typed surface declared below.
import { newStreamer as vendored } from "../../assets/scripts/components/streamer.js";

export interface StreamerMonitor {
	id: string;
	hasSubStream?: boolean;
	codec?: string;
	subCodec?: string;
}

export interface FeedHandle {
	elem?: Element;
	destroy?: () => void;
}

export function newStreamer(
	monitor: StreamerMonitor,
	preferLowRes: boolean,
	streamer: string,
): FeedHandle {
	return vendored(monitor, preferLowRes, streamer) as FeedHandle;
}
