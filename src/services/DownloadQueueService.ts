import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { spawn, ChildProcess } from "child_process";
import pLimit from "p-limit";
import { Op } from "sequelize";
import { v4 as uuidv4 } from "uuid";
import { initialConfig } from "@/config/server";
import { serverManager } from "@/serverManager";
import { DownloadJob, DownloadJobStatus } from "@/models/DownloadJob";
import { socketService } from "@/services/SocketService";
import { notificationService } from "@/services/NotificationService";
import { httpClient } from "@/utils/httpClient";
import { sendDownloadReadyEmail } from "@/utils/email";
import { logger } from "@/utils/logger";

const MAX_CONCURRENT_JOBS = 2;
const SEGMENT_CONCURRENCY = 5;
const DOWNLOAD_TTL_HOURS = Number(process.env.DOWNLOAD_TTL_HOURS || 36);
const DOWNLOAD_TTL_MS = DOWNLOAD_TTL_HOURS * 60 * 60 * 1000;
const MAX_DOWNLOADS_DISK_BYTES =
  Number(process.env.MAX_DOWNLOADS_DISK_GB || 10) * 1024 * 1024 * 1024;
const MIN_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024;

const dataDir = process.env.DATABASE_PATH
  ? path.dirname(process.env.DATABASE_PATH)
  : path.join(process.cwd(), "data");
const downloadsDir = path.join(dataDir, "downloads");
const tmpRootDir = path.join(downloadsDir, "tmp");

const getSigningSecret = () => process.env.JWT_SECRET || "default_jwt_secret";

export interface EnqueueDownloadInput {
  userId?: number | null;
  userEmail?: string | null;
  title: string;
  mediaId?: string | null;
  isSeries?: boolean;
  series?: string | null;
  cmd?: string | null;
  pathParam?: string | null;
  publicOrigin?: string | null;
}

