// Offline tests: every request goes through a mocked global fetch, and the
// mirror lists point at .invalid hosts, so nothing here can reach a network.
// They run against dist/ (what the server executes): `npm test` builds first.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";

Object.assign(process.env, {
  BIBLIO_ANNAS_MIRRORS: "https://annas-a.invalid,https://annas-b.invalid",
  BIBLIO_LIBGEN_MIRRORS: "https://libgen-a.invalid,https://libgen-b.invalid",
  BIBLIO_SCIHUB_MIRRORS: "https://scihub.invalid,https://scihub-b.invalid",
  BIBLIO_ZLIB_MIRRORS: "https://zlib.invalid",
  BIBLIO_IPFS_GATEWAYS: "https://ipfs.invalid/ipfs",
  BIBLIO_TIMEOUT_MS: "300",
  BIBLIO_IDLE_TIMEOUT_MS: "150",
  BIBLIO_TOTAL_TIMEOUT_MS: "900",
  BIBLIO_MAX_DOWNLOAD_BYTES: "200000",
  BIBLIO_ANNAS_API_KEY: "dummy-test-key",
});

const { fetchFromMirrors, expectPage, getText, isPublicIp, assertPublicUrl, setLookupForTest } = await import("../dist/http.js");
const { resolveDownloads, annas, libgen, zlibrary, scihub } = await import("../dist/providers/index.js");
const { downloadBook, recycleOwnedPath } = await import("../dist/download.js");
const realFetch = globalThis.fetch;

/** Requested URLs, in order. */
let calls = [];
/** Install a fetch mock. `handler(url, init)` returns a Response or throws. */
function mockFetch(handler) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    return handler(String(url), init);
  };
}
beforeEach(() => {
  setLookupForTest(async () => [{ address: "93.184.216.34", family: 4 }]);
  mockFetch((url) => assert.fail(`unexpected fetch: ${url}`));
});

const page = (body, { status = 200, url, headers } = {}) => {
  const res = new Response(body, { status, headers });
  if (url) Object.defineProperty(res, "url", { value: url });
  return res;
};
const md5of = (buf) => createHash("md5").update(buf).digest("hex");
const rootTmp = mkdtempSync(join(tmpdir(), "biblio-test-"));
let tmpSeq = 0;
const tmp = () => {
  const dir = join(rootTmp, String(++tmpSeq));
  fs.mkdirSync(dir);
  return dir;
};
after(async () => {
  await recycleOwnedPath(rootTmp);
});
const pdf = (size = 2000) => Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(size, 0x41)]);

/**
 * Mock for a download_book run: Libgen's ads page offers one get.php link,
 * Anna's Archive is down, and get.php answers with `file()`.
 */
function mockDownload(hash, file) {
  mockFetch((url) => {
    if (url.includes("/ads.php"))
      return page(`<title>Library Genesis</title><a href="get.php?md5=${hash}&key=K">GET</a>`);
    if (url.includes("/get.php")) return file();
    return page("down", { status: 503 });
  });
}

// --- 35 -------------------------------------------------------------------

test("35: a filename with a path is refused before any request", async () => {
  const dir = join(tmp(), "out");
  for (const filename of ["../x.pdf", "sub/x.pdf", "sub\\x.pdf", "C:x.pdf", "..", " ",
    "CON", "nul.pdf", "NUL .pdf", "COM1.epub", "LPT³.txt", "trailing.", "trailing ", "a?.pdf", "a\u0001.pdf"]) {
    const r = await downloadBook({ md5: "a".repeat(32), output_dir: dir, filename });
    assert.equal(r.saved, false, filename);
    assert.match(r.reason, /bare file name/);
  }
  assert.deepEqual(calls, []);
  assert.equal(existsSync(dir), false);
});

test("35: an existing file is kept unless overwrite is true", async () => {
  const dir = tmp();
  const body = pdf();
  const hash = md5of(body);
  writeFileSync(join(dir, "book.pdf"), "old");
  writeFileSync(join(dir, `${hash}.pdf`), "old");

  // Named file: refused up front, no request made.
  let r = await downloadBook({ md5: hash, output_dir: dir, filename: "book.pdf" });
  assert.equal(r.saved, false);
  assert.match(r.reason, /already exists/);
  assert.deepEqual(calls, []);

  // Default name is known only after the download: refused at write time.
  mockDownload(hash, () => page(body));
  r = await downloadBook({ md5: hash, output_dir: dir });
  assert.equal(r.saved, false);
  assert.match(r.reason, /already exists/);
  assert.equal(readFileSync(join(dir, "book.pdf"), "utf8"), "old");
  assert.equal(readFileSync(join(dir, `${hash}.pdf`), "utf8"), "old");

  r = await downloadBook({ md5: hash, output_dir: dir, filename: "book.pdf", overwrite: true });
  assert.equal(r.saved, process.platform === 'win32');
  if (process.platform === 'win32') assert.deepEqual(readFileSync(join(dir, "book.pdf")), body);
  else {
    assert.match(r.reason, /Recycle Bin, Windows only/);
    assert.equal(readFileSync(join(dir, 'book.pdf'), 'utf8'), 'old');
  }
  assert.deepEqual(readdirSync(dir).sort(), [`${hash}.pdf`, "book.pdf"].sort());
});

test("35: output_dir is not created when no download succeeds", async () => {
  const dir = join(tmp(), "never");
  const hash = "b".repeat(32);
  mockDownload(hash, () => page("gone", { status: 500 }));
  const r = await downloadBook({ md5: hash, output_dir: dir });
  assert.equal(r.saved, false);
  assert.match(r.errors.join("\n"), /get\.php\): HTTP 500/);
  assert.equal(existsSync(dir), false);
});

