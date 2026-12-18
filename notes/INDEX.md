# 笔记索引

按时间倒序。每篇是一次技术问答的 `问题 / 权衡 / 结论` 摘要。

| 日期 | 主题 | 类型 | 文件 |
|---|---|---|---|
| 2026-12-18 | 自建 Bot API 到 2GB（A 方案）：114×18MB，`--local` 的 getFile 绝对路径陷阱与文件服务器 | 实现 | [2026-12-18-local-bot-api-2gb.md](2026-12-18-local-bot-api-2gb.md) |
| 2026-12-18 | Tele2Drive 的 2GB 是 MTProto 用户账号上限 + 1.9GB 分块，tg-cloud-drive 能否借鉴 | 研究 | [2026-12-18-tele2drive-2gb.md](2026-12-18-tele2drive-2gb.md) |
| 2026-11-18 | 拆分 worker/src/index.ts（1,790 行 → 87 行，纯搬移零行为变化） | 重构 | [2026-11-18-split-index-ts.md](2026-11-18-split-index-ts.md) |
| 2026-11-18 | 多块文件下载支持 Range（断点续传、分块并行） | 实现 | [2026-11-18-range-support.md](2026-11-18-range-support.md) |
| 2026-11-15 | 口令猜测加 IP 限流（登录 5/15 分钟，分享 10/10 分钟） | 安全 | [2026-11-15-password-rate-limit.md](2026-11-15-password-rate-limit.md) |
| 2026-11-15 | CI 加上前端构建和嵌入步骤（部署永远用现 build 的产物） | CI | [2026-11-15-ci-frontend-build-embed.md](2026-11-15-ci-frontend-build-embed.md) |
| 2026-11-15 | 口令校验红线自动化测试（Vitest + Miniflare，20 个用例） | 测试 | [2026-11-15-password-redline-tests.md](2026-11-15-password-redline-tests.md) |
| 2026-11-15 | 清理 git 历史里的明文登录口令 | 安全 | [2026-11-15-history-purge-plaintext-password.md](2026-11-15-history-purge-plaintext-password.md) |
| 2026-11-15 | 补齐 OpenAPI 规范并挂载接口发现端点 | 文档/实现 | [2026-11-15-openapi-complete-mount.md](2026-11-15-openapi-complete-mount.md) |
| 2026-11-15 | URL 直传加 SSRF 拦截（P1） | 安全 | [2026-11-15-url-transfer-ssrf-block-fix.md](2026-11-15-url-transfer-ssrf-block-fix.md) |
| 2026-11-15 | 文件夹分享页验证成功后确认按钮卡在“验证中...” | Bug 修复 | [2026-11-15-folder-share-verify-button-stuck-fix.md](2026-11-15-folder-share-verify-button-stuck-fix.md) |
| 2026-11-15 | 口令存储加固：登录与分享口令改 PBKDF2，分享显示副本改 AES-GCM 加密 | 安全 | [2026-11-15-password-storage-hardening.md](2026-11-15-password-storage-hardening.md) |
| 2026-11-15 | /img 外链限制为仅图片：非图片文件不再无口令可取 | 安全 | [2026-11-15-img-image-only.md](2026-11-15-img-image-only.md) |
| 2026-11-15 | 文件夹分享眼睛图标仍显示“hash only”，前端白名单映射丢了口令 | Bug 修复 | [2026-11-15-folder-share-password-frontend-mapping-fix.md](2026-11-15-folder-share-password-frontend-mapping-fix.md) |
| 2026-11-15 | 分享列表眼睛图标只显示“hash only”，看不到真实口令 | Bug 修复 | [2026-11-15-share-list-password-hash-only-fix.md](2026-11-15-share-list-password-hash-only-fix.md) |
| 2026-11-15 | 文件夹分享 raw 直链绕过分享口令（同类复发） | 安全/踩坑 | [2026-11-15-folder-share-raw-password-bypass-fix.md](2026-11-15-folder-share-raw-password-bypass-fix.md) |
| 2026-11-07 | 手动清理孤儿文件按钮 + 前端 JSX/TS 修复上线 | 实现 / 踩坑排查 / 部署 | [2026-11-07-manual-cleanup-orphans-frontend-fix.md](2026-11-07-manual-cleanup-orphans-frontend-fix.md) |
| 2026-07-31 | raw 直链绕过分享口令，等于商城付费可绕 | 安全/踩坑 | [2026-07-31-raw-endpoint-bypasses-password.md](2026-07-31-raw-endpoint-bypasses-password.md) |