export interface SerializedDownloadJob {
  id: string;
  userId: number | null;
  title: string;
  mediaId: string | null;
  isSeries: boolean;
  series: string | null;
  status: DownloadJobStatus;
  progress: number;
  downloadedSegments: number;
  totalSegments: number;
  downloadedBytes: number;
  totalBytes: number | null;
  speedBps: number;
  fileName: string | null;
  fileSize: number | null;
  error: string | null;
  signedUrl: string | null;
  expiresAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const sanitizeFilename = (raw: string, fallbackId: string) =>
  raw
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || `media_${fallbackId}`;

const pickExtFromUrl = (url: string) => {
  const clean = url.split("?")[0].toLowerCase();
  if (clean.endsWith(".mkv")) return ".mkv";
  if (clean.endsWith(".avi")) return ".avi";
  if (clean.endsWith(".ts")) return ".ts";
  return ".mp4";
};

const resolveStalkerUrl = (stalker: any, urlPath: string): string => {
  if (!urlPath) return "";
  let cleanedPath = urlPath.trim();
  const httpMatch = cleanedPath.match(/(https?:\/\/[^\s"']+)/);
  if (httpMatch) {
    cleanedPath = httpMatch[1];
  } else {
    const spaceIndex = cleanedPath.indexOf(" ");
    if (spaceIndex !== -1) {
      const parts = cleanedPath.split(/\s+/);
      const pathPart = parts.find((p) => p.startsWith("/") || p.includes("."));
      if (pathPart) cleanedPath = pathPart;
    }
  }
  if (cleanedPath.startsWith("http://") || cleanedPath.startsWith("https://")) {
    return cleanedPath;
  }
  const baseHost = `http://${initialConfig.hostname}:${initialConfig.port}`;
  const context = initialConfig.contextPath ? `/${initialConfig.contextPath}` : "";
  const normalizedPath = cleanedPath.startsWith("/") ? cleanedPath : `/${cleanedPath}`;
  if (context && normalizedPath.startsWith(context)) {
    return `${baseHost}${normalizedPath}`;
  }
  return `${stalker.getBaseUrl()}${normalizedPath}`;
};

class DownloadQueueService {
  private activeJobs = new Set<string>();
  private abortControllers = new Map<string, AbortController>();
  private activeProcesses = new Map<string, ChildProcess>();
  private jobOrigins = new Map<string, string>();
  private lastEmitMs = new Map<string, number>();
  private lastDbSaveMs = new Map<string, number>();
  private isPumping = false;

  public async init() {
    await fsp.mkdir(downloadsDir, { recursive: true });
    await fsp.mkdir(tmpRootDir, { recursive: true });

    // Recover any interrupted jobs from an unclean restart
    const [resetCount] = await DownloadJob.update(
      { status: "queued", progress: 0, speedBps: 0 },
      { where: { status: { [Op.in]: ["downloading", "muxing"] } } }
    );
    if (resetCount > 0) {
      logger.info(`[DownloadQueue] Re-queued ${resetCount} interrupted download job(s).`);
    }

    // Clean orphaned tmp folders
    try {
      const entries = await fsp.readdir(tmpRootDir);
      for (const entry of entries) {
        await fsp.rm(path.join(tmpRootDir, entry), { recursive: true, force: true });
      }
    } catch {
      // Ignore
    }

    await this.cleanupExpiredAndDiskSpace();
    this.pumpQueue();
  }

  public signDownloadToken(jobId: string, expiresAtMs: number): string {
    const exp = Math.floor(expiresAtMs / 1000);
    const sig = crypto
      .createHmac("sha256", getSigningSecret())
      .update(`${jobId}:${exp}`)
      .digest("base64url");
    return `${exp}.${sig}`;
  }

  public verifyDownloadToken(jobId: string, token: string): boolean {
    try {
      const parts = token.split(".");
      if (parts.length !== 2) return false;
      const [expStr, sig] = parts;
      const exp = Number(expStr);
      if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
        return false;
      }
      const expectedSig = crypto
        .createHmac("sha256", getSigningSecret())
        .update(`${jobId}:${exp}`)
        .digest("base64url");
      const a = Buffer.from(sig);
      const b = Buffer.from(expectedSig);
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  public getSignedDownloadPath(job: DownloadJob): string | null {
    if (job.status !== "ready" || !job.filePath) return null;
    const expMs = job.expiresAt
      ? new Date(job.expiresAt).getTime()
      : Date.now() + DOWNLOAD_TTL_MS;
    const token = this.signDownloadToken(job.id, expMs);
    return `/api/v2/downloads/${encodeURIComponent(job.id)}/file?token=${encodeURIComponent(token)}`;
  }

  public serializeJob(job: DownloadJob): SerializedDownloadJob {
    return {
      id: job.id,
      userId: job.userId ?? null,
      title: job.title,
      mediaId: job.mediaId ?? null,
      isSeries: Boolean(job.isSeries),
      series: job.series ?? null,
      status: job.status,
      progress: Number(job.progress || 0),
      downloadedSegments: Number(job.downloadedSegments || 0),
      totalSegments: Number(job.totalSegments || 0),
      downloadedBytes: Number(job.downloadedBytes || 0),
      totalBytes: job.totalBytes !== null && job.totalBytes !== undefined ? Number(job.totalBytes) : null,
      speedBps: Number(job.speedBps || 0),
      fileName: job.fileName ?? null,
      fileSize: job.fileSize !== null && job.fileSize !== undefined ? Number(job.fileSize) : null,
      error: job.error ?? null,
      signedUrl: this.getSignedDownloadPath(job),
      expiresAt: job.expiresAt ? new Date(job.expiresAt).toISOString() : null,
      completedAt: job.completedAt ? new Date(job.completedAt).toISOString() : null,
      createdAt: job.createdAt ? new Date(job.createdAt).toISOString() : new Date().toISOString(),
      updatedAt: job.updatedAt ? new Date(job.updatedAt).toISOString() : new Date().toISOString(),
    };
  }

  private emitProgress(job: DownloadJob, force = false) {
    const now = Date.now();
    const last = this.lastEmitMs.get(job.id) || 0;
    if (!force && now - last < 450) return;
    this.lastEmitMs.set(job.id, now);
    socketService.broadcastDownloadProgress(this.serializeJob(job));
  }

  private async persistProgress(job: DownloadJob, force = false) {
    const now = Date.now();
    const last = this.lastDbSaveMs.get(job.id) || 0;
    if (!force && now - last < 2000) return;
    this.lastDbSaveMs.set(job.id, now);
    await job.save().catch(() => {});
  }

  public async enqueue(input: EnqueueDownloadInput): Promise<{ job: SerializedDownloadJob; deduplicated: boolean }> {
    const cleanTitle = sanitizeFilename(input.title || "Download", input.mediaId || "media");

    // Deduplicate if user already has an active or ready non-expired job for the same item
    const whereMatch: any = {
      userId: input.userId ?? null,
      status: { [Op.in]: ["queued", "downloading", "muxing", "ready"] },
    };
    if (input.mediaId) {
      whereMatch.mediaId = String(input.mediaId);
      whereMatch.isSeries = Boolean(input.isSeries);
      if (input.series) whereMatch.series = String(input.series);
    } else if (input.pathParam) {
      whereMatch.pathParam = input.pathParam;
    }

    const existing = await DownloadJob.findOne({
      where: whereMatch,
      order: [["createdAt", "DESC"]],
    });

    if (existing) {
      if (existing.status === "ready") {
        const notExpired = !existing.expiresAt || new Date(existing.expiresAt).getTime() > Date.now();
        const fileExists = existing.filePath && fs.existsSync(existing.filePath);
        if (notExpired && fileExists) {
          return { job: this.serializeJob(existing), deduplicated: true };
        }
      } else {
        return { job: this.serializeJob(existing), deduplicated: true };
      }
    }

    const jobId = uuidv4();
    if (input.publicOrigin) {
      this.jobOrigins.set(jobId, input.publicOrigin);
    }

    const job = await DownloadJob.create({
      id: jobId,
      userId: input.userId ?? null,
      userEmail: input.userEmail ?? null,
      title: cleanTitle,
      mediaId: input.mediaId ? String(input.mediaId) : null,
      isSeries: Boolean(input.isSeries),
      series: input.series ? String(input.series) : null,
      cmd: input.cmd ?? null,
      pathParam: input.pathParam ?? null,
      status: "queued",
      progress: 0,
      downloadedSegments: 0,
      totalSegments: 0,
      downloadedBytes: 0,
      speedBps: 0,
    });

    this.emitProgress(job, true);
    this.pumpQueue();
    return { job: this.serializeJob(job), deduplicated: false };
  }

  public async listJobs(userId: number | null, isAdmin: boolean): Promise<SerializedDownloadJob[]> {
    const where: any = isAdmin || userId === null ? {} : { userId };
    const rows = await DownloadJob.findAll({
      where,
      order: [["createdAt", "DESC"]],
      limit: 30,
    });
    return rows.map((r) => this.serializeJob(r));
  }

  public async getJob(jobId: string): Promise<DownloadJob | null> {
    return DownloadJob.findByPk(jobId);
  }

  public async cancelOrDeleteJob(jobId: string, userId: number | null, isAdmin: boolean): Promise<boolean> {
    const job = await DownloadJob.findByPk(jobId);
    if (!job) return false;
    if (!isAdmin && job.userId !== null && userId !== null && job.userId !== userId) {
      return false;
    }

    const controller = this.abortControllers.get(jobId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(jobId);
    }

    const proc = this.activeProcesses.get(jobId);
    if (proc && !proc.killed) {
      proc.kill("SIGKILL");
      this.activeProcesses.delete(jobId);
    }

    if (job.filePath) {
      await fsp.rm(job.filePath, { force: true }).catch(() => {});
    }
    await fsp.rm(path.join(tmpRootDir, jobId), { recursive: true, force: true }).catch(() => {});

    await job.destroy();
    socketService.broadcastDownloadProgress({ id: jobId, deleted: true });
    return true;
  }

  private async pumpQueue() {
    if (this.isPumping) return;
    this.isPumping = true;
    try {
      while (this.activeJobs.size < MAX_CONCURRENT_JOBS) {
        const nextJob = await DownloadJob.findOne({
          where: {
            status: "queued",
            id: { [Op.notIn]: Array.from(this.activeJobs) },
          },
          order: [["createdAt", "ASC"]],
        });
        if (!nextJob) break;

        this.activeJobs.add(nextJob.id);
        this.runJob(nextJob).finally(() => {
          this.activeJobs.delete(nextJob.id);
          this.abortControllers.delete(nextJob.id);
          this.activeProcesses.delete(nextJob.id);
          this.lastEmitMs.delete(nextJob.id);
          this.lastDbSaveMs.delete(nextJob.id);
          this.pumpQueue();
        });
      }
    } finally {
      this.isPumping = false;
    }
  }

  private async resolveStreamTarget(job: DownloadJob): Promise<{
    url: string;
    headers: Record<string, string>;
    isHls: boolean;
  }> {
    const provider = serverManager.getProvider();
    const id = job.mediaId;
    const isSeriesBool = Boolean(job.isSeries);
    const series = job.series || "0";
    const cmd = job.cmd || undefined;
    const pathParam = job.pathParam || undefined;

    const probeTarget = async (
      targetUrl: string,
      headers: Record<string, string>
    ): Promise<{ ok: boolean; isHls: boolean }> => {
      const streamHeaders: Record<string, string> = {
        "User-Agent": "VLC/3.0.16 LibVLC/3.0.16",
        Accept: "*/*",
        ...headers,
      };
      const isHls =
        targetUrl.toLowerCase().includes(".m3u8") ||
        targetUrl.toLowerCase().includes("index.m3u8");
      if (isHls) {
        try {
          const res = await httpClient.get(targetUrl, {
            headers: streamHeaders,
            responseType: "text",
            timeout: 8000,
            validateStatus: () => true,
            skipRetry: true,
          } as any);
          return {
            ok: res.status < 400 && typeof res.data === "string" && res.data.includes("#EXTM3U"),
            isHls: true,
          };
        } catch {
          return { ok: false, isHls: true };
        }
      }

      try {
        const res = await httpClient.get(targetUrl, {
          headers: streamHeaders,
          responseType: "stream",
          maxRedirects: 5,
          timeout: 10000,
          validateStatus: () => true,
          skipRetry: true,
        } as any);
        const finalUrl =
          res.request?.res?.responseUrl ||
          res.request?._redirectable?._currentUrl ||
          targetUrl;
        const ct = String(res.headers?.["content-type"] || "").toLowerCase();
        const redirectedToHls =
          finalUrl.toLowerCase().includes(".m3u8") ||
          ct.includes("mpegurl");
        res.data?.destroy?.();
        if (res.status >= 400 || ct.includes("text/html")) {
          return { ok: false, isHls: redirectedToHls };
        }
        return { ok: true, isHls: redirectedToHls };
      } catch {
        return { ok: false, isHls: false };
      }
    };

    if (id) {
      if (initialConfig.providerType === "stalker") {
        const stalker = provider as any;
        let token = stalker.cache.get("auth_token");
        if (!token) token = await stalker.getToken(false);
        const portalConfig = stalker._getAxiosRequestConfig({}, token || "");
        const isPortalUrl = (u: string) =>
          u.startsWith(stalker.getBaseUrl()) || u.includes("get_download_link.php");

        const tryResolveWith = async (
          lp: { series: string; id: number; cmd?: string },
          downloadFlag: number
        ) => {
          if (isSeriesBool) {
            const sRes = await stalker
              .getSeriesLink({ ...lp, download: downloadFlag })
              .catch(() => null);
            const sUrl = sRes?.js?.cmd || sRes?.cmd;
            if (sUrl && !String(sUrl).includes("nothing_to_play") && sRes?.js?.error !== "nothing_to_play") {
              return resolveStalkerUrl(stalker, sUrl);
            }
          }
          const mRes = await stalker
            .getMovieLink({ ...lp, download: downloadFlag })
            .catch(() => null);
          const mUrl = mRes?.js?.cmd || mRes?.cmd;
          if (mUrl && !String(mUrl).includes("nothing_to_play") && mRes?.js?.error !== "nothing_to_play") {
            return resolveStalkerUrl(stalker, mUrl);
          }
          return "";
        };

        const attempt = async (lp: { series: string; id: number; cmd?: string }) => {
          for (const flag of [1, 0]) {
            const url = await tryResolveWith(lp, flag);
            if (!url) {
              logger.warn(`[DownloadQueue] tryResolveWith returned empty (id=${lp.id}, series=${lp.series}, isSeries=${isSeriesBool}, download=${flag}, cmd=${lp.cmd || ""})`);
              continue;
            }
            const headers = isPortalUrl(url)
              ? ((portalConfig.headers as Record<string, string>) || {})
              : {};
            const probe = await probeTarget(url, headers);
            if (probe.ok) {
              logger.info(`[DownloadQueue] Resolved stream (id=${lp.id}, download=${flag}, isHls=${probe.isHls})`);
              return {
                url,
                headers: { "User-Agent": "VLC/3.0.16 LibVLC/3.0.16", Accept: "*/*", ...headers },
                isHls: probe.isHls,
              };
            }
            logger.warn(`[DownloadQueue] Probe failed (id=${lp.id}, download=${flag}, url=${url})`);
          }
          return null;
        };

        const direct = await attempt({ series, id: Number(id), cmd });
        if (direct) return direct;

        try {
          const childRes = await stalker.getMovies({
            category: "*",
            page: 1,
            movieId: Number(id),
            seasonId: 0,
            episodeId: 0,
            search: "",
          });
          const childItem = childRes?.js?.data?.[0];
          if (childItem?.id && String(childItem.id) !== String(id)) {
            const childResolved = await attempt({
              series,
              id: Number(childItem.id),
              cmd: childItem.cmd || cmd,
            });
            if (childResolved) return childResolved;
          }
        } catch {
          // Ignore drilldown failure
        }

        throw new Error("Failed to resolve stream link for download");
      } else {
        let playUrl = "";
        if (pathParam && pathParam.startsWith("/")) {
          playUrl = `http://${initialConfig.hostname}:${initialConfig.port}${pathParam}`;
        } else if (pathParam) {
          playUrl = pathParam;
        } else if (cmd) {
          playUrl = cmd;
        } else {
          const linkRes = isSeriesBool
            ? await provider.getSeriesLink({ series, id: Number(id), download: 1, cmd }).catch(() => null)
            : await provider.getMovieLink({ series, id: Number(id), download: 1, cmd }).catch(() => null);
          playUrl = linkRes?.js?.cmd || linkRes?.cmd || "";
        }
        if (!playUrl) throw new Error("Failed to resolve stream URL");
        const headers = { "User-Agent": "VLC/3.0.16 LibVLC/3.0.16", Accept: "*/*" };
        const probe = await probeTarget(playUrl, headers);
        if (!probe.ok) throw new Error("Resolved stream URL is unreachable");
        return { url: playUrl, headers, isHls: probe.isHls };
      }
    }

    if (!pathParam) throw new Error("Missing path or mediaId");
    let targetUrl = pathParam;
    let headers: Record<string, string> = { "User-Agent": "VLC/3.0.16 LibVLC/3.0.16", Accept: "*/*" };
    if (initialConfig.providerType === "stalker") {
      const stalker = provider as any;
      let token = stalker.cache.get("auth_token");
      if (!token) token = await stalker.getToken(false);
      targetUrl = resolveStalkerUrl(stalker, pathParam);
      if (targetUrl.startsWith(stalker.getBaseUrl())) {
        const config = stalker._getAxiosRequestConfig({}, token || "");
        headers = { ...headers, ...((config.headers as Record<string, string>) || {}) };
      }
    } else if (pathParam.startsWith("/")) {
      targetUrl = `http://${initialConfig.hostname}:${initialConfig.port}${pathParam}`;
    }
    const probe = await probeTarget(targetUrl, headers);
    if (!probe.ok) throw new Error("Stream URL unreachable");
    return { url: targetUrl, headers, isHls: probe.isHls };
  }

  private async runJob(job: DownloadJob) {
    const controller = new AbortController();
    this.abortControllers.set(job.id, controller);
    const jobTmpDir = path.join(tmpRootDir, job.id);

    try {
      job.status = "downloading";
      job.progress = 0;
      job.error = null;
      await job.save();
      this.emitProgress(job, true);

      const target = await this.resolveStreamTarget(job);
      if (controller.signal.aborted) throw new Error("Cancelled");

      await fsp.mkdir(downloadsDir, { recursive: true });
      const baseName = sanitizeFilename(job.title, job.id);
      let finalFileName = `${baseName}.mkv`;
      let finalFilePath = path.join(downloadsDir, `${job.id}.mkv`);

      if (target.isHls) {
        await fsp.mkdir(jobTmpDir, { recursive: true });
        await this.downloadAndMuxHls(job, target.url, target.headers, jobTmpDir, finalFilePath, controller.signal);
      } else {
        const ext = pickExtFromUrl(target.url);
        finalFileName = `${baseName}${ext}`;
        finalFilePath = path.join(downloadsDir, `${job.id}${ext}`);
        await this.downloadDirectFile(job, target.url, target.headers, finalFilePath, controller.signal);
      }

      if (controller.signal.aborted) {
        await fsp.rm(finalFilePath, { force: true }).catch(() => {});
        throw new Error("Cancelled");
      }

      const stat = await fsp.stat(finalFilePath);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + DOWNLOAD_TTL_MS);

      job.status = "ready";
      job.progress = 100;
      job.speedBps = 0;
      job.filePath = finalFilePath;
      job.fileName = finalFileName;
      job.fileSize = stat.size;
      job.completedAt = now;
      job.expiresAt = expiresAt;
      await job.save();
      this.emitProgress(job, true);

      const signedPath = this.getSignedDownloadPath(job) || "";
      logger.info(`[DownloadQueue] Job ${job.id} ready (${finalFileName}, ${stat.size} bytes)`);

      await notificationService
        .create({
          userId: job.userId,
          type: "success",
          title: "Download Ready",
          message: `${job.title} is ready to download.`,
          meta: {
            action: "download_ready",
            jobId: job.id,
            downloadUrl: signedPath,
            fileName: finalFileName,
            fileSize: stat.size,
          },
        })
        .catch(() => {});

      const recipient = job.userEmail || process.env.ADMIN_EMAIL || "";
      if (recipient && signedPath) {
        const origin =
          process.env.PUBLIC_URL ||
          process.env.APP_URL ||
          this.jobOrigins.get(job.id) ||
          "";
        const fullUrl = origin ? `${origin.replace(/\/$/, "")}${signedPath}` : signedPath;
        sendDownloadReadyEmail({
          to: recipient,
          title: job.title,
          fileName: finalFileName,
          fileSize: stat.size,
          downloadUrl: fullUrl,
          expiresAt,
        }).catch(() => {});
      }
    } catch (err: any) {
      if (controller.signal.aborted) {
        logger.info(`[DownloadQueue] Job ${job.id} cancelled.`);
        return;
      }
      const message = err?.message || "Download failed";
      logger.error(`[DownloadQueue] Job ${job.id} failed: ${message}`);
      try {
        const fresh = await DownloadJob.findByPk(job.id);
        if (fresh) {
          fresh.status = "failed";
          fresh.speedBps = 0;
          fresh.error = message;
          await fresh.save();
          this.emitProgress(fresh, true);
        }
      } catch {
        // Ignore if deleted
      }
    } finally {
      this.jobOrigins.delete(job.id);
      await fsp.rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async downloadAndMuxHls(
    job: DownloadJob,
    playlistUrl: string,
    headers: Record<string, string>,
    jobTmpDir: string,
    finalFilePath: string,
    signal: AbortSignal
  ) {
    let mediaUrl = playlistUrl;
    let playlistRes = await httpClient.get(mediaUrl, {
      headers,
      responseType: "text",
      timeout: 15000,
      maxRedirects: 5,
      signal,
      skipRetry: true,
    } as any);
    mediaUrl =
      playlistRes.request?.res?.responseUrl ||
      playlistRes.request?._redirectable?._currentUrl ||
      mediaUrl;
    let playlistText = String(playlistRes.data || "");

    // Handle master playlist by picking the highest bandwidth variant
    if (playlistText.includes("#EXT-X-STREAM-INF")) {
      const lines = playlistText.split(/\r?\n/);
      let bestBw = -1;
      let bestVariant = "";
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith("#EXT-X-STREAM-INF")) {
          const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
          const bw = bwMatch ? Number(bwMatch[1]) : 0;
          for (let j = i + 1; j < lines.length; j++) {
            const next = lines[j].trim();
            if (!next || next.startsWith("#")) continue;
            if (bw >= bestBw) {
              bestBw = bw;
              bestVariant = new URL(next, mediaUrl).toString();
            }
            break;
          }
        }
      }
      if (bestVariant) {
        mediaUrl = bestVariant;
        playlistRes = await httpClient.get(mediaUrl, {
          headers,
          responseType: "text",
          timeout: 15000,
          maxRedirects: 5,
          signal,
          skipRetry: true,
        } as any);
        mediaUrl =
          playlistRes.request?.res?.responseUrl ||
          playlistRes.request?._redirectable?._currentUrl ||
          mediaUrl;
        playlistText = String(playlistRes.data || "");
      }
    }

    // If encrypted (#EXT-X-KEY with METHOD != NONE), let ffmpeg handle it directly
    const hasEncryption = /#EXT-X-KEY:(?!.*METHOD=NONE)/i.test(playlistText);
    if (hasEncryption) {
      await this.runFfmpegDirect(job, mediaUrl, headers, finalFilePath, signal);
      return;
    }

    const lines = playlistText.split(/\r?\n/);
    interface SegmentEntry {
      url: string;
      localName: string;
      extinf: string;
      discontinuity: boolean;
    }

    let initUri: string | null = null;
    let targetDuration = "10";
    const segments: SegmentEntry[] = [];
    let pendingExtinf = "#EXTINF:10.0,";
    let pendingDiscontinuity = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("#EXT-X-TARGETDURATION:")) {
        targetDuration = line.split(":")[1] || "10";
      } else if (line.startsWith("#EXT-X-MAP:")) {
        const m = line.match(/URI="([^"]+)"/i);
        if (m?.[1]) {
          initUri = new URL(m[1], mediaUrl).toString();
        }
      } else if (line.startsWith("#EXT-X-DISCONTINUITY")) {
        pendingDiscontinuity = true;
      } else if (line.startsWith("#EXTINF:")) {
        pendingExtinf = line;
      } else if (!line.startsWith("#")) {
        const idx = segments.length;
        const ext = line.split("?")[0].toLowerCase().endsWith(".m4s") ? ".m4s" : ".ts";
        segments.push({
          url: new URL(line, mediaUrl).toString(),
          localName: `seg_${String(idx).padStart(6, "0")}${ext}`,
          extinf: pendingExtinf,
          discontinuity: pendingDiscontinuity,
        });
        pendingDiscontinuity = false;
      }
    }

    if (segments.length === 0) {
      throw new Error("No media segments found in HLS playlist");
    }

    job.totalSegments = segments.length;
    job.downloadedSegments = 0;
    job.downloadedBytes = 0;
    await job.save();
    this.emitProgress(job, true);

    const isMpegTs = !initUri && !segments.some((s) => s.localName.endsWith(".m4s"));
    if (isMpegTs) {
      await this.streamMuxMpegTsOnTheFly(job, segments, headers, finalFilePath, signal);
      return;
    }

    if (initUri) {
      await this.fetchSegmentToFile(initUri, headers, path.join(jobTmpDir, "init.mp4"), signal);
    }

    const limit = pLimit(SEGMENT_CONCURRENCY);
    const startTime = Date.now();
    let completedSegments = 0;
    let totalBytes = 0;

    await Promise.all(
      segments.map((seg) =>
        limit(async () => {
          if (signal.aborted) throw new Error("Cancelled");
          const destPath = path.join(jobTmpDir, seg.localName);
          const bytes = await this.fetchSegmentWithRetry(seg.url, headers, destPath, signal, 2);
          completedSegments++;
          totalBytes += bytes;
          const elapsedSec = Math.max(0.25, (Date.now() - startTime) / 1000);
          job.downloadedSegments = completedSegments;
          job.downloadedBytes = totalBytes;
          job.speedBps = Math.round(totalBytes / elapsedSec);
          job.progress = Math.min(90, Math.round((completedSegments / segments.length) * 90));
          this.emitProgress(job);
          await this.persistProgress(job);
        })
      )
    );

    if (signal.aborted) throw new Error("Cancelled");

    // Write local m3u8 so ffmpeg preserves init map, discontinuities, and timestamps
    const localM3u8Lines = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      `#EXT-X-TARGETDURATION:${targetDuration}`,
      "#EXT-X-MEDIA-SEQUENCE:0",
      "#EXT-X-PLAYLIST-TYPE:VOD",
    ];
    if (initUri) {
      localM3u8Lines.push('#EXT-X-MAP:URI="init.mp4"');
    }
    for (const seg of segments) {
      if (seg.discontinuity) localM3u8Lines.push("#EXT-X-DISCONTINUITY");
      localM3u8Lines.push(seg.extinf);
      localM3u8Lines.push(seg.localName);
    }
    localM3u8Lines.push("#EXT-X-ENDLIST");

    const localM3u8Path = path.join(jobTmpDir, "local.m3u8");
    await fsp.writeFile(localM3u8Path, localM3u8Lines.join("\n"), "utf8");

    job.status = "muxing";
    job.progress = 92;
    job.speedBps = 0;
    await job.save();
    this.emitProgress(job, true);

    await this.spawnFfmpeg(
      job.id,
      [
        "-y",
        "-loglevel",
        "warning",
        "-allowed_extensions",
        "ALL",
        "-i",
        localM3u8Path,
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-map",
        "0:s?",
        "-c",
        "copy",
        finalFilePath,
      ],
      signal
    );
  }

