# biblio-mcp

[![CI](https://github.com/yashimosh/biblio-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/yashimosh/biblio-mcp/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/biblio-mcp.svg)](https://www.npmjs.com/package/biblio-mcp)
[![license](https://img.shields.io/npm/l/biblio-mcp.svg)](LICENSE)

**One [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for Anna's Archive, Library Genesis (Libgen), Sci-Hub, and Z-Library. Book search queries Anna's Archive, Libgen and Z-Library concurrently; paper resolution uses Sci-Hub.**

Search millions of books, academic papers, and research articles across every major shadow library through a single unified interface. Resolve download links and fetch files directly from your AI assistant — Claude Code, Claude Desktop, Cline, Cursor, or any MCP-compatible client.

Free search and link resolution need no API key or login. The optional member
download fallback requires a key. One server, six tools, four sources.

---

## What is biblio-mcp?

biblio-mcp is an open-source MCP server that acts as a unified search layer across the four largest shadow libraries on the internet. Instead of installing and configuring separate MCP servers for each source, biblio-mcp combines them into a single server with a shared data model and automatic deduplication.

It connects to any MCP client (Claude, Cline, Cursor, Windsurf, or custom agents) and gives your AI assistant the ability to search for books, find academic papers by DOI, resolve download links, and download files — all through natural language.

### How it works

1. **Fan-out search** — a single query hits Anna's Archive, Library Genesis, and Z-Library concurrently.
2. **MD5-based deduplication** — results from Anna's Archive and Libgen for the same book are merged by MD5 hash, keeping the richest metadata from each. Z-Library results carry no MD5: they are listed as they come, not merged, and cannot be passed to `get_download_links` or `download_book`.
3. **Mirror rotation** — every source declares a list of mirror domains. A dead or blocked host automatically falls through to the next working one, which is remembered for future requests.
4. **Fault isolation** — if one source is down, the others still return results. Failures are reported separately, never silently swallowed.

### Sources covered

| Source | What it provides | Coverage |
|---|---|---|
| **Anna's Archive** | Book search, metadata, download links (partner servers, IPFS) | 36M+ books and papers |
| **Library Genesis (Libgen)** | Book search, academic paper search (scimag), direct `get.php` downloads | 15M+ books, 100M+ papers |
| **Sci-Hub** | Paper PDF resolution by DOI, URL, or title | 85M+ research articles |
| **Z-Library** | Best-effort public book search (no login required); results have no MD5 | 14M+ books |

## Install

Requires **Node.js ≥ 18**.

```bash
# Run directly (no install needed)
npx biblio-mcp

# Or clone and build locally
git clone https://github.com/yashimosh/biblio-mcp.git
cd biblio-mcp
npm install
npm run build
```

### Add to Claude Code

```bash
claude mcp add -s user biblio -- npx biblio-mcp
# or, from a local build:
claude mcp add -s user biblio -- node /absolute/path/to/biblio-mcp/dist/index.js
```

### Add to Claude Desktop / Cline / Cursor

Add to your MCP configuration file (`claude_desktop_config.json`, `cline_mcp_settings.json`, etc.):

```jsonc
{
  "mcpServers": {
    "biblio": {
      "command": "npx",
      "args": ["biblio-mcp"]
    }
  }
}
```

### Add to any MCP client

biblio-mcp uses **stdio transport** — any MCP client that can launch a subprocess works. Point it at `npx biblio-mcp` (or `node dist/index.js` for a local build).

## Tools

| Tool | What it does |
|---|---|
| `search_books` | Search Anna's Archive + Libgen + Z-Library at once; merged & deduped by MD5. Returns title, author, year, format, size, and md5 for each result. Z-Library results have no `md5` and are not deduped. |
| `book_details` | Full metadata + download options for one book by MD5 hash. |
| `get_download_links` | Every resolvable download URL for an MD5 — Libgen `get.php`, Anna's partner servers, IPFS gateways. Links marked `direct: true` point straight at the file. Returns `{ links, errors }`: a source that could not be reached is named in `errors`. Never uses member quota. |
| `download_book` | Fetch the actual file to a local directory by MD5 (tries every direct link in order until one succeeds). See [Download safety](#download-safety). |
| `search_papers` | Academic paper / article search via Library Genesis scimag; returns DOIs and metadata. |
| `get_paper` | Resolve a paper's PDF via Sci-Hub by DOI, URL, or title. Returns the direct PDF URL when available. |

### Typical flow

**Books:**

1. `search_books({ query: "dune frank herbert" })` → results, each with an `md5`
2. `get_download_links({ md5: "..." })` → pick a `direct: true` link, **or**
3. `download_book({ md5: "...", output_dir: "/home/you/Downloads/books" })` → saved file

`output_dir` must be an absolute path. `~` is not expanded, and a relative path
is refused, including the empty string.

### Download safety

`download_book` streams each candidate to a private temp file and keeps it only
if it passes every check:

- at most `BIBLIO_MAX_DOWNLOAD_BYTES` (default 500 MB);
- not an HTML page, whatever content type or size it was served with;
- its MD5 equals the requested one. A saved result reports `md5_verified: true`.

Only then is `output_dir` created, a private staging copy completed, and the
complete file published with an exclusive link. `filename` must be a valid
Windows bare filename. An existing file is replaced only with `overwrite: true`;
the old file is sent to the Recycle Bin after staging succeeds.
Overwrite needs the Recycle Bin and is Windows only. On Linux/macOS,
`overwrite: true` is refused before any request; the server removes its own
staging files with `unlink` and removes their empty directories.

Free direct links are tried first. Only when they all fail and
`use_member_quota: true` is explicit does it ask the Anna's Archive member
fast-download API once. That API needs `BIBLIO_ANNAS_API_KEY` and spends one of
the account's daily fast downloads per call. It is off by default and is never
used by `get_download_links`. Failures are reported in `errors`.

**Papers:**

1. `search_papers({ query: "CRISPR gene editing" })` → results with DOIs
2. `get_paper({ identifier: "10.1089/crispr.2019.0064" })` → direct PDF URL

## Configuration

All optional — sensible defaults ship built-in. Override via environment variables:

| Variable | Purpose | Default |
|---|---|---|
| `BIBLIO_ANNAS_MIRRORS` | Comma-separated Anna's Archive base URLs | `.gl, .gd, .pk` |
| `BIBLIO_LIBGEN_MIRRORS` | Comma-separated Libgen base URLs | `.li, .is, .rs, .st, .gs, .vg` |
| `BIBLIO_SCIHUB_MIRRORS` | Comma-separated Sci-Hub base URLs | `.ren, .mksa.top, .hkvisa.net, .se, .st, .ru` |
| `BIBLIO_ZLIB_MIRRORS` | Comma-separated Z-Library domains | `z-lib.io, z-library.sk, 1lib.sk, zlibrary-global.se` |
| `BIBLIO_IPFS_GATEWAYS` | IPFS gateway bases for CID fallback | `ipfs.io, cloudflare-ipfs.com, gateway.pinata.cloud` |
| `BIBLIO_TIMEOUT_MS` | Max wait for a response to start | `20000` |
| `BIBLIO_IDLE_TIMEOUT_MS` | Max silence while a response body is being read | same as `BIBLIO_TIMEOUT_MS` |
| `BIBLIO_TOTAL_TIMEOUT_MS` | Max time for one whole request, body included | `1800000` (30 min) |
| `BIBLIO_MAX_DOWNLOAD_BYTES` | Largest file `download_book` accepts | `524288000` (500 MB) |
| `BIBLIO_ANNAS_API_KEY` | Anna's Archive member key, used only by `download_book` with `use_member_quota: true`. Set it in the MCP client's `env`; never put it in a file under version control. | unset |

The defaults are the lists in [`src/mirrors.ts`](src/mirrors.ts) (Z-Library: [`src/providers/zlibrary.ts`](src/providers/zlibrary.ts)).

## Why biblio-mcp instead of separate servers?

| | biblio-mcp | Separate MCP servers |
|---|---|---|
| **Setup** | One `npx` command | Install 4 servers in 3 languages (Go, Python, Node) |
| **Config** | One entry in MCP settings | Four entries, four sets of env vars |
| **Dedup** | Anna's/Libgen records sharing an MD5 merge; Z-Library records stay separate | Manual — you see duplicates |
| **Mirrors** | Built-in rotation, one file to update | Each server manages its own |
| **Fault tolerance** | Source down? Others still work | Server down? That source is gone |
| **Papers + Books** | Both in one server | Need separate servers for Sci-Hub vs Libgen |

## Known limitations

- **Sci-Hub** mirrors sometimes gate behind captcha; where the PDF embed URL is
  still present in the HTML, `get_paper` extracts it. A mirror without a usable
  PDF URL is rejected and the next mirror is tried. When every mirror fails,
  `get_paper` returns an error naming each mirror's failure, and no URLs.
- **Mirror pages are checked before they are trusted.** A response that is
  empty, an anti-bot challenge page, or not the expected page is counted as a
  failed mirror and the next one is tried. Sci-Hub accepts challenge pages only
  when they contain a usable PDF URL.
- Libgen tries an alternate search endpoint only after an HTTP 404/405 indicates
  an unsupported route. If both route attempts fail, the error preserves both.
- **Z-Library** rotates domains and gates most of its catalog behind login. The
  built-in public search is best-effort; when it's blocked, Anna's Archive
  (which indexes the Z-Library collection) covers the same books. Point
  `BIBLIO_ZLIB_MIRRORS` at your working personal domain for better results.
- These sites change their HTML often. Parsers live in
  [`src/providers/`](src/providers/) and mirrors in
  [`src/mirrors.ts`](src/mirrors.ts) — both are small and easy to patch.

## FAQ

### How do I search for books with Claude?

Install biblio-mcp (`claude mcp add -s user biblio -- npx biblio-mcp`), then ask Claude naturally: "Find me Dune by Frank Herbert as an EPUB." Claude calls `search_books` and `get_download_links` automatically.

### Does this work with ChatGPT or other AI assistants?

biblio-mcp uses MCP stdio transport. Use a client that can launch an MCP stdio server.

### Do I need an account on any of these sites?

No. biblio-mcp queries publicly accessible pages only. No login, no cookies, and no API key unless you opt into the Anna's Archive member fast download (`BIBLIO_ANNAS_API_KEY`). For Z-Library, an account gives access to more results — set `BIBLIO_ZLIB_MIRRORS` to your personal domain if you have one.

### What happens when a mirror goes down?

The server tries the next mirror in the list automatically. The first working mirror is remembered so subsequent requests are fast. If all mirrors for a source fail, that source returns an error but the other sources still return results.

### Can I add my own mirrors?

Yes. Set the corresponding environment variable (e.g. `BIBLIO_LIBGEN_MIRRORS="https://my-mirror.com,https://libgen.li"`) and your mirrors will be tried first.

### How is this different from the Anna's Archive MCP / Libgen MCP / Sci-Hub MCP?

Those are single-source servers. biblio-mcp combines all four into one server with cross-source deduplication, shared mirror rotation, and fault isolation. One install replaces four.

### Does biblio-mcp host or store any content?

It hosts no files and maintains no search index. It returns third-party metadata
and URLs; an explicit `download_book` call saves verified content locally.

## Development

```bash
npm run dev     # run from source via tsx
npm run build   # compile to dist/
npm test        # build, then offline tests (mocked fetch, no network)
npm run smoke   # live end-to-end test against real mirrors
```

### Architecture

```
src/
  index.ts          MCP server + tool definitions (stdio transport)
  download.ts       download_book: temp file, size/HTML/MD5 checks, no overwrite
  http.ts           mirror-rotating fetch (timeouts, page validation, per-host stickiness)
  mirrors.ts        all mirror domains — the one file to edit when hosts change
  types.ts          shared Book / Paper / DownloadLink data model
  providers/
    annas.ts        Anna's Archive (primary book source + md5 resolver)
    libgen.ts       Library Genesis (books + scimag papers + direct downloads)
    scihub.ts       Sci-Hub (paper PDF resolution by DOI)
    zlibrary.ts     Z-Library (best-effort public search)
    index.ts        aggregation: fan-out, merge, dedup-by-md5
```

### Contributing

PRs welcome — especially for parser fixes when sites change their HTML. The most common maintenance task is updating [`src/mirrors.ts`](src/mirrors.ts) when domains rotate.

## Legal

This tool is a client that queries publicly reachable third-party websites; it
hosts no content itself. Copyright law varies by country. You are responsible
for ensuring your use complies with the laws of your jurisdiction and with the
rights of copyright holders. Provided for research, archival, and accessibility
purposes. The authors do not endorse copyright infringement.

## License

[MIT](LICENSE)
