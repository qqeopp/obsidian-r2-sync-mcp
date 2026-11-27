# Cloudflare R2 Sync + Cloud Remote MCP

[English](./README.md) | **简体中文**

基于 **Cloudflare Workers + R2** 构建的个人自托管 Obsidian 多端同步插件与云端 MCP 服务。  
支持桌面端与移动端笔记同步，并提供同源的 OAuth 2.1 Remote MCP 接口供 AI 客户端调用。利用 Cloudflare 免费提供的 10 GB R2 存储空间与配套基础额度。

> [!IMPORTANT]
> **数据备份**：首次启用前请先备份本地 Vault，且建议不要在同一仓库中与 iCloud、OneDrive 或其他第三方同步插件同时开启，以免引发同步冲突。
>
> **未启用端到端加密（E2EE）**：网络传输全程采用 HTTPS / WSS 加密，但文件在你的 Cloudflare R2 与 D1 中以**明文形式**存储。

---

## 功能概览

- **多端增量与实时同步**：支持 Windows / macOS / Linux / iOS / Android（界面支持跟随 Obsidian 自动切换中英文），提供编辑防抖上传、后台定时轮询及 WebSocket 实时变更通知。
- **合并与防误删保护**：支持双端修改的三方自动合并，无法合并时保留冲突副本；单次批量删除大量文件时自动暂停同步并请求确认。
- **云端历史版本**：文件覆盖或删除前自动归档历史版本（短时间内同设备的连续微调自动合并），支持在线预览与回滚。
- **大文件支持与本地日志**：支持大附件分片上传、服务端重命名直转，并在本地持久化保留最近 100 条同步日志。
- **内置云端 MCP（`/mcp`）**：基于 OAuth 2.1 认证，支持笔记检索、读写、属性更新、图片查看及 PDF / Office 文档解析。

---

## 快速开始

### 环境准备

1. 已安装 **Node.js 22+**。
2. 拥有 **Cloudflare 账号**，并在控制台中开通 **R2** 服务；若不绑定自定义域名，全新账号需先在控制台 **Workers & Pages** 中确认开通 `*.workers.dev` 子域名。
3. *(可选)* 自定义域名：不绑定域名时默认使用已开通的 `*.workers.dev` 地址，也可将自有域名托管至 Cloudflare DNS 后绑定使用。

---

### 1. 部署服务端（`server/`）

1. **安装服务端依赖**：

```bash
cd server
npm install
```

2. **登录 Cloudflare CLI**：

```bash
npx cf auth login
```

3. ***(可选)* 配置自定义域名或参数**：

若直接使用默认的 `*.workers.dev` 地址可跳过此步；如需绑定自定义域名或修改时区、默认配额，可复制配置模板后按需填写（`d1DatabaseId` 与 `kvNamespaceId` 留空即可，初始化脚本会自动创建并回写）：

```bash
cp deploy.config.example.json deploy.config.json
```

4. **初始化资源并部署**：

```bash
npm run deploy:init
```

该命令将自动生成随机密钥写入 `server/.dev.vars`，按需创建 R2 存储桶、D1 数据库与 KV 命名空间，执行数据库迁移并完成 Worker 部署。

5. **获取访问密钥**：

部署完成后，在本地查看 `server/.dev.vars`（已加入 `.gitignore`，请勿提交或外泄）：
- `SYNC_TOKEN`：Obsidian 插件同步密钥
- `ADMIN_PASSWORD`：AI MCP 客户端 OAuth 授权密码

---

### 2. 安装与配置插件（`plugin/`）

1. **构建插件**：

```bash
cd plugin
npm install
npm run build
```

2. **复制到 Obsidian 仓库**：

将 `plugin/` 目录下的以下 4 个文件复制到 `<Vault>/.obsidian/plugins/cloudflare-r2-sync/`：
- `main.js`
- `manifest.json`
- `styles.css`
- `versions.json`

*(桌面端也可在运行 `server/scripts/setup.mjs` 时传入 `--vault-plugin-dir <Vault>/.obsidian/plugins/cloudflare-r2-sync` 自动构建并同步上述文件，注意传入插件子目录而非 Vault 根目录，该操作不会覆盖已有的 `data.json`。)*

3. **填写连接信息**：

