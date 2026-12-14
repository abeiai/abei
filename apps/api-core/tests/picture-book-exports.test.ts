import "reflect-metadata";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import test from "node:test";
import sharp from "sharp";
import { playbackFromSnapshot } from "../src/picture-books/picture-book-playback.js";
import { exportEdition, exportLanguages } from "../src/picture-books/picture-book-export.js";
import { renderPictureBook } from "../src/picture-books/picture-book-render.js";

const execute = promisify(execFile);
const box = { id: "title", x: 0.05, y: 0.2, width: 0.7, height: 0.4, fontSize: 42, fontFamily: "sans", bold: true, color: "#18374a", align: "left", lineHeight: 1.5, speak: true };
const book = playbackFromSnapshot("book", { title: "鲸鱼的旅行", aspectRatio: "4:3", pages: [
  { position: 1, imageUrl: "/page.png", caption: "一头鲸鱼。", audioUrl: "/zh.mp3", textInImage: true,
    translations: [{ language: "en", caption: "A whale.", audioUrl: null }, { language: "fr", caption: "Une baleine.", audioUrl: null }] },
  { position: 0, imageUrl: "/cover.png", audioUrl: "/stale.mp3", textLayout: { enabled: true, versions: [
    { language: "original", boxes: [{ ...box, text: "鲸鱼的旅行" }], audioUrl: null },
    { language: "en", boxes: [{ ...box, text: "A whale's journey" }], audioUrl: "/en.mp3" }
  ] } }
] });

test("按已审核页面选语种，图文编排优先，缺译页不混入原文音轨或文字", () => {
  assert.deepEqual(exportLanguages(book), ["original", "en", "fr"]);
  const original = exportEdition(book, "original");
  assert.equal(original.pages[0].boxes[0].text, "鲸鱼的旅行");
  assert.equal(original.pages[0].audioUrl, null);
  assert.equal(original.pages[1].caption, "");
  assert.equal(original.hasAudio, true);
  const fr = exportEdition(book, "fr");
  assert.equal(fr.hasAudio, false);
  assert.deepEqual(fr.pages[0].boxes, []);
  assert.equal(fr.pages[1].caption, "Une baleine.");
  assert.throws(() => exportEdition(book, "de"), /语种/);
  assert.throws(() => exportEdition(book, "../original"), /语种/);
});

test("生成含封面及内页的 PDF 和有声 MP4，保留缺音页的阅读时间，完成后清理临时文件", async () => {
  const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: "#c5eaff" } }).png().toBuffer();
  const { stdout: voice } = await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=480:duration=0.6", "-f", "mp3", "pipe:1"], { encoding: "buffer" });
  const files: string[] = [];
  const audio: string[] = [];
  await renderPictureBook(exportEdition(book, "en"), {
    image: async () => image,
    audio: async url => { audio.push(url); return voice; },
    save: async (format, path) => {
      files.push(path);
      const bytes = await readFile(path);
      if (format === "pdf") {
        assert.match(bytes.toString("latin1", 0, 8), /^%PDF-/);
        assert.equal(bytes.toString("latin1").match(/\/Type \/Page\b/g)?.length, 2);
      } else {
        const { stdout } = await execute("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,duration", "-of", "json", path]);
        const streams = JSON.parse(stdout).streams;
        assert.deepEqual(streams.map((s: { codec_name: string }) => s.codec_name), ["h264", "aac"]);
        for (const stream of streams) assert.ok(Number(stream.duration) >= 6.5 && Number(stream.duration) < 6.9, stdout);
      }
    }
  });
  assert.deepEqual(audio, ["/en.mp3"]);
  assert.equal(files.length, 2);
  for (const file of files) await assert.rejects(readFile(file), { code: "ENOENT" });
  const silent: string[] = [];
  await renderPictureBook(exportEdition(book, "fr"), {
    image: async () => image, audio: async () => assert.fail("无声版本不得读取原文语音"),
    save: async format => { silent.push(format); }
  });
  assert.deepEqual(silent, ["pdf"]);
});

test("旧版作者预览匹配已审核的封面页码，普通封面不二次印标题，后续草稿禁止下载", async () => {
  const { PictureBookService } = await import("../src/picture-books/picture-book.service.js");
  const { hashCourseSnapshot, snapshotCourseMaterial } = await import("../src/courses/course-domain.js");
  const service = Object.create(PictureBookService.prototype) as InstanceType<typeof PictureBookService>;
  const pages = [{ position: 1, caption: "旧书", imageUrl: "/cover.png" }, { position: 2, caption: "故事", imageUrl: "/body.png" }];
  const source = { title: "旧书", style: "watercolor", aspectRatio: "1:1", pageCount: 2, pages };
  const approved = snapshotCourseMaterial("PICTURE_BOOK", { ...source, pages: pages.map((page, position) => ({ ...page, position })) });
  const version = hashCourseSnapshot(approved);
  Object.assign(service, { prisma: { pictureBook: { findFirst: async () => ({ ...source, submission: { publishedAt: new Date(), publishedVersion: 7, publishedCoverUrl: "/cover.png", publishedHash: version, publishedSnapshot: approved } }) } } });
  const subject = { userId: "author", mode: "ACCOUNT" as const, learnerId: null };
  const preview = await service.playback(subject, "old");
  assert.deepEqual("download" in preview && preview.download, { source: "library", version: version + "-v7" });
  assert.equal(exportEdition(playbackFromSnapshot("old", approved), "original").pages[0].caption, "");
  source.title = "改稿";
  assert.equal("download" in await service.playback(subject, "old"), false);
});

test("离线页保留深色气泡和浅色文字，并把已发布的作者、许可与链接放在末页", async () => {
  const source = { name: "示例", url: "https://example.org/abc", statement: "作者 Alice，CC BY 4.0" };
  const page = { position: 0, imageUrl: "/a.jpg", textLayout: { enabled: true, versions: [
    { language: "original", audioUrl: null, boxes: [{ ...box, text: "TEST", shape: "ellipse", color: "#ffffff", backgroundColor: "#000000" }] }
  ] } };
  const edition = exportEdition(playbackFromSnapshot("test", { title: "试读", pages: [page] }), "original", source);
  assert.match(edition.credits, /作者 Alice，CC BY 4.0/);
  assert.ok(edition.credits.includes(source.url));
  const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: "white" } }).png().toBuffer();
  await renderPictureBook(edition, {
    image: async () => image, audio: async () => assert.fail("无配音"),
    save: async (_, path) => {
      const pdf = await readFile(path);
      assert.equal(pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length, 2);
      const start = pdf.indexOf(Buffer.from([255, 216, 255]));
      const jpg = pdf.subarray(start, pdf.indexOf(Buffer.from([255, 217]), start) + 2);
      const { data, info } = await sharp(jpg).greyscale().raw().toBuffer({ resolveWithObject: true });
      const at = (x: number, y: number) => data[Math.round(y * info.height) * info.width + Math.round(x * info.width)];
      assert.ok(at(.4, .4) < 20);
      assert.ok(at(.06, .21) > 235);
      assert.ok(Array.from({ length: 150 }, (_, n) => at(.15 + (n % 15) * .007, .275 + Math.floor(n / 15) * .005)).some(pixel => pixel > 200));
    }
  });
});
