import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { NestFactory } from "@nestjs/core";
import { getPrismaClient, hashPassword } from "@xueleai/database";
import sharp from "sharp";
import { AuthService } from "../src/auth/auth.service.js";
import { HttpExceptionFilter } from "../src/common/http-exception.filter.js";
import { hashCourseSnapshot } from "../src/courses/course-domain.js";
import { CourseReviewService } from "../src/courses/course-review.service.js";
import { MediaService } from "../src/media/media.service.js";
import { PictureBookModule } from "../src/picture-books/picture-book.module.js";
import { PictureBookSubmissionService } from "../src/picture-books/picture-book-submission.service.js";
import { PictureBookExportWorker } from "../src/picture-books/picture-book-export.worker.js";
import { PictureBookService } from "../src/picture-books/picture-book.service.js";

test("审核原子排队、语种隔离、会员下载与过期撤回，失败重试不重复上传 PDF", async () => {
  const prisma = getPrismaClient();
  const app = await NestFactory.create(PictureBookModule, { logger: false, abortOnError: false });
  app.useGlobalFilters(new HttpExceptionFilter());
  const fixture = randomUUID();
  const user = await prisma.user.create({ data: { email: fixture + "@test.invalid", nickname: "绘本下载", passwordHash: await hashPassword("Download-987!") } });
  const admin = await prisma.adminUser.create({ data: { email: "admin-" + user.email, name: "绘本审核员", passwordHash: "unused" } });
  const plan = await prisma.membershipPlan.create({ data: { name: "测试会员", rank: 1, benefits: [], prices: [] } });
  try {
    await app.listen(3643, "127.0.0.1");
    const pages = [{ position: 0, imageUrl: "https://r.abeiai.com/books/cover.jpg?v=1", caption: "小鲸鱼", audioUrl: "https://r.abeiai.com/books/voice.mp3?v=2",
      translations: [{ language: "en", caption: "Whale", audioUrl: null }] }];
    const snapshot = { type: "PICTURE_BOOK", title: "鲸鱼/旅行", pages };
    const hash = hashCourseSnapshot(snapshot);
    const book = await prisma.pictureBook.create({ data: { title: "草稿", userId: user.id, brief: "", style: "", messages: [], characters: [], pages: [], pageCount: 1 } });
    const row = await prisma.pictureBookSubmission.create({ data: { pictureBookId: book.id, snapshot, snapshotHash: hash, coverUrl: "/cover.jpg" } });
    const base = "http://127.0.0.1:3643/picture-books/" + book.id + "/download/";
    const jar: Record<string, string> = {};
    const download = (format = "pdf", language = "en", version = hash + "-v1", source = "library") =>
      fetch(base + format + "?" + new URLSearchParams({ language, version, source }), { headers: { cookie: Object.entries(jar).map(([k, v]) => k + "=" + v).join("; ") } });
    assert.equal((await download()).status, 401);
    await app.get(AuthService).login({ email: user.email, password: "Download-987!" }, { cookie: (name, value) => { jar[name] = value; }, clearCookie: name => { delete jar[name]; } });
    assert.equal((await download()).status, 403);
    const order = await prisma.paymentOrder.create({ data: { userId: user.id, orderNo: fixture, provider: "ALIPAY", amountCny: "1.00", credits: 0, status: "CREATED" } });
    const period = await prisma.membershipPeriod.create({ data: { userId: user.id, orderId: order.id, planId: plan.id, name: plan.name, rank: 1, benefits: [], storageGb: 0, learnerLimit: 1, credits: 0, remainingCredits: 0, startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 60000) } });
    assert.equal((await download()).status, 403);
    await prisma.paymentOrder.update({ where: { id: order.id }, data: { status: "PAID", amountCny: "0.00" } });
    assert.equal((await download()).status, 403);
    await prisma.paymentOrder.update({ where: { id: order.id }, data: { amountCny: "1.00" } });
    assert.equal((await download()).status, 404);
    const submissions = app.get(PictureBookSubmissionService);
    await submissions.decide(admin.id, row.id, row.updatedAt.toISOString(), "APPROVED");
    const jobs = await prisma.pictureBookExport.findMany({ where: { pictureBookId: book.id } });
    assert.deepEqual(jobs.map(job => job.language).sort(), ["en", "original"]);
    assert.equal((await download()).status, 409);
    assert.equal((await download("mp4")).status, 404);
    assert.equal((await download("pdf", "fr")).status, 400);
    assert.equal((await download("zip")).status, 400);
    assert.equal((await download("pdf", "en", "0".repeat(64))).status, 409);
    assert.equal((await download("pdf", "en", hash, "course")).status, 403);
    const image = await sharp({ create: { width: 400, height: 300, channels: 3, background: "white" } }).jpeg().toBuffer();
    const uploads: string[] = [];
    const sources: string[] = [];
    Object.assign(submissions, { readImage: async (url: string) => {
      sources.push(url); return { buffer: image, mimetype: "image/jpeg" };
    } });
    Object.assign(app.get(MediaService), {
      readPictureBookStoredAudio: async (url: string) => { sources.push(url); throw new Error("语音暂不可用"); },
      uploadPictureBookExport: async (key: string) => { uploads.push(key); },
      readPictureBookExport: async (key: string) => ({ stream: Readable.from([Buffer.from(key)]), size: Buffer.byteLength(key) })
    });
    const worker = app.get(PictureBookExportWorker);
    for (const job of jobs) await Promise.all([worker.processNext(job.id), worker.processNext(job.id)]);
    assert.equal(uploads.length, 2);
    assert.deepEqual([...new Set(sources)].sort(), ["https://r.abeiai.com/books/cover.jpg", "https://r.abeiai.com/books/voice.mp3"]);
    const original = await prisma.pictureBookExport.findFirstOrThrow({ where: { pictureBookId: book.id, language: "original" } });
    assert.ok(original.runAt && original.runAt > new Date());
    assert.ok(original.pdfKey);
    assert.equal(original.videoKey, null);
    await prisma.pictureBookExport.update({ where: { id: original.id }, data: { runAt: new Date(0) } });
    await worker.processNext(original.id);
    assert.equal(uploads.length, 2);
    const pdf = await download();
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.match(pdf.headers.get("content-disposition")!, /attachment.*en\.pdf/);
    assert.match(pdf.headers.get("cache-control")!, /no-store/);
    assert.ok(uploads.includes(await pdf.text()));
    assert.equal(await (await download("pdf", "original")).text(), original.pdfKey);
    await prisma.membershipPeriod.update({ where: { id: period.id }, data: { rank: 5 } });
    assert.equal((await download()).status, 200);
    await prisma.membershipPeriod.update({ where: { id: period.id }, data: { endsAt: new Date(Date.now() - 1000) } });
    assert.equal((await download()).status, 403);
    await prisma.membershipPeriod.update({ where: { id: period.id }, data: { startsAt: new Date(Date.now() + 30000), endsAt: new Date(Date.now() + 60000) } });
    assert.equal((await download()).status, 403);
    await prisma.membershipPeriod.update({ where: { id: period.id }, data: { startsAt: new Date(Date.now() - 1000) } });
    await prisma.pictureBookSubmission.update({ where: { id: row.id }, data: { status: "PENDING", snapshotHash: "draft", snapshot: { title: "改稿" } } });
    assert.equal((await download()).status, 200);
    assert.equal((await download("pdf", "en", "draft")).status, 409);
    const live = await prisma.pictureBookSubmission.update({ where: { id: row.id }, data: { status: "APPROVED", snapshotHash: hash, snapshot } });
    await submissions.updateSource(live.id, live.updatedAt.toISOString(), { name: "作者", iconUrl: "", statement: "已更新署名", url: "https://example.org/" });
    const updated = await submissions.publicBook(book.id);
    assert.equal(updated.download?.version, hash + "-v2");
    assert.equal((await download()).status, 409);
    assert.equal(await prisma.pictureBookExport.count({ where: { pictureBookId: book.id, snapshotHash: hash + "-v2" } }), 2);
    await prisma.pictureBookSubmission.update({ where: { id: row.id }, data: { publishedAt: null } });
    assert.equal((await download()).status, 404);
  } finally {
    await app.close();
    await prisma.membershipPeriod.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.membershipPlan.delete({ where: { id: plan.id } });
    await prisma.adminUser.delete({ where: { id: admin.id } });
    await prisma.$disconnect();
  }
});

