# Cloudflare R2 Sync & Remote MCP

[![Release](https://img.shields.io/github/v/release/qqeopp/obsidian-r2-sync-mcp?style=flat-square)](https://github.com/qqeopp/obsidian-r2-sync-mcp/releases)
[![Obsidian](https://img.shields.io/badge/obsidian-%3E%3D1.5.0-7c3aed?style=flat-square)](https://obsidian.md)
[![License: MIT](https://img.shields.io/github/license/qqeopp/obsidian-r2-sync-mcp?style=flat-square)](./LICENSE)

[English](./README.md) · **简体中文**

基于 Cloudflare Workers、R2、D1 与 KV 自托管的 Obsidian 同步插件及同源 OAuth 2.1 Remote MCP 服务。

> [!IMPORTANT]
> **数据备份**：首次启用前请先备份本地 Vault，且不要在同一仓库中与 iCloud、OneDrive 或其他同步插件同时开启，以免产生同步冲突。
>
> **存储说明（无端到端加密）**：网络传输全程使用 HTTPS / WSS 加密，但文件在你的 Cloudflare R2 存储桶与 D1 数据库中以**明文形式**存储。

## 项目组成

| 目录 | 职责 | 运行环境 / 目标 |
| --- | --- | --- |
| [`server/`](./server) | 同步 HTTP / WebSocket 接口、OAuth 2.1 授权与 Remote MCP 端点（`/mcp`） | Cloudflare Workers、R2、D1、KV、Durable Objects |
| [`plugin/`](./plugin) | Obsidian 客户端插件（`cloudflare-r2-sync`） | Obsidian `>= 1.5.0`（桌面端与移动端） |

## 环境要求

- **Node.js 22+**（`server/package.json` 声明要求 `^22.23.0 || ^24.22.0 || ^26.12.0`）。
- 拥有 **Cloudflare 账号**，并在控制台开通 **R2** 服务。
  - 若不绑定自定义域名，全新账号需先在控制台 **Workers & Pages** 中确认开通 `*.workers.dev` 子域名。
  - *(可选)* 托管在 Cloudflare DNS 下的自定义域名。

## 快速开始

### 1. 部署服务端

安装依赖并登录 Cloudflare CLI：

```bash
cd server
npm install
npx cf auth login
```

*(可选)* 如需绑定自定义域名或修改默认参数（时区、配额、资源名称），可复制模板文件并按需编辑；`d1DatabaseId` 与 `kvNamespaceId` 留空即可，初始化脚本会自动创建并回写：

```bash
cp deploy.config.example.json deploy.config.json
```

初始化云端资源、执行 D1 数据库迁移并部署 Worker：

```bash
npm run deploy:init
```

部署完成后，在本地查看自动生成的 `server/.dev.vars`（已加入 `.gitignore`，请勿提交或外泄）：

| 变量 | 用途 |
| --- | --- |
| `SYNC_TOKEN` | 填入 Obsidian 插件设置中的同步密钥 |
| `ADMIN_PASSWORD` | AI 客户端连接 MCP 时在浏览器授权页输入的密码 |

### 2. 安装与配置插件

#### 方式 A：从 GitHub Releases 下载

前往 [最新 Release](https://github.com/qqeopp/obsidian-r2-sync-mcp/releases/latest) 下载 `main.js`、`manifest.json`、`styles.css`、`versions.json`，放入：

```text
<Vault>/.obsidian/plugins/cloudflare-r2-sync/
```

#### 方式 B：从源码构建

```bash
cd plugin
npm install
npm run build
```

将 `plugin/` 目录下生成的 `main.js`、`manifest.json`、`styles.css`、`versions.json` 复制到 `<Vault>/.obsidian/plugins/cloudflare-r2-sync/`。

> [!TIP]
> 桌面端也可在运行 `server/scripts/setup.mjs` 时传入 `--vault-plugin-dir <Vault>/.obsidian/plugins/cloudflare-r2-sync` 自动构建并同步上述文件，不会覆盖已有的 `data.json`。

#### 在 Obsidian 中配置

1. 打开 **设置 → 第三方插件**，启用 **Cloudflare R2 Sync**。
2. 填写连接信息：
   - **服务器地址**：Worker 的 HTTPS 地址（如 `https://sync.example.com` 或 `https://obsidian-cloud-sync.<subdomain>.workers.dev`）
   - **同步密钥**：`server/.dev.vars` 中的 `SYNC_TOKEN`
   - **设备标识**：区分不同设备的名称（如 `windows-pc`、`macbook`、`iphone`）
3. 点击 **测试连接** 验证通过后，点击 **立即同步**。

后续插件更新可在 **设置 → Cloudflare R2 Sync → 版本与更新** 中检查并应用。

### 3. 连接 AI 客户端（可选）

在支持 OAuth 2.1 的 Streamable HTTP MCP 客户端中添加端点：

```text
https://<Worker 域名>/mcp
```

在打开的浏览器授权页中勾选权限范围（只读选择 `mcp:read`，允许修改再勾选 `mcp:write`），输入 `server/.dev.vars` 中的 `ADMIN_PASSWORD` 完成授权。

若 Vault 根目录存在 `AGENTS.md`，服务端会在建立会话时自动将其内容注入为工作区说明。

## 参考信息

<details>
<summary>MCP 工具列表（21 个）</summary>

| 权限范围 | 工具名称 |
| --- | --- |
| `mcp:read`（11） | `get_vault_stats`、`list_folders`、`get_vault_tree`、`list_notes`、`search_notes`、`read_note`、`read_notes_batch`、`read_image`、`read_pdf`、`list_revisions`、`get_revision_content` |
| `mcp:write`（10） | `create_note`、`update_note`、`upsert_note`、`patch_note`、`append_note`、`prepend_note`、`update_frontmatter`、`move_note`、`delete_note`、`restore_revision` |

</details>

<details>
<summary>服务端配置字段（<code>server/deploy.config.json</code>）</summary>

所有字段均可通过对应的 `CF_*` 环境变量覆盖。

| 字段 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `accountId` | `CF_ACCOUNT_ID` | — | Cloudflare Account ID |
| `workerName` | `CF_WORKER_NAME` | `obsidian-cloud-sync` | Worker 名称 |
| `customDomain` | `CF_CUSTOM_DOMAIN` | `""` | 自定义域名（留空则使用 `*.workers.dev`） |
| `zone` | `CF_ZONE` | `""` | Cloudflare DNS 下的主域名 |
| `bucketName` | `CF_BUCKET_NAME` | `obsidian-vault` | R2 存储桶名称 |
| `d1DatabaseId` | `CF_D1_ID` | `""` | D1 数据库 ID（初始化脚本自动回写） |
| `d1DatabaseName` | `CF_D1_NAME` | `obsidian-vault-db` | D1 数据库名称 |
| `kvNamespaceId` | `CF_KV_ID` | `""` | KV 命名空间 ID（初始化脚本自动回写） |
| `mcpResourceUrl` | `CF_MCP_RESOURCE_URL` | `""` | 可选 OAuth Resource URL |
| `vaultTimezone` | `CF_VAULT_TIMEZONE` | `Asia/Shanghai` | 时间格式化时区 |
| `r2QuotaGb` | `CF_R2_QUOTA_GB` | `10` | 服务端默认 R2 容量上限（GB） |

</details>

<details>
<summary>服务端常用脚本（<code>server/</code>）</summary>

| 命令 | 说明 |
| --- | --- |
| `npm run setup` | 初始化云端资源、执行 D1 迁移并生成/补全 `.dev.vars`（不部署） |
| `npm run setup:secrets` | 仅在本地生成或补全 `.dev.vars` 密钥 |
| `npm run deploy` | 使用当前 `.dev.vars` 与配置部署 Worker |
| `npm run deploy:init` | 完整执行初始化、迁移与部署 |
| `npm run dev` | 使用 `cf dev` 启动本地开发服务 |

</details>

## 目录结构

```text
obsidian-r2-sync-mcp/
├── .github/workflows/
│   └── release.yml                # 推送版本标签时自动构建并发布插件产物
├── server/                        # Cloudflare Workers 后端
│   ├── cloudflare.config.ts
│   ├── deploy.config.example.json
│   ├── .dev.vars.example
│   ├── migrations/
│   ├── scripts/setup.mjs
│   ├── src/
│   └── test/
├── plugin/                        # Obsidian 插件
│   ├── manifest.json
│   ├── versions.json
│   ├── src/
│   └── test/
├── manifest.json                  # 根目录清单元数据副本（兼容发布工具）
├── versions.json                  # 根目录版本映射副本（兼容发布工具）
├── LICENSE
├── README.md
└── README.zh-CN.md
```

## 开发与校验

```bash
# 服务端测试、类型检查与代码规范检查
cd server
npm test && npm run typecheck && npm run check

# 插件端测试、类型检查、Lint 与生产构建
cd plugin
npm install
npm test && npm run typecheck && npm run lint && npm run build
```

发布插件新版本时，请保持根目录 `manifest.json` 与 `plugin/manifest.json` 版本号一致（如有需要同步更新 `versions.json` 与 `plugin/versions.json`），再推送对应 Git Tag（如 `0.2.0`）即可触发 [`.github/workflows/release.yml`](./.github/workflows/release.yml) 自动发布。

## 许可证

[MIT](./LICENSE)