  private async streamMuxMpegTsOnTheFly(
    job: DownloadJob,
    segments: Array<{ url: string }>,
    headers: Record<string, string>,
    finalFilePath: string,
    signal: AbortSignal
  ) {
    const ff = spawn("ffmpeg", [
      "-y",
      "-loglevel",
      "warning",
      "-f",
      "mpegts",
      "-i",
      "pipe:0",
      "-map",
      "0:v:0",
      "-map",
      "0:a?",
      "-map",
      "0:s?",
      "-c",
      "copy",
      finalFilePath,
    ]);
    this.activeProcesses.set(job.id, ff);

    const stderrChunks: string[] = [];
    ff.stderr.on("data", (d) => {
      const msg = d.toString().trim();
      if (msg) stderrChunks.push(msg);
    });

    const ffmpegExitPromise = new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        if (!ff.killed) ff.kill("SIGKILL");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      ff.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      ff.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new Error("Cancelled"));
        } else if (code === 0) {
          resolve();
        } else {
          reject(new Error(`ffmpeg exited with code ${code}: ${stderrChunks.slice(-3).join(" | ")}`));
        }
      });
    });

    const MAX_LOOKAHEAD = 15;
    const completedBuffers = new Map<number, Buffer>();
    let nextWriteIndex = 0;
    let completedCount = 0;
    let totalBytes = 0;
    const startTime = Date.now();
    let writeChain = Promise.resolve();
    let lookaheadWaiters: Array<() => void> = [];

    const notifyWaiters = () => {
      const waiters = lookaheadWaiters;
      lookaheadWaiters = [];
      for (const w of waiters) w();
    };

    const flushSequential = async () => {
      while (completedBuffers.has(nextWriteIndex)) {
        const buf = completedBuffers.get(nextWriteIndex)!;
        completedBuffers.delete(nextWriteIndex);
        nextWriteIndex++;
        notifyWaiters();

        if (signal.aborted || ff.killed) return;
        const canContinue = ff.stdin.write(buf);
        if (!canContinue) {
          await new Promise<void>((resolve) => {
            ff.stdin.once("drain", resolve);
          });
        }
      }
    };

    const limit = pLimit(SEGMENT_CONCURRENCY);
    try {
      await Promise.all(
        segments.map((seg, idx) =>
          limit(async () => {
            while (idx - nextWriteIndex >= MAX_LOOKAHEAD && !signal.aborted && !ff.killed) {
              await new Promise<void>((resolve) => lookaheadWaiters.push(resolve));
            }
            if (signal.aborted || ff.killed) throw new Error("Cancelled");

            const buf = await this.fetchSegmentBufferWithRetry(seg.url, headers, signal, 2);
            completedBuffers.set(idx, buf);
            completedCount++;
            totalBytes += buf.length;

            const elapsedSec = Math.max(0.25, (Date.now() - startTime) / 1000);
            job.downloadedSegments = completedCount;
            job.downloadedBytes = totalBytes;
            job.speedBps = Math.round(totalBytes / elapsedSec);
            job.progress = Math.min(99, Math.round((completedCount / segments.length) * 99));
            this.emitProgress(job);
            this.persistProgress(job).catch(() => {});

            writeChain = writeChain.then(flushSequential);
            await writeChain;
          })
        )
      );

      await writeChain;
      if (!signal.aborted && !ff.killed) {
        ff.stdin.end();
      }
      await ffmpegExitPromise;
    } catch (err) {
      notifyWaiters();
      if (!ff.killed) ff.kill("SIGKILL");
      await ffmpegExitPromise.catch(() => {});
      throw err;
    }
  }

  private async fetchSegmentBufferWithRetry(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    retries: number
  ): Promise<Buffer> {
    let lastErr: any;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal.aborted) throw new Error("Cancelled");
      try {
        const res = await httpClient.get(url, {
          headers,
          responseType: "arraybuffer",
          timeout: 30000,
          signal,
          skipRetry: true,
        } as any);
        if (res.status >= 400) {
          let pathInfo = "";
          try {
            pathInfo = ` (${new URL(url).pathname})`;
          } catch {
            // Ignore
          }
          throw new Error(`Segment HTTP ${res.status}${pathInfo}`);
        }
        return Buffer.from(res.data);
      } catch (err) {
        lastErr = err;
        if (signal.aborted) throw err;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
    }
    throw lastErr;
  }

  private async fetchSegmentWithRetry(
    url: string,
    headers: Record<string, string>,
    destPath: string,
    signal: AbortSignal,
    retries: number
  ): Promise<number> {
    let lastErr: any;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal.aborted) throw new Error("Cancelled");
      try {
        return await this.fetchSegmentToFile(url, headers, destPath, signal);
      } catch (err) {
        lastErr = err;
        if (signal.aborted) throw err;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
    }
    throw lastErr;
  }

  private async fetchSegmentToFile(
    url: string,
    headers: Record<string, string>,
    destPath: string,
    signal: AbortSignal
  ): Promise<number> {
    const res = await httpClient.get(url, {
      headers,
      responseType: "arraybuffer",
      timeout: 30000,
      signal,
      skipRetry: true,
    } as any);
    if (res.status >= 400) {
      let pathInfo = "";
      try {
        pathInfo = ` (${new URL(url).pathname})`;
      } catch {
        // Ignore
      }
      throw new Error(`Segment HTTP ${res.status}${pathInfo}`);
    }
    const buf = Buffer.from(res.data);
    await fsp.writeFile(destPath, buf);
    return buf.length;
  }

  private async runFfmpegDirect(
    job: DownloadJob,
    url: string,
    headers: Record<string, string>,
    finalFilePath: string,
    signal: AbortSignal
  ) {
    const headerLines = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n");
    await this.spawnFfmpeg(
      job.id,
      [
        "-y",
        "-loglevel",
        "warning",
        "-user_agent",
        headers["User-Agent"] || "VLC/3.0.16 LibVLC/3.0.16",
        "-headers",
        `${headerLines}\r\n`,
        "-i",
        url,
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-map",
        "0:s?",
        "-c",
        "copy",
        finalFilePath,
      ],
      signal
    );
  }

  private spawnFfmpeg(jobId: string, args: string[], signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const ff = spawn("ffmpeg", args);
      this.activeProcesses.set(jobId, ff);

      const stderrChunks: string[] = [];
      ff.stderr.on("data", (d) => {
        const msg = d.toString().trim();
        if (msg) stderrChunks.push(msg);
      });

      const onAbort = () => {
        if (!ff.killed) ff.kill("SIGKILL");
      };
      signal.addEventListener("abort", onAbort, { once: true });

      ff.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      ff.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new Error("Cancelled"));
        } else if (code === 0) {
          resolve();
        } else {
          reject(new Error(`ffmpeg exited with code ${code}: ${stderrChunks.slice(-3).join(" | ")}`));
        }
      });
    });
  }

  private async downloadDirectFile(
    job: DownloadJob,
    url: string,
    headers: Record<string, string>,
    finalFilePath: string,
    signal: AbortSignal
  ) {
    const res = await httpClient.get(url, {
      headers,
      responseType: "stream",
      maxRedirects: 5,
      timeout: 0,
      signal,
      skipRetry: true,
    } as any);

    if (res.status >= 400) {
      res.data?.destroy?.();
      throw new Error(`Upstream returned ${res.status}`);
    }

    const totalBytes = Number(res.headers["content-length"] || 0) || null;
    job.totalBytes = totalBytes;
    await job.save();

    const writer = fs.createWriteStream(finalFilePath);
    const startTime = Date.now();
    let downloadedBytes = 0;

    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        res.data?.destroy?.();
        writer.destroy();
        reject(new Error("Cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      res.data.on("data", (chunk: Buffer) => {
        downloadedBytes += chunk.length;
        const elapsedSec = Math.max(0.25, (Date.now() - startTime) / 1000);
        job.downloadedBytes = downloadedBytes;
        job.speedBps = Math.round(downloadedBytes / elapsedSec);
        if (totalBytes && totalBytes > 0) {
          job.progress = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100));
        }
        this.emitProgress(job);
        this.persistProgress(job).catch(() => {});
      });

      res.data.on("error", (err: any) => {
        signal.removeEventListener("abort", onAbort);
        writer.destroy();
        reject(err);
      });

      writer.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      writer.on("finish", () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });

      res.data.pipe(writer);
    });
  }

  public async cleanupExpiredAndDiskSpace() {
    try {
      const now = new Date();
      // 1. Expire past-TTL ready jobs or jobs whose files are missing
      const readyJobs = await DownloadJob.findAll({
        where: { status: "ready" },
        order: [["completedAt", "ASC"]],
      });

      const activeReady: Array<{ job: DownloadJob; size: number }> = [];
      let totalUsedBytes = 0;

      for (const job of readyJobs) {
        const isExpired = job.expiresAt && new Date(job.expiresAt) <= now;
        const fileMissing = !job.filePath || !fs.existsSync(job.filePath);
        if (isExpired || fileMissing) {
          if (job.filePath) {
            await fsp.rm(job.filePath, { force: true }).catch(() => {});
          }
          job.status = "expired";
          job.filePath = null;
          await job.save();
          this.emitProgress(job, true);
        } else {
          const size = Number(job.fileSize || 0);
          totalUsedBytes += size;
          activeReady.push({ job, size });
        }
      }

      // 2. Enforce max disk cap & minimum free space
      let freeBytes = Number.MAX_SAFE_INTEGER;
      try {
        const stats = await (fsp as any).statfs?.(downloadsDir);
        if (stats && typeof stats.bavail === "number" && typeof stats.bsize === "number") {
          freeBytes = stats.bavail * stats.bsize;
        }
      } catch {
        // Ignore on platforms without statfs
      }

      for (const item of activeReady) {
        if (totalUsedBytes <= MAX_DOWNLOADS_DISK_BYTES && freeBytes >= MIN_FREE_DISK_BYTES) {
          break;
        }
        if (item.job.filePath) {
          await fsp.rm(item.job.filePath, { force: true }).catch(() => {});
        }
        item.job.status = "expired";
        item.job.filePath = null;
        await item.job.save();
        this.emitProgress(item.job, true);
        totalUsedBytes -= item.size;
        freeBytes += item.size;
        logger.info(`[DownloadQueue] Evicted ${item.job.id} (${item.job.title}) for disk space.`);
      }

      // 3. Prune expired/failed DB records older than 7 days
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      await DownloadJob.destroy({
        where: {
          status: { [Op.in]: ["expired", "failed"] },
          updatedAt: { [Op.lt]: sevenDaysAgo },
        },
      });
    } catch (err) {
      logger.warn(`[DownloadQueue] Cleanup error: ${err}`);
    }
  }
}

export const downloadQueueService = new DownloadQueueService();
