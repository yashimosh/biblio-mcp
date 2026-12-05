// Sci-Hub provider — academic papers by DOI / title / URL.
//
// Sci-Hub takes a DOI (or an article URL/title) and returns a page embedding
// the PDF. We POST the identifier and extract the PDF src from the response.

import * as cheerio from "cheerio";
import { absUrl, fetchFromMirrors } from "../http.js";
import { SCIHUB_MIRRORS } from "../mirrors.js";
import type { Paper } from "../types.js";

const GROUP = "scihub";

function pdfSource($: cheerio.CheerioAPI): string {
  return ($("embed#pdf, iframe#pdf, #article embed, #article iframe").first().attr("src") ||
    ($("#article a:contains('save'), #article button:contains('save'), #buttons a:contains('save'), #buttons button:contains('save')").attr("onclick") || "").match(/location\.href=['"]([^'"]+)['"]/)?.[1] || "").replace(/#.*$/, "");
}

/**
 * Resolve a paper via Sci-Hub. `identifier` may be a DOI, an article URL, or a
 * title. Returns the paper with a `pdfUrl` when one is found.
 */
export async function resolve(identifier: string): Promise<Paper> {
  const id = identifier.trim();
  // No page validator on purpose: Sci-Hub's captcha pages still embed the PDF
  // URL, so a "challenge" page is a usable answer here.
  const { html, finalUrl } = await fetchFromMirrors(
    GROUP,
    SCIHUB_MIRRORS,
    (b) => `${b}/${encodeURIComponent(id)}`,
    (page) => absUrl(pdfSource(cheerio.load(page)), "https://scihub.invalid/") && pdfSource(cheerio.load(page)) ? undefined : "no usable PDF"
  );

  const $ = cheerio.load(html);

  // The PDF lives in an <embed>/<iframe id="pdf"> or a "save" button onclick.
  const pdfSrc = pdfSource($);

  const title =
    $("#citation i").first().text().trim() ||
    $("title").text().trim() ||
    id;

  const doi = id.match(/10\.\d{4,9}\/\S+/)?.[0];

  return {
    source: "scihub",
    title,
    doi,
    url: finalUrl,
    pdfUrl: pdfSrc ? absUrl(pdfSrc, finalUrl) : undefined,
    mirrors: SCIHUB_MIRRORS.map((m) => `${m}/${encodeURIComponent(id)}`),
  };
}
