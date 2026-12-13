#!/usr/bin/env node
// biblio-mcp — one MCP server for Anna's Archive, Library Genesis, Sci-Hub, and
// Z-Library. Search books and papers, resolve download links, fetch files.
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

// package.json sits one level above both src/ and dist/.
const { version } = createRequire(import.meta.url)("../package.json");

const server = new McpServer({ name: "biblio-mcp", version });

const json = (data: unknown, isError = false) => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

const unique = <T>(values: T[]) => [...new Set(values)];
const findBookFileInput = {
  title: z.string().trim().min(1).max(300),
  author: z.string().trim().min(1).max(200).optional(),
  format_priority: z.array(z.enum(["PDF", "EPUB"])).min(1).optional().transform((values) => unique(values ?? ["PDF", "EPUB"])),
  language_priority: z.array(z.enum(["zh", "original"])).min(1).optional().transform((values) => unique(values ?? ["zh", "original"])),
  allow_original: z.boolean().optional().default(true),
  sources: z.array(z.enum(["annas", "libgen", "zlibrary"])).min(1).optional().transform((values) => unique(values ?? ["annas", "libgen", "zlibrary"])),
  limit: z.number().int().min(1).max(10).optional().default(5),
  resolve_links: z.boolean().optional().default(true),
};

// This high-level, read-only tool deliberately never calls getBuffer or fs APIs.
server.tool(
  "find_book_file",
  "Find a likely book file by title and optional author. Searches preferred editions " +
    "and returns only catalog metadata, detail pages, and optional download links; it never downloads or writes a file.",
  findBookFileInput,
  async (input) => json(await findBookFile(input as FindBookFileInput))
);
// ---------------------------------------------------------------------------
// search_books — the headline tool
// ---------------------------------------------------------------------------
server.tool(
  "search_books",
  "Search for books/documents across Anna's Archive, Library Genesis, and " +
    "Z-Library at once. Results are merged and de-duplicated by MD5 hash. " +
    "Anna's Archive and Libgen results include an `md5` you can pass to " +
    "get_download_links or download_book. Z-Library results carry no `md5`: " +
    "they are not de-duplicated and cannot be downloaded by hash.",
  {
    query: z.string().describe("Title, author, ISBN, or topic to search for."),
    sources: z
      .array(z.enum(["annas", "libgen", "zlibrary"]))
      .optional()
      .describe("Which sources to search. Default: all three."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Max results per source (default 20)."),
  },
  async ({ query, sources, limit }) => {
    const result = await searchBooks(
      query,
      (sources as SourceId[]) ?? BOOK_SOURCES,
      limit ?? 20
    );
    return json({ ...result, total: result.results.length }, result.results.length === 0 && result.errors.length > 0);
  }
);

// ---------------------------------------------------------------------------
// book_details — full metadata + download options for one record
// ---------------------------------------------------------------------------
server.tool(
  "book_details",
  "Get full metadata and download options for a single book by its MD5 hash " +
    "(from a search_books result). Resolves against Anna's Archive.",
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
  "Resolve every available download link for a book by MD5 — Libgen direct " +
    "(get.php), Anna's Archive partners, and IPFS gateways. Links marked " +
    "`direct: true` point straight at the file. Sources that could not be " +
    "reached are listed in `errors`. Never spends member fast-download quota.",
  {
    md5: z.string().regex(/^[a-fA-F0-9]{32}$/, "must be a 32-char MD5 hash"),
  },
  async ({ md5 }) => {
    const { links, errors } = await resolveDownloads(md5.toLowerCase());
    return json({ md5: md5.toLowerCase(), count: links.length, links, errors }, links.length === 0 && errors.length > 0);
  }
);

// ---------------------------------------------------------------------------
// download_book — fetch the file to disk (Libgen direct path)
// ---------------------------------------------------------------------------
server.tool(
  "download_book",
  "Download a book file to a local directory by MD5. Tries direct links " +
    "(Libgen/IPFS) in order and saves the first whose bytes match the MD5 " +
    "(`md5_verified`). HTML pages, oversized and mismatching files are " +
    "discarded. An existing file is never replaced unless `overwrite` is true. " +
    "Returns the saved path, or the errors and the full link list if no " +
    "direct download succeeds.",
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
        "After free direct downloads fail, try the Anna's Archive member fast download. Spends one of the " +
          "account's daily fast downloads; needs BIBLIO_ANNAS_API_KEY (default false)."
      ),
  },
  async (args) => {
    const result = await downloadBook(args as DownloadBookArgs);
    return json(result, !result.saved);
  }
);

// ---------------------------------------------------------------------------
// search_papers — academic articles via Library Genesis scimag
// ---------------------------------------------------------------------------
server.tool(
  "search_papers",
  "Search academic papers / journal articles by keyword, author, title, or " +
    "DOI via Library Genesis scimag. Returns DOIs and mirror links. To fetch a " +
    "PDF, pass the DOI to get_paper.",
  {
    query: z.string().describe("Keywords, title, author, or DOI."),
    limit: z.number().int().min(1).max(100).optional(),
  },
  async ({ query, limit }) => {
    const papers = await libgen.searchPapers(query, limit ?? 20);
    return json({ query, total: papers.length, results: papers });
  }
);

// ---------------------------------------------------------------------------
// get_paper — resolve a PDF via Sci-Hub by DOI / URL / title
// ---------------------------------------------------------------------------
server.tool(
  "get_paper",
  "Resolve a paper's PDF via Sci-Hub. Accepts a DOI (best), an article URL, or " +
    "a title. Returns metadata and a direct `pdfUrl` when available.",
  {
    identifier: z
      .string()
      .describe("DOI (e.g. 10.1038/nature12373), article URL, or title."),
  },
  async ({ identifier }) => json(await scihub.resolve(identifier))
);

// ---------------------------------------------------------------------------
const transport = new StdioServerTransport();
await server.connect(transport);
