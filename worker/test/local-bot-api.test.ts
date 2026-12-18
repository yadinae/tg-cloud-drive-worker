/**
 * A 方案（自建 Bot API）测试。
 *
 * 背景：Tele2Drive 的 2GB 靠 MTProto 用户账号；本仓库走 Bot API，
 * 2GB 靠“18MB 一块 × 最多 114 块”。自建 telegram-bot-api --local
 * 把 sendDocument 抬到 2GB、getFile 下载不限量，但 getFile 会返回
 * 服务器上的绝对路径而不是下载 URL——Worker 必须用 TG_FILES_BASE_URL
 * 把它换成文件服务器的 URL，/file/bot<token>/... 在 --local 下会 404。
 *
 * 本文件只测纯函数 / 不碰 Telegram 的路径（finalize 只用 KV + D1）：
 * - isLocalBotApi / getMaxChunkDownloadSize / resolveFileDownloadUrl
 * - MAX_CHUNKS / MAX_FILE_SIZE 常量（114 × 18MB ≈ 2GB）
 * - finalizeChunkedUpload 的块数/大小校验（>114 块、>2GB 拒绝）
 * - finalize 正常路径：3 块 KV 记录 → D1 文件记录 + manifest
 */
import { describe, it, expect, beforeEach } from "vitest";
import { env, reset } from "cloudflare:test";
import { seedDatabase } from "./helpers";
import {
  isLocalBotApi,
  getMaxChunkDownloadSize,
  resolveFileDownloadUrl,
} from "../src/bot";
import {
  CHUNK_SIZE,
  MAX_CHUNKS,
  MAX_FILE_SIZE,
  finalizeChunkedUpload,
} from "../src/storage";
import type { Env } from "../src/types";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    SHARES: env.SHARES,
    TG_BOT_TOKEN: "test-bot-token",
    STORAGE_CHANNEL_ID: "-1001234567890",
    DRIVE_AUTH_TOKEN: "test-admin-token",
    ...overrides,
  } as Env;
}

beforeEach(async () => {
  await reset();
  await seedDatabase(env);
});

describe("常量：114 × 18MB ≈ 2GB", () => {
  it("CHUNK_SIZE 18MB，MAX_FILE_SIZE 2GB，MAX_CHUNKS 114", () => {
    expect(CHUNK_SIZE).toBe(18 * 1024 * 1024);
    expect(MAX_FILE_SIZE).toBe(2 * 1024 * 1024 * 1024);
    expect(MAX_CHUNKS).toBe(114);
    expect(MAX_CHUNKS * CHUNK_SIZE).toBeGreaterThanOrEqual(MAX_FILE_SIZE);
    expect((MAX_CHUNKS - 1) * CHUNK_SIZE).toBeLessThan(MAX_FILE_SIZE);
  });
});

describe("isLocalBotApi / getMaxChunkDownloadSize", () => {
  it("默认 api.telegram.org → 非 local，单块下载上限 20MB", () => {
    const e = makeEnv({});
    expect(isLocalBotApi(e)).toBe(false);
    expect(getMaxChunkDownloadSize(e)).toBe(20 * 1024 * 1024);
  });

  it("TG_API_BASE_URL 指向自建服务器 → local，单块下载上限 2GB", () => {
    const e = makeEnv({ TG_API_BASE_URL: "https://tg-bot-api.example.com" });
    expect(isLocalBotApi(e)).toBe(true);
    expect(getMaxChunkDownloadSize(e)).toBe(2 * 1024 * 1024 * 1024);
  });

  it("显式填 api.telegram.org 也算 cloud", () => {
    const e = makeEnv({ TG_API_BASE_URL: "https://api.telegram.org/" });
    expect(isLocalBotApi(e)).toBe(false);
  });
});

describe("resolveFileDownloadUrl", () => {
  it("cloud：相对路径 → /file/bot<token>/<path>", () => {
    const e = makeEnv({});
    expect(resolveFileDownloadUrl(e, "documents/file_1.jpg")).toBe(
      "https://api.telegram.org/file/bottest-bot-token/documents/file_1.jpg",
    );
  });

  it("local：绝对路径 + TG_FILES_BASE_URL → 文件服务器 URL（换前缀）", () => {
    const e = makeEnv({
      TG_API_BASE_URL: "https://tg-bot-api.example.com",
      TG_FILES_BASE_URL: "https://tg-files.example.com/",
    });
    expect(
      resolveFileDownloadUrl(e, "/var/lib/telegram-bot-api/123/documents/file_5.jpg"),
    ).toBe("https://tg-files.example.com/123/documents/file_5.jpg");
  });

  it("local：绝对路径但没配 TG_FILES_BASE_URL → 明确报错，不静默 404", () => {
    const e = makeEnv({ TG_API_BASE_URL: "https://tg-bot-api.example.com" });
    expect(() =>
      resolveFileDownloadUrl(e, "/var/lib/telegram-bot-api/123/documents/file_5.jpg"),
    ).toThrow(/TG_FILES_BASE_URL/);
  });

  it("local：非默认工作目录的绝对路径 → 去掉前导 / 后拼接", () => {
    const e = makeEnv({
      TG_API_BASE_URL: "https://tg-bot-api.example.com",
      TG_FILES_BASE_URL: "https://tg-files.example.com",
    });
    expect(resolveFileDownloadUrl(e, "/data/files/a.bin")).toBe(
      "https://tg-files.example.com/data/files/a.bin",
    );
  });
});

describe("finalizeChunkedUpload 的上限校验", () => {
  it("totalChunks 115 → 拒绝", async () => {
    await expect(
      finalizeChunkedUpload(makeEnv(), "up-big", 20, "big.bin", 115 * CHUNK_SIZE, "application/octet-stream", 115),
    ).rejects.toThrow(/1–114|outside 1/);
  });

  it("fileSize > 2GB → 拒绝", async () => {
    await expect(
      finalizeChunkedUpload(makeEnv(), "up-big", 20, "big.bin", MAX_FILE_SIZE + 1, "application/octet-stream", 114),
    ).rejects.toThrow(/2GB/);
  });

  it("3 块正常 finalize：KV 记录 → D1 文件 + manifest（不碰 Telegram）", async () => {
    const uploadId = "up-ok";
    for (let i = 0; i < 3; i++) {
      await env.SHARES.put(
        `up:${uploadId}:${i}`,
        JSON.stringify({
          file_id: `tg-chunk-${i + 1}`,
          file_unique_id: `uniq-${i}`,
          size: 5,
          part_index: i,
          message_id: 100 + i,
          created_at: Date.now(),
        }),
      );
    }
    const result = await finalizeChunkedUpload(
      makeEnv(), uploadId, 20, "big.bin", 15, "application/octet-stream", 3,
    );
    expect(result.fileId).toBeGreaterThan(0);
    expect(result.manifest).toHaveLength(3);
    expect(result.manifest.map((c) => c.part_index)).toEqual([0, 1, 2]);
    // KV chunk 记录已清理
    expect(await env.SHARES.get(`up:${uploadId}:0`)).toBeNull();
    // D1 记录存在，manifest 完整
    const row = await env.DB.prepare("SELECT * FROM files WHERE id = ?")
      .bind(result.fileId)
      .first<{ manifest: string; chunk_count: number; size: number }>();
    expect(row?.chunk_count).toBe(3);
    expect(row?.size).toBe(15);
    expect(JSON.parse(row!.manifest)).toHaveLength(3);
  });
});
