import {
	AuthorizationError,
	type ConsentDescription,
	type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { html, raw } from "hono/html";
import {
	getClientIp,
	isConfiguredSecretValid,
	normalizeSecret,
	sha256Hex,
	timingSafeEqualStrings,
} from "./crypto.ts";
import { checkRateLimit, consumeRateLimitSlot, recordAuthFailure } from "./rate-limit.ts";

export const SUPPORTED_MCP_SCOPES = ["mcp:read", "mcp:write"] as const;

const AUTHORIZE_MAX_FAILURES = 5;
const AUTHORIZE_WINDOW_SECONDS = 300;
const AUTHORIZE_GET_MAX_REQUESTS = 30;
const AUTHORIZE_GET_WINDOW_SECONDS = 300;
const CONSENT_COOKIE_PREFIX = "__Host-oauth-consent-";
const HSTS_HEADER_VALUE = "max-age=31536000; includeSubDomains";

const SCOPE_LABELS: Record<(typeof SUPPORTED_MCP_SCOPES)[number], string> = {
	"mcp:read": "读取目录、全文搜索、查看笔记与历史版本",
	"mcp:write": "新建、修改、局部替换、追加、移动、软删除与恢复笔记",
};

interface ConsentPageInput {
	details?: ConsentDescription;
	handle: string;
	nonce: string;
	selectedScopes?: string[];
	errorMessage?: string;
}

function readCookieValue(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		const key = part.slice(0, eq).trim();
		if (key === name) {
			return part.slice(eq + 1).trim();
		}
	}
	return null;
}

function generateNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isHttpsNonLoopback(request: Request): boolean {
	try {
		const url = new URL(request.url);
		return (
			url.protocol === "https:" &&
			url.hostname !== "localhost" &&
			url.hostname !== "127.0.0.1" &&
			url.hostname !== "::1" &&
			url.hostname !== "[::1]"
		);
	} catch {
		return false;
	}
}

function applySecurityHeaders(headers: Headers, csp?: string, hsts = false): Headers {
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Cache-Control", "no-store");
	if (hsts) {
		headers.set("Strict-Transport-Security", HSTS_HEADER_VALUE);
	}
	if (csp) {
		headers.set("Content-Security-Policy", csp);
	}
	return headers;
}

function buildHtmlHeaders(
	baseHeaders: Headers | undefined,
	nonce: string,
	allowScript: boolean,
	hsts = false,
): Headers {
	const headers = new Headers(baseHeaders);
	headers.set("Content-Type", "text/html; charset=utf-8");
	// Omit `form-action 'self'` because Chromium blocks 302 redirects from form POSTs to external OAuth redirect_uri callbacks.
	const csp = allowScript
		? `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`
		: `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`;
	return applySecurityHeaders(headers, csp, hsts);
}

function getFormString(form: FormData, key: string): string {
	const val = form.get(key);
	return typeof val === "string" ? val : "";
}

