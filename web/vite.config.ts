// SPDX-License-Identifier: GPL-2.0-or-later

import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { resolve } from "node:path";

// Per-page bundles emitted into web/assets/dist/ with stable names —
// the RustEmbed asset dir embeds them like any other asset and the tpl
// script tags stay stable. Single self-contained ES module per page:
// inlineDynamicImports collapses the chunk graph into the entry file.
// Multi-input + inlineDynamicImports is a rollup conflict, so lanes
// beyond settings build as separate invocations (future lane decision).
export default defineConfig({
	plugins: [svelte()],
	// Vitest runs in node — without the svelte export condition it resolves
	// the server build and mount() throws lifecycle_function_unavailable.
	resolve: {
		conditions: process.env.VITEST ? ["svelte", "browser"] : ["svelte"],
	},
	root: resolve(__dirname, "src"),
	build: {
		outDir: resolve(__dirname, "assets/dist"),
		emptyOutDir: true,
		sourcemap: true,
		minify: false,
		rollupOptions: {
			input: {
				settings: resolve(__dirname, "src/settings/boot.ts"),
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