// --- 36, 37, 40 -----------------------------------------------------------

test("36: HTML is rejected whatever its content type or size", async () => {
  const dir = join(tmp(), "out");
  const html = Buffer.from("\n<!DOCTYPE html><html><body>" + "x".repeat(60_000) + "</body></html>");
  const hash = md5of(html); // even a matching MD5 does not let HTML through
  mockDownload(hash, () => page(html, { headers: { "content-type": "application/pdf" } }));
  const r = await downloadBook({ md5: hash, output_dir: dir });
  assert.equal(r.saved, false);
  assert.match(r.errors.join("\n"), /got HTML, not a file/);
  assert.equal(existsSync(dir), false);
});

test("37: a body over the byte cap is refused, declared or not", async () => {
  const dir = join(tmp(), "out");
  const big = pdf(300_000);
  const hash = md5of(big);

  mockDownload(hash, () => page(big, { headers: { "content-length": String(big.length) } }));
  let r = await downloadBook({ md5: hash, output_dir: dir });
  assert.equal(r.saved, false);
  assert.match(r.errors.join("\n"), /over the 200000-byte cap/);

  // No content-length: sent in 10 kB chunks, cut off once past the cap.
  let sent = 0;
  mockDownload(hash, () =>
    page(
      new ReadableStream({
        pull(c) {
          sent += 10_000;
          c.enqueue(new Uint8Array(10_000));
        },
      })
    )
  );
  r = await downloadBook({ md5: hash, output_dir: dir });
  assert.equal(r.saved, false);
  assert.match(r.errors.join("\n"), /exceeded the 200000-byte cap/);
  assert.ok(sent < 300_000, `stream was not cut off (${sent} bytes pulled)`);
  assert.equal(existsSync(dir), false);
});

test("40: MD5 is checked before the file is placed", async () => {
  const dir = join(tmp(), "out");
  const body = pdf();
  const hash = md5of(body);

  mockDownload("c".repeat(32), () => page(body));
  let r = await downloadBook({ md5: "c".repeat(32), output_dir: dir });
  assert.equal(r.saved, false);
  assert.match(r.errors.join("\n"), new RegExp(`MD5 mismatch \\(got ${hash}\\)`));
  assert.equal(existsSync(dir), false);

  mockDownload(hash, () => page(body, { headers: { "content-type": "application/octet-stream" } }));
  r = await downloadBook({ md5: hash.toUpperCase(), output_dir: dir });
  assert.equal(r.saved, true);
  assert.equal(r.md5_verified, true);
  assert.equal(r.bytes, body.length);
  assert.equal(r.path, join(dir, `${hash}.pdf`));
  assert.deepEqual(readFileSync(r.path), body);
  assert.deepEqual(readdirSync(dir), [`${hash}.pdf`]); // no temp file left behind
});

// --- 38 -------------------------------------------------------------------

test("38: a body that stalls after the headers is aborted", async () => {
  mockFetch(() =>
    page(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("<html>partial"));
        }, // never closes
      })
    )
  );
  const t0 = Date.now();
  await assert.rejects(
    fetchFromMirrors("stall", ["https://stall.invalid"], (b) => `${b}/x`),
    /no data for 150 ms/
  );
  assert.ok(Date.now() - t0 < 2000);
});

test("38: the fast-download request honours BIBLIO_TIMEOUT_MS", async () => {
  mockFetch(
    (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason))
      )
  );
  const t0 = Date.now();
  await assert.rejects(annas.fastDownload("d".repeat(32)), /fast download failed/);
  assert.equal(calls.filter((u) => u.includes("fast_download")).length, 1);
  assert.ok(Date.now() - t0 >= 250 && Date.now() - t0 < 800);
});

// --- 39 -------------------------------------------------------------------

test("39: a mirror is preferred only after its page passes the validator", async () => {
  const mirrors = ["https://m1.invalid", "https://m2.invalid"];
  const validate = expectPage(/real catalogue/, "catalogue");
  mockFetch((url) =>
    url.startsWith("https://m1.invalid")
      ? page("<title>Just a moment...</title>")
      : page("<title>ok</title>real catalogue")
  );
  const first = await fetchFromMirrors("v39", mirrors, (b) => `${b}/p`, validate);
  assert.equal(first.base, "https://m2.invalid");
  assert.deepEqual(calls, ["https://m1.invalid/p", "https://m2.invalid/p"]);

  calls = [];
  await fetchFromMirrors("v39", mirrors, (b) => `${b}/p`, validate);
  assert.deepEqual(calls, ["https://m2.invalid/p"]); // m1 was never marked good

  mockFetch(() => page("<title>Parked</title>buy this domain"));
  await assert.rejects(
    fetchFromMirrors("v39b", mirrors, (b) => `${b}/p`, validate),
    /m1\.invalid -> not a catalogue page; https:\/\/m2\.invalid -> not a catalogue page/
  );
});

test("39: provider pages are validated (challenge page, wrong record)", async () => {
  const hash = "e".repeat(32);
  mockFetch((url) =>
    url.startsWith("https://annas-a.invalid")
      ? page("<title>DDoS-Guard</title>")
      : page(`<title>Anna's Archive</title><h1>T</h1>md5:${hash}`)
  );
  const d = await annas.details(hash);
  assert.equal(d.url, `https://annas-b.invalid/md5/${hash}`);

  mockFetch(() => page("<title>Library Genesis</title>no such record"));
  await assert.rejects(libgen.downloadLinks(hash), /login or error page/);
  mockFetch(() => page("<title>Library Genesis</title>welcome"));
  await assert.rejects(libgen.downloadLinks(hash), /not a Libgen download page/);
});

// --- 41, 42 ---------------------------------------------------------------

