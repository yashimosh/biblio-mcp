#!/usr/bin/env node
// biblio-mcp — Personal Library & Academic Reference Resolver.
// Search books and papers, resolve document references, fetch files.
//
// Transport: stdio. Run with `npx biblio-mcp` or `node dist/index.js`.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createRequire } from "node:module";
import { downloadBook, type DownloadBookArgs } from "./download.js";
import {
  searchBooks,
  resolveDownloads,
  BOOK_SOURCES,
  annas,
  libgen,
  scihub,
} from "./providers/index.js";
import type { SourceId } from "./types.js";
import { findBookFile } from "./find-book-file.js";
import type { FindBookFileInput } from "./find-book-file.js";
import { getText, CONFIGURED_PROXY } from "./http.js";
import {
  ANNAS_MIRRORS,
  LIBGEN_MIRRORS,
  SCIHUB_MIRRORS,
  IPFS_GATEWAYS,
} from "./mirrors.js";

// package.json sits one level above both src/ and dist/.
const { version } = createRequire(import.meta.url)("../package.json");

const server = new McpServer({ name: "biblio-mcp", version });

const json = (data: unknown, isError = false) => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

const unique = <T>(values: T[]) => [...new Set(values)];
const sourceValues = ["archive", "catalog", "supplemental"] as const;

function normalizeSources(sources?: string[]): SourceId[] {
  if (!sources || !sources.length) return ["archive", "catalog", "supplemental"];
  return unique(
    sources.map((s) => {
      if (s === "archive" || s === "annas") return "annas";
      if (s === "catalog" || s === "libgen") return "libgen";
      if (s === "supplemental" || s === "zlibrary") return "zlibrary";
      return s as SourceId;
    })
  );
}

const findBookFileInput = {
  title: z.string().trim().min(1).max(300).describe("Book title or title segment."),
  author: z.string().trim().min(1).max(200).optional().describe("Author name."),
  format_priority: z.array(z.enum(["PDF", "EPUB"])).min(1).optional().transform((values) => unique(values ?? ["PDF", "EPUB"])),
  language_priority: z.array(z.enum(["zh", "original"])).min(1).optional().transform((values) => unique(values ?? ["zh", "original"])),
  allow_original: z.boolean().optional().default(true),
  sources: z.array(z.string()).min(1).optional().transform((values) => normalizeSources(values)),
  limit: z.number().int().min(1).max(10).optional().default(5),
  resolve_links: z.boolean().optional().default(true),
};

// ---------------------------------------------------------------------------
// find_book_file — find editions and candidate references
// ---------------------------------------------------------------------------
server.tool(
  "find_book_file",
  "Find a likely book file by title and optional author across library reference catalogs. " +
    "Searches preferred editions and returns catalog metadata, detail pages, and candidate download links; " +
    "it never downloads or writes a file.",
  findBookFileInput,
  async (input) => json(await findBookFile(input as FindBookFileInput))
);

