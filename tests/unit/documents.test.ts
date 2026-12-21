import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { decryptDocument, encryptDocument, hasDocumentKey, sha256Hex } from "@/server/lib/documents/crypto";
import { configuredBackend, documentStore } from "@/server/lib/documents/storage";
import { contentDisposition, safeFilename, sniffMime } from "@/server/lib/documents/sniff";
import { classifyDocument } from "@/server/lib/documents/classify";
import { batchFitsPeriod, defaultAction, describeFile, fileStatus, type BackfillSection } from "@/server/lib/documents/backfill";

const KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const OTHER = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("document encryption", () => {
  test("round trip; same bytes encrypt differently each time", () =>
    withEnv({ DOCUMENT_ENCRYPTION_KEY: KEY }, () => {
      const a = encryptDocument(PDF);
      const b = encryptDocument(PDF);
      assert.notDeepEqual(a.blob, b.blob);
      assert.notEqual(a.wrappedKey, b.wrappedKey);
      assert.deepEqual(decryptDocument(a.blob, a.wrappedKey), PDF);
      assert.deepEqual(decryptDocument(b.blob, b.wrappedKey), PDF);
      // The blob never contains the plaintext.
      assert.equal(a.blob.includes(Buffer.from("%PDF")), false);
    }));

  test("a tampered blob, a swapped key, or the wrong master key all fail", () =>
    withEnv({ DOCUMENT_ENCRYPTION_KEY: KEY }, () => {
      const a = encryptDocument(PDF);
      const b = encryptDocument(PDF);
      const bad = Buffer.from(a.blob);
      bad[bad.length - 1] ^= 0xff;
      assert.throws(() => decryptDocument(bad, a.wrappedKey));
      assert.throws(() => decryptDocument(a.blob, b.wrappedKey));
      process.env.DOCUMENT_ENCRYPTION_KEY = OTHER;
      assert.throws(() => decryptDocument(a.blob, a.wrappedKey));
    }));

  test("storage is off without a well-formed key", () => {
    withEnv({ DOCUMENT_ENCRYPTION_KEY: undefined }, () => {
      assert.equal(hasDocumentKey(), false);
      assert.throws(() => encryptDocument(PDF), /DOCUMENT_ENCRYPTION_KEY/);
    });
    withEnv({ DOCUMENT_ENCRYPTION_KEY: "abc" }, () => assert.equal(hasDocumentKey(), false));
    withEnv({ DOCUMENT_ENCRYPTION_KEY: KEY }, () => assert.equal(hasDocumentKey(), true));
  });

  test("sha256 is of the plaintext", () => {
    assert.equal(sha256Hex(PDF), sha256Hex(Buffer.from(PDF)));
    assert.equal(sha256Hex(PDF).length, 64);
  });
});

describe("local document store", () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pft-docs-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("put / get / delete under the configured dir, owner-only permissions", async () => {
    const prev = process.env.DOCUMENT_STORAGE_DIR;
    process.env.DOCUMENT_STORAGE_DIR = dir;
    try {
      const store = documentStore("local");
      const key = "doc/1b4e28ba-2fa1-11d2-883f-0016d3cca427";
      await store.put(key, Buffer.from("cipher"));
      assert.deepEqual(await store.get(key), Buffer.from("cipher"));
      const file = path.join(dir, "doc", "1b4e28ba-2fa1-11d2-883f-0016d3cca427.bin");
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.deepEqual(await readFile(file), Buffer.from("cipher"));
      // No temp files left behind.
      assert.deepEqual(await readdir(path.join(dir, "doc")), ["1b4e28ba-2fa1-11d2-883f-0016d3cca427.bin"]);
      await store.delete(key);
      await assert.rejects(store.get(key));
      await store.delete(key); // deleting twice is fine
    } finally {
      if (prev === undefined) delete process.env.DOCUMENT_STORAGE_DIR;
      else process.env.DOCUMENT_STORAGE_DIR = prev;
    }
  });

  test("keys that aren't doc/<uuid> are refused (no path traversal)", async () => {
    const store = documentStore("local");
    for (const key of ["../../etc/passwd", "doc/../../x", "statement.pdf", "doc/abc"]) {
      await assert.rejects(store.put(key, Buffer.from("x")), /Invalid document storage key/);
      await assert.rejects(store.get(key), /Invalid document storage key/);
    }
  });

  test("backend selection", () => {
    withEnv({ DOCUMENT_STORAGE: undefined }, () => assert.equal(configuredBackend(), "local"));
    withEnv({ DOCUMENT_STORAGE: "S3" }, () => assert.equal(configuredBackend(), "s3"));
    withEnv({ DOCUMENT_STORAGE: "dropbox" }, () => assert.throws(() => configuredBackend()));
    withEnv({ DOCUMENT_STORAGE: "s3", DOCUMENT_S3_BUCKET: undefined }, () =>
      assert.throws(() => documentStore(), /DOCUMENT_S3_BUCKET/),
    );
    withEnv({ DOCUMENT_S3_BUCKET: "bucket" }, () => assert.equal(documentStore("s3").backend, "s3"));
  });
});

