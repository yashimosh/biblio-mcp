import assert from "node:assert/strict";
import test from "node:test";
import { buildQueryPlan, findBookFile, type FindBookFileInput } from "../src/find-book-file.js";
import type { Book, DownloadLink, SearchResult, SourceId } from "../src/types.js";
import { findWorkAlias } from "../src/work-aliases.js";
import { createMetadataResolver } from "../src/metadata/index.js";

const input = (overrides: Partial<FindBookFileInput> = {}): FindBookFileInput => ({
  title: "生命与记忆的矛盾性", author: "福冈伸一", format_priority: ["PDF", "EPUB"],
  language_priority: ["zh", "original"], allow_original: true, sources: ["annas", "libgen", "zlibrary"], limit: 5, resolve_links: true, ...overrides,
});
const book = (overrides: Partial<Book>): Book => ({ source: "annas", title: "生命与记忆的矛盾性", author: "福冈伸一", format: "PDF", language: "zh", ...overrides });
const noMetadata = async () => ({ records: [], errors: [] });
const search = (results: Book[], errors: SearchResult<Book>["errors"] = []) => async (query: string, _sources: SourceId[], _limit: number) => ({ query, results, errors });

test("curated seed plans original title and ISBN queries", () => {
  const plan = buildQueryPlan(input(), findWorkAlias("生命与记忆的矛盾性", "福冈伸一"));
  assert.deepEqual(plan.map((q) => q.query), [
    "生命与记忆的矛盾性 福冈伸一", "9787221183590",
    "生命と記憶のパラドクス 福岡ハカセ、66の小さな発見 福岡伸一", "9784163756707", "9784167903244",
  ]);
});

test("orders Chinese PDF, original PDF, Chinese EPUB, then original EPUB", async () => {
  const result = await findBookFile(input({ title: "same", author: undefined }), {
    metadataResolver: noMetadata, resolveDownloads: async () => [], searchBooks: search([
      book({ title: "same", format: "EPUB", language: "ja", md5: "4".repeat(32) }),
      book({ title: "same", format: "PDF", language: "ja", md5: "2".repeat(32) }),
      book({ title: "same", format: "EPUB", language: "zh", md5: "3".repeat(32) }),
      book({ title: "same", format: "PDF", language: "zh", md5: "1".repeat(32) }),
    ]),
  });
  assert.deepEqual(result.candidates.map((candidate) => candidate.md5), ["1".repeat(32), "2".repeat(32), "3".repeat(32), "4".repeat(32)]);
});

test("deduplicates by MD5 and resolved URL", async () => {
  const links: DownloadLink[] = [{ source: "annas", label: "one", url: "https://example.test/a", direct: true }, { source: "libgen", label: "duplicate", url: "https://example.test/a", direct: true }];
  const result = await findBookFile(input(), { metadataResolver: noMetadata, searchBooks: search([book({ md5: "a".repeat(32) }), book({ md5: "a".repeat(32), source: "libgen" })]), resolveDownloads: async () => links });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].links.length, 1);
});

test("metadata and one provider failure are partial, not fatal", async () => {
  const result = await findBookFile(input(), { metadataResolver: async () => ({ records: [], errors: ["open library unavailable"] }), searchBooks: search([book({ md5: "b".repeat(32) })], [{ source: "libgen", error: "blocked" }]), resolveDownloads: async () => [] });
  assert.equal(result.status, "FOUND"); assert.equal(result.partial, true);
});

test("all file sources failed is SOURCE_BLOCKED", async () => {
  const errors = input().sources.map((source) => ({ source, error: "blocked" }));
  const result = await findBookFile(input(), { metadataResolver: noMetadata, searchBooks: search([], errors), resolveDownloads: async () => [] });
  assert.equal(result.status, "SOURCE_BLOCKED");
});

test("curated metadata without a file is METADATA_ONLY", async () => {
  const result = await findBookFile(input(), { metadataResolver: noMetadata, searchBooks: search([]), resolveDownloads: async () => [] });
  assert.equal(result.status, "METADATA_ONLY"); assert.equal(result.work?.relation, "candidate");
});

