import type { Env, ChunkInfo, UploadProgress } from './types';
import { sendDocumentToChannel, streamFileFromTelegram, getTelegramFilePath, deleteTelegramMessage, getMaxChunkDownloadSize } from './bot';
import { createFile, updateFileManifest, getFile } from './metadata';
import { fetchPublicUrl, UrlBlockedError } from './ssrf';
import { parseRangeHeader } from './range';

// ───── Constants ─────
// CHUNK_SIZE stays 18MB on purpose, even with a local Bot API server:
// it is under the cloud API's 20MB getFile limit, so a file uploaded
// while TG_API_BASE_URL points at a local server can still be downloaded
// if the Worker is ever pointed back at api.telegram.org, and each chunk
// is one Worker subrequest — a 2GB chunk would blow the Worker's memory
// and request-size limits long before Telegram's 2GB ceiling matters.
// Total size grows by adding MORE 18MB chunks, not bigger ones:
// 114 chunks × 18MB ≈ 2GB (Telegram's per-file ceiling; the split is
// across Telegram messages, so the total is not one Telegram file).
export const CHUNK_SIZE = 18 * 1024 * 1024;
export const MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024; // 2GB
export const MAX_CHUNKS = Math.ceil(MAX_FILE_SIZE / CHUNK_SIZE); // 114
const UPLOAD_PREFIX = 'up:'; // KV prefix for in-progress chunked uploads

/**
 * Upload a complete file to a specific topic (forum thread) in Telegram.
 */
export async function uploadCompleteFile(
  env: Env,
  topicId: number,
  fileName: string,
  mimeType: string,
  fileBuffer: ArrayBuffer,
  onProgress?: (progress: UploadProgress) => void,
): Promise<{ fileId: number; manifest: ChunkInfo[] }> {
  const totalSize = fileBuffer.byteLength;
  const totalChunks = Math.ceil(totalSize / CHUNK_SIZE);
  if (totalSize > MAX_FILE_SIZE || totalChunks > MAX_CHUNKS) {
    throw new Error(`文件过大（${(totalSize / 1024 / 1024).toFixed(0)}MB），超过 2GB 上限（${MAX_CHUNKS} 块 × 18MB）。请用浏览器分块上传，或分卷后再传。`);
  }
  // NOTE: this single-shot path holds the whole file in Worker memory, so
  // in practice it tops out well below 2GB (Worker memory / request size).
  // Large files must use the frontend chunked path (one 18MB chunk per
  // Worker invocation, see receiveUploadChunk / finalizeChunkedUpload),
  // which is what the 114-chunk cap is really for.
  const fileId = `${fileName}-${Date.now()}`;

  const emitProgress = (status: UploadProgress['status'], uploadedChunks: number, uploadedBytes: number) => {
    onProgress?.({ fileId, fileName, totalChunks, uploadedChunks, totalBytes: totalSize, uploadedBytes, status });
  };

  emitProgress('preparing', 0, 0);

  const chunks: ChunkInfo[] = [];

  // ───── Failure rollback ─────
  // If any chunk fails after some have already been sent to Telegram, the
  // orphaned messages would accumulate in the channel forever. Delete every
  // successfully-sent chunk's Telegram message before rethrowing.
  const rollbackSentChunks = async (): Promise<number> => {
    let deleted = 0;
    for (const chunk of chunks) {
      if (chunk.message_id) {
        try {
          if (await deleteTelegramMessage(env, chunk.message_id)) deleted++;
        } catch (err) {
          console.error(`Rollback: failed to delete message ${chunk.message_id}:`, err);
        }
      }
    }
    return deleted;
  };

  try {
    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, totalSize);
      const chunkData = fileBuffer.slice(start, end);
      const chunkFileName = totalChunks > 1 ? `${fileName}.part${String(i).padStart(4, '0')}` : fileName;

      emitProgress('uploading', i, start);

      let attempts = 0;
      let success = false;
      while (!success && attempts < 3) {
        try {
          // Send to the specific topic using message_thread_id
          const chunkInfo = await sendDocumentToChannel(env, chunkData, chunkFileName, 'application/octet-stream', topicId);
          chunks.push({ ...chunkInfo, part_index: i });
          success = true;
        } catch (err: any) {
          attempts++;
          if (attempts >= 3) {
            emitProgress('error', i, start);
            const deleted = await rollbackSentChunks();
            throw new Error(`Failed to upload chunk ${i} after 3 attempts: ${err.message} (rolled back ${deleted} sent chunks)`);
          }
          await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempts)));
        }
      }

      // Pace chunks: avoid hitting 20/min Bot API rate limit
      if (i < totalChunks - 1) {
        await new Promise(r => setTimeout(r, 1500));
      }
    }

    emitProgress('finalizing', totalChunks, totalSize);

    const manifestJson = JSON.stringify(chunks);
    const firstChunk = chunks[0];
    const effectiveMimeType = mimeType || 'application/octet-stream';

    // The message_id is not immediately returned from sendDocument with topic
    // We store it if available
    let fileRecord;
    try {
      fileRecord = await createFile(
        env, topicId, fileName, totalSize, effectiveMimeType,
        manifestJson, totalChunks, firstChunk.file_id, firstChunk.file_unique_id,
        firstChunk.message_id, // may be undefined for first chunk
      );
    } catch (err: any) {
      // D1 record creation failed → the chunks are unreferenced orphans.
      // Roll back the Telegram messages so they don't rot in the channel.
      if (chunks.length > 0) {
        const deleted = await rollbackSentChunks();
        console.error(`Upload rollback: deleted ${deleted}/${chunks.length} Telegram messages after D1 failure: ${err.message}`);
      }
      throw err;
    }

    // NOTE: updateFileManifest below is a best-effort redundant write; the
    // full manifest was already stored by createFile, so a failure here must
    // NOT trigger rollback (that would leave a D1 record pointing at deleted
    // Telegram messages).
    if (totalChunks > 1) {
      try {
        await updateFileManifest(env, fileRecord.id, manifestJson, totalChunks);
      } catch (err) {
        console.error(`updateFileManifest (best-effort) failed for file ${fileRecord.id}:`, err);
      }
    }

    emitProgress('done', totalChunks, totalSize);

    return { fileId: fileRecord.id, manifest: chunks };
  } catch (err: any) {
    throw err;
  }
}

