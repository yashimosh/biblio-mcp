# 0001: Read-only book file finder

`find_book_file` is an orchestration layer over the existing search and link
resolvers. Keeping it separate makes its query policy unit-testable through
injected dependencies and leaves the six existing tool contracts unchanged.

It uses only Google Books and Open Library public HTTPS catalog endpoints for
metadata. WeRead is intentionally excluded: it has no stable public API for
this purpose and automated use would exceed this project's terms boundary.
The runtime baseline is Node.js 20 so the server can use the patched MCP SDK
and Hono adapter dependency without retaining a known path-traversal advisory.

The tool never fetches a file or writes to a user path. It returns metadata,
detail pages, and resolved links; `direct: true` explicitly means a file URL.
`FOUND` means at least one title/author-relevant PDF/EPUB has an MD5, detail
URL, or mirror pointer; it may still lack a direct link. `METADATA_ONLY` means
only relevant catalog/curated leads exist (returned as `metadataRecords`),
`SOURCE_BLOCKED` means every file query failed, and `NOT_FOUND` means
the checked sources responded without either lead. Curated edition relations
are `candidate`, never proof of a translation or exact work identity.
