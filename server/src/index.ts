import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { getClientIp } from "./auth/crypto.ts";
import { handleOAuthAuthorize, SUPPORTED_MCP_SCOPES } from "./auth/oauth.ts";
import { consumeRateLimitSlot } from "./auth/rate-limit.ts";
import { createVaultMcpHandler, type McpAuthProps } from "./mcp/server.ts";
import { createSyncRouter } from "./sync/routes.ts";

export { SyncHub } from "./sync/hub.ts";

type EnvWithOAuth = Env & { OAUTH_PROVIDER?: OAuthHelpers };

const MAX_PROVIDER_CACHE_SIZE = 32;
const OAUTH_REGISTER_MAX_REQUESTS = 20;
const OAUTH_REGISTER_WINDOW_SECONDS = 600;
const REFRESH_TOKEN_IDLE_TTL_SECONDS = 30 * 24 * 60 * 60;

function isLoopbackHost(hostname: string): boolean {
	return (
		hostname === "localhost" ||
		hostname === "127.0.0.1" ||
		hostname === "::1" ||
		hostname === "[::1]"
	);
}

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
			oauthMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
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
		refreshTokenIdleTTL: REFRESH_TOKEN_IDLE_TTL_SECONDS,
		scopesSupported: [...SUPPORTED_MCP_SCOPES],
		// Advertised in RFC 9728 metadata & 401 challenges (not enforced by OAuthProvider;
		// per-tool mcp:read / mcp:write access is enforced in createVaultMcpHandler).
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
		if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
			const httpsUrl = `https://${url.host}${url.pathname}${url.search}`;
			return new Response(null, {
				status: 308,
				headers: {
					Location: httpsUrl,
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
					"X-Frame-Options": "DENY",
				},
			});
		}

		if (url.pathname.replace(/\/+$/, "") === "/oauth/register" && request.method === "POST") {
			const clientIp = getClientIp(request);
			const limitRes = await consumeRateLimitSlot(
				env.OAUTH_KV,
				"oauth-register",
				clientIp,
				OAUTH_REGISTER_MAX_REQUESTS,
				OAUTH_REGISTER_WINDOW_SECONDS,
			);
			if (limitRes.blocked) {
				return new Response(
					JSON.stringify({
						error: "too_many_requests",
						error_description: "Too many client registration requests. Try again later.",
					}),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": String(limitRes.retryAfterSeconds),
							"Cache-Control": "no-store",
						},
					},
				);
			}
		}

		const configuredResource = env.MCP_RESOURCE_URL?.trim();
		const fallbackOrigin =
			url.protocol === "http:" && !isLoopbackHost(url.hostname)
				? `https://${url.host}`
				: url.origin;
		const resourceUrl = configuredResource || `${fallbackOrigin}/mcp`;
		return getOAuthProvider(resourceUrl).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<EnvWithOAuth>;
