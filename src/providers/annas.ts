// Anna's Archive provider.
//
// Anna's Archive is the broadest aggregator — it indexes Libgen, Z-Library,
// Sci-Hub/scimag, IPFS, and more. We use it as the primary book source and as
// the detail/metadata resolver for any md5.

import * as cheerio from "cheerio";
import { absUrl, expectPage, fetchFromMirrors, getText } from "../http.js";
import { ANNAS_MIRRORS } from "../mirrors.js";
import type { Book, DownloadLink } from "../types.js";

const GROUP = "annas";

/** Pull the first metadata line out of a result block and parse loosely. */
function parseMeta(metaText: string): Partial<Book> {
  const out: Partial<Book> = {};
  const year = metaText.match(/\b(1[5-9]\d{2}|20\d{2})\b/);
  if (year) out.year = year[1];
  const fmt = metaText.match(/\b(pdf|epub|mobi|djvu|azw3|cbr|cbz|fb2)\b/i);
  if (fmt) out.format = fmt[1].toUpperCase();
  const size = metaText.match(/(\d+(?:\.\d+)?\s?(?:KB|MB|GB))/i);
  if (size) out.size = size[1].replace(/\s+/, " ");
  const lang = metaText.match(
    /\b(English|Spanish|French|German|Russian|Chinese|Arabic|Portuguese|Italian|Dutch|Japanese|Korean|Turkish|Persian|Hindi|Polish|Ukrainian)\b/i
  );
  if (lang) out.language = lang[1];
  return out;
}

export async function search(query: string, limit: number): Promise<Book[]> {
  const { html, finalUrl } = await fetchFromMirrors(
    GROUP,
    ANNAS_MIRRORS,
    (b) => `${b}/search?q=${encodeURIComponent(query)}`,
    expectPage(/\/md5\/[a-f0-9]{32}|no (?:results|matches)|0 results/i, "Anna's Archive search")
  );
  const books: Book[] = [];
  const seen = new Set<string>();

  // Each record is an <a href="/md5/HASH"> block. Anna's ships some results
  // inside HTML comments (lazy-render); strip comment markers first so the
  // parser sees them too.
  const normalized = html.replace(/<!--/g, "").replace(/-->/g, "");
  const $$ = cheerio.load(normalized);

  $$('a[href^="/md5/"]').each((_i, el) => {
    if (books.length >= limit) return false;
    const href = $$(el).attr("href") || "";
    const md5 = href.match(/\/md5\/([a-f0-9]{32})/i)?.[1]?.toLowerCase();
    if (!md5 || seen.has(md5)) return;

    const block = $$(el);
    const text = block.text().replace(/\s+/g, " ").trim();
    // Title is the most prominent text node; fall back to the block text.
    const title =
      block.find("h3").first().text().trim() ||
      block.find(".text-xl, .font-bold, .text-lg").first().text().trim() ||
      text.slice(0, 120);
    if (!title) return;

    const coverUrl = block.find("img").first().attr("src") || undefined;
    // Metadata typically lives in sibling divs after the cover anchor.
    const parent = block.parent();
    const meta = (parent.find('a[href^="/md5/"]').length === 1 ? parent : block).clone();
    meta.find("h3, .text-xl, .font-bold, .text-lg").remove();
    const metaText = meta.text().replace(/\s+/g, " ").trim();

    seen.add(md5);
    books.push({
      source: "annas",
      md5,
      title,
      url: absUrl(`/md5/${md5}`, finalUrl),
      coverUrl,
      ...parseMeta(metaText),
    });
  });

  return books;
}

/** Fetch the md5 detail page and extract structured metadata + links. */
export async function details(
  md5: string
): Promise<Book & { downloadLinks: DownloadLink[] }> {
  // A real record page names its own md5; a parked or challenge page does not.
  const { html, finalUrl } = await fetchFromMirrors(
    GROUP,
    ANNAS_MIRRORS,
    (b) => `${b}/md5/${md5}`,
    (page) => {
      const problem = expectPage(new RegExp(md5, 'i'), 'record')(page);
      if (problem) return problem;
      const $ = cheerio.load(page);
      return $('h1').text().trim() || extractDownloadLinks($, 'https://record.invalid/').length
        ? undefined : 'record has no title or download metadata';
    }
  );
  const $ = cheerio.load(html);

  const title = $("h1").first().text().trim() || $("title").text().trim();
  const metaText = $("h1").first().parent().find(".text-sm, .metadata").first().text().replace(/\s+/g, " ").trim();
  const metadata: Partial<Book> = {};
  const fields: Record<string, keyof Book> = { author: "author", authors: "author", publisher: "publisher", isbn: "isbn", pages: "pages", "page count": "pages", year: "year", language: "language", format: "format", size: "size" };
  $("dt, tr").each((_i, el) => {
    const label = $(el).is("dt") ? $(el).text() : $(el).find("th, td").first().text();
    const value = $(el).is("dt") ? $(el).next("dd").text() : $(el).find("td").last().text();
    const field = fields[label.trim().replace(/:$/, "").toLowerCase()];
    if (field && value.trim()) metadata[field] = value.trim() as never;
  });

  const downloadLinks = extractDownloadLinks($, finalUrl);

  return {
    source: "annas",
    md5,
    title,
    url: finalUrl,
    ...parseMeta(metaText),
    ...metadata,
    downloadLinks,
  };
}