test("42: resolveDownloads returns links and per-source errors", async () => {
  const hash = "f".repeat(32);
  mockFetch((url) =>
    url.includes("libgen")
      ? page("nope", { status: 502 })
      : page(`<title>Anna's Archive</title>${hash}<a href="/slow_download/${hash}/0/0">Slow</a>`)
  );
  const { links, errors } = await resolveDownloads(hash);
  // Either Anna's mirror may answer: an earlier test left one preferred.
  assert.equal(links.length, 1);
  assert.match(links[0].url, new RegExp(`^https://annas-[ab]\\.invalid/slow_download/${hash}/0/0$`));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].source, "libgen");
  assert.match(errors[0].error, /All 2 libgen mirror\(s\) failed.*HTTP 502/);
});

test("41: member quota is spent only after free downloads fail, and failures are reported", async () => {
  const hash = "1".repeat(32);
  mockFetch((url) =>
    url.includes("fast_download.json")
      ? page(JSON.stringify({ download_url: null, error: "Invalid secret key dummy-test-key" }))
      : page("down", { status: 503 })
  );
  await resolveDownloads(hash);
  assert.equal(calls.some((u) => u.includes("fast_download")), false);

  const { links, errors } = await downloadBook({ md5: hash, output_dir: tmp(), use_member_quota: true });
  assert.equal(calls.filter((u) => u.includes("fast_download")).length, 1);
  assert.deepEqual(links, []);
  const fast = errors.find((e) => /fast download failed/.test(e));
  assert.ok(fast, JSON.stringify(errors));
  assert.match(fast, /Invalid secret key \*\*\*/);
  assert.equal(JSON.stringify(errors).includes("dummy-test-key"), false);

  const body = pdf();
  const goodHash = md5of(body);
  mockFetch((url) => url.includes("fast_download.json")
    ? page(JSON.stringify({ download_url: "https://dl.invalid/f.pdf" }))
    : url === "https://dl.invalid/f.pdf" ? page(body) : page("down", { status: 503 }));
  const ok = await downloadBook({ md5: goodHash, output_dir: tmp(), use_member_quota: true });
  assert.equal(ok.saved, true);
  assert.equal(ok.via, "Anna's Archive fast download (member)");
});

test("41: a successful free download never requests opted-in member quota", async () => {
  const body = pdf();
  const hash = md5of(body);
  mockDownload(hash, () => page(body));
  const result = await downloadBook({ md5: hash, output_dir: tmp(), use_member_quota: true });
  assert.equal(result.saved, true);
  assert.equal(calls.some((url) => url.includes("fast_download")), false);
});

test("41: a failed free file is tried before the member endpoint", async () => {
  const body = pdf();
  const hash = md5of(body);
  mockFetch((url) => {
    if (url.includes("/ads.php")) return page(`<title>Library Genesis</title><a href="get.php?md5=${hash}">GET</a>`);
    if (url.includes("/get.php")) return page("wrong bytes");
    if (url.includes("fast_download.json")) return page(JSON.stringify({ download_url: "https://member.invalid/file" }));
    if (url === "https://member.invalid/file") return page(body);
    return page("down", { status: 503 });
  });
  const result = await downloadBook({ md5: hash, output_dir: tmp(), use_member_quota: true });
  assert.equal(result.saved, true);
  assert.ok(calls.findIndex((u) => u.includes("/get.php")) < calls.findIndex((u) => u.includes("fast_download.json")));
  assert.match(result.errors.join("\n"), /MD5 mismatch/);
});

test("HTML and member JSON responses share the bounded text reader", async () => {
  let bytes = 0;
  let cancelled = false;
  mockFetch(() => page(new ReadableStream({
    pull(controller) {
      bytes += 1_000_000;
      controller.enqueue(new Uint8Array(1_000_000));
    },
    cancel() { cancelled = true; },
  })));
  await assert.rejects(getText("https://html.invalid/"), /50000000-byte text cap/);
  assert.ok(bytes <= 52_000_000 && cancelled, `${bytes}, cancelled=${cancelled}`);
  bytes = 0;
  cancelled = false;
  await assert.rejects(annas.fastDownload("d".repeat(32)), /50000000-byte text cap/);
  assert.ok(bytes <= 52_000_000 && cancelled, `${bytes}, cancelled=${cancelled}`);
  mockFetch(() => page("x".repeat(50_000_000)));
  assert.equal((await getText("https://html.invalid/")).length, 50_000_000);
});

test("fetch aborts mocked requests stalled before headers or in the body", async () => {
  mockFetch((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  }));
  await assert.rejects(getText("https://stall.invalid/headers"), /no response for 300 ms/);
  mockFetch(() => page(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("partial")); } })));
  await assert.rejects(getText("https://stall.invalid/body"), /no data for 150 ms/);
});

test("exclusive publication allows one concurrent writer and no partial final file", async () => {
  const dir = tmp();
  const body = pdf();
  const hash = md5of(body);
  mockDownload(hash, () => page(body));
  const results = await Promise.all([1, 2].map(() => downloadBook({ md5: hash, output_dir: dir, filename: "race.pdf" })));
  assert.equal(results.filter((r) => r.saved).length, 1);
  assert.match(results.find((r) => !r.saved).reason, /already exists/);
  assert.deepEqual(readFileSync(join(dir, "race.pdf")), body);
  assert.deepEqual(readdirSync(dir), ["race.pdf"]);
});

