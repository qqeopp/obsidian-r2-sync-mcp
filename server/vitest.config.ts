import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			remoteBindings: false,
			miniflare: {
				bindings: {
					SYNC_TOKEN: "test-sync-token-0123456789abcdef",
					ADMIN_PASSWORD: "test-admin-password-0123456789ab",
				},
			},
		}),
	],
});
