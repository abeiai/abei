import { Controller, Get, Header, Inject, Param, Query, Req, StreamableFile } from "@nestjs/common";
import { getPrismaClient } from "@xueleai/database";
import { AuthService } from "../auth/auth.service.js";
import { AppException } from "../common/app-exception.js";
import { MediaService } from "../media/media.service.js";
import { ProfileContextService } from "../profiles/profile-context.service.js";
import { exportEdition, exportLanguages } from "./picture-book-export.js";
import { PictureBookSubmissionService } from "./picture-book-submission.service.js";
import { PictureBookService } from "./picture-book.service.js";

@Controller("picture-books")
export class PictureBookDownloadController {
  private readonly prisma = getPrismaClient();

  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(ProfileContextService) private readonly profiles: ProfileContextService,
    @Inject(PictureBookSubmissionService) private readonly submissions: PictureBookSubmissionService,
    @Inject(PictureBookService) private readonly books: PictureBookService,
    @Inject(MediaService) private readonly media: MediaService
  ) {}

  @Get(":id/download/:format")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async download(@Req() request: unknown, @Param("id") id: string, @Param("format") format: string,
    @Query("language") language: string, @Query("version") version: string, @Query("source") source: string) {
    const user = await this.auth.me(request as never);
    const now = new Date();
    const membership = await this.prisma.membershipPeriod.findFirst({
      where: {
        userId: user.id, startsAt: { lte: now }, endsAt: { gt: now },
        order: { userId: user.id, status: "PAID", amountCny: { gt: 0 } }
      },
      select: { id: true }
    });
    if (!membership) throw new AppException(40302, "下载绘本需要开通付费会员，任意等级均可", 403);
    if ((format !== "pdf" && format !== "mp4") || (source !== "library" && source !== "course") ||
        typeof language !== "string" || typeof version !== "string") {
      throw new AppException(40001, "绘本下载参数无效", 400);
    }
    const book = source === "library" ? await this.submissions.publicBook(id)
      : await this.books.approvedCoursePlayback(await this.profiles.requireSelected(request as never, user.id), id, version);
    if (book.download?.version !== version || !version) throw new AppException(40901, "绘本已更新，请刷新后下载", 409);
    const edition = exportEdition(book, language);
    if (format === "mp4" && !edition.hasAudio) throw new AppException(40401, "该语种暂无配音视频", 404);
    const job = await this.prisma.pictureBookExport.findUnique({
      where: { pictureBookId_snapshotHash_language: { pictureBookId: book.id, snapshotHash: version, language } }
    });
    const key = format === "pdf" ? job?.pdfKey : job?.videoKey;
    const pending = () => new AppException(40902, "文件正在生成，请稍后再试", 409);
    if (!job) {
      // A paid request can bring an older published book forward while the catalogue is backfilled.
      await this.prisma.pictureBookExport.createMany({
        data: exportLanguages(book).map(code => ({ pictureBookId: book.id, snapshotHash: version, language: code,
          ...(code === language ? { runAt: new Date(0) } : {}) })),
        skipDuplicates: true
      });
    }
    if (!job || !key) throw pending();
    const file = await this.media.readPictureBookExport(key).catch(async error => {
      if (!(error instanceof AppException) || error.getStatus() !== 404) throw error;
      // Restore a lost object without re-rendering its healthy sibling.
      await this.prisma.pictureBookExport.updateMany({
        where: { id: job.id, runAt: null },
        data: { runAt: new Date(), ...(format === "pdf" ? { pdfKey: null } : { videoKey: null }) }
      });
      throw pending();
    });
    const title = Array.from(edition.title.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim() || "绘本").slice(0, 60).join("");
    const name = encodeURIComponent(`${title}-${language === "original" ? "原文" : language}.${format}`)
      .replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
    return new StreamableFile(file.stream, {
      type: format === "pdf" ? "application/pdf" : "video/mp4", length: file.size,
      disposition: `attachment; filename="picture-book-${language}.${format}"; filename*=UTF-8''${name}`
    });
  }
}