test("a failed staging copy preserves the old file and creates no new final file", async (t) => {
  const dir = tmp();
  writeFileSync(join(dir, "old.pdf"), "old");
  const body = pdf();
  const hash = md5of(body);
  const replacement = t.mock.method(fs, "createReadStream", () => new Readable({
    read() { this.push("partial"); this.destroy(new Error("injected staging failure")); },
  }));
  syncBuiltinESMExports();
  try {
    for (const filename of process.platform === 'win32' ? ["new.pdf", "old.pdf"] : ["new.pdf"]) {
      mockDownload(hash, () => page(body));
      const result = await downloadBook({ md5: hash, output_dir: dir, filename, overwrite: filename === 'old.pdf' });
      assert.equal(result.saved, false);
      assert.match(result.reason, /injected staging failure/);
      assert.equal(readFileSync(join(dir, "old.pdf"), "utf8"), "old");
      assert.equal(existsSync(join(dir, "new.pdf")), false);
      assert.deepEqual(readdirSync(dir), ["old.pdf"]);
    }
  } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
});

test("failed recycling retains and reports only owned partial/temp paths", {skip: process.platform !== 'win32'}, async (t) => {
  const dir = tmp();
  const body = pdf();
  const hash = md5of(body);
  const failure = t.mock.method(childProcess, "execFile", (_file, _args, _options, callback) => {
    queueMicrotask(() => callback(new Error("injected recycling failure")));
  });
  let retained = [];
  try {
    mockDownload(hash, () => page(body));
    const result = await downloadBook({ md5: hash, output_dir: dir });
    assert.equal(result.saved, true);
    retained = result.retained_cleanup_paths;
    assert.equal(retained.length, 2);
    assert.ok(retained.every((path) => existsSync(path)));
    assert.ok(retained.every((path) => path !== result.path));
    assert.deepEqual(readFileSync(result.path), body);
  } finally {
    failure.mock.restore();
    for (const path of retained) await recycleOwnedPath(path);
  }
});

test("Sci-Hub uses the final page URL and ignores unrelated PDF links", async () => {
  mockFetch(() => page('<a href="advert.pdf">Ad</a><embed type="application/pdf" src="unrelated.pdf">' +
    '<a onclick="location.href=\'other.pdf\'">save</a>', { url: "https://moved.invalid/sub/page" }));
  await assert.rejects(scihub.resolve("10.1/test"), /no usable PDF/);
  for (const [src, want] of [["paper.pdf#view=FitH", "https://moved.invalid/sub/paper.pdf"],
    ["//cdn.invalid/p.pdf", "https://cdn.invalid/p.pdf"], ["javascript:alert(1)", undefined]]) {
    mockFetch(() => page(`<iframe id="pdf" src="${src}"></iframe>`, { url: "https://moved.invalid/sub/page" }));
    if (want) assert.equal((await scihub.resolve("10.1/test")).pdfUrl, want);
    else await assert.rejects(scihub.resolve("10.1/test"), /no usable PDF/);
  }
  mockFetch(() => page('<div id="buttons"><a onclick="location.href=\'saved.pdf\'">save</a></div>',
    { url: "https://moved.invalid/sub/page" }));
  assert.equal((await scihub.resolve("10.1/test")).pdfUrl, "https://moved.invalid/sub/saved.pdf");
});

// --- 44 -------------------------------------------------------------------

test("44: relative links resolve against the final URL after redirects", async () => {
  const hash = "2".repeat(32);

  mockFetch(() =>
    page(
      `<title>Anna's Archive</title>${hash}` +
        `<a href="/slow_download/${hash}/0/1">Slow</a>` +
        `<a href="//cdn.invalid/ipfs/bafyX">IPFS</a>` +
        `<a href="javascript:void(0)">Download now</a>`,
      { url: `https://moved.invalid/md5/${hash}` }
    )
  );
  const d = await annas.details(hash);
  assert.deepEqual(d.downloadLinks.map((l) => l.url), [
    `https://moved.invalid/slow_download/${hash}/0/1`,
    "https://cdn.invalid/ipfs/bafyX",
  ]);

  mockFetch(() =>
    page(`<title>Library Genesis</title><a href="get.php?md5=${hash}&key=K">GET</a>`, {
      url: `https://moved.invalid/sub/ads.php?md5=${hash}`,
    })
  );
  const l = await libgen.downloadLinks(hash);
  assert.deepEqual(l.map((x) => x.url), [`https://moved.invalid/sub/get.php?md5=${hash}&key=K`]);

  mockFetch(() =>
    page(
      `<title>Z-Library</title><div class="book-item"><h3><a href="/book/1/t">Title</a></h3></div>` +
        `<div class="book-item"><h3><a>No link</a></h3></div>`,
      { url: "https://moved.invalid/s/q" }
    )
  );
  const z = await zlibrary.search("q", 5);
  assert.deepEqual(z.map((b) => b.url), ["https://moved.invalid/book/1/t", undefined]);
  assert.equal(z[0].md5, undefined); // 43: Z-Library results carry no MD5
});

// --- 45 -------------------------------------------------------------------

test("45: a numeric ID cell is not taken for the author", async () => {
  const html = readFileSync(new URL("./fixtures/libgen-is-search.html", import.meta.url), "utf8");
  mockFetch(() => page(html));
  const books = await libgen.search("geach", 10);
  assert.equal(books.length, 2);
  assert.equal(books[0].author, "Peter Geach");
  assert.equal(books[0].md5, "0123456789abcdef0123456789abcdef");
  assert.equal(books[1].author, undefined); // empty author cell: no guess
});

// --- audit 2026-10-14: data loss, key leak, caps, deadline ------------------

