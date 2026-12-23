/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

interface DeployConfig {
	accountId?: string;
	workerName?: string;
	customDomain?: string;
	zone?: string;
	bucketName?: string;
	d1DatabaseId?: string;
	d1DatabaseName?: string;
	kvNamespaceId?: string;
	mcpResourceUrl?: string;
	vaultTimezone?: string;
	r2QuotaGb?: string | number;
}

function cleanValue(raw: string | undefined): string {
	const trimmed = raw?.trim() ?? "";
	if (!trimmed) return "";
	if (/^(your-|changeme$|change-me$|<.*>$)/i.test(trimmed)) return "";
	return trimmed;
}

function readDeployConfig(): DeployConfig {
	const customPath = process.env.CF_DEPLOY_CONFIG?.trim();
	const configPath =
		customPath || join(dirname(fileURLToPath(import.meta.url)), "deploy.config.json");
	if (!existsSync(configPath)) {
		return {};
	}
	try {
		const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as DeployConfig) : {};
	} catch (err) {
		throw new Error(
			`Failed to parse server/deploy.config.json: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

function resolveSetting(envKey: string, fileValue: string | undefined, fallback = ""): string {
	const cleanedEnv = cleanValue(process.env[envKey]);
	if (cleanedEnv) {
		return cleanedEnv;
	}
	return cleanValue(fileValue) || fallback;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasOptionalSecret(secretKey: string): boolean {
	if (cleanValue(process.env[secretKey])) return true;
	const customSecretsPath = process.env.CF_SECRETS_FILE?.trim();
	const secretsPath =
		customSecretsPath || join(dirname(fileURLToPath(import.meta.url)), ".dev.vars");
	if (!existsSync(secretsPath)) return false;
	const lines = readFileSync(secretsPath, "utf8").split(/\r?\n/);
	const regex = new RegExp(`^\\s*(?:export\\s+)?${escapeRegExp(secretKey)}\\s*=(.*)$`);
	for (const line of lines) {
		const m = line.match(regex);
		if (!m) continue;
		const val = m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
		if (cleanValue(val)) return true;
	}
	return false;
}

const fileConfig = readDeployConfig();
const accountId =
	resolveSetting("CF_ACCOUNT_ID", fileConfig.accountId) ||
	cleanValue(process.env.CLOUDFLARE_ACCOUNT_ID);
const workerName = resolveSetting("CF_WORKER_NAME", fileConfig.workerName, "obsidian-cloud-sync");
const customDomain = resolveSetting("CF_CUSTOM_DOMAIN", fileConfig.customDomain);
const zone = resolveSetting("CF_ZONE", fileConfig.zone);
const bucketName = resolveSetting("CF_BUCKET_NAME", fileConfig.bucketName, "obsidian-vault");
const d1DatabaseId = resolveSetting("CF_D1_ID", fileConfig.d1DatabaseId);
const d1DatabaseName = resolveSetting("CF_D1_NAME", fileConfig.d1DatabaseName, "obsidian-vault-db");
const kvNamespaceId = resolveSetting("CF_KV_ID", fileConfig.kvNamespaceId);
const mcpResourceUrl = resolveSetting("CF_MCP_RESOURCE_URL", fileConfig.mcpResourceUrl);
const vaultTimezone = resolveSetting(
	"CF_VAULT_TIMEZONE",
	fileConfig.vaultTimezone,
	"Asia/Shanghai",
);
const r2QuotaGb = resolveSetting(
	"CF_R2_QUOTA_GB",
	fileConfig.r2QuotaGb !== undefined ? String(fileConfig.r2QuotaGb) : undefined,
	"10",
);

const routePattern = customDomain
	? customDomain.includes("/")
		? customDomain
		: `${customDomain}/*`
	: "";

export default defineConfig({
	...(accountId ? { accountId } : {}),
	worker: {
		name: workerName,
		compatibilityDate: "2026-11-20",
		compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
		entrypoint,
		exports: {
			SyncHub: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: routePattern
			? [
					triggers.fetch({
						pattern: routePattern,
						...(zone ? { zone } : {}),
					}),
					triggers.scheduled({ schedule: "0 3 * * *" }),
				]
			: [triggers.scheduled({ schedule: "0 3 * * *" })],
		observability: {
			enabled: true,
			redactQueryString: true,
			logs: {
				enabled: true,
			},
			traces: {
				enabled: true,
			},
		},
		env: {
			VAULT_BUCKET: bindings.r2({ name: bucketName }),
			VAULT_DB: bindings.d1({
				...(d1DatabaseId ? { id: d1DatabaseId } : {}),
				...(d1DatabaseName ? { name: d1DatabaseName } : {}),
			}),
			OAUTH_KV: bindings.kv(kvNamespaceId ? { id: kvNamespaceId } : undefined),
			SYNC_HUB: bindings.durableObject({
				worker: workerName,
				exportName: "SyncHub",
			}),
			AI: bindings.ai(),
			SYNC_TOKEN: bindings.secret(),
			ADMIN_PASSWORD: bindings.secret(),
			...(hasOptionalSecret("CF_API_TOKEN") ? { CF_API_TOKEN: bindings.secret() } : {}),
			MCP_RESOURCE_URL: bindings.text(mcpResourceUrl),
			VAULT_TIMEZONE: bindings.text(vaultTimezone),
			CF_ACCOUNT_ID: bindings.text(accountId),
			R2_QUOTA_GB: bindings.text(r2QuotaGb),
		},
	},
});
