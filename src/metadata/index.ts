import { z } from "zod";
import type { MetadataRecord, MetadataResolution } from "../types.js";

const MAX_BODY_BYTES = 512 * 1024;
const metadataTimeout = () => Math.min(30_000, Math.max(1_000, Number(process.env.BIBLIO_METADATA_TIMEOUT_MS ?? 9_000) || 9_000));
const googleResponse = z.object({ items: z.array(z.object({ id: z.string().optional(), volumeInfo: z.object({ title: z.string(), authors: z.array(z.string()).optional(), industryIdentifiers: z.array(z.object({ type: z.string(), identifier: z.string() })).optional(), language: z.string().optional() }) })).optional() });
const openLibraryResponse = z.object({ docs: z.array(z.object({ title: z.string(), author_name: z.array(z.string()).optional(), isbn: z.array(z.string()).optional(), language: z.array(z.string()).optional(), key: z.string().optional() })).optional() });

export type MetadataResolver = (title: string, author?: string) => Promise<MetadataResolution>;
export type MetadataFetch = (input: string, init?: RequestInit) => Promise<Response>;
class MetadataError extends Error { constructor(readonly code: string) { super(code); } }

async function readJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) { await response.body?.cancel(); throw new MetadataError("response-too-large"); }
  if (!response.body) throw new MetadataError("invalid-response");
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_BODY_BYTES) { await reader.cancel(); throw new MetadataError("response-too-large"); }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof MetadataError) throw error;
    throw new MetadataError("invalid-response");
  }
}

/** Builds a resolver whose only network targets are the two public HTTPS catalogs. */
export function createMetadataResolver(fetcher: MetadataFetch = fetch): MetadataResolver {
  return async (title, author) => {
    const query = [title, author].filter(Boolean).join(" ");
    const googleParams = new URLSearchParams({ q: query, maxResults: "5" });
    if (process.env.BIBLIO_GOOGLE_BOOKS_API_KEY) googleParams.set("key", process.env.BIBLIO_GOOGLE_BOOKS_API_KEY);
    const endpoints = [
      { name: "google_books", url: `https://www.googleapis.com/books/v1/volumes?${googleParams}`, parse: (raw: unknown): MetadataRecord[] => googleResponse.parse(raw).items?.slice(0, 5).map((item) => ({ source: "google_books", title: item.volumeInfo.title, authors: item.volumeInfo.authors ?? [], isbn: item.volumeInfo.industryIdentifiers?.find((id) => id.type === "ISBN_13" || id.type === "ISBN_10")?.identifier, language: item.volumeInfo.language, url: item.id && /^[A-Za-z0-9_-]{1,100}$/.test(item.id) ? `https://books.google.com/books?id=${item.id}` : undefined })) ?? [] },
      { name: "open_library", url: `https://openlibrary.org/search.json?${new URLSearchParams({ title, ...(author ? { author } : {}), limit: "5" })}`, parse: (raw: unknown): MetadataRecord[] => openLibraryResponse.parse(raw).docs?.slice(0, 5).map((doc) => ({ source: "open_library", title: doc.title, authors: doc.author_name ?? [], isbn: doc.isbn?.[0], language: doc.language?.[0], url: doc.key && /^\/works\/OL\d+W$/.test(doc.key) ? `https://openlibrary.org${doc.key}` : undefined })) ?? [] },
    ];
    const settled = await Promise.allSettled(endpoints.map(async (endpoint) => {
      const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), metadataTimeout());
      try {
        const response = await fetcher(endpoint.url, { headers: { "User-Agent": "biblio-mcp/1.1 metadata resolver" }, signal: controller.signal });
        if (!response.ok) throw new MetadataError(`HTTP_${response.status}`);
        return endpoint.parse(await readJson(response));
      } catch (error) {
        if (error instanceof MetadataError) throw error;
        if ((error as Error).name === "AbortError") throw new MetadataError("timeout");
        throw new MetadataError("network");
      } finally { clearTimeout(timer); }
    }));
    const records: MetadataRecord[] = []; const errors: string[] = [];
    settled.forEach((result, index) => {
      if (result.status === "fulfilled") records.push(...result.value);
      else errors.push(`${endpoints[index].name}: ${(result.reason as MetadataError).code ?? "network"}`);
    });
    return { records: records.slice(0, 5), errors };
  };
}

export const resolveMetadata = createMetadataResolver();