test("resolve_links=false does not resolve downloads or write files", async () => {
  let resolveCalls = 0;
  const result = await findBookFile(input({ resolve_links: false }), { metadataResolver: noMetadata, searchBooks: search([book({ md5: "c".repeat(32) })]), resolveDownloads: async () => { resolveCalls++; return []; } });
  assert.equal(result.status, "FOUND"); assert.equal(resolveCalls, 0);
});

test("unrelated or pointerless files never create FOUND candidates", async () => {
  const result = await findBookFile(input({ title: "relevant title", author: undefined }), {
    metadataResolver: noMetadata, resolveDownloads: async () => [], searchBooks: search([
      book({ title: "unrelated work", md5: "d".repeat(32) }),
      book({ title: "relevant title", md5: undefined, url: undefined, mirrors: [] }),
    ]),
  });
  assert.equal(result.status, "NOT_FOUND"); assert.equal(result.candidates.length, 0);
});

test("allow_original=false omits original queries and filters explicit original results", async () => {
  const result = await findBookFile(input({ allow_original: false }), {
    metadataResolver: async () => ({ records: [{ source: "google_books", title: "生命与记忆的矛盾性", authors: ["福冈伸一"], language: "ja" }], errors: [] }), resolveDownloads: async () => [],
    searchBooks: search([book({ title: "生命と記憶のパラドクス 福岡ハカセ、66の小さな発見", language: "ja", md5: "e".repeat(32) })]),
  });
  assert.equal(result.status, "METADATA_ONLY");
  assert.equal(result.queries.some((query) => query.language === "original"), false);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.metadataRecords.length, 0);
});

test("only relevant metadata is returned and unrelated metadata does not create a lead", async () => {
  const matching = await findBookFile(input({ title: "a relevant title", author: "An Author" }), {
    metadataResolver: async () => ({ records: [{ source: "open_library", title: "A Relevant Title", authors: ["An Author"], isbn: "123" }, { source: "open_library", title: "unrelated", authors: ["Else"] }], errors: [] }),
    resolveDownloads: async () => [], searchBooks: search([]),
  });
  assert.equal(matching.status, "METADATA_ONLY"); assert.equal(matching.metadataRecords.length, 1);
  const unrelated = await findBookFile(input({ title: "a different requested title", author: undefined }), {
    metadataResolver: async () => ({ records: [{ source: "open_library", title: "unrelated", authors: [] }], errors: [] }), resolveDownloads: async () => [], searchBooks: search([]),
  });
  assert.equal(unrelated.status, "NOT_FOUND"); assert.equal(unrelated.metadataRecords.length, 0);
});

test("file queries are bounded to concurrency two while result order stays deterministic", async () => {
  let active = 0; let maximum = 0;
  await findBookFile(input(), {
    metadataResolver: noMetadata, resolveDownloads: async () => [],
    searchBooks: async (query) => { active++; maximum = Math.max(maximum, active); await new Promise((resolve) => setTimeout(resolve, 5)); active--; return { query, results: [], errors: [] }; },
  });
  assert.equal(maximum, 2);
});

test("metadata resolver redacts failures and constructs only trusted catalog URLs", async () => {
  const secret = "key-with-secret"; process.env.BIBLIO_GOOGLE_BOOKS_API_KEY = secret;
  const resolver = createMetadataResolver(async (url) => {
    if (url.includes("google")) return new Response(JSON.stringify({ items: [{ id: "safe_id", volumeInfo: { title: "Safe", infoLink: `https://evil.test/?key=${secret}` } }] }), { status: 200 });
    throw new Error(`https://evil.test/?key=${encodeURIComponent(secret)}`);
  });
  const result = await resolver("Safe"); delete process.env.BIBLIO_GOOGLE_BOOKS_API_KEY;
  assert.equal(result.records[0].url, "https://books.google.com/books?id=safe_id");
  assert.deepEqual(result.errors, ["open_library: network"]);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test("metadata resolver bounds oversized responses and rejects untrusted Open Library keys", async () => {
  const resolver = createMetadataResolver(async (url) => {
    if (url.includes("google")) return new Response("{}", { status: 200, headers: { "content-length": String(512 * 1024 + 1) } });
    return new Response(JSON.stringify({ docs: [{ title: "Safe", key: "/evil/path" }] }), { status: 200 });
  });
  const result = await resolver("Safe");
  assert.deepEqual(result.errors, ["google_books: response-too-large"]);
  assert.equal(result.records[0].url, undefined);
});
