# Cloudflare R2 Sync & Remote MCP

[![Release](https://img.shields.io/github/v/release/qqeopp/obsidian-r2-sync-mcp?style=flat-square)](https://github.com/qqeopp/obsidian-r2-sync-mcp/releases)
[![Obsidian](https://img.shields.io/badge/obsidian-%3E%3D1.5.0-7c3aed?style=flat-square)](https://obsidian.md)
[![License: MIT](https://img.shields.io/github/license/qqeopp/obsidian-r2-sync-mcp?style=flat-square)](./LICENSE)

**English** · [简体中文](./README.zh-CN.md)

Self-hosted Obsidian sync plugin and same-origin OAuth 2.1 Remote MCP server deployed on Cloudflare Workers, R2, D1, and KV.

> [!IMPORTANT]
> **Back up your vault**: Back up your local vault before enabling the plugin for the first time. Do not run it alongside iCloud, OneDrive, or other sync plugins on the same vault.
>
> **Storage model (no E2EE)**: Traffic is encrypted in transit via HTTPS / WSS, while files are stored **in plaintext** in your own Cloudflare R2 bucket and D1 database.

## Components

| Directory | Role | Runtime / Target |
| --- | --- | --- |
| [`server/`](./server) | Sync HTTP/WebSocket API, OAuth 2.1 provider, and Remote MCP endpoint (`/mcp`) | Cloudflare Workers, R2, D1, KV, Durable Objects |
| [`plugin/`](./plugin) | Obsidian plugin (`cloudflare-r2-sync`) | Obsidian `>= 1.5.0` (Desktop & Mobile) |

## Prerequisites

- **Node.js 22+** (`server/package.json` declares `^22.23.0 || ^24.22.0 || ^26.12.0`).
- A **Cloudflare account** with **R2** enabled.
  - If you do not bind a custom domain, activate a `*.workers.dev` subdomain under **Workers & Pages** in the Cloudflare dashboard first.
  - *(Optional)* A custom domain managed by Cloudflare DNS.

## Quick Start

### 1. Deploy the Server

Install dependencies and authenticate with the Cloudflare CLI:

```bash
cd server
npm install
npx cf auth login
```

*(Optional)* To bind a custom domain or customize defaults (timezone, quota, resource names), copy the template config and edit as needed. Leave `d1DatabaseId` and `kvNamespaceId` blank—the setup script creates and writes them back automatically:

```bash
cp deploy.config.example.json deploy.config.json
```

Provision Cloudflare resources, run D1 migrations, and deploy the Worker:

```bash
npm run deploy:init
```

After deployment, read the generated credentials from `server/.dev.vars` (git-ignored—never commit or share):

| Variable | Usage |
| --- | --- |
| `SYNC_TOKEN` | Sync token entered in the Obsidian plugin settings |
| `ADMIN_PASSWORD` | Password used on the browser OAuth page for MCP clients |

### 2. Install & Configure the Plugin

#### Option A: Download from GitHub Releases

Download `main.js`, `manifest.json`, `styles.css`, and `versions.json` from the [latest release](https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/latest) and place them into:

```text
<Vault>/.obsidian/plugins/cloudflare-r2-sync/
```

#### Option B: Build from Source

```bash
cd plugin
npm install
npm run build
```

Copy `main.js`, `manifest.json`, `styles.css`, and `versions.json` from `plugin/` into `<Vault>/.obsidian/plugins/cloudflare-r2-sync/`.

> [!TIP]
> On desktop, passing `--vault-plugin-dir <Vault>/.obsidian/plugins/cloudflare-r2-sync` to `server/scripts/setup.mjs` builds and copies these files automatically while preserving any existing `data.json`.

#### Connect in Obsidian

1. Open **Settings → Community plugins** and enable **Cloudflare R2 Sync**.
2. Configure the connection settings:
   - **Server URL**: your Worker HTTPS URL (e.g. `https://sync.example.com` or `https://obsidian-cloud-sync.<subdomain>.workers.dev`)
   - **Sync token**: `SYNC_TOKEN` from `server/.dev.vars`
   - **Device ID**: identifier for this device (e.g. `windows-pc`, `macbook`, `iphone`)
3. Click **Test connection**, then click **Sync now**.

Subsequent plugin releases can be checked and applied from **Settings → Cloudflare R2 Sync → Version & updates**.

### 3. Connect an AI Client (Optional)

Add the following Streamable HTTP MCP endpoint in any client that supports OAuth 2.1:

```text
https://<worker-domain>/mcp
```

In the browser authorization page, select the scopes (`mcp:read` for read-only access; add `mcp:write` to allow edits) and sign in with `ADMIN_PASSWORD` from `server/.dev.vars`.

If an `AGENTS.md` file exists at the vault root, the server injects its contents as workspace instructions when initializing a session.

## Reference

<details>
<summary>MCP Tools (21)</summary>

| Scope | Tools |
| --- | --- |
| `mcp:read` (11) | `get_vault_stats`, `list_folders`, `get_vault_tree`, `list_notes`, `search_notes`, `read_note`, `read_notes_batch`, `read_image`, `read_pdf`, `list_revisions`, `get_revision_content` |
| `mcp:write` (10) | `create_note`, `update_note`, `upsert_note`, `patch_note`, `append_note`, `prepend_note`, `update_frontmatter`, `move_note`, `delete_note`, `restore_revision` |

</details>

<details>
<summary>Server Configuration (<code>server/deploy.config.json</code>)</summary>

Each field can be overridden by its corresponding `CF_*` environment variable.

| Field | Env Variable | Default | Description |
| --- | --- | --- | --- |
| `accountId` | `CF_ACCOUNT_ID` | — | Cloudflare Account ID |
| `workerName` | `CF_WORKER_NAME` | `obsidian-cloud-sync` | Worker name |
| `customDomain` | `CF_CUSTOM_DOMAIN` | `""` | Custom hostname (empty uses `*.workers.dev`) |
| `zone` | `CF_ZONE` | `""` | Apex zone in Cloudflare DNS |
| `bucketName` | `CF_BUCKET_NAME` | `obsidian-vault` | R2 bucket name |
| `d1DatabaseId` | `CF_D1_ID` | `""` | D1 database ID (auto-filled by setup) |
| `d1DatabaseName` | `CF_D1_NAME` | `obsidian-vault-db` | D1 database name |
| `kvNamespaceId` | `CF_KV_ID` | `""` | KV namespace ID (auto-filled by setup) |
| `mcpResourceUrl` | `CF_MCP_RESOURCE_URL` | `""` | Optional OAuth resource URL |
| `vaultTimezone` | `CF_VAULT_TIMEZONE` | `Asia/Shanghai` | Timezone used for timestamps |
| `r2QuotaGb` | `CF_R2_QUOTA_GB` | `10` | Default R2 storage quota (GB) |

</details>

<details>
<summary>Server Scripts (<code>server/</code>)</summary>

| Command | Description |
| --- | --- |
| `npm run setup` | Provision resources, run D1 migrations, and generate/fill `.dev.vars` without deploying |
| `npm run setup:secrets` | Generate or fill missing secrets in `.dev.vars` locally |
| `npm run deploy` | Deploy the Worker using the current `.dev.vars` and config |
| `npm run deploy:init` | Run full provisioning, migrations, and deployment |
| `npm run dev` | Start local development server with `cf dev` |

</details>

## Repository Layout

```text
obsidian-r2-sync-mcp/
├── .github/workflows/
│   └── release.yml                # Builds and publishes plugin assets on version tags
├── server/                        # Cloudflare Workers backend
│   ├── cloudflare.config.ts
│   ├── deploy.config.example.json
│   ├── .dev.vars.example
│   ├── migrations/
│   ├── scripts/setup.mjs
│   ├── src/
│   └── test/
├── plugin/                        # Obsidian plugin
│   ├── manifest.json
│   ├── versions.json
│   ├── src/
│   └── test/
├── manifest.json                  # Root manifest copy for release tooling
├── versions.json                  # Root version map for release tooling
├── LICENSE
├── README.md
└── README.zh-CN.md
```

## Development

```bash
# Server tests, typecheck, and lint/format check
cd server
npm test && npm run typecheck && npm run check

# Plugin tests, typecheck, lint, and production build
cd plugin
npm install
npm test && npm run typecheck && npm run lint && npm run build
```

To publish a new plugin release, update both `manifest.json` and `plugin/manifest.json` to the same version (and `versions.json` / `plugin/versions.json` if needed), then push a matching Git tag (e.g. `0.2.0`) to trigger [`.github/workflows/release.yml`](./.github/workflows/release.yml).

## License

[MIT](./LICENSE)