// ---------------------------------------------------------------------------
// search_books — the headline search tool
// ---------------------------------------------------------------------------
server.tool(
  "search_books",
  "Search for books, documents, and publications across bibliographic catalogs and personal library indexes. " +
    "Results are merged and de-duplicated by document MD5 identifier. " +
    "Primary and reference index results include an `md5` identifier you can pass to " +
    "get_download_links, download_book, or fetch_book. Supplemental results carry no `md5`: " +
    "they provide discovery details and metadata.",
  {
    query: z.string().describe("Title, author, ISBN, or topic to search for."),
    sources: z
      .array(z.enum(sourceValues))
      .optional()
      .describe("Which catalog sources to search ('archive', 'catalog', 'supplemental'). Default: all."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Max results per catalog source (default 20)."),
  },
  async ({ query, sources, limit }) => {
    const activeSources = normalizeSources(sources);
    const result = await searchBooks(
      query,
      activeSources,
      limit ?? 20
    );
    return json({ ...result, total: result.results.length }, result.results.length === 0 && result.errors.length > 0);
  }
);

// ---------------------------------------------------------------------------
// fetch_book — 1-step search and download convenience tool
// ---------------------------------------------------------------------------
server.tool(
  "fetch_book",
  "Search and retrieve a book from the personal library archive in a single operation. " +
    "Searches the catalog for the best matching record matching query and format (e.g. 'EPUB' or 'PDF'), " +
    "resolves its direct download link, and saves it into `output_dir`.",
  {
    query: z.string().describe("Title, author, or ISBN of the book to find and retrieve."),
    format: z
      .enum(["PDF", "EPUB", "MOBI", "DJVU", "ANY"])
      .optional()
      .default("ANY")
      .describe("Preferred document format. Default is ANY."),
    output_dir: z
      .string()
      .describe("Absolute path to an existing or creatable directory where the file will be placed."),
    filename: z
      .string()
      .optional()
      .describe("Optional bare file name (no path separators); defaults to <title>.<ext> or <md5>.<ext>."),
    overwrite: z
      .boolean()
      .optional()
      .describe("Replace an existing file of the same name (default false)."),
  },
  async ({ query, format, output_dir, filename, overwrite }) => {
    const searchRes = await searchBooks(query, BOOK_SOURCES, 15);
    if (!searchRes.results.length) {
      return json(
        { saved: false, reason: `No books found for query: ${query}`, errors: searchRes.errors },
        true
      );
    }
    // Filter by preferred format if specified
    let candidates = searchRes.results.filter((b) => !!b.md5);
    if (format && format !== "ANY") {
      const filtered = candidates.filter(
        (b) => b.format?.toUpperCase() === format.toUpperCase()
      );
      if (filtered.length > 0) candidates = filtered;
    }
    if (!candidates.length) {
      return json(
        { saved: false, reason: `No downloadable records with valid MD5 found for query: ${query}` },
        true
      );
    }
    const chosen = candidates[0];
    const dlResult = await downloadBook({
      md5: chosen.md5!,
      output_dir,
      filename,
      overwrite,
    });
    return json(
      {
        book: {
          title: chosen.title,
          author: chosen.author,
          format: chosen.format,
          year: chosen.year,
          md5: chosen.md5,
        },
        download: dlResult,
      },
      !dlResult.saved
    );
  }
);

// ---------------------------------------------------------------------------
// book_details — full metadata + download options for one record
// ---------------------------------------------------------------------------
server.tool(
  "book_details",
  "Get full bibliographic metadata, edition information, and download candidates for a single record by its MD5 identifier " +
    "(from a search_books or find_book_file result). Resolves against the central catalog.",
  {
    md5: z.string().regex(/^[a-fA-F0-9]{32}$/, "must be a 32-char MD5 hash"),
  },
  async ({ md5 }) => json(await annas.details(md5.toLowerCase()))
);

// ---------------------------------------------------------------------------
// get_download_links — every resolvable download URL for an md5
// ---------------------------------------------------------------------------
server.tool(
  "get_download_links",
  "Resolve available candidate download locations for a document by MD5 identifier — direct reference gateways " +
    "and storage mirrors. Links marked `direct: true` point straight at the file stream. " +
    "Sources that could not be reached are listed in `errors`.",
  {
    md5: z.string().regex(/^[a-fA-F0-9]{32}$/, "must be a 32-char MD5 hash"),
  },
  async ({ md5 }) => {
    const { links, errors } = await resolveDownloads(md5.toLowerCase());
    return json({ md5: md5.toLowerCase(), count: links.length, links, errors }, links.length === 0 && errors.length > 0);
  }
);

// ---------------------------------------------------------------------------
// download_book — fetch the file to disk
// ---------------------------------------------------------------------------
server.tool(
  "download_book",
  "Retrieve a document from library mirrors to a local directory by MD5 identifier. Tries direct links " +
    "in order and saves the first whose bytes match the MD5 verification (`md5_verified`). " +
    "HTML error pages, oversized, and mismatching files are safely discarded. " +
    "An existing file is never replaced unless `overwrite` is true. " +
    "Returns the saved path or error details.",
  {
    md5: z.string().regex(/^[a-fA-F0-9]{32}$/, "must be a 32-char MD5 hash"),
    output_dir: z
      .string()
      .describe("Absolute path to an existing or creatable directory."),
    filename: z
      .string()
      .optional()
      .describe(
        "Optional bare file name (no path separators); defaults to <md5>.<ext>."
      ),
    overwrite: z
      .boolean()
      .optional()
      .describe("Replace an existing file of the same name (default false)."),
    use_member_quota: z
      .boolean()
      .optional()
      .describe(
        "Try premium priority retrieval stream if configured with BIBLIO_FAST_API_KEY (default false)."
      ),
  },
  async (args) => {
    const result = await downloadBook(args as DownloadBookArgs);
    return json(result, !result.saved);
  }
);

// ---------------------------------------------------------------------------
// search_papers — academic articles and scholarly preprints
// ---------------------------------------------------------------------------
server.tool(
  "search_papers",
  "Search academic papers, scientific articles, and preprints by keyword, author, title, or DOI " +
    "via scholarly reference databases. Returns DOIs and reference links. " +
    "To retrieve the full article PDF, pass the DOI or title to get_paper.",
  {
    query: z.string().describe("Keywords, title, author, or DOI."),
    limit: z.number().int().min(1).max(100).optional().describe("Maximum results to return (default 20)."),
  },
  async ({ query, limit }) => {
    const papers = await libgen.searchPapers(query, limit ?? 20);
    return json({ query, total: papers.length, results: papers });
  }
);

// ---------------------------------------------------------------------------
// get_paper — resolve an academic article PDF by DOI / URL / title
// ---------------------------------------------------------------------------
server.tool(
  "get_paper",
  "Resolve an academic paper or scholarly article PDF by DOI, article URL, or title. " +
    "Queries academic preprint and document repositories and returns metadata and direct `pdfUrl` when available.",
  {
    identifier: z
      .string()
      .describe("DOI (e.g. 10.1038/nature12373), article URL, or title."),
  },
  async ({ identifier }) => json(await scihub.resolve(identifier))
);

// ---------------------------------------------------------------------------
// healthcheck — probe mirror endpoints and report proxy status
// ---------------------------------------------------------------------------
server.tool(
  "healthcheck",
  "Check connectivity, latency, and status across reference catalogs, mirrors, and proxy configuration.",
  {},
  async () => {
    const groups = [
      { name: "archive_mirrors", list: ANNAS_MIRRORS },
      { name: "catalog_mirrors", list: LIBGEN_MIRRORS },
      { name: "scholarly_mirrors", list: SCIHUB_MIRRORS },
      { name: "ipfs_gateways", list: IPFS_GATEWAYS },
    ];

    const results: Record<string, any>[] = [];
    for (const g of groups) {
      for (const mirror of g.list.slice(0, 2)) {
        const start = Date.now();
        let status = "ok";
        let latencyMs = 0;
        let error: string | undefined;
        try {
          await getText(mirror, { method: "HEAD" });
          latencyMs = Date.now() - start;
        } catch (e) {
          latencyMs = Date.now() - start;
          status = "error";
          error = (e as Error).message;
        }
        results.push({
          group: g.name,
          endpoint: mirror,
          status,
          latencyMs,
          ...(error ? { error } : {}),
        });
      }
    }

    return json({
      proxy: CONFIGURED_PROXY ? "configured" : "none",
      endpoints: results,
      all_reachable: results.some((r) => r.status === "ok"),
    });
  }
);

// ---------------------------------------------------------------------------
const transport = new StdioServerTransport();
await server.connect(transport);
