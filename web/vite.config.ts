// SPDX-License-Identifier: GPL-2.0-or-later

import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { resolve } from "node:path";

// Per-page bundles emitted into web/assets/dist/ with stable names —
// the RustEmbed asset dir embeds them like any other asset and the tpl
// script tags stay stable. Single self-contained ES module per page:
// inlineDynamicImports collapses the chunk graph into the entry file.
// Multi-input + inlineDynamicImports is a rollup conflict, so each lane
// builds as a separate invocation selected by the LANE env var.
// emptyOutDir stays false: lanes share the dist dir and a wiping build
// would delete the other lanes' outputs — each lane overwrites its own
// stable-named file on rebuild, which is correct for a fixed lane set.
const laneInputs: Record<string, string> = {
	settings: "src/settings/boot.ts",
	chrome: "src/chrome/boot.ts",
	logs: "src/logs/boot.ts",
};
const lane = process.env.LANE ?? "settings";
if (!(lane in laneInputs)) {
	throw new Error(`unknown lane: ${lane}`);
}

export default defineConfig({
	plugins: [svelte()],
	// Vitest runs in node — without the svelte export condition it resolves
	// the server build and mount() throws lifecycle_function_unavailable.
	resolve: {
		conditions: ["svelte", "browser"],
	},
	root: resolve(__dirname, "src"),
	build: {
		outDir: resolve(__dirname, "assets/dist"),
		emptyOutDir: false,
		sourcemap: true,
		minify: "esbuild",
		rollupOptions: {
			input: {
				[lane]: resolve(__dirname, laneInputs[lane]),
			},
			output: {
				format: "es",
				inlineDynamicImports: true,
				entryFileNames: "[name].js",
				assetFileNames: "[name][extname]",
			},
		},
	},
	test: {
		environment: "jsdom",
		include: ["**/*.test.ts"],
		setupFiles: [resolve(__dirname, "src/test-setup.ts")],
	},
});
