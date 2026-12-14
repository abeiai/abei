import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import sharp, { type OverlayOptions } from "sharp";
import type { ExportEdition, ExportFormat } from "./picture-book-export.js";
import { pictureBookAnnotationPath, pictureBookRegionVerticalInset } from "./picture-book-annotation.js";
import type { PictureBookTextBox } from "./picture-book-text-layout.js";

const execute = promisify(execFile);
interface Pdf extends Readable {
  addPage(options: Record<string, unknown>): void;
  image(path: string, x: number, y: number, options: Record<string, number>): void;
  end(): void;
}
const PDFDocument = createRequire(import.meta.url)("pdfkit") as new (options: Record<string, unknown>) => Pdf;
type Page = ExportEdition["pages"][number];
type Frame = { path: string; width: number; height: number; page: Page };
type RenderIO = {
  image(url: string): Promise<Buffer>;
  audio(url: string): Promise<Buffer>;
  save(format: ExportFormat, path: string): Promise<void>;
  skipPdf?: boolean;
  skipVideo?: boolean;
};

async function typeset(text: string, language: string, width: number, size: number, maxHeight: number, box?: PictureBookTextBox) {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lang = language === "original" ? "zh-CN" : language;
  const font = [box?.fontFamily ?? "sans", box?.bold ? "bold" : "", size].join(" ");
  // Absolute Pango units match the reader's CSS line-height regardless of fallback font metrics.
  const lineHeight = Math.round(size * (box?.lineHeight ?? 1.5) * 1024);
  const layer = sharp({ text: {
    text: `<span lang="${lang}" foreground="${box?.color ?? "#203844"}" line_height="${lineHeight}">${escaped}</span>`,
    font, width, wrap: "word-char", align: box?.align === "justify" ? "left" : box?.align ?? "center", justify: box?.align === "justify", rgba: true
  } });
  return layer.resize(width, maxHeight, { fit: "inside", withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
}

async function renderPage(input: Buffer, page: Page, language: string, path: string): Promise<Frame> {
  const { data, info } = await sharp(input, { limitInputPixels: 8192 ** 2 }).rotate()
    .resize(1920, 1920, { fit: "inside" }).flatten({ background: "white" }).toColourspace("srgb")
    .raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const layers: OverlayOptions[] = [];
  for (const box of [...page.boxes].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0))) {
    const w = width * box.width, h = height * box.height;
    const x = width * box.x, y = height * box.y;
    const opacity = box.backgroundOpacity ?? (box.backgroundColor ? 1 : 0);
    const stroke = (box.borderWidth ?? 0) * width / 1000;
    if (opacity || stroke) {
      const tip = box.shape && box.tail ? { x: box.tail.x * width - x, y: box.tail.y * height - y } : undefined;
      const outline = pictureBookAnnotationPath(w, h, box.shape ?? "rounded", (box.cornerRadius ?? 0) * width / 1000, tip);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><path transform="translate(${x} ${y})" d="${outline}" fill="${box.backgroundColor ?? "#ffffff"}" fill-opacity="${opacity}" stroke="${box.borderColor ?? "#8fa4be"}" stroke-width="${stroke}" stroke-linejoin="round"/></svg>`;
      layers.push({ input: Buffer.from(svg), left: 0, top: 0 });
    }
    if (!box.text.trim()) continue;
    const pad = box.shape === "cloud" ? w * .21 : box.shape === "ellipse" ? w * .14 : box.shape ? width * .012 : 0;
    const boxWidth = Math.max(1, Math.round(w - pad * 2));
    const size = Math.max(1, Math.round(width * box.fontSize / 1000));
    const top = Math.round(y + h * pictureBookRegionVerticalInset(box.shape) + (box.shape === "rounded" ? width * .007 : 0));
    const layer = await typeset(box.text, language, boxWidth, size, Math.max(1, height - top), box);
    const offset = (boxWidth - layer.info.width) * (box.align === "right" ? 1 : box.align === "center" ? 0.5 : 0);
    const leading = Math.min(height - top - layer.info.height, Math.round(size * (box.lineHeight - 1) / 2));
    layers.push({ input: layer.data, left: Math.round(x + pad + offset), top: top + Math.max(0, leading) });
  }
  // Legacy captions get their own strip so that they never obscure the illustration.
  let bottom = 0;
  if (page.caption.trim()) {
    const pad = Math.round(width * 0.035);
    const caption = await typeset(page.caption, language, width - 2 * pad, Math.round(width * 0.031), Math.round(width * 0.6));
    bottom = caption.info.height + 2 * pad;
    layers.push({ input: caption.data, left: Math.round((width - caption.info.width) / 2), top: height + pad });
  }
  await sharp(data, { raw: info }).extend({ top: 0, bottom, left: 0, right: 0, background: "white" })
    .composite(layers).jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toFile(path);
  return { path, width, height: height + bottom, page };
}