test("overwrite never moves a directory that has the target name", async () => {
  const dir = tmp();
  const hash = md5of(pdf());
  fs.mkdirSync(join(dir, "book.pdf"));
  writeFileSync(join(dir, "book.pdf", "keep.txt"), "mine");
  mockDownload(hash, () => page(pdf()));
  const r = await downloadBook({ md5: hash, output_dir: dir, filename: "book.pdf", overwrite: true });
  assert.equal(r.saved, false);
  assert.match(r.reason, process.platform === 'win32' ? /regular file/ : /Recycle Bin, Windows only/);
  assert.equal(readFileSync(join(dir, "book.pdf", "keep.txt"), "utf8"), "mine");
  assert.deepEqual(calls, []); // refused before any request
});

test("the member key is masked in every form an error can carry", async () => {
  const key = "ab+c/d=e f";
  const forms = [key, encodeURIComponent(key), encodeURI(key), "ab%2bc%2fd%3de+f"];
  const old = process.env.BIBLIO_ANNAS_API_KEY;
  process.env.BIBLIO_ANNAS_API_KEY = key;
  after(() => { process.env.BIBLIO_ANNAS_API_KEY = old; });
  mockFetch((url) => { throw new Error(`boom ${url} ${forms.join(" ")}`); });
  await assert.rejects(annas.fastDownload("a".repeat(32)), (e) => {
    for (const form of forms) assert.ok(!e.message.includes(form), `leaked: ${form}`);
    return /\*\*\*/.test(e.message);
  });
});

test("a request that keeps trickling bytes is cut at the total deadline", async () => {
  let timer;
  mockFetch(() => page(new ReadableStream({
    start(c) { timer = setInterval(() => c.enqueue(new TextEncoder().encode("x")), 50); },
    cancel() { clearInterval(timer); },
  })));
  try {
    await assert.rejects(getText("https://trickle.invalid/"), /total deadline/);
  } finally {
    clearInterval(timer);
  }
});

test("an invalid size cap or timeout falls back to the default", () => {
  const run = (env, expr) => childProcess.spawnSync(process.execPath, ["--input-type=module", "-e",
    `const m = await import(${JSON.stringify(new URL("../dist/", import.meta.url).href)} + ${JSON.stringify(expr[0])}); console.log(m.${expr[1]});`],
    { env: { ...process.env, ...env }, encoding: "utf8" }).stdout.trim();
  for (const bad of ["invalid", "-5", "0", "Infinity"])
    assert.equal(run({ BIBLIO_MAX_DOWNLOAD_BYTES: bad }, ["download.js", "MAX_DOWNLOAD_BYTES"]), String(500 * 1024 * 1024), bad);
  assert.equal(run({ BIBLIO_TIMEOUT_MS: "abc" }, ["http.js", "TIMEOUT_MS"]), "20000");
});

test('M4: non-Windows owned staging is removed and overwrite is refused before requests', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const dir = tmp();
  const stage = join(dir, 'stage');
  writeFileSync(stage, 'owned staging');
  Object.defineProperty(process, 'platform', {value: 'linux'});
  try {
    const result = await downloadBook({md5: 'a'.repeat(32), output_dir: dir, overwrite: true});
    assert.equal(result.saved, false);
    assert.match(result.reason, /Recycle Bin, Windows only/);
    assert.deepEqual(calls, []);
    await recycleOwnedPath(stage);
    assert.equal(existsSync(stage), false);
  } finally { Object.defineProperty(process, 'platform', platform); }
});

test('M7: a malformed member response is never retried', async () => {
  mockFetch(() => page('{bad json'));
  await assert.rejects(annas.fastDownload('a'.repeat(32)), /fast download failed/);
  assert.equal(calls.length, 1);
});

test('M9: a Sci-Hub mirror without a PDF falls through', async () => {
  mockFetch((url) => url.startsWith('https://scihub.invalid/') ? page('captcha') : page('<iframe id="pdf" src="paper.pdf"></iframe>'));
  const result = await scihub.resolve('10.1234/example');
  assert.equal(result.pdfUrl, 'https://scihub-b.invalid/paper.pdf');
  assert.equal(calls.length, 2);
});

test('M10: branded login pages are source failures, genuine empty searches are valid', async () => {
  mockFetch(() => page('<title>Library Genesis</title><table>Login required</table>'));
  for (const provider of [libgen, annas, zlibrary]) await assert.rejects(provider.search('query', 5), /login or error page/);
  mockFetch(() => page('No results'));
  for (const provider of [libgen, annas, zlibrary]) assert.deepEqual(await provider.search('query',5), []);
});