test("旧版站内配音只按有效媒体文件名读取，其他路径不允许作为本地文件打开", async () => {
  const reads: string[] = [];
  const worker = Object.create(PictureBookExportWorker.prototype);
  Object.assign(worker, {
    audio: { getLocalAudioFile: async (name: string) => { reads.push(name); return { filepath: new URL(import.meta.url), size: 100, mimeType: "audio/mpeg" }; } },
    media: { readPictureBookStoredAudio: async (url: string) => { sources.push(url); throw new Error("无效语音"); } }
  });
  assert.ok((await worker.readAudio("/api/audio/files/clip-01.mp3")).length);
  await assert.rejects(worker.readAudio("/api/audio/files/../other.mp3"));
  await assert.rejects(worker.readAudio("/api/audio/files/clip-01.mp3?path=other"));
  assert.deepEqual(reads, ["clip-01.mp3"]);
});

test("专辑按已发布的固定版本下载，草稿不覆盖已审内容，重复排队和历史补录均幂等", async () => {
  const prisma = getPrismaClient();
  const id = randomUUID();
  const user = await prisma.user.create({ data: { email: id + "@test.invalid", nickname: "专辑下载", passwordHash: "unused" } });
  const admin = await prisma.adminUser.create({ data: { email: "admin-" + user.email, name: "绘本审核员", passwordHash: "unused" } });
  const cover = await prisma.mediaAsset.create({ data: { filename: id + ".jpg", originalName: "封面.jpg", url: "/cover.jpg", size: 5, mimeType: "image/jpeg", storageProvider: "LOCAL" } });
  const courseReview = new CourseReviewService();
  const books = new PictureBookService(undefined as never, undefined as never, undefined as never, courseReview, undefined as never);
  const subject = { userId: user.id, mode: "ACCOUNT" as const, learnerId: null };
  try {
    const pages = [0, 1].map(position => ({ position, imageUrl: "/page.jpg", audioUrl: null, caption: "故事", narration: "故事" }));
    const book = await prisma.pictureBook.create({ data: { id, title: "故事初版", status: "COMPLETED", userId: user.id, brief: "", style: "水彩", messages: [], characters: [], pages, pageCount: 1 } });
    const publication = await prisma.courseMaterialPublication.create({ data: { pictureBookId: id, materialType: "PICTURE_BOOK", currentHash: "", currentSnapshot: {} } });
    await prisma.course.create({ data: { id, userId: user.id } });
    const revision = await prisma.courseRevision.create({ data: { courseId: id, coverMediaId: cover.id, name: "绘本专辑", summary: "专辑测试" } });
    await prisma.courseRevisionItem.create({ data: { revisionId: revision.id, publicationId: publication.id, materialType: "PICTURE_BOOK", pictureBookId: book.id, displayName: book.title } });
    await prisma.course.update({ where: { id }, data: { workingRevisionId: revision.id } });
    const review = await courseReview.submitCourse(user.id, id);
    const count = () => prisma.pictureBookExport.count({ where: { pictureBookId: id } });
    assert.equal(await count(), 0);
    await courseReview.approve(admin.id, review.id, review.updatedAt.toISOString());
    assert.equal(await count(), 1);
    const first = await books.approvedCoursePlayback(subject, id);
    assert.equal(first.download.source, "course");
    await prisma.pictureBook.update({ where: { id }, data: { title: "故事修订版" } });
    const change = await courseReview.recordMaterialChange("PICTURE_BOOK", id);
    assert.ok(change);
    assert.equal(await count(), 1);
    assert.equal("download" in await books.playback(subject, id), false);
    const pinned = await books.approvedCoursePlayback(subject, id, first.download.version);
    assert.equal(pinned.title, "故事初版");
    await assert.rejects(books.approvedCoursePlayback(subject, id, "wrong"), /尚未发布/);
    const { CreatorMediaService } = await import("../src/creator/creator-media.service.js");
    const media = new CreatorMediaService(undefined as never);
    const item = await prisma.courseRevisionItem.findFirstOrThrow({ where: { revisionId: revision.id } });
    assert.deepEqual((await media.play(item.id, {})).download, first.download);
    const { queuePictureBookExports } = await import("../src/picture-books/picture-book-export.js");
    await queuePictureBookExports(prisma, id, first.download.version, item.pinnedSnapshot);
    assert.equal(await count(), 1);
    await courseReview.approve(admin.id, change.id, change.updatedAt.toISOString());
    assert.equal(await count(), 2);
    assert.deepEqual((await media.play(item.id, {})).download, first.download);
    assert.equal((await books.approvedCoursePlayback(subject, id)).title, "故事初版");
    await prisma.pictureBookExport.deleteMany({ where: { pictureBookId: id } });
    const worker = new PictureBookExportWorker(undefined as never, undefined as never, undefined as never);
    await worker.processNext();
    assert.equal(await count(), 1);
    await prisma.course.update({ where: { id }, data: { publishedAt: null } });
    await assert.rejects(books.approvedCoursePlayback(subject, id), /尚未发布/);
  } finally {
    await prisma.course.deleteMany({ where: { id } });
    await prisma.courseMaterialPublication.deleteMany({ where: { pictureBookId: id } });
    await prisma.mediaAsset.delete({ where: { id: cover.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.adminUser.delete({ where: { id: admin.id } });
    await prisma.$disconnect();
  }
});
