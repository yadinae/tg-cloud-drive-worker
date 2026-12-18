# 自建 Bot API 到 2GB（A 方案）

## 问题

文件上限约 900MB（`MAX_CHUNKS = 50` × 18MB）。Tele2Drive 的 2GB 靠 MTProto 用户账号，本仓库走 Bot API，问能否用自建 Bot API（A 方案）把上限抬到 2GB。

## 权衡

- **块大小不动，块数涨。** 18MB 一块不动：低于官方 `getFile` 20MB 上限，文件在官方/local 之间切换仍可下载；单块 2GB 会先撞 Worker 内存/请求体上限，Telegram 的 2GB 天花板根本够不着。总大小靠加块：114 × 18MB ≈ 2GB。
- **自建服务器不是到 2GB 的必需品。** 18MB × 114 在官方 API 下已经能到 2GB（每块上传 50MB、下载 20MB 都够）。自建 `--local` 真正的用处是单块可达 2GB（Agent 单次上传）、`getFile` 下载不限量。
- **`--local` 的 getFile 陷阱（关键发现，差点按错方案做）。** `--local` 下 `getFile` 返回服务器绝对路径（`/var/lib/telegram-bot-api/<bot_id>/...`），不是下载 URL，`/file/bot<token>/...` 会 404。Worker 在 Cloudflare 上，读不到那台服务器的磁盘。必须同时开文件服务器（GramIO 镜像 `FILE_SERVER=1` 内置 nginx `:8080`，或 nginx sidecar 共享 volume 只读），Worker 用新增的 `TG_FILES_BASE_URL` 把绝对路径换成文件服务器 URL；`TELEGRAM_LOCAL=0` 能让 `/file/...` 复活，但会丢掉 2GB/不限量。`getTelegramFilePath`（分享直链用）在 local 下直接抛错，调用方已有 fallback 走 Worker 代理下载，不会把绝对路径/无 token 的 URL 交给浏览器。
- **先 `logOut` 再切换。** 同一个 Bot token 不能同时登录官方 API 和自建服务器，切过去后官方侧约 10 分钟不可用。
- **安全。** Bot API 服务器只认 URL 里的 token，没有别的鉴权；文件服务器 URL 甚至不带 token。8081/8080 绝不直接暴露公网，只监听 127.0.0.1，经 Tunnel/反向代理出去，代理层校验 Worker 发的 `Authorization: Bearer <TG_FILES_AUTH_TOKEN>`。
- **Worker 子请求上限是真瓶颈。** finalize 每块 1 次 KV 读，KV 内部限额 1,000 次/请求，与计划无关，114 块没问题。下载每块 2 次外部子请求（getFile + 取文件），2GB 全量 ≈ 228 次：Free 计划 50 次/请求不够，Paid 1,000+ 次才够。Free 下 >~450MB 下载可能因子请求超限失败，这是 Cloudflare 侧的限制。
- **单次上传仍有内存墙。** `uploadCompleteFile` 整文件进内存，实际远低于 2GB；大文件必须走浏览器分块上传（每块一次 Worker 调用）。URL 直传 `transferFileByUrl` 100MB 上限不动，同样是内存原因。

## 结论

- 改动：`worker/src/storage.ts`（`MAX_CHUNKS 50→114`、`MAX_FILE_SIZE 2GB`，`receiveUploadChunk`/`finalizeChunkedUpload`/`uploadCompleteFile` 三处校验，前端同上限）、`worker/src/bot.ts`（`isLocalBotApi`、`getMaxChunkDownloadSize`、`resolveFileDownloadUrl`，`getTelegramFilePath` 在 local 下抛错走代理）、`worker/src/types.ts`（新增 `TG_FILES_BASE_URL`、`TG_FILES_AUTH_TOKEN`）、`frontend/src/api/client.ts`（>2GB 前端直接拒绝）、README（自建部署步骤 + 三件注意事项 + 子请求上限）。
- 测试：新增 `worker/test/local-bot-api.test.ts` 11 个用例（常量、local 判定、路径换算、finalize 上限校验与正常路径）。`npm test` 88/88 通过（原 77 + 新 11）；Worker `tsc --noEmit` 通过；前端 `tsc --noEmit` 在补装依赖后通过（此前缺 `lucide-react`，与本次改动无关）。
- 未做：未部署、未推 main、未设任何 secret。自建服务器还没搭：需要用户在 my.telegram.org 申请 `api_id/api_hash`，并定主机（Altare 新加坡 sg-sgp08 或腾讯云轻量）与隧道/代理方式，再实测 >900MB 端到端上传/下载。