test('M11 M12 M16 M19: Libgen uses title columns, DOI paths, row metadata and redirected URLs', async () => {
  const hash = 'a'.repeat(32);
  mockFetch(() => page(`<table><tr><th>ID</th><th>Author</th><th>Title</th><th>Year</th><th>Language</th><th>Format</th></tr><tr><td>1984</td><td><a>Alexandria Catherine Montgomery</a></td><td><a href="ads.php?md5=${hash}">English PDF adventures</a></td><td>2020</td><td>French</td><td>EPUB</td></tr></table>`, {url:'https://moved.invalid/search'}));
  const [book] = await libgen.search('query',5);
  assert.equal(book.title,'English PDF adventures');
  assert.equal(book.author,'Alexandria Catherine Montgomery');
  assert.equal(book.year,'2020');
  assert.equal(book.language,'French');
  assert.equal(book.format,'EPUB');
  assert.equal(book.url,`https://moved.invalid/ads.php?md5=${hash}`);
  mockFetch(() => page(`<table><tr><th>Title</th><th>DOI</th></tr><tr><td><a href="ads.php?md5=${hash}">Dune</a></td><td><a href="https://doi.org/10.1234/a&amp;b?utm_source=libgen">Long download and DOI label</a></td></tr></table>`));
  const [paper] = await libgen.searchPapers('query',5);
  assert.equal(paper.title,'Dune');
  assert.equal(paper.doi,'10.1234/a&b');

  // Live libgen.li tablelibgen layout: composite first header with sort arrows,
  // title in edition.php anchor outside <b>, and md5 only on mirror badges ("1", "Libgen").
  mockFetch(() => page(
    `<table id="tablelibgen"><tr>` +
    `<th>ID <a href="?order=f_id">&#8597;</a> Time add. Title <a href="?order=title">&#8597;</a> Series</th>` +
    `<th>Author(s) <a href="?order=author">&#8597;</a></th><th>Publisher</th>` +
    `<th>Year <a href="?order=year">&#8597;</a></th><th>Language</th><th>Pages</th>` +
    `<th>Size <a href="?order=filesize">&#8597;</a></th><th>Ext. <a href="?order=extension">&#8597;</a></th><th>Mirrors</th></tr>` +
    `<tr><td><b><a href="series.php?id=1">Synthese Library</a></b><br>` +
    `<a href="edition.php?id=2">Peter Geach: Philosophical Encounters <i>1</i></a><br>` +
    `<a href="edition.php?id=2"><i><font color="green">DOI: 10.1007/978-94-015-7885-1</font></i></a></td>` +
    `<td>Peter Geach (auth.)</td><td>Springer</td><td>1991 October</td><td>English</td><td>327</td>` +
    `<td><a href="/file.php?id=2">5 MB</a></td><td>pdf</td>` +
    `<td><a href="/ads.php?md5=${hash}"><span>1</span></a> <a href="/ads.php?md5=${hash}"><span>Libgen</span></a></td></tr></table>`,
    { url: 'https://libgen.li/index.php?req=geach' }
  ));
  const [liBook] = await libgen.search('geach', 5);
  assert.equal(liBook.title, 'Peter Geach: Philosophical Encounters');
  assert.equal(liBook.author, 'Peter Geach (auth.)');
  assert.equal(liBook.year, '1991');
  assert.equal(liBook.language, 'English');
  assert.equal(liBook.format, 'PDF');
  assert.equal(liBook.size, '5 MB');
  const [liPaper] = await libgen.searchPapers('geach', 5);
  assert.equal(liPaper.title, 'Peter Geach: Philosophical Encounters');
  assert.equal(liPaper.doi, '10.1007/978-94-015-7885-1');

  // Malformed doi.org href must not abort searchPapers: skip broken-only row, fall back when possible, keep valid rows.
  mockFetch(() => page(
    `<table><tr><th>Title</th><th>DOI</th></tr>` +
    `<tr><td>Broken Only</td><td><a href="http://[bad/doi.org/10.1234/broken">bad</a></td></tr>` +
    `<tr><td>Fallback Text</td><td><a href="https://doi.org:999999/10.1234/badport">DOI 10.1234/from-text</a></td></tr>` +
    `<tr><td><a href="ads.php?md5=${hash}">Valid Row</a></td><td><a href="https://doi.org/10.1234/good">ok</a></td></tr>` +
    `</table>`,
    { url: 'https://libgen.li/index.php?req=test' }
  ));
  const safePapers = await libgen.searchPapers('test', 5);
  assert.equal(safePapers.length, 2);
  assert.equal(safePapers[0].title, 'Fallback Text');
  assert.equal(safePapers[0].doi, '10.1234/from-text');
  assert.equal(safePapers[1].title, 'Valid Row');
  assert.equal(safePapers[1].doi, '10.1234/good');
});

test('M13: IPFS fallback retains the nested file path and query', async () => {
  const hash='b'.repeat(32);
  mockFetch((url) => url.includes('annas') ? page(`${hash}<a href="https://gateway.invalid/ipfs/bafyCID/books/book.pdf?download=1">IPFS</a>`) : page('down',{status:503}));
  const {links} = await resolveDownloads(hash);
  assert.ok(links.some(link => link.url==='https://ipfs.invalid/ipfs/bafyCID/books/book.pdf?download=1'));
});

test('M15: leading comments and XML declarations cannot hide HTML', async () => {
  for(const prefix of ['<!--notice-->','<?xml version="1.0"?>','<!--one--> <!--two-->']) {
    const body=Buffer.from(prefix+'<html><body>Error</body></html>');
    const hash=md5of(body);
    mockDownload(hash,()=>page(body));
    const result=await downloadBook({md5:hash,output_dir:tmp(),filename:'book.pdf'});
    assert.equal(result.saved,false);
    assert.match(result.errors.join(' '),/got HTML/);
  }
});

test('M16 M17 M19: Anna uppercase hashes, isolated metadata, final host', async () => {
  const a='A'.repeat(32), b='B'.repeat(32);
  mockFetch(() => page(`<div><div><a href="/md5/${a}"><h3>English PDF 1984</h3></a><div>French EPUB 2020</div></div><div><a href="/md5/${b}"><h3>Other</h3></a><div>German PDF 2021</div></div></div>`,{url:'https://moved.invalid/search'}));
  const [first,second]=await annas.search('query',5);
  assert.equal(first.md5,a.toLowerCase());
  assert.equal(first.format,'EPUB'); assert.equal(first.year,'2020'); assert.equal(first.language,'French');
  assert.equal(second.format,'PDF'); assert.equal(second.year,'2021'); assert.equal(second.language,'German');
  assert.equal(first.url,`https://moved.invalid/md5/${a.toLowerCase()}`);
});

test('M18: reflected hashes alone are not record metadata', async () => {
  const hash='c'.repeat(32);
  mockFetch(() => page(`<p>You requested ${hash}</p>`));
  await assert.rejects(annas.details(hash),/no title or download metadata/);
  await assert.rejects(libgen.downloadLinks(hash),/no download metadata/);
});

