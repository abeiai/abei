import type { Prisma } from "@xueleai/database";
import { AppException } from "../common/app-exception.js";
import { snapshotCourseMaterial } from "../courses/course-domain.js";
import { playbackFromSnapshot } from "./picture-book-playback.js";

type Book = ReturnType<typeof playbackFromSnapshot>;
export type ExportFormat = "pdf" | "mp4";
export type ExportEdition = ReturnType<typeof exportEdition>;

// The first page of older books was the cover and counted towards pageCount.
export function submissionSnapshot(book: { pages: Prisma.JsonValue; pageCount: number }) {
  const pages = Array.isArray(book.pages) ? book.pages : [];
  const legacyPages = pages.length > 0 && pages.length === book.pageCount && pages.every((page, index) =>
    page && typeof page === "object" && !Array.isArray(page) && page.position === index + 1);
  const source = legacyPages ? { ...book, pages: pages.map((page, position) => ({ ...(page as Prisma.JsonObject), position })) } : book;
  return { legacyPages, snapshot: snapshotCourseMaterial("PICTURE_BOOK", source) };
}

export function exportLanguages(book: Book) {
  const languages = new Set(["original"]);
  for (const page of book.pages) {
    const versions = page.textLayout?.enabled ? page.textLayout.versions : page.translations;
    for (const version of versions ?? []) languages.add(version.language);
  }
  return [...languages];
}

// The independent catalogue can update attribution without changing the story snapshot.
export function libraryExportVersion(hash: string, publishedVersion: number) {
  return `${hash}-v${publishedVersion}`;
}

export function exportEdition(book: Book, language: string, source?: Prisma.JsonValue) {
  if (!exportLanguages(book).includes(language)) throw new AppException(40001, "绘本没有该语种", 400);
  const pages = book.pages.map(page => {
    const layout = page.textLayout?.enabled;
    const version = layout ? page.textLayout?.versions.find(item => item.language === language) : undefined;
    const translation = page.translations?.find(item => item.language === language);
    const original = language === "original";
    // Never borrow another language's text or audio, even for a partly translated book.
    return {
      position: page.position,
      imageUrl: page.imageUrl,
      boxes: version?.boxes ?? [],
      caption: layout || (original && (page.textInImage || page.position === 0)) ? "" : original ? page.caption : translation?.caption ?? "",
      audioUrl: layout ? version?.audioUrl ?? null : original ? page.audioUrl : translation?.audioUrl ?? null
    };
  });
  const cover = book.pages.find(page => page.position === 0);
  const title = book.titleTranslations?.find(item => item.language === language)?.title
    ?? (cover?.caption.trim() === book.title.trim() ? cover?.translations?.find(item => item.language === language)?.caption : undefined)
    ?? book.title;
  const credits = source && typeof source === "object" && !Array.isArray(source)
    ? [source.name, source.statement, source.url].filter((part): part is string => typeof part === "string" && Boolean(part.trim())).join("\n\n") : "";
  return { title, pages, language, credits, hasAudio: pages.some(page => page.audioUrl) };
}

export async function queuePictureBookExports(
  tx: Prisma.TransactionClient, pictureBookId: string, snapshotHash: string, snapshot: unknown
) {
  const languages = exportLanguages(playbackFromSnapshot(pictureBookId, snapshot));
  await tx.pictureBookExport.createMany({
    data: languages.map(language => ({ pictureBookId, snapshotHash, language })),
    skipDuplicates: true
  });
}