/**
 * Stream file download through Worker, pulling from Telegram Bot API.
 */
export async function downloadFileStream(
  env: Env,
  fileId: number,
  range?: string,
  forceDownload?: boolean,
): Promise<Response> {
  const fileRecord = await getFile(env, fileId);
  if (!fileRecord) {
    return new Response(JSON.stringify({ error: 'File not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const manifest: ChunkInfo[] = JSON.parse(fileRecord.manifest);

  // ─── Range handling (single + multi-chunk) ───
  // The OpenAPI spec already promises Range support on all three download
  // endpoints; multi-chunk files used to warn-and-ignore it instead.
  const totalSize = fileRecord.size;
  const parsed = parseRangeHeader(range, totalSize);
  if (parsed.kind === 'unsatisfiable') {
    return new Response(JSON.stringify({ error: 'Requested range not satisfiable' }), {
      status: 416,
      headers: {
        'Content-Type': 'application/json',
        'Content-Range': `bytes */${totalSize}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }
  const isRanged = parsed.kind === 'range';
  const rangeStart = isRanged ? parsed.start : 0;
  const rangeEnd = isRanged ? parsed.end : totalSize - 1;

  // ─── Single chunk: proxy through Worker — always proxy for reliability (no CDN CORS issues) ───
  if (manifest.length === 1) {
    // Pass the normalized range to Telegram (suffix / open-ended forms are
    // resolved to absolute bounds above). If Telegram ignores it and returns
    // 200, the full chunk goes back — allowed by RFC 9110 §14.2.
    const tgRange = isRanged ? `bytes=${rangeStart}-${rangeEnd}` : undefined;
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await streamFileFromTelegram(env, manifest[0].file_id, tgRange);
        const singleHeaders = new Headers({
          'Content-Type': fileRecord.mime_type,
          'Content-Disposition': 'inline',
          'X-Total-Size': String(fileRecord.size),
          'Accept-Ranges': 'bytes',
        });
        // Passthrough Content-Length from Telegram (passthrough body, no buffering)
        const tgCL = res.headers.get('Content-Length');
        if (tgCL) singleHeaders.set('Content-Length', tgCL);
        if (isRanged && res.headers.get('Content-Range')) {
          singleHeaders.set('Content-Range', res.headers.get('Content-Range')!);
        }
        return new Response(res.body, { status: res.status, headers: singleHeaders });
      } catch (err: any) {
        lastErr = err;
        if (attempt < 2) await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    return new Response(JSON.stringify({ error: `Download failed after 3 attempts: ${lastErr?.message}` }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // ─── Multi-chunk: parallel fetch (max 3), ordered write ───
  // Byte offset of each chunk within the file (from manifest sizes).
  // A Range only fetches the chunks it overlaps — the rest are never
  // pulled from Telegram.
  const offsets: number[] = [];
  let offsetAcc = 0;
  for (const c of manifest) {
    offsets.push(offsetAcc);
    offsetAcc += c.size;
  }
  let firstIdx = 0;
  let lastIdx = manifest.length - 1;
  if (isRanged) {
    const first = manifest.findIndex((c, i) => offsets[i] + c.size > rangeStart);
    const last = manifest.findIndex((c, i) => offsets[i] + c.size > rangeEnd);
    firstIdx = first === -1 ? manifest.length - 1 : first;
    lastIdx = last === -1 ? manifest.length - 1 : last;
  }

  // Check Bot API download limit: 20MB on the cloud API, 2GB on a local
  // server (--local, unlimited in practice). Chunks written by this
  // Worker are 18MB, so this only fires for foreign / legacy manifests.
  const maxChunkDownload = getMaxChunkDownloadSize(env);
  const tooBigChunk = manifest.find(c => c.size > maxChunkDownload);
  if (tooBigChunk) {
    return new Response(JSON.stringify({
      error: `Chunk ${tooBigChunk.part_index} is ${(tooBigChunk.size / 1024 / 1024).toFixed(0)}MB, exceeding the ${(maxChunkDownload / 1024 / 1024).toFixed(0)}MB per-chunk download limit for this Bot API.`
    }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }


  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();

  (async () => {
    try {
      // Buffer for out-of-order chunks (index → Uint8Array)
      const buffer = new Array<Uint8Array | null>(manifest.length).fill(null);
      let nextIdx = firstIdx;     // Next chunk index to write
      let nextFetchIdx = firstIdx; // Next chunk index to start fetching
      let inFlight = 0;         // Currently fetching
      const MAX_PARALLEL = 3;

      // Fetch one chunk and store in buffer
      async function fetchAndBuffer(idx: number) {
        const chunk = manifest[idx];
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const res = await streamFileFromTelegram(env, chunk.file_id);
            const reader = res.body?.getReader();
            if (!reader) throw new Error('No reader');
            const parts: Uint8Array[] = [];
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              parts.push(value);
            }
            // Concatenate
            const total = parts.reduce((s, p) => s + p.length, 0);
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const p of parts) { merged.set(p, offset); offset += p.length; }
            // Slice to the requested byte window (the whole chunk when no
            // Range was given). subarray clamps, so a short chunk can't
            // overrun the window.
            const winStart = Math.max(0, rangeStart - offsets[idx]);
            const winEnd = Math.min(merged.length, rangeEnd - offsets[idx] + 1);
            buffer[idx] = merged.subarray(winStart, Math.max(winStart, winEnd));
            return;
          } catch (err: any) {
            if (attempt === 2) throw new Error(`Chunk ${idx} failed: ${err.message}`);
            await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
          }
        }
      }

      // Shared error flag: any chunk failure aborts the entire stream
      let streamError: Error | null = null;

      // Fire-and-forget fetchers
      function startFetch(idx: number) {
        inFlight++;
        fetchAndBuffer(idx).catch(err => {
          streamError = err;
          console.error(`Chunk ${idx} download failed:`, err.message);
        }).finally(() => { inFlight--; });
      }

      // Main loop: keep filling up to MAX_PARALLEL, write when ordered
      while (nextIdx <= lastIdx && !streamError) {
        // Launch new fetches
        while (inFlight < MAX_PARALLEL && nextFetchIdx <= lastIdx) {
          startFetch(nextFetchIdx++);
        }
        // If the next chunk is ready, write it (and any subsequent ready chunks)
        while (nextIdx <= lastIdx && buffer[nextIdx] !== null && !streamError) {
          await writer.write(buffer[nextIdx]!);
          buffer[nextIdx] = null;
          nextIdx++;
        }
        // If nothing to write and nothing in-flight, break (all done or all errored)
        if (inFlight === 0) break;
        // Small yield to event loop
        await new Promise(r => setTimeout(r, 5));
      }

      if (streamError) {
        throw streamError;
      }
    } catch (err: any) {
      console.error('Multi-chunk stream error:', err.message);
      // Abort the writer so the client gets an error response, not corrupted content
      try { await writer.abort(err.message); } catch { /* writer may already be closed */ }
      return;
    }
    await writer.close();
  })();

  const multiHeaders = new Headers({
    'Content-Type': fileRecord.mime_type,
    'Content-Disposition': 'inline',
    'X-Total-Size': String(fileRecord.size),
    'Accept-Ranges': 'bytes',
  });
  if (isRanged) {
    multiHeaders.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
    multiHeaders.set('Content-Length', String(rangeEnd - rangeStart + 1));
  }
  return new Response(readable, {
    status: isRanged ? 206 : 200,
    headers: multiHeaders,
  });
}

export async function getShareDownloadUrl(env: Env, fileId: number): Promise<string | null> {
  const fileRecord = await getFile(env, fileId);
  if (!fileRecord) return null;

  const manifest: ChunkInfo[] = JSON.parse(fileRecord.manifest);
  if (manifest.length === 1) {
    try {
      return await getTelegramFilePath(env, manifest[0].file_id);
    } catch {
      return null;
    }
  }
  return null;
}

// ─────────────────────────────────────────────
// Frontend chunked upload API
// ─────────────────────────────────────────────

/**
 * Receive a single chunk from the frontend, send to Bot API,
 * store result in KV for later finalization.
 */
export async function receiveUploadChunk(
  env: Env,
  uploadId: string,
  chunkIndex: number,
  totalChunks: number,
  fileName: string,
  fileSize: number,
  mimeType: string,
  topicId: number,
  chunkBuffer: ArrayBuffer,
): Promise<{ ok: boolean; chunkIndex: number }> {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new Error(`Chunk ${chunkIndex} upload failed: totalChunks ${totalChunks} is outside 1–${MAX_CHUNKS} (file over 2GB).`);
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new Error(`Chunk ${chunkIndex} upload failed: chunkIndex outside 0–${totalChunks - 1}.`);
  }
  if (fileSize > MAX_FILE_SIZE) {
    throw new Error(`Chunk ${chunkIndex} upload failed: file size ${(fileSize / 1024 / 1024).toFixed(0)}MB exceeds the 2GB limit.`);
  }
  if (chunkBuffer.byteLength > CHUNK_SIZE) {
    throw new Error(`Chunk ${chunkIndex} upload failed: chunk is ${(chunkBuffer.byteLength / 1024 / 1024).toFixed(1)}MB, over the 18MB chunk size.`);
  }
  const chunkFileName = totalChunks > 1 ? `${fileName}.part${String(chunkIndex).padStart(4, '0')}` : fileName;
  const chunkKey = `${UPLOAD_PREFIX}${uploadId}:${chunkIndex}`;

  try {
    // Idempotency for retries / resume: if this chunkIndex was already
    // uploaded (e.g. the previous request reached Telegram but the response
    // was lost, or a resume re-sends a chunk), delete the OLD Telegram
    // message before sending a new one so we never accumulate duplicates.
    try {
      const existing = await env.SHARES.get(chunkKey);
      if (existing) {
        const old = JSON.parse(existing);
        if (old.message_id) {
          await deleteTelegramMessage(env, old.message_id).catch(() => {});
          console.log(`Chunk ${chunkIndex} re-uploaded — deleted previous Telegram message ${old.message_id}`);
        }
      }
    } catch { /* best effort */ }

    const chunkInfo = await sendDocumentToChannel(env, chunkBuffer, chunkFileName, 'application/octet-stream', topicId);

    // Store chunk info in KV
    try {
      await env.SHARES.put(chunkKey, JSON.stringify({
        file_id: chunkInfo.file_id,
        file_unique_id: chunkInfo.file_unique_id,
        size: chunkBuffer.byteLength,
        part_index: chunkIndex,
        message_id: chunkInfo.message_id,
        created_at: Date.now(),
      }), { expirationTtl: 604800 }); // 7d TTL — long enough for cleanup to find orphans
    } catch (kvErr: any) {
      // KV write failed AFTER Telegram received the document — the chunk is
      // now an orphan that no cleanup pass can locate. Delete the Telegram
      // message immediately so it doesn't rot in the channel.
      console.error(`Chunk ${chunkIndex} KV write failed, rolling back Telegram message:`, kvErr);
      if (chunkInfo.message_id) {
        try { await deleteTelegramMessage(env, chunkInfo.message_id); } catch { /* best effort */ }
      }
      throw new Error(`Chunk ${chunkIndex} upload failed: KV write error: ${kvErr.message}`);
    }

    return { ok: true, chunkIndex };
  } catch (err: any) {
    throw new Error(`Chunk ${chunkIndex} upload failed: ${err.message}`);
  }
}

/**
 * Finalize a multi-chunk upload: read all chunk info from KV,
 * create the D1 file record with the complete manifest.
 */
export async function finalizeChunkedUpload(
  env: Env,
  uploadId: string,
  topicId: number,
  fileName: string,
  fileSize: number,
  mimeType: string,
  totalChunks: number,
): Promise<{ fileId: number; manifest: ChunkInfo[] }> {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new Error(`Finalize failed: totalChunks ${totalChunks} is outside 1–${MAX_CHUNKS} (file over 2GB).`);
  }
  if (fileSize > MAX_FILE_SIZE) {
    throw new Error(`Finalize failed: file size ${(fileSize / 1024 / 1024).toFixed(0)}MB exceeds the 2GB limit.`);
  }
  // NOTE on Worker limits: finalize does one KV get per chunk. KV reads
  // have a 1,000/request internal subrequest allowance regardless of plan,
  // so 114 chunks are fine here. The tighter limit is the download path:
  // each chunk costs 2 external subrequests (getFile + file fetch), so a
  // full 2GB download needs ~228 — over the 50/request Free-plan limit,
  // within the Paid plan's 1,000+/request. If downloads of >~450MB files
  // start failing with subrequest errors on a Free plan, that is the cause.
  // Idempotency: if this uploadId already finalized (client retried after a
  // lost response), return the existing file — the chunks were already
  // consumed and the KV entries deleted.
  try {
    const doneRaw = await env.SHARES.get(`done:${uploadId}`);
    if (doneRaw) {
      const done = JSON.parse(doneRaw);
      return { fileId: done.fileId, manifest: [] };
    }
  } catch { /* fall through to normal finalize */ }

  const chunks: ChunkInfo[] = [];

  // Phase 1: collect ALL chunk infos from KV (do NOT delete KV entries yet —
  // if createFile below fails we still need the message_ids to roll back
  // the Telegram messages).
  for (let i = 0; i < totalChunks; i++) {
    const chunkKey = `${UPLOAD_PREFIX}${uploadId}:${i}`;
    const raw = await env.SHARES.get(chunkKey);
    if (!raw) {
      throw new Error(`Missing chunk ${i}/${totalChunks} for upload ${uploadId}`);
    }
    const info = JSON.parse(raw);
    chunks.push({
      file_id: info.file_id,
      file_unique_id: info.file_unique_id,
      size: info.size,
      part_index: i,
      message_id: info.message_id,
    });
  }

  // Phase 2: create the D1 record. If this throws, roll back the Telegram
  // messages so we don't leave orphans in the channel.
  let fileRecord;
  try {
    const manifestJson = JSON.stringify(chunks);
    const effectiveMimeType = mimeType || 'application/octet-stream';
    const firstChunk = chunks[0];

    fileRecord = await createFile(
      env, topicId, fileName, fileSize, effectiveMimeType,
      manifestJson, totalChunks, firstChunk.file_id, firstChunk.file_unique_id,
      firstChunk.message_id,
    );
  } catch (err: any) {
    let deleted = 0;
    for (const chunk of chunks) {
      if (chunk.message_id) {
        try { if (await deleteTelegramMessage(env, chunk.message_id)) deleted++; } catch { /* best effort */ }
      }
    }
    console.error(`Finalize rollback: deleted ${deleted}/${chunks.length} Telegram messages after D1 failure: ${err.message}`);
    throw err;
  }

  // Phase 3: D1 record exists → now it is safe to clean up KV entries.
  for (let i = 0; i < totalChunks; i++) {
    const chunkKey = `${UPLOAD_PREFIX}${uploadId}:${i}`;
    await env.SHARES.delete(chunkKey);
  }

  // Clean up upload metadata (if any)
  await env.SHARES.delete(`${UPLOAD_PREFIX}${uploadId}:meta`).catch(() => {});

  // Record idempotency key so a retried finalize (lost response) returns the
  // same file instead of erroring with "Missing chunk".
  await env.SHARES.put(`done:${uploadId}`, JSON.stringify({ fileId: fileRecord.id, name: fileName, size: fileSize }), { expirationTtl: 604800 }).catch(() => {});

  return { fileId: fileRecord.id, manifest: chunks };
}

/**
 * Download a file from a URL and store it in the drive.
 * Handles chunking for files > 18MB automatically.
 * Max file size: 100MB (Worker memory limit).
 */
export async function transferFileByUrl(
  env: Env,
  url: string,
  topicId: number,
  folderId: number | null,
  overrideFileName?: string,
  overrideMimeType?: string,
): Promise<{ fileId: number; fileName: string; size: number }> {
  const MAX_SIZE = 100 * 1024 * 1024;

  // Retry the initial fetch up to 3 times with backoff.
  // SSRF validation happens inside fetchPublicUrl; a blocked URL is a
  // client error and is never retried.
  let res: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetchPublicUrl(url, { signal: AbortSignal.timeout(30000) });
      if (res.ok) break;
      if (attempt < 2 && res.status >= 500) {
        // Server error — retry
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
        continue;
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err: any) {
      if (err instanceof UrlBlockedError) throw err;
      if (attempt === 2 || err.name === 'AbortError') {
        throw new Error(`Failed to fetch URL after 3 attempts: ${err.message}`);
      }
      await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
    }
  }
  if (!res) throw new Error('Failed to fetch URL after 3 attempts');

  let fileName = overrideFileName || '';
  const cd = res.headers.get('Content-Disposition');
  if (cd) {
    const match = cd.match(/filename[^;=\n]*=["']?([^"';\n]*)["']?/);
    if (match && !overrideFileName) fileName = decodeURIComponent(match[1]);
  }
  if (!fileName) {
    const urlPath = new URL(url).pathname;
    fileName = urlPath.split('/').pop() || 'downloaded_file';
    if (!fileName.includes('.')) fileName += '.bin';
  }

  const contentLengthStr = res.headers.get('Content-Length');
  const contentLength = contentLengthStr ? parseInt(contentLengthStr, 10) : 0;
  if (contentLength > MAX_SIZE) {
    throw new Error(`File too large: ${(contentLength / 1024 / 1024).toFixed(0)}MB (max ${MAX_SIZE / 1024 / 1024}MB)`);
  }

  const buffer = await res.arrayBuffer();
  if (buffer.byteLength > MAX_SIZE) {
    throw new Error(`File too large: ${(buffer.byteLength / 1024 / 1024).toFixed(0)}MB (max ${MAX_SIZE / 1024 / 1024}MB)`);
  }

  const rawMimeType = overrideMimeType || res.headers.get('Content-Type') || 'application/octet-stream';
  const mime = rawMimeType.split(';')[0].trim();

  const result = await uploadCompleteFile(env, topicId, fileName, mime, buffer);

  if (folderId && result.fileId) {
    await env.DB.prepare('UPDATE files SET folder_id = ? WHERE id = ?').bind(folderId, result.fileId).run();
  }

  return { fileId: result.fileId, fileName, size: buffer.byteLength };
}

/**
 * Clean up all chunks associated with a failed (or abandoned) chunked upload.
 * Deletes Telegram messages for each chunk and removes KV entries.
 * Returns the number of chunks successfully cleaned up.
 *
 * @param minAgeMs  If provided, only chunks whose created_at is older than
 *                  this are cleaned. Used by the scheduled sweeper so it does
 *                  not delete chunks of an upload still in progress.
 */
export async function cleanupUploadChunks(env: Env, uploadId: string, minAgeMs: number = 0): Promise<{ deleted: number; failed: number; found: number; skipped: number }> {
  let deleted = 0, failed = 0, found = 0, skipped = 0;
  try {
    // List all KV entries with this uploadId prefix
    let cursor: string | undefined;
    do {
      const list = await env.SHARES.list({ prefix: `${UPLOAD_PREFIX}${uploadId}:`, cursor });
      for (const key of list.keys) {
        found++;
        try {
          const raw = await env.SHARES.get(key.name);
          if (raw) {
            const info = JSON.parse(raw);
            // Age guard: if the chunk is newer than minAgeMs, it may belong to
            // an upload still in progress — leave it alone.
            if (minAgeMs > 0 && info.created_at && Date.now() - info.created_at < minAgeMs) {
              skipped++;
              continue;
            }
            if (info.message_id) {
              const ok = await deleteTelegramMessage(env, info.message_id);
              if (ok) deleted++; else failed++;
            }
          }
          await env.SHARES.delete(key.name);
        } catch (err) {
          console.error(`Cleanup error for key ${key.name}:`, err);
          failed++;
        }
      }
      cursor = (list as any).cursor;
    } while (cursor);

    // Also clean up the meta key if it exists
    await env.SHARES.delete(`${UPLOAD_PREFIX}${uploadId}:meta`).catch(() => {});
  } catch (err) {
    console.error('cleanupUploadChunks error:', err);
  }
  return { deleted, failed, found, skipped };
}

/**
 * Clean up ALL orphan upload chunks in the KV namespace.
 * Lists all KV keys with the upload prefix, groups by uploadId,
 * and calls cleanupUploadChunks for each unique uploadId.
 * Returns the total counts across all cleaned uploads.
 */
export async function cleanupAllOrphanUploads(env: Env, minAgeMs: number = 0): Promise<{ totalDeleted: number; totalFailed: number; totalFound: number; totalSkipped: number; uploadIds: string[] }> {
  let totalDeleted = 0, totalFailed = 0, totalFound = 0, totalSkipped = 0;
  const uploadIds = new Set<string>();
  const keysToProcess: string[] = [];

  // Collect all up: keys
  let cursor: string | undefined;
  do {
    const list = await env.SHARES.list({ prefix: `${UPLOAD_PREFIX}`, cursor });
    for (const key of list.keys) {
      keysToProcess.push(key.name);
      // Extract uploadId from key name: "up:{uploadId}:{index}"
      const match = key.name.match(/^up:([^:]+):/);
      if (match) uploadIds.add(match[1]);
    }
    cursor = (list as any).cursor;
  } while (cursor);

  for (const uploadId of uploadIds) {
    const result = await cleanupUploadChunks(env, uploadId, minAgeMs);
    totalDeleted += result.deleted;
    totalFailed += result.failed;
    totalFound += result.found;
    totalSkipped += result.skipped;
  }

  return { totalDeleted, totalFailed, totalFound, totalSkipped, uploadIds: Array.from(uploadIds) };
}
