# Cloudflare R2 Sync + Cloud Remote MCP

**English** | [简体中文](./README.zh-CN.md)

A self-hosted Obsidian multi-device sync plugin and cloud MCP server built on **Cloudflare Workers + R2**.  
Supports desktop and mobile note syncing alongside a same-origin OAuth 2.1 Remote MCP endpoint for AI clients, built to run on Cloudflare's free 10 GB R2 storage and included free-tier quotas.

> [!IMPORTANT]
> **Back up your data**: Back up your local vault before enabling the plugin for the first time. Avoid running it alongside iCloud, OneDrive, or other third-party sync plugins on the same vault to prevent sync conflicts.
>
> **No end-to-end encryption (E2EE)**: Network traffic is encrypted via HTTPS / WSS, while files are stored **in plaintext** inside your own Cloudflare R2 bucket and D1 database.

---

## Features

- **Multi-device incremental & realtime sync**: Works across Windows, macOS, Linux, iOS, and Android (UI automatically follows Obsidian's English / Simplified Chinese language setting), with edit-debounced uploads, background polling, and WebSocket push notifications.
- **Auto-merge & mass-delete guard**: Performs 3-way automatic merges for concurrent edits and saves conflict copies when needed; automatically pauses sync and asks for confirmation if a large batch deletion is detected.
- **Cloud revision history**: Automatically archives previous versions before overwrites or deletes (merging rapid minor edits from the same device), with online preview and one-click restore.
- **Large files & local logs**: Supports chunked uploads for large attachments, server-side renames without re-uploading, and persists the latest 100 sync log entries locally.
- **Built-in Cloud MCP (`/mcp`)**: OAuth 2.1 authenticated endpoint supporting note search, reading/writing, frontmatter updates, image viewing, and PDF / Office document parsing.

---

## Quick Start

### Prerequisites

1. **Node.js 22+** installed.
2. A **Cloudflare account** with **R2** enabled. If you do not bind a custom domain, new accounts must first activate a `*.workers.dev` subdomain under **Workers & Pages** in the Cloudflare dashboard.
3. *(Optional)* A custom domain: uses your `*.workers.dev` address by default, or you can bind a custom domain managed by Cloudflare DNS.

---

### 1. Deploy the Server (`server/`)

1. **Install server dependencies**:

```bash
cd server
npm install
```

2. **Sign in with the Cloudflare CLI**:

```bash
npx cf auth login
```

3. ***(Optional)* Configure a custom domain or custom settings**:

Skip this step if you want to use the default `*.workers.dev` address. To bind a custom domain or customize timezone and default quota, copy the example config and fill in what you need (leave `d1DatabaseId` and `kvNamespaceId` blank—the setup script creates and writes them back automatically):

```bash
cp deploy.config.example.json deploy.config.json
```

4. **Provision resources and deploy**:

```bash
npm run deploy:init
```

This command generates random secrets into `server/.dev.vars`, creates the R2 bucket, D1 database, and KV namespace as needed, runs database migrations, and deploys the Worker.

5. **Get your credentials**:

After deployment finishes, check `server/.dev.vars` locally (git-ignored—never commit or share it):
- `SYNC_TOKEN`: sync token for the Obsidian plugin
- `ADMIN_PASSWORD`: OAuth authorization password for AI MCP clients

---

### 2. Build & Configure the Plugin (`plugin/`)

1. **Build the plugin**:

```bash
cd plugin
npm install
npm run build
```

2. **Copy into your Obsidian vault**:

Copy these 4 files from `plugin/` into `<Vault>/.obsidian/plugins/cloudflare-r2-sync/`:
- `main.js`
- `manifest.json`
- `styles.css`
- `versions.json`

*(On desktop, you can also pass `--vault-plugin-dir <Vault>/.obsidian/plugins/cloudflare-r2-sync` to `server/scripts/setup.mjs` to build and copy these files automatically. Make sure to pass the plugin subdirectory rather than the vault root; existing `data.json` is preserved.)*

3. **Enter connection settings**:

Enable **Cloudflare R2 Sync** in Obsidian **Settings → Community plugins**, then configure:
- **Server URL**: your Worker's HTTPS URL (e.g., `https://sync.example.com` or `https://obsidian-cloud-sync.<subdomain>.workers.dev`)
- **Sync token**: `SYNC_TOKEN` from `server/.dev.vars`
- **Device ID**: a name to identify this device (e.g., `windows-pc`, `macbook`, `iphone`)

Click **Test connection**, then click **Sync now**.

---

### 3. Connect an AI Client (Optional · Remote MCP)

Add the following endpoint in any MCP client that supports OAuth 2.1 Streamable HTTP:

```text
https://<worker-domain>/mcp
```

In the browser authorization page that opens, choose the permissions (`mcp:read` for read-only, plus `mcp:write` to allow edits) and sign in with `ADMIN_PASSWORD` from `server/.dev.vars`.  
If an `AGENTS.md` file exists at your vault root, the server automatically injects its contents as workspace instructions when connecting.

---

## Reference

<details>
<summary>21 Built-in MCP Tools</summary>

- **Read & search (11)**:
  `get_vault_stats`, `list_folders`, `get_vault_tree`, `list_notes`, `search_notes`, `read_note` (supports line-range reading and read-only parsing of `.docx` / `.xlsx` / `.odt` / `.ods`), `read_notes_batch`, `read_image`, `read_pdf`, `list_revisions`, `get_revision_content`
- **Write & revision restore (10, requires `mcp:write`)**:
  `create_note`, `update_note`, `upsert_note`, `patch_note`, `append_note`, `prepend_note`, `update_frontmatter`, `move_note`, `delete_note`, `restore_revision`

</details>

<details>
<summary>deploy.config.json Fields & Common Scripts</summary>

`server/deploy.config.json` fields (each can be overridden by the corresponding `CF_*` environment variable):

- `accountId` (`CF_ACCOUNT_ID`): Cloudflare Account ID
- `workerName` (`CF_WORKER_NAME`): Worker name, default `obsidian-cloud-sync`
- `customDomain` / `zone` (`CF_CUSTOM_DOMAIN` / `CF_ZONE`): custom domain and apex zone; leave blank to use `workers.dev`
- `bucketName` (`CF_BUCKET_NAME`): R2 bucket name, default `obsidian-vault`
- `d1DatabaseId` / `d1DatabaseName` (`CF_D1_ID` / `CF_D1_NAME`): D1 database ID and name
- `kvNamespaceId` (`CF_KV_ID`): KV namespace ID
- `mcpResourceUrl` (`CF_MCP_RESOURCE_URL`): optional OAuth Resource URL
- `vaultTimezone` (`CF_VAULT_TIMEZONE`): timezone, default `Asia/Shanghai`
- `r2QuotaGb` (`CF_R2_QUOTA_GB`): server default R2 quota limit in GB, default `10`

Common scripts (`server/`):
- `npm run setup`: provision cloud resources, run migrations, and generate/fill `.dev.vars` (without deploying)
- `npm run setup:secrets`: generate or fill missing secrets in `.dev.vars` locally
- `npm run deploy`: deploy the Worker using the current `.dev.vars` and config
- `npm run deploy:init`: run full provisioning, migrations, and deployment

</details>

---

## Project Layout & Verification

```text
obsidian-cloud-sync/
├── .gitignore                 # Ignores .dev.vars, deploy.config.json, data.json, and build outputs
├── README.md                  # English documentation
├── README.zh-CN.md            # Simplified Chinese documentation
├── server/                    # Cloudflare Workers backend (Sync API + OAuth 2.1 + Remote MCP)
│   ├── cloudflare.config.ts
│   ├── deploy.config.example.json
│   ├── .dev.vars.example
│   ├── migrations/
│   ├── scripts/setup.mjs
│   ├── src/
│   └── test/
└── plugin/                    # Obsidian sync plugin
    ├── src/
    └── test/
```

```bash
# Server tests & static checks
cd server
npm test && npm run typecheck && npm run check

# Plugin tests, lint & build
cd plugin
npm install
npm test && npm run typecheck && npm run lint && npm run build
```
