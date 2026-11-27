import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { getClientIp } from "./auth/crypto.ts";
import { handleOAuthAuthorize, SUPPORTED_MCP_SCOPES } from "./auth/oauth.ts";
import { checkRateLimit, recordAuthFailure } from "./auth/rate-limit.ts";
import { createVaultMcpHandler, type McpAuthProps } from "./mcp/server.ts";
import { createSyncRouter } from "./sync/routes.ts";

export { SyncHub } from "./sync/hub.ts";

type EnvWithOAuth = Env & { OAUTH_PROVIDER?: OAuthHelpers };

const MAX_PROVIDER_CACHE_SIZE = 32;
const OAUTH_REGISTER_MAX_REQUESTS = 20;
const OAUTH_REGISTER_WINDOW_SECONDS = 600;

const app = new Hono<{ Bindings: EnvWithOAuth }>();

app.use("*", async (c, next) => {
	await next();
	const res = c.res as Response & { webSocket?: WebSocket };
	if (!res || res.status === 101 || res.webSocket) return;
	if (!res.headers.has("X-Content-Type-Options")) {
		res.headers.set("X-Content-Type-Options", "nosniff");
	}
	if (!res.headers.has("Referrer-Policy")) {
		res.headers.set("Referrer-Policy", "no-referrer");
	}
	if (!res.headers.has("X-Frame-Options")) {
		res.headers.set("X-Frame-Options", "DENY");
	}
	if (!res.headers.has("Cache-Control")) {
		res.headers.set("Cache-Control", "no-store");
	}
});

app.get("/", (c) => {
	const origin = new URL(c.req.url).origin;
	return c.json({
		service: "obsidian-cloud-sync",
		status: "ok",
		endpoints: {
			mcp: `${origin}/mcp`,
			sync: `${origin}/sync`,
			oauthMetadata: `${origin}/.well-known/oauth-protected-resource`,
		},
	});
});

app.all("/authorize", async (c) => {
	const oauth = c.env.OAUTH_PROVIDER;
	if (!oauth) {
		return c.text("OAuth provider helpers unavailable", 500);
	}
	return await handleOAuthAuthorize(c.req.raw, c.env, oauth);
});

app.route("/sync", createSyncRouter());

const providerCache = new Map<string, OAuthProvider<EnvWithOAuth>>();

function getOAuthProvider(resourceUrl: string): OAuthProvider<EnvWithOAuth> {
	const existing = providerCache.get(resourceUrl);
	if (existing) return existing;

	const provider = new OAuthProvider<EnvWithOAuth>({
		apiRoute: "/mcp",
		apiHandler: {
			fetch(request, env, ctx) {
				const authCtx = ctx as ExecutionContext<McpAuthProps> & {
					auth?: { scope?: string[]; userId?: string };
				};
				const props: McpAuthProps = {
					userId: authCtx.props?.userId ?? authCtx.auth?.userId ?? "owner",
					scope: authCtx.auth?.scope ?? [],
					authMethod: authCtx.props?.authMethod ?? "oauth",
				};
				return createVaultMcpHandler(env, props)(request, env, ctx);
			},
		},
		defaultHandler: {
			fetch(request, env, ctx) {
				return app.fetch(request, env, ctx);
			},
		},
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/oauth/token",
		clientRegistrationEndpoint: "/oauth/register",
		scopesSupported: [...SUPPORTED_MCP_SCOPES],
		requiredScopes: ["mcp:read", "mcp:write"],
		// Disable CIMD so clients like ChatGPT use Dynamic Client Registration (/oauth/register)
		// instead of requiring the Worker to fetch https://chatgpt.com/oauth/client.json (which returns HTTP 403 to Workers).
		clientIdMetadataDocumentEnabled: false,
		resourceMetadata: {
			resource: resourceUrl,
			resource_name: "Obsidian Cloud Vault MCP",
		},
	});

	if (providerCache.size >= MAX_PROVIDER_CACHE_SIZE) {
		const oldestKey = providerCache.keys().next().value;
		if (oldestKey !== undefined) {
			providerCache.delete(oldestKey);
		}
	}
	providerCache.set(resourceUrl, provider);
	return provider;
}

export default {
	async fetch(request: Request, env: EnvWithOAuth, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.replace(/\/+$/, "") === "/oauth/register" && request.method === "POST") {
			const clientIp = getClientIp(request);
			const preCheck = await checkRateLimit(
				env.OAUTH_KV,
				"oauth-register",
				clientIp,
				OAUTH_REGISTER_MAX_REQUESTS,
			);
			if (preCheck.blocked) {
				return new Response(
					JSON.stringify({
						error: "too_many_requests",
						error_description: "Too many client registration requests. Try again later.",
					}),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": String(preCheck.retryAfterSeconds),
							"Cache-Control": "no-store",
						},
					},
				);
			}
			await recordAuthFailure(
				env.OAUTH_KV,
				"oauth-register",
				clientIp,
				OAUTH_REGISTER_MAX_REQUESTS,
				OAUTH_REGISTER_WINDOW_SECONDS,
			);
		}
		const configuredResource = env.MCP_RESOURCE_URL?.trim();
		const resourceUrl = configuredResource || `${url.origin}/mcp`;
		return getOAuthProvider(resourceUrl).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<EnvWithOAuth>;