function renderConsentPage({
	details,
	handle,
	nonce,
	selectedScopes,
	errorMessage,
}: ConsentPageInput) {
	const requestedSupported = details?.scope?.filter(
		(s): s is (typeof SUPPORTED_MCP_SCOPES)[number] =>
			(SUPPORTED_MCP_SCOPES as readonly string[]).includes(s),
	);
	const checkedSet = selectedScopes
		? new Set(selectedScopes)
		: new Set(
				requestedSupported && requestedSupported.length > 0
					? requestedSupported
					: SUPPORTED_MCP_SCOPES,
			);
	return html`<!doctype html>
		<html lang="zh-CN">
			<head>
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<title>授权访问 Cloudflare R2 Sync</title>
				<style nonce="${nonce}">
					:root {
						color-scheme: light dark;
						font-family:
							system-ui,
							-apple-system,
							sans-serif;
					}
					body {
						margin: 0;
						min-height: 100vh;
						display: grid;
						place-items: center;
						background: #0f172a;
						color: #e2e8f0;
						padding: 16px;
					}
					.card {
						width: 100%;
						max-width: 460px;
						background: #1e293b;
						border: 1px solid #334155;
						border-radius: 14px;
						padding: 24px;
						box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
					}
					h1 {
						margin: 8px 0;
						font-size: 20px;
					}
					p {
						margin: 8px 0;
						line-height: 1.5;
						color: #cbd5e1;
						font-size: 14px;
					}
					code {
						background: #0f172a;
						padding: 2px 6px;
						border-radius: 4px;
						font-size: 12px;
						word-break: break-all;
					}
					.badge {
						display: inline-block;
						padding: 2px 8px;
						border-radius: 999px;
						background: #334155;
						color: #93c5fd;
						font-size: 12px;
					}
					.warn {
						background: rgba(245, 158, 11, 0.14);
						border: 1px solid rgba(245, 158, 11, 0.4);
						color: #fcd34d;
						padding: 10px 12px;
						border-radius: 8px;
						font-size: 13px;
						margin: 12px 0;
					}
					.err {
						background: rgba(239, 68, 68, 0.15);
						border: 1px solid rgba(239, 68, 68, 0.45);
						color: #fca5a5;
						padding: 10px 12px;
						border-radius: 8px;
						font-size: 13px;
						margin: 12px 0;
					}
					.scopes {
						margin: 14px 0;
						padding: 12px;
						background: #0f172a;
						border-radius: 8px;
						border: 1px solid #334155;
					}
					.scopes-title {
						font-size: 12px;
						color: #94a3b8;
						margin-bottom: 6px;
					}
					.scopes label {
						display: flex;
						align-items: flex-start;
						gap: 8px;
						font-size: 13px;
						margin: 8px 0;
						cursor: pointer;
						line-height: 1.4;
					}
					.scopes input {
						margin-top: 3px;
					}
					.scope-name {
						font-weight: 600;
						color: #f8fafc;
					}
					.scope-desc {
						display: block;
						color: #94a3b8;
						font-size: 12px;
					}
					.field {
						margin: 16px 0;
					}
					.field label {
						display: block;
						font-size: 13px;
						color: #94a3b8;
						margin-bottom: 6px;
					}
					.pwd-wrap {
						position: relative;
						display: flex;
						align-items: center;
					}
					.pwd-wrap input {
						width: 100%;
						box-sizing: border-box;
						padding: 10px 58px 10px 12px;
						border-radius: 8px;
						border: 1px solid #475569;
						background: #0f172a;
						color: #f8fafc;
						font-size: 14px;
					}
					.pwd-toggle {
						position: absolute;
						right: 6px;
						padding: 4px 8px;
						border-radius: 6px;
						border: 1px solid #475569;
						background: #1e293b;
						color: #cbd5e1;
						font-size: 12px;
						cursor: pointer;
						flex: none;
					}
					.actions {
						display: flex;
						flex-direction: row-reverse;
						gap: 10px;
						margin-top: 18px;
					}
					button.action-btn {
						flex: 1;
						display: inline-flex;
						align-items: center;
						justify-content: center;
						gap: 8px;
						padding: 10px 14px;
						border-radius: 8px;
						border: none;
						font-weight: 600;
						font-size: 14px;
						cursor: pointer;
						transition: opacity 0.15s ease;
					}
					button.action-btn:disabled {
						opacity: 0.65;
						cursor: wait;
					}
					.allow {
						background: #6366f1;
						color: white;
					}
					.allow:hover:not(:disabled) {
						background: #4f46e5;
					}
					.deny {
						background: #334155;
						color: #e2e8f0;
					}
					.deny:hover:not(:disabled) {
						background: #475569;
					}
					.spinner {
						display: none;
						width: 14px;
						height: 14px;
						border: 2px solid rgba(255, 255, 255, 0.35);
						border-top-color: #fff;
						border-radius: 50%;
						animation: spin 0.7s linear infinite;
					}
					button.is-loading .spinner {
						display: inline-block;
					}
					.status-banner {
						display: none;
						align-items: center;
						gap: 10px;
						margin-top: 14px;
						padding: 10px 12px;
						border-radius: 8px;
						background: rgba(99, 102, 241, 0.14);
						border: 1px solid rgba(99, 102, 241, 0.4);
						color: #c7d2fe;
						font-size: 13px;
					}
					.status-banner.visible {
						display: flex;
					}
					.status-banner .spinner {
						display: inline-block;
						flex: none;
						border-color: rgba(199, 210, 254, 0.35);
						border-top-color: #c7d2fe;
					}
					@keyframes spin {
						to {
							transform: rotate(360deg);
						}
					}
				</style>
			</head>
			<body>
				<main class="card">
					<span class="badge">Cloudflare R2 Sync · OAuth 2.1</span>
					${
						details
							? html`<h1>授权 ${details.clientName} 访问笔记库？</h1>
									${
										details.clientDomain
											? html`<p>已验证客户端域名：<strong>${details.clientDomain}</strong></p>`
											: html`<p>客户端标识：<code>${details.clientId}</code></p>`
									}
									<p>授权令牌将回调至：<strong>${details.redirectHost}</strong></p>
									${
										details.redirectIsLoopback
											? html`<div class="warn">
													注意：回调地址指向本机回环端口（localhost），请确认是你在本机发起的 AI
													客户端连接。
												</div>`
											: ""
									}`
							: html`<h1>重新验证管理员密码</h1>
									<p>请确认授权权限范围并重新输入管理员密码以完成本次授权。</p>`
					}
					${errorMessage ? html`<div class="err">${errorMessage}</div>` : ""}
					<form id="consent-form" method="post" action="/authorize">
						<input type="hidden" name="handle" value="${handle}" />
						<input type="hidden" name="decision" id="decision-input" value="approve" />
						<div class="scopes">
							<div class="scopes-title">授权权限范围（按需勾选）：</div>
							${SUPPORTED_MCP_SCOPES.map(
								(scope) =>
									html`<label>
										<input
											type="checkbox"
											name="scope"
											value="${scope}"
											${checkedSet.has(scope) ? raw("checked") : ""}
										/>
										<span>
											<span class="scope-name">${scope}</span>
											<span class="scope-desc">${SCOPE_LABELS[scope]}</span>
										</span>
									</label>`,
							)}
						</div>
						<div class="warn" id="empty-scope-warn" hidden>
							未勾选任何权限：授权后该客户端将无法调用任何 MCP 工具。
						</div>
						<div class="field">
							<label for="admin-password">管理员密码（Worker Secret: ADMIN_PASSWORD）</label>
							<div class="pwd-wrap">
								<input
									id="admin-password"
									name="password"
									type="password"
									autocomplete="current-password"
									required
									autofocus
								/>
								<button type="button" class="pwd-toggle" id="pwd-toggle">显示</button>
							</div>
						</div>
						<div class="actions">
							<button
								class="action-btn allow"
								id="allow-btn"
								type="submit"
								name="decision_btn"
								value="approve"
							>
								<span class="spinner" aria-hidden="true"></span>
								<span class="btn-label">验证并授权</span>
							</button>
							<button
								class="action-btn deny"
								id="deny-btn"
								type="submit"
								name="decision_btn"
								value="deny"
								formnovalidate
							>
								<span class="spinner" aria-hidden="true"></span>
								<span class="btn-label">拒绝</span>
							</button>
						</div>
						<div class="status-banner" id="submit-status" role="status" aria-live="polite">
							<span class="spinner" aria-hidden="true"></span>
							<span id="submit-status-text">正在验证密码并完成授权，请稍候…</span>
						</div>
					</form>
				</main>
				<script nonce="${nonce}">
					(function () {
						var form = document.getElementById("consent-form");
						var decisionInput = document.getElementById("decision-input");
						var allowBtn = document.getElementById("allow-btn");
						var denyBtn = document.getElementById("deny-btn");
						var statusBanner = document.getElementById("submit-status");
						var statusText = document.getElementById("submit-status-text");
						var pwdInput = document.getElementById("admin-password");
						var pwdToggle = document.getElementById("pwd-toggle");
						var emptyScopeWarn = document.getElementById("empty-scope-warn");
						var scopeBoxes = form ? form.querySelectorAll('input[name="scope"]') : [];
						var submitted = false;

						function updateEmptyScopeWarn() {
							if (!emptyScopeWarn) return;
							var anyChecked = false;
							for (var i = 0; i < scopeBoxes.length; i++) {
								if (scopeBoxes[i].checked) {
									anyChecked = true;
									break;
								}
							}
							emptyScopeWarn.hidden = anyChecked;
						}
						for (var i = 0; i < scopeBoxes.length; i++) {
							scopeBoxes[i].addEventListener("change", updateEmptyScopeWarn);
						}
						updateEmptyScopeWarn();

						if (pwdToggle && pwdInput) {
							pwdToggle.addEventListener("click", function () {
								var showing = pwdInput.type === "text";
								pwdInput.type = showing ? "password" : "text";
								pwdToggle.textContent = showing ? "显示" : "隐藏";
							});
						}

						if (denyBtn) {
							denyBtn.addEventListener("click", function () {
								decisionInput.value = "deny";
							});
						}
						if (allowBtn) {
							allowBtn.addEventListener("click", function () {
								decisionInput.value = "approve";
							});
						}

						function resetState() {
							submitted = false;
							if (allowBtn) {
								allowBtn.disabled = false;
								allowBtn.classList.remove("is-loading");
								allowBtn.querySelector(".btn-label").textContent = "验证并授权";
							}
							if (denyBtn) {
								denyBtn.disabled = false;
								denyBtn.classList.remove("is-loading");
								denyBtn.querySelector(".btn-label").textContent = "拒绝";
							}
							if (statusBanner) {
								statusBanner.classList.remove("visible");
							}
						}

						window.addEventListener("pageshow", resetState);

						if (form) {
							form.addEventListener("submit", function (e) {
								if (submitted) {
									e.preventDefault();
									return;
								}
								if (e.submitter === denyBtn) {
									decisionInput.value = "deny";
								} else if (e.submitter === allowBtn || !e.submitter) {
									decisionInput.value = "approve";
								}
								submitted = true;
								var isDeny = decisionInput.value === "deny";
								if (allowBtn) allowBtn.disabled = true;
								if (denyBtn) denyBtn.disabled = true;
								if (isDeny && denyBtn) {
									denyBtn.classList.add("is-loading");
									denyBtn.querySelector(".btn-label").textContent = "处理中...";
									statusText.textContent = "正在取消授权并跳转回客户端…";
								} else if (allowBtn) {
									allowBtn.classList.add("is-loading");
									allowBtn.querySelector(".btn-label").textContent = "授权中...";
									statusText.textContent = "正在验证密码并签发令牌，即将自动跳转回 AI 客户端…";
								}
								if (statusBanner) {
									statusBanner.classList.add("visible");
								}
							});
						}
					})();
				</script>
			</body>
		</html>`;
}