async function addCredits(frames: Frame[], edition: ExportEdition, directory: string) {
  if (!edition.credits) return;
  const { width, height } = frames.find(frame => frame.page.position > 0) ?? frames[0];
  const chars = Array.from(edition.credits);
  while (chars.length) {
    const caption = chars.splice(0, 650).join("").trim();
    if (!caption) continue;
    const text = await typeset(caption, edition.language, Math.round(width * .84), Math.round(Math.min(width, height) * .034), Math.round(height * .84));
    const path = join(directory, `credits-${frames.length}.jpg`);
    await sharp({ create: { width, height, channels: 3, background: "white" } }).composite([{ input: text.data }]).jpeg({ quality: 95 }).toFile(path);
    frames.push({ path, width, height, page: { position: frames.length, imageUrl: null, caption, audioUrl: null, boxes: [] } });
  }
}

async function writePdf(frames: Frame[], title: string, path: string) {
  const document = new PDFDocument({ autoFirstPage: false, info: { Title: title, Creator: "阿贝 AI" } });
  const done = pipeline(document, createWriteStream(path));
  try {
    for (const frame of frames) {
      const width = frame.width / 2, height = frame.height / 2;
      document.addPage({ size: [width, height], margin: 0 });
      document.image(frame.path, 0, 0, { width, height });
    }
    document.end();
  } catch (error) {
    document.destroy(error as Error);
  }
  await done;
}

const sampleRate = 24000;
const fps = 10;
const bytesPerFrame = sampleRate * 2 / fps;

async function pageAudio(page: Page, directory: string, io: RenderIO) {
  const extra = page.position === 0 ? fps : 0;
  if (!page.audioUrl) {
    const text = page.caption || page.boxes.map(box => box.text).join("");
    const seconds = Math.min(12, Math.max(5, Array.from(text).length / 4));
    return Buffer.alloc((Math.ceil(seconds * fps) + extra) * bytesPerFrame);
  }
  await writeFile(join(directory, "voice"), await io.audio(page.audioUrl));
  // Permit only audio demuxers and local input. Limit each decoded recording to five minutes.
  const { stdout } = await execute("ffmpeg", [
    "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file", "-format_whitelist", "mp3,wav,mov,ogg,aac,matroska,webm,flac",
    "-i", "voice", "-map", "0:a:0", "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "pipe:1"
  ], { cwd: directory, encoding: "buffer", timeout: 60000, maxBuffer: sampleRate * 2 * 300 });
  if (!stdout.length) throw new Error("绘本语音为空");
  const length = (Math.ceil(stdout.length / bytesPerFrame) + extra) * bytesPerFrame;
  return Buffer.concat([stdout, Buffer.alloc(length - stdout.length)]);
}

async function writeVideo(frames: Frame[], directory: string, io: RenderIO) {
  const body = frames.find(frame => frame.page.position > 0) ?? frames[0];
  const scale = Math.min(1920 / body.width, 1920 / body.height, 1440 / Math.min(body.width, body.height));
  const width = 2 * Math.round(body.width * scale / 2), height = 2 * Math.round(body.height * scale / 2);
  const sequence: string[] = [];
  let ticks = 0;
  for (const [index, frame] of frames.entries()) {
    const pcm = await pageAudio(frame.page, directory, io);
    await appendFile(join(directory, "audio.pcm"), pcm);
    const duration = pcm.length / bytesPerFrame;
    ticks += duration;
    await sharp(frame.path).resize(width, height, { fit: "contain", background: "white" })
      .jpeg({ quality: 94 }).toFile(join(directory, `frame-${index}.jpg`));
    sequence.push(`file frame-${index}.jpg`, `duration ${duration / fps}`);
  }
  // The concat demuxer needs a final timestamp to hold the last still for its full audio duration.
  sequence.push(`file frame-${frames.length - 1}.jpg`);
  await writeFile(join(directory, "pages.txt"), sequence.join("\n") + "\n");
  await execute("ffmpeg", [
    "-nostdin", "-v", "error", "-f", "concat", "-safe", "1", "-i", "pages.txt",
    "-f", "s16le", "-ar", String(sampleRate), "-ac", "1", "-i", "audio.pcm",
    "-t", String(ticks / fps), "-vf", `fps=${fps},format=yuv420p`, "-c:v", "libx264", "-tune", "stillimage",
    "-preset", "veryfast", "-crf", "18", "-threads", "2", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "book.mp4"
  ], { cwd: directory, timeout: 15 * 60_000 });
  await io.save("mp4", join(directory, "book.mp4"));
}

export async function renderPictureBook(edition: ExportEdition, io: RenderIO) {
  const directory = await mkdtemp(join(tmpdir(), "abei-book-export-"));
  try {
    const frames: Frame[] = [];
    for (const [index, page] of edition.pages.entries()) {
      if (!page.imageUrl) throw new Error("绘本页面缺少图片");
      frames.push(await renderPage(await io.image(page.imageUrl), page, edition.language, join(directory, `page-${index}.jpg`)));
    }
    if (!frames.length) throw new Error("绘本没有页面");
    await addCredits(frames, edition, directory);
    if (!io.skipPdf) {
      const path = join(directory, "book.pdf");
      await writePdf(frames, edition.title, path);
      await io.save("pdf", path);
    }
    if (edition.hasAudio && !io.skipVideo) await writeVideo(frames, directory, io);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
