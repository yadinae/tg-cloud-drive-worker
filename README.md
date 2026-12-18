# TG Cloud Drive Worker

**Telegram Bot API 驱动的云盘，运行在 Cloudflare Workers 上，无需翻墙。**

对比原版 [tg-cloud-drive](https://github.com/yadinae/tg-cloud-drive)（浏览器 GramJS + MTProto），本版用 Bot API 替代 MTProto，彻底避免 GFW 封锁。

## ✨ 特性

- **文件夹分享**：分享整个文件夹（含子文件夹），一键生成下载页
- **在线图库**：图片文件夹自动生成画廊模式，支持直链热链供外部网站调用
- **文件预览**：支持图片、视频、音频、PDF、Markdown、代码/文本文件的在线预览（7 种预览方式）
- **拖放上传**：支持文件/文件夹拖放上传，保持目录结构
- **分享链接**：可设密码保护、过期时间、访问次数统计
- **多文件夹**：无限层级文件夹，面包屑导航
- **URL 传输**：直接粘贴 URL 将文件从网络传输到云盘（仅限公开 http/https 地址，内网、私有地址与重定向到内网的目标会被拦截）
- **分块上传**：大文件浏览器端分块（每块 18MB），绕过 Bot API 限制
- **音频播放器**：底部全局播放栏，支持队列/顺序/循环
- **并发控制**：Bot API 调用限并发（默认 5，`worker/src/bot.ts`），防止 429 限流

## 环境变量

| 变量 | 必需 | 默认值 | 说明 |
|:-----|:----:|:------|:-----|
| `TG_BOT_TOKEN` | ✅ | — | Telegram Bot Token（从 @BotFather 获取）|
| `STORAGE_CHANNEL_ID` | ✅ | — | 存储频道/群组的数字 ID（如 `-1001234567890`）|
| `DRIVE_AUTH_TOKEN` | ✅ | — | 前端登录用的 Bearer Token |
| `TG_API_BASE_URL` | ❌ | `https://api.telegram.org` | 自定义 Bot API 服务器地址（自建 Bot API 可突破 2GB 上限；见下文“自建 Bot API”）|
| `TG_FILES_BASE_URL` | ❌ | — | 自建 Bot API（`--local`）的文件服务器地址；`getFile` 在 local 模式下返回服务器绝对路径，必须靠它换成可下载的 URL，否则下载会失败 |
| `TG_FILES_AUTH_TOKEN` | ❌ | — | Worker 访问 `TG_FILES_BASE_URL` 时带的 Bearer token（文件服务器前置代理校验用）|
| `TG_API_CONCURRENCY` | ❌ | `5` | Bot API 最大并发调用数 |

## 架构对比

| 特性 | 原版 tg-cloud-drive | 本版 (Worker) |
|------|:-------------------:|:-------------:|
| 协议 | MTProto (GramJS) | **HTTP Bot API** |
| 需翻墙？ | ✅ 是 | **❌ 否** |
| 运行时 | 浏览器 + Cloudflare Pages | **Cloudflare Workers (单一部署)** |
| 文件存储 | Telegram 超级群组 | Telegram 频道 (Bot 管理) |
| 元数据 | Telegram 消息扫描 | **D1 数据库** |
| 文件夹 | 超级群组话题 (Topic) | **D1 记录 (话题 ID)** |
| 用户认证 | Telegram 手机号登录 | **Bearer Token** |
| 分块上传 | 50MB → MTProto | **18MB → Bot API sendDocument** |

## 架构

```
浏览器 (React SPA)
   │
   ├─ HTTP ──► Cloudflare Worker ──► Bot API (api.telegram.org)
   │                │                         │
   │                ├─ D1 (元数据)              └─ 频道 (文件存储)
   │                └─ KV (分享链接)
   │
   └── 静态资源 ──► Worker 内联 (无需 Pages)
```

**关键设计：** 上传时浏览器将大文件分块（每块 18MB），Worker 逐块通过 `sendDocument` 发送到 Telegram 频道。下载时 Worker 从 Bot API 拉取各块并流式拼接返回浏览器。

## 部署

### 前置条件

1. **Telegram Bot Token** — 从 [@BotFather](https://t.me/BotFather) 创建
2. **Telegram 频道/群组** — 创建后将 Bot 设为管理员（需允许 Bot 发消息）
3. **Cloudflare 账户** — 开通 Workers、D1、KV

### 一键部署

```bash
# 克隆仓库
git clone https://github.com/yadinae/tg-cloud-drive-worker.git
cd tg-cloud-drive-worker

# 安装依赖
cd frontend && npm install && cd ../worker && npm install && cd ..

# 创建 D1 数据库
cd worker
npx wrangler d1 create tgcd-meta
# → 将返回的 database_id 填入 wrangler.toml 的 [[d1_databases]] 部分

# 创建 KV 命名空间
npx wrangler kv:namespace create "SHARES"
# → 将返回的 id 填入 wrangler.toml 的 [[kv_namespaces]] 部分

# 设置 secrets
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put STORAGE_CHANNEL_ID   # 频道/群组的数字 ID (如 -1001234567890)
npx wrangler secret put DRIVE_AUTH_TOKEN     # 前端访问用的 Bearer Token
# 分享口令眼睛图标用的加密密钥（可选）：生成 32 字节随机值并直接写入 secret
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" | npx wrangler secret put SHARE_PASSWORD_KEY
# 未设置时：新分享不存显示副本（眼睛图标看不到口令），旧分享的明文副本保持原样直到下次验证/改口令时重加密；口令校验不受影响。

# 部署
bash deploy.sh
```

### 首次启动

访问 `https://tg-cloud-drive-worker.yadinae.workers.dev`：
1. 输入 DRIVE_AUTH_TOKEN 登录
2. 在侧边栏创建 Topic（话题=文件夹）
3. 上传文件开始使用

## API 接口

### 公开接口（无需 Auth）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/` | 前端 SPA |
| GET | `/api/health` | 健康检查 (验证 Bot + 频道) |
| GET | `/api/stats` | 统计信息 (文件数/大小/话题数) |
| POST | `/api/auth/login` | 密码换会话（7 天，存 KV `sess:`） |
| POST | `/api/auth/logout` | 注销会话 |
| GET | `/api/auth/session` | 校验会话是否有效 |
| POST | `/api/shares/verify` | 验证分享密码 |
| GET | `/dl/:code` | 分享下载页面 |
| GET | `/dl/:code/raw` | 分享直链下载 |
| GET | `/dl/f/:code` | **文件夹分享下载页面** |
| GET | `/dl/f/:code/raw/:fileId` | **文件夹分享直链文件下载** |
| GET | `/dl/f/:code/gallery` | **图片画廊模式** |
| GET | `/img/:code/:fileId` | **图片直链热链 (CORS)** |
| POST | `/api/shares/folder/verify` | **验证文件夹分享密码** ||

### 认证接口（需 `Authorization: Bearer <token>`）

#### 话题 (文件夹)

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/topics` | 获取话题列表 (含文件数) |
| POST | `/api/topics` | 创建话题 (自动在 Telegram 创建论坛话题) |
| PUT | `/api/topics/:topicId` | 重命名话题 |
| DELETE | `/api/topics/:topicId` | 删除话题 (含其下所有文件) |

#### 文件

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/files?topicId=` | 列出话题中的文件 |
| GET | `/api/files?q=` | 搜索文件 |
| POST | `/api/files/upload` | 上传文件 (multipart, ≤18MB) |
| POST | `/api/files/upload-chunk` | 上传分块 (前端分块用) |
| POST | `/api/files/finalize` | 完成分块上传 |
| POST | `/api/files/cleanup-upload` | 清理失败的分块上传 |
| PUT | `/api/files/:id` | 重命名文件 |
| PUT | `/api/files/:id/move` | 移动文件到其他话题/文件夹 |
| DELETE | `/api/files/:id` | 删除文件 (D1 + Telegram 消息) |
| GET | `/api/files/:id/download` | 下载文件 (单块代理/多块流式拼接) |
| POST | `/api/transfer` | 从 URL 传输文件 |

#### 文件夹

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/folders?topicId=` | 列出话题中的文件夹 |
| POST | `/api/folders` | 创建文件夹 |
| PUT | `/api/folders/:id` | 重命名文件夹 |
| DELETE | `/api/folders/:id` | 删除文件夹 (文件移到父目录) |
| GET | `/api/folders/:id/path` | 文件夹导航面包屑路径 |

#### 分享链接

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/shares` | 创建文件分享链接 (可设密码/过期) |
| GET | `/api/shares?fileId=` | 查看某个文件的分享链接 |
| GET | `/api/shares/list-all` | 查看所有分享链接 |
| PUT | `/api/shares/:code` | 修改分享 (密码/过期) |
| DELETE | `/api/shares/:code` | 撤销分享链接 |
| POST | `/api/shares/folder` | **创建文件夹分享链接** |
| GET | `/api/shares/folder/list-all` | **查看所有文件夹分享** |
| PUT | `/api/shares/folder/:code` | **修改文件夹分享** |
| DELETE | `/api/shares/folder/:code` | **撤销文件夹分享** |

#### 管理

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/admin/migrate` | 调试 D1 表结构 |
| GET | `/api/admin/info` | 获取频道信息 |
| POST | `/api/admin/sync-topics` | 扫描 Telegram 已存在的论坛话题 |
| GET | `/api/admin/identify/:topicId` | 向话题发消息以确认 ID |
| POST | `/api/admin/cleanup-orphans` | 清理所有孤立的上传分块 |

#### 配置与批量（认证接口）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET / PUT | `/api/config` | 读取 / 批量更新 D1 `settings` 配置 |
| POST | `/api/auth/change-password` | 修改登录密码（存 SHA-256 到 D1） |
| POST | `/api/transfer/batch` | 批量从 URL 传输（最多 20 个） |
| POST | `/api/files/batch/delete` | 批量删除文件（最多 50 个） |
| POST | `/api/files/batch/move` | 批量移动文件 |

> 另有 `/api/agent/*`（17 条，需 `AGENT_API_TOKEN`，见 `worker/src/agent-api.ts`）供 Hermes 集成使用；`GET /api` 与 `GET /api/openapi.json` 为公开的接口发现端点（`worker/src/openapi.ts`），挂在鉴权中间件之前。
>
> 安全说明：`/img/:code/:fileId` 图片直链有意公开（商品预览图需要热链），不校验分享口令；其余取回文件内容的出口（`/dl/:code/raw`、`/dl/f/:code/raw/:fileId`、`/api/files/:id/download`）均须校验口令或登录会话，详见 `notes/2026-07-31-raw-endpoint-bypasses-password.md`。

## 已知限制

| 限制 | 说明 | 解决方案 |
|:----|:-----|:---------|
| **Bot API 下载限制 ~20MB** | `getFile` 方法无法返回 >20MB 文件的下载路径 | 前端分块上传（每块 ≤18MB），下载时 Worker 逐块拉取后流式拼接；自建 `--local` 服务器后单块下载上限变为 2GB（`worker/src/bot.ts: getMaxChunkDownloadSize`） |
| **文件大小上限 2GB** | 分块上限 `MAX_CHUNKS = 114` 块 × 18MB（`worker/src/storage.ts`），即 2GB；单次上传（`uploadCompleteFile`，整文件进内存）实际远低于此，大文件必须走浏览器分块上传 | 超过 2GB 请分卷后再传。2GB 是 Telegram 单文件上限，不是本仓库能绕过的 |

> **自建 Bot API Server（可选，不装也能到 2GB）**：18MB 分块 + 114 块上限在官方 API 下已经能到 2GB，自建服务器不是必需的；它真正的用处是单块可达 2GB（例如 Agent 单次上传大文件），以及 `getFile` 下载不限量。部署时注意三件事，缺一不可，否则上传通了下载会断：
>
> 1. **先在官方 API 上 `logOut` 再切过去**：同一个 Bot token 不能同时登录官方 API 和自建服务器，切过去后官方侧约 10 分钟不可用。
> 2. **`getFile` 在 `--local` 下返回服务器绝对路径**（如 `/var/lib/telegram-bot-api/<bot_id>/documents/...`），不是下载 URL，`/file/bot<token>/...` 会 404。必须同时开文件服务器：GramIO 镜像 `FILE_SERVER=1`（内置 nginx，`:8080`），或 nginx sidecar 共享同一 volume 只读；再把 `TG_FILES_BASE_URL` 设成它的地址，Worker 会把绝对路径换成文件服务器 URL。`TELEGRAM_LOCAL=0` 能让 `/file/...` 重新工作，但会丢掉 2GB/不限量，别用。
> 3. **绝不要把 8081 / 8080 直接暴露到公网**：Bot API 服务器只认 URL 里的 Bot token，没有别的鉴权；文件服务器的 URL 甚至不带 token。正确做法是只监听 `127.0.0.1`，经 Cloudflare Tunnel 等反向代理出去，并在代理层校验 Worker 发的 `Authorization: Bearer <TG_FILES_AUTH_TOKEN>`（Bot API 口本身由 token 保护）。
>
> 部署示例（GramIO 镜像，`api_id/api_hash` 去 my.telegram.org 申请）：
>
> ```bash
> docker run -d --name telegram-bot-api \
>   -e TELEGRAM_API_ID=123456 -e TELEGRAM_API_HASH=<api_hash> \
>   -e FILE_SERVER=1 -p 127.0.0.1:8081:8081 -p 127.0.0.1:8080:8080 \
>   -v telegram-bot-api-data:/var/lib/telegram-bot-api \
>   ghcr.io/gramiojs/telegram-bot-api:latest
> # 再设 Worker secrets：TG_API_BASE_URL=<隧道地址:8081>，TG_FILES_BASE_URL=<隧道地址:8080>
> ```
>
> 另外注意 Worker 的子请求上限：2GB 文件下载要拉 114 块 × 2 次子请求 ≈ 228 次，Free 计划 50 次/请求不够，Paid 计划 1,000+ 次才够；KV 读（finalize 每块 1 次）是 1,000 次/请求，与计划无关。Free 计划下 >~450MB 的下载可能因子请求超限失败，这是 Cloudflare 侧的限制，不是 Telegram 的。

## 分块上传机制

大文件通过浏览器端分块解决 Bot API 50MB 上传限制和 20MB 下载限制：

```
        ≤18MB: 单请求上传
        >18MB: 分块上传
                │
                ├─ 块 0: POST /api/files/upload-chunk → Bot API sendDocument
                ├─ 块 1: POST /api/files/upload-chunk → Bot API sendDocument
                ├─ ...
                └─ POST /api/files/finalize → 写入 D1 manifest
```

每个块的 `message_id` 存储在 manifest 中，删除文件时会通过 Bot API 的 `deleteMessage` 同步清理 Telegram 上的消息。

## 下载流程

```
单块文件 (≤18MB):
  Worker → Bot API getFile → 获取 Telegram CDN URL → 流式转发回浏览器
  (失败自动重试 3 次，25 秒超时)

多块文件 (>18MB):
  Worker → 逐块从 Bot API 拉取 → 流式拼接 → 浏览器
  (每块独立重试 3 次，单块失败不影响后续块)
```

## 技术栈

- **运行时:** Cloudflare Workers
- **框架:** Hono.js
- **前端:** React + TypeScript + Vite (内联到 Worker)
- **数据库:** D1 (SQLite)
- **缓存:** KV (分享链接 + 分块上传暂存)
- **存储后端:** Telegram Bot API (官方 API)