test('M20: details return available bibliographic fields', async () => {
  const hash='c'.repeat(32);
  mockFetch(() => page(`<h1>Title</h1>${hash}<dl><dt>Author:</dt><dd>Augustine</dd><dt>Publisher</dt><dd>Press</dd><dt>ISBN</dt><dd>1234567890</dd><dt>Page count</dt><dd>321</dd></dl>`));
  const result=await annas.details(hash);
  assert.equal(result.author,'Augustine'); assert.equal(result.publisher,'Press');
  assert.equal(result.isbn,'1234567890'); assert.equal(result.pages,'321');
});

test('M21: empty and relative output directories are refused before requests', async () => {
  for (const output_dir of ['', '.', 'relative']) {
    const result=await downloadBook({md5:'a'.repeat(32),output_dir});
    assert.equal(result.saved,false); assert.match(result.reason,/absolute path/);
  }
  assert.deepEqual(calls,[]);
});

test('M22: declared Windows-1252 text preserves accented titles', async () => {
  mockFetch(() => page(Buffer.from([0x43,0x61,0x66,0xe9]),{headers:{'Content-Type':'text/html; charset=windows-1252'}}));
  assert.equal(await getText('https://charset.invalid/'),'Café');
});

test('M23: smoke exits nonzero when its mocked book search fails', () => {
  const result=childProcess.spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',
    `(await import('./src/http.ts')).setLookupForTest(async()=>[{address:'93.184.216.34',family:4}]); globalThis.fetch=async()=>new Response('down',{status:503}); await import('./scripts/smoke.ts');`],{encoding:'utf8',timeout:15000});
  assert.notEqual(result.status,0); assert.match(result.stderr,/book search returned no results/);
  assert.doesNotMatch(result.stdout,/smoke test complete/);
});

test('M25: configured header, idle and total durations are actually scheduled', async (t) => {
  const native=globalThis.setTimeout;
  const durations=[];
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{durations.push(ms);return native(fn,ms,...args);});
  mockFetch(() => page('text'));
  assert.equal(await getText('https://timers.invalid/'),'text');
  assert.ok(durations.includes(300)); assert.ok(durations.includes(150)); assert.ok(durations.includes(900));
});

test('X10: server failures are not fetched twice and alternate errors preserve both paths', async () => {
  mockFetch(() => page('down',{status:503}));
  await assert.rejects(libgen.search('query',5),/HTTP 503/);
  assert.equal(calls.length,2);
  mockFetch((url) => page('down',{status:url.includes('/index.php')?404:502}));
  await assert.rejects(libgen.search('query',5),(error)=> /HTTP 504|HTTP 404/.test(error.message) && /alternate path:.*HTTP 502/.test(error.message));
  assert.equal(calls.length,4);
});

test('doh_preload enforces async cache callbacks, HTTP status checks, URL encoding and timeouts', (t) => {
  const preload = join(process.cwd(), '..', 'doh_preload.cjs');
  if (!existsSync(preload)) { t.skip('doh_preload.cjs not present in parent directory'); return; }
  const script = `
    const assert = require('node:assert/strict');
    const dns = require('node:dns');
    const https = require('node:https');
    const EventEmitter = require('node:events');
    let lastOpts, mode = 'ok';
    https.get = (opts, cb) => {
      lastOpts = opts;
      const req = new EventEmitter();
      req.destroy = (err) => setImmediate(() => req.emit('error', err));
      setImmediate(() => {
        if (mode === 'timeout') { req.emit('timeout'); return; }
        const res = new EventEmitter();
        res.resume = () => {};
        res.statusCode = mode === '503' ? 503 : 200;
        cb(res);
        if (mode === 'ok') {
          res.emit('data', JSON.stringify({ Answer: [{ type: 1, data: '93.184.216.34' }] }));
          res.emit('end');
        }
      });
      return req;
    };
    require(${JSON.stringify(preload)});
    dns.lookup('libgen.li?x=1', (err, ip, fam) => {
      assert.ifError(err);
      assert.equal(ip, '93.184.216.34');
      assert.equal(fam, 4);
      assert.ok(lastOpts.path.includes('libgen.li%3Fx%3D1'));
      let sync = true;
      dns.lookup('libgen.li?x=1', { all: true }, (err2, list) => {
        assert.ifError(err2);
        assert.equal(sync, false, 'cache hit callback must be async');
        assert.deepEqual(list, [{ address: '93.184.216.34', family: 4 }]);
        mode = '503';
        dns.lookup('annas-archive.org', (err3) => {
          assert.match(err3.message, /HTTP 503/);
          mode = 'timeout';
          dns.lookup('z-lib.io', (err4) => {
            assert.match(err4.message, /timeout/);
            console.log('DOH_OK');
          });
        });
      });
      sync = false;
    });
  `;
  const r = childProcess.spawnSync(process.execPath, ['-e', script],
    { env: { ...process.env, DOH_TIMEOUT_MS: '50' }, encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DOH_OK/);
});

// --- #4: SSRF, DNS validation, manual redirects, Headers handling -----------

test("SSRF: isPublicIp allows public IPs and rejects private/loopback/mapped/NAT64 ranges", () => {
  for (const ok of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:93.184.216.34"]) {
    assert.equal(isPublicIp(ok), true, `expected public: ${ok}`);
  }
  for (const bad of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "127.255.255.254",
    "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1",
    "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.51.100.1", "203.0.113.1",
    "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe",
    "64:ff9b::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::93.184.216.34", "64:ff9b:1::1",
    "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "ff02::1",
    "2001:db8::1", "2001::1", "2002:7f00:1::1", "not-an-ip",
  ]) {
    assert.equal(isPublicIp(bad), false, `expected blocked: ${bad}`);
  }
});