function renderErrorPage(
	description: string,
	nonce: string,
	title = "本次授权会话已失效",
	subtitle = "可能原因：授权页停留超过 10 分钟、浏览器禁用了 Cookie、或重复提交了已完成的请求。",
) {
	return html`<!doctype html>
		<html lang="zh-CN">
			<head>
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<title>${title}</title>
				<style nonce="${nonce}">
					:root {
						color-scheme: light dark;
						font-family:
							system-ui,
							-apple-system,
							sans-serif;
					}
					body {
						margin: 0;
						min-height: 100vh;
						display: grid;
						place-items: center;
						background: #0f172a;
						color: #e2e8f0;
						padding: 16px;
					}
					.card {
						width: 100%;
						max-width: 460px;
						background: #1e293b;
						border: 1px solid #334155;
						border-radius: 14px;
						padding: 24px;
						box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
					}
					h1 {
						margin: 8px 0;
						font-size: 20px;
						color: #fca5a5;
					}
					p {
						margin: 8px 0;
						line-height: 1.6;
						color: #cbd5e1;
						font-size: 14px;
					}
					.badge {
						display: inline-block;
						padding: 2px 8px;
						border-radius: 999px;
						background: #334155;
						color: #fca5a5;
						font-size: 12px;
					}
					.detail {
						margin-top: 14px;
						padding: 10px 12px;
						background: #0f172a;
						border: 1px solid #334155;
						border-radius: 8px;
						font-family: monospace;
						font-size: 12px;
						color: #94a3b8;
						word-break: break-word;
					}
				</style>
			</head>
			<body>
				<main class="card">
					<span class="badge">Cloudflare R2 Sync · 授权失败</span>
					<h1>${title}</h1>
					<p>${subtitle}</p>
					<p>请直接关闭此页面，回到你的 AI 客户端重新点击「连接 / 授权」发起新的登录流程。</p>
					<div class="detail">${description}</div>
				</main>
			</body>
		</html>`;
}

