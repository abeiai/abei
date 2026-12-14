import { creatorAssetId, readCreatorAssetReference } from "../creator/creator-assets.service.js";
import { pictureBookStorageSource } from "../creator/creator-media.service.js";
import { publishedAlbumRevisionWhere } from "../courses/album-sharing.js";
import { readFile, stat } from "node:fs/promises";
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { getPrismaClient, type Prisma } from "@xueleai/database";
import { AudioService } from "../audio/audio.service.js";
import { MediaService } from "../media/media.service.js";
import { exportEdition, libraryExportVersion, queuePictureBookExports } from "./picture-book-export.js";
import { playbackFromSnapshot } from "./picture-book-playback.js";
import { renderPictureBook } from "./picture-book-render.js";
import { PictureBookSubmissionService } from "./picture-book-submission.service.js";

const leaseMs = 5 * 60_000;

@Injectable()
export class PictureBookExportWorker implements OnModuleInit, OnModuleDestroy {
  private readonly prisma = getPrismaClient();
  private readonly logger = new Logger(PictureBookExportWorker.name);
  private timer?: NodeJS.Timeout;
  private work?: Promise<void>;
  private nextScan = 0;

  constructor(
    @Inject(PictureBookSubmissionService) private readonly submissions: PictureBookSubmissionService,
    @Inject(MediaService) private readonly media: MediaService,
    @Inject(AudioService) private readonly audio: AudioService
  ) {}

  onModuleInit() {
    if (process.env.NODE_TEST_CONTEXT || process.env.PICTURE_BOOK_EXPORT_WORKER_ENABLED === "0") return;
    this.timer = setInterval(() => {
      if (this.work) return;
      this.work = this.processNext().catch(() => this.logger.error("绘本下载任务调度失败"))
        .finally(() => { this.work = undefined; });
    }, 3000);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.work;
  }

  // Idle-time catch-up also covers books approved before this feature or imported from another site.
  private async discover() {
    this.nextScan = Date.now() + 60_000;
    const rows = await this.prisma.$queryRaw<Array<{ pictureBookId: string; hash: string; snapshot: Prisma.JsonValue }>>`
      SELECT * FROM (
        SELECT "pictureBookId", "publishedHash" || '-v' || "publishedVersion" AS hash, "publishedSnapshot" AS snapshot
        FROM picture_book_submissions WHERE "publishedAt" IS NOT NULL AND "publishedCoverUrl" IS NOT NULL
          AND "publishedHash" IS NOT NULL AND "publishedSnapshot" IS NOT NULL
        UNION ALL
        SELECT i."pictureBookId", COALESCE(i."pinnedHash", p."approvedHash"), COALESCE(i."pinnedSnapshot", p."approvedSnapshot")
        FROM course_revision_items i JOIN courses c ON c."approvedRevisionId" = i."revisionId"
          JOIN course_revisions r ON r.id = i."revisionId" JOIN course_material_publications p ON p.id = i."publicationId"
        WHERE c."publishedAt" IS NOT NULL AND r.status = 'APPROVED' AND i."materialType" = 'PICTURE_BOOK'
          AND i."pictureBookId" IS NOT NULL AND (i."pinnedHash" IS NOT NULL OR p."approvedHash" IS NOT NULL)
      ) AS books
      WHERE NOT EXISTS (
        SELECT 1 FROM picture_book_exports e WHERE e."pictureBookId" = books."pictureBookId" AND e."snapshotHash" = books.hash
      ) LIMIT 4`;
    for (const row of rows) {
      try {
        await queuePictureBookExports(this.prisma, row.pictureBookId, row.hash, row.snapshot);
        this.nextScan = 0;
      } catch {
        this.logger.warn(`历史绘本排队失败 ${row.pictureBookId}`);
      }
    }
  }