test("SSRF: assertPublicUrl rejects schemes, localhost variants, hex-mapped IPv6, and private DNS", async () => {
  for (const url of [
    "file:///C:/Windows/win.ini",
    "ftp://example.invalid/book.pdf",
    "http://localhost/admin",
    "http://LOCALHOST./admin",
    "http://foo.localhost/admin",
    "http://127.0.0.1:8080/",
    "http://0177.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[64:ff9b::93.184.216.34]/",
  ]) {
    await assert.rejects(getText(url), /Blocked non-(HTTP|public)/, url);
  }
  assert.deepEqual(calls, []);

  setLookupForTest(async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "10.0.0.5", family: 4 },
  ]);
  await assert.rejects(getText("https://mixed-dns.invalid/book"), /Blocked non-public IP 10\.0\.0\.5/);
  assert.deepEqual(calls, []);
});

test("SSRF: manual redirects block private hops, cap hops, drain 3xx bodies, rewrite POST, and strip auth/cookie cross-origin", async () => {
  // 1) Redirect to loopback is blocked before fetching target, and 3xx body is cancelled
  let cancelled3xx = false;
  mockFetch(() =>
    page(
      new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode("redirect body")); },
        cancel() { cancelled3xx = true; },
      }),
      { status: 302, headers: { location: "http://[::ffff:127.0.0.1]/secret" } }
    )
  );
  await assert.rejects(getText("https://origin.invalid/start"), /Blocked non-public IP/);
  assert.deepEqual(calls, ["https://origin.invalid/start"]);
  assert.equal(cancelled3xx, true);

  // 2) Max 5 redirect hops enforced (6th redirect throws)
  let hopCount = 0;
  mockFetch((url) => {
    hopCount++;
    return page("", { status: 302, headers: { location: `https://origin.invalid/hop/${hopCount}` } });
  });
  await assert.rejects(getText("https://origin.invalid/hop/0"), /Too many redirects/);
  assert.equal(calls.length, 6);

  // 3) Cross-origin redirect strips Authorization/Cookie case-insensitively (even with Headers instance),
  //    converts POST 302 -> GET without body, and propagates finalUrl in fetchFromMirrors
  const seen = [];
  mockFetch((url, init) => {
    const h = new Headers(init.headers);
    seen.push({
      url,
      method: init.method,
      body: init.body,
      redirect: init.redirect,
      auth: h.get("authorization"),
      cookie: h.get("cookie"),
      custom: h.get("x-custom"),
    });
    if (url === "https://a.invalid/submit") {
      return page("", { status: 302, headers: { location: "/same-origin" } });
    }
    if (url === "https://a.invalid/same-origin") {
      return page("", { status: 303, headers: { location: "https://b.invalid/final" } });
    }
    return page("final-ok");
  });
  const initHeaders = new Headers({
    AUTHORIZATION: "Bearer secret-tok",
    Cookie: "sid=xyz",
    "X-Custom": "keep-me",
  });
  const result = await fetchFromMirrors(
    "redir-test",
    ["https://a.invalid"],
    (b) => `${b}/submit`,
    undefined,
    { method: "POST", body: "payload=1", headers: initHeaders }
  );
  assert.equal(result.html, "final-ok");
  assert.equal(result.finalUrl, "https://b.invalid/final");
  assert.equal(seen.length, 3);
  assert.equal(seen[0].redirect, "manual");
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].body, "payload=1");
  assert.equal(seen[0].auth, "Bearer secret-tok");
  assert.equal(seen[0].cookie, "sid=xyz");
  assert.equal(seen[0].custom, "keep-me");
  // Hop 1: same-origin POST 302 -> GET, body dropped, credentials preserved
  assert.equal(seen[1].method, "GET");
  assert.equal(seen[1].body, undefined);
  assert.equal(seen[1].auth, "Bearer secret-tok");
  assert.equal(seen[1].cookie, "sid=xyz");
  // Hop 2: cross-origin 303 -> credentials stripped, custom header kept
  assert.equal(seen[2].method, "GET");
  assert.equal(seen[2].auth, null);
  assert.equal(seen[2].cookie, null);
  assert.equal(seen[2].custom, "keep-me");
});

test("SSRF: assertPublicUrl uses callback dns.lookup so doh_preload.cjs stays effective", (t) => {
  const preload = join(process.cwd(), "..", "doh_preload.cjs");
  if (!existsSync(preload)) { t.skip("doh_preload.cjs not present in parent directory"); return; }
  const httpMod = new URL("../dist/http.js", import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const https = require('node:https');
    const EventEmitter = require('node:events');
    let answerIp = '93.184.216.34';
    let dohCalls = 0;
    https.get = (_opts, cb) => {
      dohCalls++;
      const req = new EventEmitter();
      req.destroy = (err) => setImmediate(() => req.emit('error', err));
      setImmediate(() => {
        const res = new EventEmitter();
        res.resume = () => {};
        res.statusCode = 200;
        cb(res);
        res.emit('data', JSON.stringify({ Answer: [{ type: 1, data: answerIp }] }));
        res.emit('end');
      });
      return req;
    };
    require(${JSON.stringify(preload)});
    const { assertPublicUrl } = await import(${JSON.stringify(httpMod)});
    await assertPublicUrl('https://libgen.li/test');
    assert.equal(dohCalls, 1);
    answerIp = '127.0.0.1';
    await assert.rejects(assertPublicUrl('https://annas-archive.org/test'), /Blocked non-public IP 127\\.0\\.0\\.1/);
    assert.equal(dohCalls, 2);
    console.log('DOH_SSRF_OK');
  `;
  const r = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, DOH_TIMEOUT_MS: "500" },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DOH_SSRF_OK/);
});
