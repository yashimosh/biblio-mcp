// Library Genesis provider.
//
// Libgen is the fastest path to a *directly downloadable* file: its md5 records
// resolve to a real get.php link with no waitlist or captcha. We scrape the
// search table (structure differs slightly across the .li vs .is mirror
// families, so the parser is defensive) and resolve downloads via the md5.

import * as cheerio from "cheerio";
import { absUrl, expectPage, fetchFromMirrors } from "../http.js";
import { LIBGEN_MIRRORS } from "../mirrors.js";
import type { Book, DownloadLink, Paper } from "../types.js";

const GROUP = "libgen";
const isLibgen = expectPage(/<table\b|no (?:results|matches)|0 results/i, "Libgen search");
const MIRROR_BADGE_RE = /^(?:\[|\d+$|get$|download$|libgen\b|sci-hub\b|anna'?s\s+arch|randombook|mirror)/i;

function tableHeaders($: cheerio.CheerioAPI, $row: cheerio.Cheerio<any>): string[] {
  return $row
    .closest("table")
    .find("tr")
    .first()
    .find("th, td")
    .map((_j, c) => $(c).text().replace(/[\u2190-\u21ff]/g, "").replace(/\s+/g, " ").trim().toLowerCase())
    .get();
}

function extractRowTitle($: cheerio.CheerioAPI, $row: cheerio.Cheerio<any>, headers: string[]): string {
  const titleIndex = headers.findIndex((h) => /^(title|article|article title)$/.test(h));
  if (titleIndex >= 0) {
    const text = $row.find("td").eq(titleIndex).text().replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  const editionLink = $row
    .find('a[href*="edition.php"]')
    .filter((_j, a) => $(a).closest("b").length === 0 && $(a).find("font").length === 0)
    .first();
  if (editionLink.length) {
    const clone = editionLink.clone();
    clone.find("i, font").remove();
    const text = clone.text().replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  return $row
    .find('a[href*="md5="], a[href*="/md5/"]')
    .filter((_j, a) => !MIRROR_BADGE_RE.test($(a).text().trim()))
    .first()
    .text()
    .replace(/\s+/g, " ")
    .trim();
}

async function searchPage(primary: (base: string) => string, alternate: (base: string) => string) {
  try {
    return await fetchFromMirrors(GROUP, LIBGEN_MIRRORS, primary, isLibgen);
  } catch (first) {
    if (!/HTTP (404|405)\b/.test((first as Error).message)) throw first;
    try {
      return await fetchFromMirrors(GROUP, LIBGEN_MIRRORS, alternate, isLibgen);
    } catch (second) {
      throw new Error(`${(first as Error).message}; alternate path: ${(second as Error).message}`);
    }
  }
}

/** Search Library Genesis scimag (academic articles) by keyword or DOI. */
export async function searchPapers(
  query: string,
  limit: number
): Promise<Paper[]> {
  // topics[]=a scopes the search to scimag (articles). Confirmed against the
  // .li family; the .is family exposes the same collection at /scimag/.
  const { html, finalUrl } = await searchPage(
    (b) => `${b}/index.php?req=${encodeURIComponent(query)}&topics%5B%5D=a&res=100`,
      (b) => `${b}/scimag/?q=${encodeURIComponent(query)}`,
  );

  const $ = cheerio.load(html);
  const papers: Paper[] = [];
  const seen = new Set<string>();

  $("table tr").each((_i, row) => {
    if (papers.length >= limit) return false;
    const $row = $(row);
    const rowHtml = $row.html() || "";
    const doiLink = $row.find('a[href*="doi.org/"]').first().attr("href");
    const rowText = $row.find("td, th, a, font, i, b, span").map((_j, el) => $(el).text()).get().join(" ") || $row.text();
    const doiUrl = doiLink ? absUrl(doiLink, finalUrl) : undefined;
    const doi = (doiUrl ? new URL(doiUrl).pathname.slice(1) : undefined) ||
      rowText.match(/10\.\d{4,9}\/[^\s<>]+/)?.[0];
    const md5 = rowHtml.match(/md5=([a-f0-9]{32})/i)?.[1]?.toLowerCase();
    const key = doi || md5;
    if (!key || seen.has(key)) return;

    const headers = tableHeaders($, $row);
    const title = extractRowTitle($, $row, headers);
    if (!title) return;

    seen.add(key);
    papers.push({
      source: "libgen",
      title,
      doi,
      url: md5 ? absUrl(`/ads.php?md5=${md5}`, finalUrl) : undefined,
      mirrors: md5 ? [absUrl(`/ads.php?md5=${md5}`, finalUrl)!] : undefined,
    });
  });

  return papers;
}

export async function search(query: string, limit: number): Promise<Book[]> {
  // The .li family uses index.php; the .is/.rs family uses search.php. Try a
  // path that both understand, then fall back.
  const { html, finalUrl } = await searchPage(
    (b) => `${b}/index.php?req=${encodeURIComponent(query)}&res=100`,
      (b) => `${b}/search.php?req=${encodeURIComponent(query)}&res=100&column=def`,
  );

  const $ = cheerio.load(html);
  const books: Book[] = [];
  const seen = new Set<string>();

  // Collect md5s from any ads.php / md5 links present in each row, and read the
  // row's cell text for metadata.
  $("table tr").each((_i, row) => {
    if (books.length >= limit) return false;
    const $row = $(row);
    const rowHtml = $row.html() || "";
    const md5 =
      rowHtml.match(/md5=([a-f0-9]{32})/i)?.[1]?.toLowerCase() ||
      rowHtml.match(/\/md5\/([a-f0-9]{32})/i)?.[1]?.toLowerCase();
    if (!md5 || seen.has(md5)) return;

    const cells = $row.find("td");
    if (cells.length < 3) return;

    const headers = tableHeaders($, $row);
    const field = (pattern: RegExp) => {
      const index = headers.findIndex((h) => pattern.test(h));
      return index < 0 ? undefined : cells.eq(index).text().trim() || undefined;
    };
    const title = extractRowTitle($, $row, headers);
    if (!title) return;

    const cellText = cells.map((_j, c) => $(c).text().trim()).get();
    const titleCell = cells.toArray().findIndex((c) => $(c).text().trim() === title || $(c).find('a[href*="edition.php"]').length > 0);
    const joined = cellText.slice(titleCell >= 0 ? titleCell + 1 : 2).join(" | ");

    const year = (field(/^year$/) || joined).match(/\b(1[5-9]\d{2}|20\d{2})\b/)?.[1];
    const fmt = (field(/^(format|ext\.?|extension)$/) || joined).match(/\b(pdf|epub|mobi|djvu|azw3|fb2)\b/i)?.[1];
    const size = (field(/^size$/) || joined).match(/(\d+(?:\.\d+)?\s?(?:KB|MB|GB))/i)?.[1];
    const lang = joined.match(
      /\b(English|Spanish|French|German|Russian|Chinese|Arabic|Portuguese|Italian|Dutch|Japanese|Korean|Turkish|Persian)\b/i
    )?.[1];
    // Best-effort: explicit Author(s) column when present, else first cell (or
    // second when the first is a bare numeric ID in the .is layout).
    const authorIndex = headers.findIndex((h) => /^author(\(s\))?$/.test(h));
    const cell = authorIndex >= 0 ? cellText[authorIndex] : (/^\d+$/.test(cellText[0]) ? cellText[1] : cellText[0]);
    const author = cell && cell.length < 120 ? cell : undefined;

    seen.add(md5);
    books.push({
      source: "libgen",
      md5,
      title,
      author,
      year,
      language: field(/^language$/) || lang,
      format: fmt?.toUpperCase(),
      size: size?.replace(/\s+/, " "),
      url: absUrl(`/ads.php?md5=${md5}`, finalUrl),
    });
  });

  return books;
}

/**
 * Resolve a directly-downloadable URL for an md5 via the Libgen "ads"/download
 * page. Returns every candidate found (get.php, cdn, mirror partners).
 */
export async function downloadLinks(md5: string): Promise<DownloadLink[]> {
  // A real download page names its own md5; a parked or challenge page does not.
  const { html, finalUrl } = await fetchFromMirrors(
    GROUP,
    LIBGEN_MIRRORS,
    (b) => `${b}/ads.php?md5=${md5}`,
    (page) => expectPage(new RegExp(md5, 'i'), 'Libgen download')(page) ||
      (/href=["'][^"']*(?:get\.php\?|\/get\b|download|cdn|annas-archive|libgen\.pw|randombook)/i.test(page)
        ? undefined : 'record has no download metadata')
  );
  const $ = cheerio.load(html);
  const links: DownloadLink[] = [];
  const push = (url: string, label: string, direct: boolean) => {
    const full = absUrl(url, finalUrl);
    if (full && !links.some((l) => l.url === full)) links.push({ source: "libgen", label, url: full, direct });
  };

  $("a").each((_i, el) => {
    const href = $(el).attr("href") || "";
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (/get\.php\?/i.test(href)) push(href, "Libgen direct (get.php)", true);
    else if (/\/get\b|cdn|download/i.test(href) && /^(get|download|libgen)/i.test(text))
      push(href, text || "download", true);
    else if (/(annas-archive|libgen\.pw|randombook)/i.test(href))
      push(href, `mirror: ${text || href}`, false);
  });

  return links;
}
