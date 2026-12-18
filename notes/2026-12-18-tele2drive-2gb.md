# Tele2Drive 的 2GB 单文件是怎么做的，tg-cloud-drive 能否借鉴

## 问题

Tele2Drive（dimzfrantic/Tele2Drive，v0.11.1 beta，2026-12-09 建仓的 Xerife TeleDisco 英文 fork）号称单个文件可达 2GB、更大文件自动拆分后“无限大”。tg-cloud-drive-worker 目前是 18MB 一块、最多 50 块、约 900MB 上限，问它的做法能否借鉴。

## 权衡

- **关键不在拆分，在 API 层级。** Tele2Drive 不走 Bot API，走 MTProto 用户账号：GramJS（`telegram@^2.26.22`），`api_id/api_hash`（my.telegram.org 自行注册）、QR/手机号登录、StringSession 持久化。用户账号单文件上限本身就是 2GB（Premium 4GB），Bot API 官方则是上传 50MB、`getFile` 下载 20MB。Tele2Drive 的 2GB 是 Telegram 给用户账号的上限，不是它绕过去的。
- **拆分只解决“超过 2GB”。** `src/webdav.js: PART_SIZE = 1900MB`，PUT 流式按 1.9GB 切成多个消息（`name.parte001` 式命名），索引 `parts[]` 记录每块 `msgId/size`；读时按 Range 跨块拼接（`_get` 按 `partStart/partEnd` 切区间）。这套清单/跨块 Range 思路与本仓库已有的 manifest + 多块 Range 下载同构，只是阈值不同。
- **流式上传是另一处可借鉴点。** `src/telegram.js: novoEnvio`：512KB 一片（`UP_PARTE`）、最多 6 并发（`UP_PARALELO`）、>10MB 用 `SaveBigFilePart/InputFileBig`、≤10MB 用 `SaveFilePart/InputFile`，无临时文件；下载 `upload.GetFile` 每次 1MB（`CHUNK`）、最多 4 并发、按需读、不走 `getFile` 的 20MB 限制。加密可选 AES-256-CTR（随机主钥、scrypt + AES-256-GCM 包裹），CTR 支持任意偏移读，与 Range 兼容。
- **不值得抄的部分。** Electron + WinFsp + rclone + 本地 WebDAV（127.0.0.1）挂盘 T:、1PB 是假容量（`FAKE_TOTAL = 1024**5`）、索引放本地 `indice.json` 再备份到频道置顶消息、多 PC 三路合并、文件夹 = 私有频道。这些是 Windows 桌面产品形态，本仓库已有 D1 manifest、论坛 topic（等价于文件夹分区）、Web 分享/口令体系，不必照搬。
- **两条借鉴路线。**
  - A（改动最小，仍走 Bot）：自建 telegram-bot-api `--local`，`TG_API_BASE_URL` 已支持（`worker/src/bot.ts: getBaseUrl`），单块上限同样抬到约 2GB。但只改 `CHUNK_SIZE/MAX_CHUNKS` 不够：`uploadCompleteFile` 现为整文件 ArrayBuffer 入内存、Worker 还有子请求/时长限制，需改成分块流式/断点续传上传。
  - B（抄 Tele2Drive 本体，改动最大）：在常驻服务器（非 Cloudflare Worker，Worker hold 不住持久 MTProto 会话）上跑 GramJS/MTProto 用户账号网关，Worker 只做鉴权/清单/Range 代理，大文件走该网关按 1.9GB 分块。收益是彻底摆脱 Bot 的 50MB/20MB，但要新增服务器、会话密钥保管、QR 登录/2FA、限流与封号风险。
  - C（折中）：Worker + Bot 继续管 900MB 内文件，只把超大文件路由到 MTProto sidecar，按 1.9GB 分块、D1 存 manifest、下载跨块 Range 拼接。

## 结论

- Tele2Drive 的 2GB 来自 MTProto 用户账号身份 + 1.9GB 分块，不是某种压缩或 Bot API 技巧；它本身是 beta，README 明确警告不要只存一份不可替代文件。
- 可借鉴的是：1.9GB 分块阈值与 parts 清单、512KB 流式分片 + 并发、>10MB 走 BigFile、下载用 `upload.GetFile` 按需分片读、AES-256-CTR 加密以保 Range 可用。
- 不能直接搬进 Worker：GramJS/MTProto 需要常驻进程与会话，Worker 架构不匹配；自建 Bot API 是 2026-12-11 已有结论的同等上限路线，同样要一台服务器。
- 未做任何部署或代码改动；用户 2026-12-11 对自建 Bot API 一事未决定（“不急，先放着”），本次只作研究。
