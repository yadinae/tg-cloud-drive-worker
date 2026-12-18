import type { D1Database, KVNamespace } from '@cloudflare/workers-types';

// ───── Bindings ─────
export interface Env {
  DB: D1Database;
  SHARES: KVNamespace;
  TG_BOT_TOKEN: string;
  STORAGE_CHANNEL_ID: string;
  DRIVE_AUTH_TOKEN: string;
  /** Optional: custom Bot API base URL (e.g. self-hosted Bot API server).
   *  Defaults to https://api.telegram.org when not set.
   *  A local server in --local mode lifts sendDocument to 2GB and getFile
   *  downloads to unlimited — but only if the bot token is first logged
   *  out of the cloud API (a token cannot be live on both at once), and
   *  getFile then returns an absolute server path, so TG_FILES_BASE_URL
   *  below is also required for downloads. See worker/src/bot.ts. */
  TG_API_BASE_URL?: string;
  /** Optional: base URL of the file server that serves a local Bot API
   *  server's working dir over HTTP (GramIO image: FILE_SERVER=1, or an
   *  nginx sidecar sharing the same volume read-only). Only used when
   *  getFile returns an absolute path (local mode). Never expose this
   *  server publicly without proxy auth — its URLs are token-less. */
  TG_FILES_BASE_URL?: string;
  /** Optional: Bearer token sent by the Worker when fetching from
   *  TG_FILES_BASE_URL, for a proxy in front of the file server that
   *  checks it. Set via wrangler secret. */
  TG_FILES_AUTH_TOKEN?: string;
  /** Optional: max concurrent Bot API calls per instance (default: 2).
   *  Helps prevent 429 rate limits under heavy upload concurrency. */
  TG_API_CONCURRENCY?: string;  // parsed as number, default 2
  /** Optional: Bearer token for Hermes Agent API access.
   *  Separate from DRIVE_AUTH_TOKEN — only used by /api/agent/* routes. */
  AGENT_API_TOKEN?: string;
  /** Optional: default topic ID for agent uploads/transfers.
   *  Set via wrangler secret; falls back to 20 if not configured. */
  AGENT_DEFAULT_TOPIC?: string;
  /** Optional: min age (hours) before the scheduled sweeper deletes orphan
   *  upload chunks. Protects in-progress uploads. Default: 2. */
  ORPHAN_MIN_AGE_HOURS?: string;
  /** Optional: base64url of a 16/24/32-byte key (AES-GCM) used to encrypt
   *  the share-password display copy stored in KV, so the admin eye icon
   *  keeps working without storing plaintext. Set via wrangler secret;
   *  without it, new shares store no display copy (eye icon shows nothing)
   *  and legacy plaintext copies stay as-is until re-encrypted on the
   *  next successful verification/update. */
  SHARE_PASSWORD_KEY?: string;
}

// ───── D1 Row Types ─────
export interface TopicRow {
  topic_id: number;     // Telegram's message_thread_id
  name: string;
  created_at: number;
  updated_at: number;
}

export interface FileRow {
  id: number;
  topic_id: number;
  folder_id: number | null;
  name: string;
  size: number;
  mime_type: string;
  /** JSON string of ChunkInfo[] */
  manifest: string;
  chunk_count: number;
  bot_file_id: string | null;
  file_unique_id: string | null;
  message_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface ChunkInfo {
  file_id: string;
  file_unique_id: string;
  size: number;
  part_index: number;
  message_id?: number;  // Telegram message ID for deleteMessage
}

export interface ShareRow {
  code: string;
  file_id: number;
  password_hash: string | null;
  expires_at: number | null;
  download_count: number;
  max_downloads: number | null;
  created_at: number;
}

// ───── API Response Shapes ─────
export interface TopicResponse {
  topicId: number;      // message_thread_id
  name: string;
  fileCount: number;    // populated by JOIN
  createdAt: number;
}

export interface FileResponse {
  id: number;
  topicId: number;
  folderId: number | null;
  name: string;
  size: number;
  mimeType: string;
  chunkCount: number;
  createdAt: number;
}

export interface ShareResponse {
  code: string;
  fileId: number;
  fileName: string;
  fileSize: number;
  hasPassword: boolean;
  password: string | null;
  expiresAt: number | null;
  downloadCount: number;
  maxDownloads: number | null;
  createdAt: number;
}

export interface UploadProgress {
  fileId: string;
  fileName: string;
  totalChunks: number;
  uploadedChunks: number;
  totalBytes: number;
  uploadedBytes: number;
  status: 'preparing' | 'uploading' | 'finalizing' | 'done' | 'error';
  error?: string;
}

// ───── Share Payloads ─────
export interface ShareCreatePayload {
  fileId: number;
  password?: string;
  expiresIn?: number; // seconds from now
  maxDownloads?: number; // max download count (null = unlimited)
}

export interface ShareUpdatePayload {
  password?: string;   // empty string to remove, omit to keep
  expiresIn?: number;  // 0 to remove expiry, omit to keep
  maxDownloads?: number | null; // null to remove limit, omit to keep
}

export interface ConfigRow {
  key: string;
  value: string;
  description: string;
  updated_at?: number;
}

export interface ShareVerifyPayload {
  code: string;
  password: string;
}

// ───── Folder Types ─────
export interface FolderRow {
  id: number;
  topic_id: number;
  parent_id: number | null;
  name: string;
  created_at: number;
}

export interface FolderResponse {
  id: number;
  topicId: number;
  parentId: number | null;
  name: string;
  fileCount: number;
  createdAt: number;
}

// ───── Folder Share Types ─────
export interface FolderShareCreatePayload {
  topicId: number;
  folderId?: number | null; // null = topic root
  password?: string;
  expiresIn?: number; // seconds from now
  maxDownloads?: number;
}

export interface FolderShareUpdatePayload {
  password?: string;  // empty string to remove, omit to keep
  expiresIn?: number; // 0 to remove expiry, omit to keep
  maxDownloads?: number | null;
}
// ───── Batch Operation Types ─────
export interface BatchDeletePayload {
  fileIds: number[];
}

export interface BatchMovePayload {
  fileIds: number[];
  topicId: number;
  folderId?: number | null;
}

export interface BatchTransferPayload {
  urls: string[];
  topicId: number;
  folderId?: number | null;
}

export interface BatchResult {
  ok: boolean;
  succeeded: number;
  failed: number;
  errors?: Array<{ id: number | string; error: string }>;
}

export interface TransferByUrlPayload {
  url: string;
  topicId: number;
  folderId?: number | null;
  fileName?: string;   // override filename
  mimeType?: string;   // override MIME type
}

export interface FolderShareRecord {
  topicId: number;
  folderId: number | null;
  name: string;        // display name (folder name or topic name)
  passwordHash: string | null;
  password?: string | null; // plaintext for display
  createdAt: number;
  downloadCount: number;
  expiresAt: number | null;
  maxDownloads: number | null;
  fileCount: number;
}

export interface FolderShareResponse {
  code: string;
  topicId: number;
  folderId: number | null;
  name: string;
  fileCount: number;
  hasPassword: boolean;
  password: string | null;
  expiresAt: number | null;
  downloadCount: number;
  maxDownloads: number | null;
  createdAt: number;
}

export interface FolderShareVerifyResponse {
  ok: boolean;
  files?: FileResponse[];
  name?: string;
  error?: string;
}