/**
 * Member fast-download. Per Anna's Archive's own FAQ this is the ONE stable
 * JSON API they offer: `/dyn/api/fast_download.json` (docs live inside the JSON
 * response itself). Everything else — custom search, iterating files — they
 * point at their ElasticSearch/MariaDB dumps and torrent lists instead.
 *
 * Two reasons this matters beyond speed:
 *   1. It returns a direct file URL, skipping the slow-download waiting page.
 *   2. It is a JSON endpoint, so it is not behind the DDoS-Guard JS challenge
 *      that blocks the HTML mirrors from any non-browser client.
 *
 * Every call spends one of the account's daily fast downloads, so this runs
 * only when the caller asked for it (download_book `use_member_quota`), never
 * during plain link lookup. Throws when no key is set or no mirror yields a
 * URL. The key is read from the environment and never logged, echoed, or
 * included in the returned label or in an error.
 */
export async function fastDownload(md5: string): Promise<DownloadLink> {
  const key = (process.env.BIBLIO_FAST_API_KEY || process.env.BIBLIO_ANNAS_API_KEY)?.trim();
  if (!key) throw new Error("fast download: BIBLIO_FAST_API_KEY is not set");

  const failures: string[] = [];
  // A request may spend quota even when its response fails; never retry it.
  for (const base of ANNAS_MIRRORS.slice(0, 1)) {
    try {
      const data: any = JSON.parse(await getText(
        `${base}/dyn/api/fast_download.json?md5=${md5}&key=${encodeURIComponent(key)}`
      ));
      const url: unknown = data?.download_url ?? data?.url;
      if (typeof url !== "string" || !url) {
        failures.push(`${base} -> ${data?.error ?? "no download_url in response"}`);
        break;
      }

      // Surface remaining quota when the API reports it, so a run can see it
      // is burning through the daily allowance.
      const left =
        data?.account_fast_download_info?.downloads_left ??
        data?.downloads_left;
      const label =
        typeof left === "number"
          ? `Anna's Archive fast download (member, ${left} left today)`
          : "Anna's Archive fast download (member)";

      return { source: "annas", label, url, direct: true };
    } catch (err) {
      // Quota may already be spent; report this response without retrying.
      failures.push(`${base} -> ${(err as Error).message}`);
    }
  }
  let message = `fast download failed: ${failures.join("; ")}`;
  const forms = [key, encodeURIComponent(key), encodeURI(key), new URLSearchParams({ key }).toString().slice(4)];
  for (const form of forms.sort((a, b) => b.length - a.length)) {
    const pattern = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%[0-9A-F]{2}/g, (part) => `%${part.slice(1).split("").map((c) => /[A-F]/.test(c) ? `[${c}${c.toLowerCase()}]` : c).join("")}`);
    message = message.replace(new RegExp(pattern, "g"), "***");
  }
  throw new Error(message);
}

function extractDownloadLinks(
  $: cheerio.CheerioAPI,
  pageUrl: string
): DownloadLink[] {
  const links: DownloadLink[] = [];
  $("a").each((_i, el) => {
    const href = $(el).attr("href") || "";
    const text = $(el).text().replace(/\s+/g, " ").trim();
    const isDownload =
      /\/(slow_download|fast_download|download)\//.test(href) ||
      /ipfs/i.test(href) ||
      /^download/i.test(text) ||
      /download now|option #/i.test(text.toLowerCase());
    if (!isDownload) return;
    const url = absUrl(href, pageUrl);
    if (!url) return;
    links.push({
      source: "annas",
      label: text.slice(0, 80) || "download",
      url,
      direct: /ipfs|\.(pdf|epub|mobi|djvu)(\?|$)/i.test(url),
    });
  });
  return links;
}
