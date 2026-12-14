import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MediaService } from "../src/media/media.service.js";

test("绘本导出仅以加密签名请求直连 R2，同一对象下载使用相同密钥，路径与重定向受限", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abei-export-test-"));
  const path = join(directory, "test.mp4");
  const key = "picture-book-exports/v1/abc123/en.mp4";
  const bytes = Buffer.from("test-data");
  const oldEnv = { ...process.env };
  const oldFetch = globalThis.fetch;
  const requests: Headers[] = [];
  try {
    await writeFile(path, bytes);
    Object.assign(process.env, { S3_BUCKET: "abeiai", S3_ENDPOINT: "https://test.r2.cloudflarestorage.com", S3_FORCE_PATH_STYLE: "1",
      S3_ACCESS_KEY_ID: "test", S3_SECRET_ACCESS_KEY: "fixture", S3_PUBLIC_BASE_URL: "https://cdn.example", SECRET_ENCRYPTION_KEY: "z".repeat(36) });
    const media = Object.create(MediaService.prototype) as MediaService;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://test.r2.cloudflarestorage.com/abeiai/" + key);
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      requests.push(headers);
      assert.match(headers.get("authorization")!, /SignedHeaders=.*x-amz-server-side-encryption-customer-key/);
      assert.equal(headers.get("x-amz-server-side-encryption-customer-algorithm"), "AES256");
      const secret = Buffer.from(headers.get("x-amz-server-side-encryption-customer-key")!, "base64");
      assert.equal(secret.length, 32);
      assert.equal(headers.get("x-amz-server-side-encryption-customer-key-md5"), createHash("md5").update(secret).digest("base64"));
      if (init?.method === "PUT") {
        assert.equal(headers.get("content-type"), "video/mp4");
        assert.equal(headers.get("x-amz-content-sha256"), createHash("sha256").update(bytes).digest("hex"));
        assert.deepEqual(Buffer.from(await new Response(init.body).arrayBuffer()), bytes);
        return new Response(null);
      }
      return new Response(bytes, { headers: { "content-type": "video/mp4", "content-length": String(bytes.length) } });
    };
    await media.uploadPictureBookExport(key, path);
    const file = await media.readPictureBookExport(key);
    assert.equal(file.size, bytes.length);
    assert.equal(Buffer.concat(await file.stream.toArray()).toString(), "test-data");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].get("x-amz-server-side-encryption-customer-key"), requests[1].get("x-amz-server-side-encryption-customer-key"));
    await assert.rejects(media.readPictureBookExport("../private.pdf"));
    process.env.S3_ENDPOINT = "http://test.r2.cloudflarestorage.com";
    await assert.rejects(media.uploadPictureBookExport(key, path));
    assert.equal(requests.length, 2);
  } finally {
    globalThis.fetch = oldFetch;
    process.env = oldEnv;
    await rm(directory, { recursive: true, force: true });
  }
});
