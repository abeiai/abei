CREATE TABLE "picture_book_exports" (
    "id" TEXT NOT NULL,
    "pictureBookId" TEXT NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "pdfKey" TEXT,
    "videoKey" TEXT,
    "runAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "picture_book_exports_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "picture_book_exports_pictureBookId_fkey"
        FOREIGN KEY ("pictureBookId") REFERENCES "picture_books"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "picture_book_exports_pictureBookId_snapshotHash_language_key"
    ON "picture_book_exports"("pictureBookId", "snapshotHash", "language");
CREATE INDEX "picture_book_exports_runAt_idx" ON "picture_book_exports"("runAt");
