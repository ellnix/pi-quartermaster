import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		// Each suite is a fresh process: env and globalThis set by one file
		// cannot leak into another, and a crash stays with its file.
		pool: "forks",
		isolate: true,
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