describe("upload sniffing", () => {
  test("recognises allowed types by their bytes", () => {
    assert.equal(sniffMime(PDF), "application/pdf");
    assert.equal(sniffMime(Buffer.concat([Buffer.from("junk\n"), PDF])), "application/pdf");
    assert.equal(sniffMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), "image/png");
    assert.equal(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(sniffMime(Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1")), "image/heic");
  });

  test("refuses everything else", () => {
    assert.equal(sniffMime(Buffer.from("<html><script>alert(1)</script>")), null);
    assert.equal(sniffMime(Buffer.from("PK\x03\x04", "latin1")), null);
    assert.equal(sniffMime(Buffer.alloc(0)), null);
  });

  test("download names are header-safe", () => {
    assert.equal(safeFilename('a/b\\c"d\r\n.pdf'), "a_b_cd.pdf");
    assert.equal(safeFilename("   "), "document");
    const cd = contentDisposition("Résumé 2025.pdf", false);
    assert.match(cd, /^attachment; filename="R_sum_ 2025.pdf"; filename\*=UTF-8''R%C3%A9sum%C3%A9%202025\.pdf$/);
    assert.match(contentDisposition("x.pdf", true), /^inline;/);
  });
});

describe("document classification", () => {
  test("tax forms by filename, with the year", () => {
    assert.deepEqual(classifyDocument("1099-INT_2025.pdf"), { kind: "tax", taxYear: 2025, title: "Form 1099-INT 2025" });
    assert.deepEqual(classifyDocument("w2 ACME CORP 2024.pdf"), { kind: "tax", taxYear: 2024, title: "Form W-2 2024" });
    assert.deepEqual(classifyDocument("Form 1098-E.pdf"), { kind: "tax", taxYear: null, title: "Form 1098-E" });
  });

  test("tax forms from the page text; a tagged tax year beats other years on the page", () => {
    const c = classifyDocument("scan001.pdf", "Rev. January 2024 Form 1099-DIV Tax Year 2025 Dividends and Distributions");
    assert.deepEqual(c, { kind: "tax", taxYear: 2025, title: "Form 1099-DIV 2025" });
  });

  test("other kinds by keyword; otherwise other", () => {
    assert.equal(classifyDocument("Auto Insurance Declarations.pdf").kind, "insurance");
    assert.equal(classifyDocument("mortgage closing disclosure.pdf").kind, "loan");
    assert.equal(classifyDocument("receipt-laptop.jpg").kind, "receipt");
    assert.equal(classifyDocument("Card A statement May.pdf").kind, "statement");
    assert.deepEqual(classifyDocument("IMG_0042.HEIC"), { kind: "other", taxYear: null, title: null });
  });

  test("future years are not taken as the tax year", () => {
    assert.equal(classifyDocument("1099-B.pdf", "Tax Year 2099").taxYear, 2099); // explicitly tagged wins
    assert.equal(classifyDocument("1099-B.pdf", "printed 2999 copies, 2023").taxYear, 2023);
  });
});

describe("backfill matching", () => {
  const sec = (over: Partial<BackfillSection>): BackfillSection => ({
    accountNumber: "1111",
    accountId: 1,
    accountName: "Card A ··1111",
    periodStart: "2026-05-01",
    periodEnd: "2026-05-31",
    institution: "Bank",
    txnCount: 10,
    matchedCount: 10,
    batchIds: [7],
    match: "rows",
    ...over,
  });

  test("file status from its sections", () => {
    assert.equal(fileStatus([sec({})], true), "matched");
    assert.equal(fileStatus([sec({}), sec({ match: "balance", txnCount: 0, matchedCount: 0, batchIds: [] })], true), "matched");
    assert.equal(fileStatus([sec({ match: "filename" })], true), "matched");
    assert.equal(fileStatus([sec({ matchedCount: 6 })], true), "partial");
    assert.equal(fileStatus([sec({}), sec({ match: "none", matchedCount: 0, batchIds: [] })], true), "partial");
    assert.equal(fileStatus([sec({ match: "covered", matchedCount: 0, batchIds: [] })], true), "covered");
    assert.equal(fileStatus([sec({ match: "covered" }), sec({ match: "none" })], true), "partial");
    assert.equal(fileStatus([sec({ match: "none", matchedCount: 0, batchIds: [] })], true), "not-imported");
    assert.equal(fileStatus([], false), "unrecognized");
    assert.equal(fileStatus([], true), "unrecognized");
  });

  test("files the app can place get an action; the rest wait for the user", () => {
    assert.equal(defaultAction("matched", false), "attach");
    assert.equal(defaultAction("partial", false), "attach");
    assert.equal(defaultAction("covered", false), "store");
    assert.equal(defaultAction("not-imported", false), null);
    assert.equal(defaultAction("unrecognized", false), null);
    assert.equal(defaultAction("matched", true), "skip");
  });

  test("descriptions say what's missing", () => {
    assert.match(describeFile("partial", [sec({ matchedCount: 7 })]), /3 transactions not in the app/);
    assert.match(describeFile("matched", [sec({ match: "filename" })]), /filename/);
    assert.equal(describeFile("not-imported", []), "Never imported");
  });

  test("a batch found by filename must sit inside the statement period (±3 days)", () => {
    assert.equal(batchFitsPeriod({ minDate: "2026-05-02", maxDate: "2026-06-02" }, "2026-05-01", "2026-05-31"), true);
    assert.equal(batchFitsPeriod({ minDate: "2025-05-02", maxDate: "2025-05-30" }, "2026-05-01", "2026-05-31"), false);
    assert.equal(batchFitsPeriod({ minDate: "2026-05-02", maxDate: "2026-06-05" }, "2026-05-01", "2026-05-31"), false);
    assert.equal(batchFitsPeriod({ minDate: null, maxDate: null }, "2026-05-01", "2026-05-31"), false);
    assert.equal(batchFitsPeriod({ minDate: "2026-05-02", maxDate: "2026-05-30" }, null, null), true);
  });
});