export async function handleOAuthAuthorize(
	request: Request,
	env: Env,
	oauth: OAuthHelpers,
): Promise<Response> {
	const hsts = isHttpsNonLoopback(request);
	if (!isConfiguredSecretValid(env.ADMIN_PASSWORD)) {
		const nonce = generateNonce();
		return new Response(
			await renderErrorPage(
				"Server misconfigured: ADMIN_PASSWORD is missing, placeholder, or shorter than 16 characters.",
				nonce,
				"服务端密钥未正确配置",
				"管理员密码尚未设置为高强度密钥（至少 16 位且不可使用示例占位符）。请运行服务端初始化脚本配置 Secrets 后重试。",
			),
			{
				status: 503,
				headers: buildHtmlHeaders(undefined, nonce, false, hsts),
			},
		);
	}

	try {
		if (request.method === "GET") {
			const clientIp = getClientIp(request);
			const getLimit = await consumeRateLimitSlot(
				env.OAUTH_KV,
				"authorize-get",
				clientIp,
				AUTHORIZE_GET_MAX_REQUESTS,
				AUTHORIZE_GET_WINDOW_SECONDS,
			);
			if (getLimit.blocked) {
				const nonce = generateNonce();
				const headers = buildHtmlHeaders(undefined, nonce, false, hsts);
				headers.set("Retry-After", String(getLimit.retryAfterSeconds));
				return new Response(
					await renderErrorPage(
						`Too many authorization requests. Retry after ${getLimit.retryAfterSeconds}s.`,
						nonce,
						"授权请求过于频繁",
						"短时间内发起了过多授权页面请求，请稍后再试。",
					),
					{ status: 429, headers },
				);
			}
			const authRequest = await oauth.parseAuthRequest(request);
			const details = await oauth.describeConsent(authRequest);
			const consent = await oauth.beginConsent(authRequest);
			const nonce = generateNonce();
			return new Response(await renderConsentPage({ details, handle: consent.handle, nonce }), {
				status: 200,
				headers: buildHtmlHeaders(consent.headers, nonce, true, hsts),
			});
		}

		if (request.method === "POST") {
			let form: FormData;
			try {
				form = await request.formData();
			} catch {
				const nonce = generateNonce();
				return new Response(await renderErrorPage("Invalid form submission", nonce), {
					status: 400,
					headers: buildHtmlHeaders(undefined, nonce, false, hsts),
				});
			}
			const handle = getFormString(form, "handle");
			const decision = getFormString(form, "decision_btn") || getFormString(form, "decision");

			if (!handle) {
				const nonce = generateNonce();
				return new Response(await renderErrorPage("Missing consent handle", nonce), {
					status: 400,
					headers: buildHtmlHeaders(undefined, nonce, false, hsts),
				});
			}

			if (decision !== "approve") {
				const denied = await oauth.denyConsent(request, handle);
				applySecurityHeaders(denied.headers, undefined, hsts);
				return new Response(null, { status: 302, headers: denied.headers });
			}

			// Verify that the browser holds the exact consent binding cookie and live KV transaction
			// for this handle BEFORE checking ADMIN_PASSWORD so forged cookies/handles cannot probe it.
			const handleHash = await sha256Hex(handle);
			const expectedCookieName = `${CONSENT_COOKIE_PREFIX}${handleHash.slice(0, 16)}`;
			const boundCookie = readCookieValue(request, expectedCookieName);
			if (!boundCookie || !(await timingSafeEqualStrings(boundCookie, handleHash))) {
				const nonce = generateNonce();
				return new Response(
					await renderErrorPage("Missing or invalid consent session cookie.", nonce),
					{
						status: 400,
						headers: buildHtmlHeaders(undefined, nonce, false, hsts),
					},
				);
			}
			const storedTransaction = await env.OAUTH_KV.get(`transaction:${handleHash}`);
			if (!storedTransaction) {
				const nonce = generateNonce();
				return new Response(
					await renderErrorPage(
						"This authorization expired or was already used; start again.",
						nonce,
					),
					{
						status: 400,
						headers: buildHtmlHeaders(undefined, nonce, false, hsts),
					},
				);
			}

			const clientIp = getClientIp(request);
			const preLimit = await checkRateLimit(
				env.OAUTH_KV,
				"authorize",
				clientIp,
				AUTHORIZE_MAX_FAILURES,
			);
			if (preLimit.blocked) {
				const nonce = generateNonce();
				const headers = buildHtmlHeaders(undefined, nonce, false, hsts);
				headers.set("Retry-After", String(preLimit.retryAfterSeconds));
				return new Response(
					await renderErrorPage(
						`Too many failed attempts. Retry after ${preLimit.retryAfterSeconds}s.`,
						nonce,
						"登录尝试次数过多",
						"连续多次密码验证失败，已临时锁定登录验证。请稍后再试。",
					),
					{ status: 429, headers },
				);
			}

			const password = getFormString(form, "password");
			const selectedScopes = form
				.getAll("scope")
				.filter((v): v is string => typeof v === "string")
				.filter((s): s is (typeof SUPPORTED_MCP_SCOPES)[number] =>
					(SUPPORTED_MCP_SCOPES as readonly string[]).includes(s),
				);

			// Verify password BEFORE calling oauth.approveConsent() so wrong passwords never consume or mint handles.
			const validPassword = await timingSafeEqualStrings(
				password,
				normalizeSecret(env.ADMIN_PASSWORD),
			);
			if (!validPassword) {
				const rl = await recordAuthFailure(
					env.OAUTH_KV,
					"authorize",
					clientIp,
					AUTHORIZE_MAX_FAILURES,
					AUTHORIZE_WINDOW_SECONDS,
				);
				if (rl.blocked) {
					const nonce = generateNonce();
					const headers = buildHtmlHeaders(undefined, nonce, false, hsts);
					headers.set("Retry-After", String(rl.retryAfterSeconds));
					return new Response(
						await renderErrorPage(
							`Too many failed attempts. Retry after ${rl.retryAfterSeconds}s.`,
							nonce,
							"登录尝试次数过多",
							"连续多次密码验证失败，已临时锁定登录验证。请稍后再试。",
						),
						{ status: 429, headers },
					);
				}

				const nonce = generateNonce();
				return new Response(
					await renderConsentPage({
						handle,
						nonce,
						selectedScopes,
						errorMessage: `密码错误，请重新输入管理员密码（剩余尝试次数：${rl.remaining}）。`,
					}),
					{
						status: 401,
						headers: buildHtmlHeaders(undefined, nonce, true, hsts),
					},
				);
			}

			const approved = await oauth.approveConsent(request, handle, {
				scope: selectedScopes,
			});

			const { redirectTo } = await oauth.completeAuthorization({
				request: approved.request,
				userId: "owner",
				metadata: { authMethod: "admin-password" },
				scope: approved.request.scope,
				props: { userId: "owner", authMethod: "oauth" },
			});

			approved.headers.set("Location", redirectTo);
			applySecurityHeaders(approved.headers, undefined, hsts);
			return new Response(null, { status: 302, headers: approved.headers });
		}

		return new Response("Method Not Allowed", {
			status: 405,
			headers: applySecurityHeaders(new Headers(), undefined, hsts),
		});
	} catch (error) {
		if (error instanceof AuthorizationError) {
			if (error.redirectTo) {
				const headers = applySecurityHeaders(
					new Headers({ Location: error.redirectTo }),
					undefined,
					hsts,
				);
				return new Response(null, { status: 302, headers });
			}
			const nonce = generateNonce();
			return new Response(await renderErrorPage(error.description, nonce), {
				status: 400,
				headers: buildHtmlHeaders(undefined, nonce, false, hsts),
			});
		}
		console.error("OAuth authorize internal error:", error);
		const nonce = generateNonce();
		return new Response(
			await renderErrorPage(
				"Internal server error.",
				nonce,
				"授权处理异常",
				"服务端处理请求时遇到内部错误。",
			),
			{
				status: 500,
				headers: buildHtmlHeaders(undefined, nonce, false, hsts),
			},
		);
	}
}
