import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	globalIgnores(["node_modules", "dist", "main.js", "esbuild.config.mjs"]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.mjs", "vitest.config.ts"],
				},
			},
		},
		rules: {
			// minAppVersion is 1.5.0; getSettingDefinitions() requires 1.13.0+.
			"obsidianmd/settings-tab/prefer-setting-definitions": "off",
		},
	},
	{
		// Canonical server sync protocol keys map local Vault#configDir <-> ".obsidian" across devices.
		files: ["src/sync-engine.ts", "src/vault-io.ts", "src/settings.ts"],
		rules: {
			"obsidianmd/hardcoded-config-path": "off",
		},
	},
]);
