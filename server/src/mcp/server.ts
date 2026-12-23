import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { truncateUtf16Safe } from "../vault/pdf.ts";
import { VaultService } from "../vault/service.ts";
import { DEFAULT_VAULT_TIMEZONE, MAX_AGENTS_MD_CHARS } from "./helpers.ts";
import { registerReadTools } from "./tools-read.ts";
import { registerWriteTools } from "./tools-write.ts";

export type McpAuthProps = {
	userId: string;
	scope?: string[];
	authMethod?: string;
};

const MAX_INIT_PROBE_BYTES = 16 * 1024;

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
	const cloned = request.clone();
	const body = cloned.body;
	if (!body) {
		const text = await cloned.text();
		return text.length <= maxBytes ? text : null;
	}
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

async function isInitializeMcpRequest(request: Request): Promise<boolean> {
	if (request.method !== "POST") return false;
	const methodHeader = request.headers.get("mcp-method")?.trim();
	if (methodHeader) {
		return methodHeader === "initialize";
	}
	const contentLength = Number(request.headers.get("content-length") || "0");
	if (Number.isFinite(contentLength) && contentLength > MAX_INIT_PROBE_BYTES) {
		return false;
	}
	try {
		const text = await readBoundedText(request, MAX_INIT_PROBE_BYTES);
		if (!text) return false;
		const parsed = JSON.parse(text) as unknown;
		if (Array.isArray(parsed)) {
			return parsed.some(
				(item) =>
					typeof item === "object" &&
					item !== null &&
					(item as { method?: unknown }).method === "initialize",
			);
		}
		return (
			typeof parsed === "object" &&
			parsed !== null &&
			(parsed as { method?: unknown }).method === "initialize"
		);
	} catch {
		return false;
	}
}

async function buildMcpInstructions(
	vault: VaultService,
	timeZone: string,
	canRead: boolean,
	canWrite: boolean,
): Promise<string> {
	const accessLabel = canWrite ? "read/write" : canRead ? "read-only" : "no-access";
	const header = `Obsidian vault (timezone: ${timeZone}, ${accessLabel}). Paths are vault-relative (e.g. "Daily/2026-11-20.md"); .obsidian/, .trash/, _versions/ are protected.`;
	if (!canRead) {
		return header;
	}
	const custom = await vault.getAgentsMarkdown();
	if (!custom) {
		return `${header}\nNo AGENTS.md workflow guide found in the vault.`;
	}

	const clipped =
		custom.length > MAX_AGENTS_MD_CHARS
			? `${truncateUtf16Safe(custom, MAX_AGENTS_MD_CHARS)}\n\n[Truncated at ${MAX_AGENTS_MD_CHARS} chars; call read_note("AGENTS.md") for full rules.]`
			: custom;
	return `${header}\n\n# Vault Rules (AGENTS.md)\n${clipped}`;
}

export function createVaultMcpHandler(env: Env, props: McpAuthProps) {
	const vaultTimezone = env.VAULT_TIMEZONE?.trim() || DEFAULT_VAULT_TIMEZONE;

	function buildServerFactory(includeInstructions: boolean) {
		return async function createServer() {
			const vault = new VaultService(env);
			const authProps = (getMcpAuthContext()?.props as McpAuthProps | undefined) ?? props;
			const scopes = authProps.scope ?? [];
			const canWrite = scopes.includes("mcp:write");
			const canRead = scopes.includes("mcp:read") || canWrite;
			const actor = `mcp:${authProps.userId || "owner"}`;

			const instructions = includeInstructions
				? await buildMcpInstructions(vault, vaultTimezone, canRead, canWrite)
				: undefined;

			const server = new McpServer(
				{
					name: "obsidian-cloud-sync",
					version: "0.3.0",
				},
				instructions !== undefined ? { instructions } : undefined,
			);

			if (canRead) {
				registerReadTools(server, vault, env, vaultTimezone);
			}
			if (canWrite) {
				registerWriteTools(server, vault, env, actor);
			}

			return server;
		};
	}

	const handlerOptions = {
		route: "/mcp",
		authContext: { props },
		// `/mcp` is protected by OAuth Bearer tokens (not ambient cookies) and sits behind
		// OAuthProvider's own CORS middleware (`withCorsHeaders`). Allowing any browser Origin
		// avoids 403 rejections for web-based MCP clients on custom domains.
		allowedOriginHostnames: "*" as const,
		corsOptions: false as const,
	};
	const initHandler = createMcpHandler(buildServerFactory(true), handlerOptions);
	const fastHandler = createMcpHandler(buildServerFactory(false), handlerOptions);

	return async (request: Request, reqEnv: Env, ctx: ExecutionContext): Promise<Response> => {
		const isInit = await isInitializeMcpRequest(request);
		return (isInit ? initHandler : fastHandler)(request, reqEnv, ctx);
	};
}