在 Obsidian **设置 → 第三方插件** 中启用 **Cloudflare R2 Sync**，配置以下参数：
- **服务器地址**：Worker 的 HTTPS 地址（如 `https://sync.example.com` 或 `https://obsidian-cloud-sync.<subdomain>.workers.dev`）
- **同步密钥 (Sync token)**：`server/.dev.vars` 中的 `SYNC_TOKEN`
- **设备标识 (Device ID)**：区分不同设备的名称（如 `windows-pc`、`macbook`、`iphone`）

点击 **测试连接** 验证通过后，点击 **立即同步** 即可。

---

### 3. 连接 AI 客户端（可选 · Remote MCP）

在支持 OAuth 2.1 Streamable HTTP 的客户端中添加地址：

```text
https://<Worker 域名>/mcp
```

在自动打开的浏览器授权页中选择权限范围（只读勾选 `mcp:read`，允许修改再勾选 `mcp:write`），输入 `server/.dev.vars` 中的 `ADMIN_PASSWORD` 完成授权。  
若 Vault 根目录存在 `AGENTS.md`，服务端会在建立连接时自动将其内容注入为工作区说明。

---

## 参考信息

<details>
<summary>内置的 21 个 MCP 工具</summary>

- **只读与检索（11 个）**：
  `get_vault_stats`、`list_folders`、`get_vault_tree`、`list_notes`、`search_notes`、`read_note`（支持文本行范围读取及 `.docx` / `.xlsx` / `.odt` / `.ods` 只读解析）、`read_notes_batch`、`read_image`、`read_pdf`、`list_revisions`、`get_revision_content`
- **写入与版本恢复（10 个，需 `mcp:write` 权限）**：
  `create_note`、`update_note`、`upsert_note`、`patch_note`、`append_note`、`prepend_note`、`update_frontmatter`、`move_note`、`delete_note`、`restore_revision`

</details>

<details>
<summary>deploy.config.json 字段与常用脚本</summary>

`server/deploy.config.json` 字段说明（支持同名 `CF_*` 环境变量覆盖）：

- `accountId`（`CF_ACCOUNT_ID`）：Cloudflare Account ID
- `workerName`（`CF_WORKER_NAME`）：Worker 名称，默认 `obsidian-cloud-sync`
- `customDomain` / `zone`（`CF_CUSTOM_DOMAIN` / `CF_ZONE`）：自定义域名及所属主域名，留空则使用 `workers.dev`
- `bucketName`（`CF_BUCKET_NAME`）：R2 存储桶名称，默认 `obsidian-vault`
- `d1DatabaseId` / `d1DatabaseName`（`CF_D1_ID` / `CF_D1_NAME`）：D1 数据库 ID 与名称
- `kvNamespaceId`（`CF_KV_ID`）：KV 命名空间 ID
- `mcpResourceUrl`（`CF_MCP_RESOURCE_URL`）：可选 OAuth Resource URL
- `vaultTimezone`（`CF_VAULT_TIMEZONE`）：时区，默认 `Asia/Shanghai`
- `r2QuotaGb`（`CF_R2_QUOTA_GB`）：服务端默认 R2 容量上限 (GB)，默认 `10`

常用命令（`server/`）：
- `npm run setup`：初始化云端资源、执行迁移并生成/补全 `.dev.vars`（跳过部署）
- `npm run setup:secrets`：仅在本地生成或补全 `.dev.vars` 密钥
- `npm run deploy`：使用当前 `.dev.vars` 与配置部署 Worker
- `npm run deploy:init`：完整执行初始化、迁移与部署

</details>

---

## 目录结构与开发校验

```text
obsidian-cloud-sync/
├── .gitignore                 # 忽略 .dev.vars、deploy.config.json、data.json 与构建产物
├── README.md                  # 英文说明文档
├── README.zh-CN.md            # 中文说明文档
├── server/                    # Cloudflare Workers 后端（Sync API + OAuth 2.1 + Remote MCP）
│   ├── cloudflare.config.ts
│   ├── deploy.config.example.json
│   ├── .dev.vars.example
│   ├── migrations/
│   ├── scripts/setup.mjs
│   ├── src/
│   └── test/
└── plugin/                    # Obsidian 同步插件
    ├── src/
    └── test/
```

```bash
# 服务端测试与静态检查
cd server
npm test && npm run typecheck && npm run check

# 插件端测试、Lint 与构建
cd plugin
npm install
npm test && npm run typecheck && npm run lint && npm run build
```