  private async approvedSnapshot(pictureBookId: string, snapshotHash: string) {
    const submission = await this.prisma.pictureBookSubmission.findFirst({
      where: { pictureBookId, publishedAt: { not: null }, publishedCoverUrl: { not: null } },
      select: { publishedSnapshot: true, publishedHash: true, publishedVersion: true, publishedSourceInfo: true }
    });
    if (submission?.publishedHash && libraryExportVersion(submission.publishedHash, submission.publishedVersion) === snapshotHash) {
      return { snapshot: submission.publishedSnapshot, source: submission.publishedSourceInfo };
    }
    const item = await this.prisma.courseRevisionItem.findFirst({
      where: { pictureBookId, pinnedHash: snapshotHash, revision: publishedAlbumRevisionWhere },
      select: { pinnedSnapshot: true }
    });
    if (item) return { snapshot: item.pinnedSnapshot, source: null };
    const publication = await this.prisma.courseMaterialPublication.findFirst({
      where: { pictureBookId, approvedHash: snapshotHash, materialType: "PICTURE_BOOK", status: "APPROVED" },
      select: { approvedSnapshot: true }
    });
    return { snapshot: publication?.approvedSnapshot, source: null };
  }

  private async readAudio(url: string) {
    if (creatorAssetId(url)) return (await readCreatorAssetReference(url)).buffer;
    const local = /^(?:https?:\/\/[^/?#]+)?\/api\/audio\/files\/([a-zA-Z0-9_-]+\.(?:mp3|wav|ogg|aac|m4a|webm))$/.exec(url);
    if (!local) return (await this.media.readPictureBookStoredAudio(pictureBookStorageSource(url, "audio"))).buffer;
    const file = await this.audio.getLocalAudioFile(local[1]);
    if (!file.mimeType.startsWith("audio/") || (await stat(file.filepath)).size > 20 * 1024 * 1024) {
      throw new Error("绘本语音文件无效");
    }
    return readFile(file.filepath);
  }

  async processNext(id?: string) {
    const job = await this.prisma.pictureBookExport.findFirst({
      where: { id, runAt: { lte: new Date() } }, orderBy: [{ runAt: "asc" }, { id: "asc" }]
    });
    if (!job) {
      if (!id && Date.now() >= this.nextScan) await this.discover();
      return;
    }
    // Claim atomically across API instances. The attempt number fences writes after lease expiry.
    const lease = () => new Date(Date.now() + leaseMs);
    const claim = await this.prisma.pictureBookExport.updateMany({
      where: { id: job.id, attempts: job.attempts, runAt: job.runAt },
      data: { attempts: { increment: 1 }, runAt: lease() }
    });
    if (!claim.count) return;
    const where = { id: job.id, attempts: job.attempts + 1, runAt: { not: null } };
    const update = async (data: Prisma.PictureBookExportUpdateManyMutationInput) => {
      const result = await this.prisma.pictureBookExport.updateMany({ where, data });
      if (!result.count) throw new Error("绘本下载任务已变更");
    };
    const heartbeat = setInterval(() => void update({ runAt: lease() }).catch(() =>
      this.logger.warn(`绘本下载任务续期失败 ${job.id}`)), leaseMs / 3);
    try {
      const { snapshot, source } = await this.approvedSnapshot(job.pictureBookId, job.snapshotHash);
      if (!snapshot) {
        await this.prisma.pictureBookExport.deleteMany({ where });
        return;
      }
      const edition = exportEdition(playbackFromSnapshot(job.pictureBookId, snapshot), job.language, source);
      await renderPictureBook(edition, {
        skipPdf: Boolean(job.pdfKey), skipVideo: Boolean(job.videoKey),
        image: async url => (await this.submissions.readImage(pictureBookStorageSource(url, "image"))).buffer,
        audio: url => this.readAudio(url),
        save: async (format, path) => {
          const key = `picture-book-exports/v1/${job.id}/${job.language}.${format}`;
          await this.media.uploadPictureBookExport(key, path);
          await update(format === "pdf" ? { pdfKey: key } : { videoKey: key });
        }
      });
      await update({ runAt: null });
    } catch (error) {
      const delay = Math.min(6 * 3600_000, 30_000 * 2 ** Math.min(job.attempts, 10));
      await this.prisma.pictureBookExport.updateMany({ where, data: { runAt: new Date(Date.now() + delay) } });
      this.logger.warn(`绘本下载生成失败，等待重试 ${job.id} 第${where.attempts}次 ${error instanceof Error ? error.name : ""}`);
    } finally {
      clearInterval(heartbeat);
    }
  }
}
