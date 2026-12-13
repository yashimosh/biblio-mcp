import type {
  Book, BookFileCandidate, BookFileQuery, DownloadLink, FileFormat,
  LanguagePreference, MetadataResolution, SourceError, SourceId, WorkAlias,
} from "./types.js";
import { BOOK_SOURCES, resolveDownloads, searchBooks } from "./providers/index.js";
import { resolveMetadata, type MetadataResolver } from "./metadata/index.js";
import { findWorkAlias } from "./work-aliases.js";

export interface FindBookFileInput {
  title: string;
  author?: string;
  format_priority: FileFormat[];
  language_priority: LanguagePreference[];
  allow_original: boolean;
  sources: SourceId[];
  limit: number;
  resolve_links: boolean;
}
export interface FindBookFileDependencies {
  searchBooks: typeof searchBooks;
  resolveDownloads: (
    md5: string
  ) => Promise<DownloadLink[] | { links: DownloadLink[]; errors?: SourceError[] }>;
  metadataResolver: MetadataResolver;
  now?: () => Date;
}

export type FindBookFileResult = {
  status: "FOUND" | "METADATA_ONLY" | "SOURCE_BLOCKED" | "NOT_FOUND";
  partial: boolean;
  checkedAt: string;
  work?: WorkAlias;
  queries: BookFileQuery[];
  candidates: BookFileCandidate[];
  metadataRecords: MetadataResolution["records"];
  sourceErrors: SourceError[];
  metadataErrors: string[];
};

const defaults: FindBookFileDependencies = { searchBooks, resolveDownloads, metadataResolver: resolveMetadata };
const normalize = (value = "") => value.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
const isChinese = (language?: string) => /^(zh|chi|zho)|中文|chinese/i.test(language ?? "");
const fileFormat = (book: Book) => (book.format ?? "").toUpperCase();
const reliablyRelated = (left: string, right: string) => {
  const a = normalize(left), b = normalize(right);
  return a === b || (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a)));
};
const effectiveLanguage = (book: Book, query: BookFileQuery): LanguagePreference => book.language ? (isChinese(book.language) ? "zh" : "original") : query.language;
const hasFilePointer = (book: Book) => Boolean(book.md5 || book.url || book.mirrors?.some(Boolean));
function relevantRecord(record: MetadataResolution["records"][number], input: FindBookFileInput, work?: WorkAlias): boolean {
  const titles = [input.title, work?.chinese.title, ...(input.allow_original ? [work?.original.title] : [])].filter(Boolean) as string[];
  if (!titles.some((title) => reliablyRelated(record.title, title))) return false;
  if (!input.author || record.authors.length === 0) return true;
  const authors = [input.author, work?.chinese.author, ...(input.allow_original ? [work?.original.author] : [])].filter(Boolean) as string[];
  return record.authors.some((author) => authors.some((expected) => reliablyRelated(author, expected)));
}
function relevantBook(book: Book, query: BookFileQuery, input: FindBookFileInput, work?: WorkAlias): boolean {
  const isbnTargets = [work?.chinese.isbn, ...(input.allow_original ? work?.original.isbns ?? [] : [])].filter(Boolean);
  if (book.isbn && isbnTargets.includes(book.isbn)) return hasFilePointer(book);
  const titles = [input.title, work?.chinese.title, ...(input.allow_original ? [work?.original.title] : [])].filter(Boolean) as string[];
  if (!titles.some((title) => reliablyRelated(book.title, title))) return false;
  if (input.author && book.author) {
    const authors = [input.author, work?.chinese.author, ...(input.allow_original ? [work?.original.author] : [])].filter(Boolean) as string[];
    if (!authors.some((author) => reliablyRelated(book.author!, author))) return false;
  }
  return hasFilePointer(book) && (input.allow_original || effectiveLanguage(book, query) === "zh");
}

function uniqueQueries(queries: BookFileQuery[]): BookFileQuery[] {
  const seen = new Set<string>();
  return queries.filter((entry) => {
    const key = normalize(entry.query);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

export function buildQueryPlan(input: FindBookFileInput, work?: WorkAlias): BookFileQuery[] {
  const requested = [input.title, input.author].filter(Boolean).join(" ");
  const plan: BookFileQuery[] = [{ query: requested, kind: "requested", language: "zh", reason: "requested title and author" }];
  if (work) {
    plan.push({ query: work.chinese.isbn, kind: "chinese_isbn", language: "zh", reason: "curated Chinese ISBN" });
    if (input.allow_original) {
      plan.push({ query: `${work.original.title} ${work.original.author}`, kind: "original_title", language: "original", reason: "curated original title and author" });
      work.original.isbns.forEach((isbn) => plan.push({ query: isbn, kind: "original_isbn", language: "original", reason: "curated original ISBN" }));
    }
  }
  return uniqueQueries(plan).slice(0, 8);
}

function metadataQueries(metadata: MetadataResolution, input: FindBookFileInput, existing: BookFileQuery[]): BookFileQuery[] {
  const candidates = metadata.records.filter((record) => (input.allow_original || !record.language || isChinese(record.language)));
  return uniqueQueries(candidates.flatMap((record) => {
    const query = record.isbn ?? [record.title, record.authors[0]].filter(Boolean).join(" ");
    return query ? [{ query, kind: "metadata" as const, language: isChinese(record.language) || !record.language ? "zh" as const : "original" as const, reason: `catalog metadata from ${record.source}` }] : [];
  })).filter((entry) => !existing.some((known) => normalize(known.query) === normalize(entry.query))).slice(0, Math.max(0, 8 - existing.length));
}

function identity(book: Book): string {
  return book.md5?.toLowerCase() ?? [normalize(book.title), normalize(book.author), fileFormat(book), normalize(book.size)].join("|");
}
function rating(book: Book, query: BookFileQuery, input: FindBookFileInput, work?: WorkAlias) {
  const isbnTargets = [work?.chinese.isbn, ...(work?.original.isbns ?? [])].filter(Boolean);
  const isbn = Boolean(book.isbn && isbnTargets.includes(book.isbn));
  const exactTitle = [input.title, work?.chinese.title, work?.original.title].filter(Boolean).some((title) => normalize(book.title) === normalize(title!));
  const exactAuthor = Boolean(input.author && normalize(book.author) === normalize(input.author));
  const formatRank = input.format_priority.indexOf(fileFormat(book) as FileFormat);
  const language = effectiveLanguage(book, query);
  const languageRank = input.language_priority.indexOf(language);
  const score = (isbn ? 10000 : 0) + (exactTitle ? 1000 : 0) + (exactAuthor ? 100 : 0) +
    (formatRank < 0 ? 0 : (input.format_priority.length - formatRank) * 10) + (languageRank < 0 ? 0 : input.language_priority.length - languageRank);
  const matchReasons = [isbn && "ISBN match", exactTitle && "exact title", exactAuthor && "exact author", formatRank >= 0 && `preferred ${fileFormat(book)}`, languageRank >= 0 && `preferred ${language}`].filter(Boolean) as string[];
  return { score, matchReasons, tuple: [isbn ? 1 : 0, exactTitle ? 1 : 0, exactAuthor ? 1 : 0, -Math.max(formatRank, 0), -Math.max(languageRank, 0), normalize(book.title)], query };
}
function compare(a: { tuple: (number | string)[] }, b: { tuple: (number | string)[] }): number {
  for (let index = 0; index < a.tuple.length; index++) {
    const left = a.tuple[index], right = b.tuple[index];
    if (left === right) continue;
    return typeof left === "number" && typeof right === "number" ? right - left : String(left).localeCompare(String(right));
  }
  return 0;
}
function dedupeLinks(links: DownloadLink[]): DownloadLink[] {
  const seen = new Set<string>();
  return links.filter((link) => !seen.has(link.url) && (seen.add(link.url), true));
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) { const index = next++; if (index >= items.length) return; results[index] = await mapper(items[index]); }
  }));
  return results;
}

export async function findBookFile(input: FindBookFileInput, injected: Partial<FindBookFileDependencies> = {}): Promise<FindBookFileResult> {
  const deps = { ...defaults, ...injected };
  const work = findWorkAlias(input.title, input.author);
  let metadata: MetadataResolution = { records: [], errors: [] };
  try { metadata = await deps.metadataResolver(input.title, input.author); } catch { metadata.errors.push("metadata: network"); }
  metadata.records = metadata.records.filter((record) => relevantRecord(record, input, work) &&
    (input.allow_original || !record.language || isChinese(record.language)));
  const queries = buildQueryPlan(input, work);
  queries.push(...metadataQueries(metadata, input, queries));
  const sourceErrors: SourceError[] = [];
  const ranked = new Map<string, BookFileCandidate & { tuple: (number | string)[] }>();
  const searchResults = await mapWithConcurrency(queries, 2, async (query) => {
    try {
      const searched = await deps.searchBooks(query.query, input.sources, input.limit);
      return { query, searched, failed: searched.errors.length >= input.sources.length };
    } catch {
      return { query, searched: { query: query.query, results: [], errors: [{ source: input.sources[0] ?? "annas", error: "search failed" }] }, failed: true };
    }
  });
  const failedQueries = searchResults.filter((result) => result.failed).length;
  for (const { query, searched } of searchResults) {
    sourceErrors.push(...searched.errors);
    for (const book of searched.results) {
      if (!input.format_priority.includes(fileFormat(book) as FileFormat) || !relevantBook(book, query, input, work)) continue;
      const rankedBook = rating(book, query, input, work);
      const candidate = { ...book, score: rankedBook.score, matchReasons: rankedBook.matchReasons, matchedQuery: query.query, links: [], tuple: rankedBook.tuple };
      const key = identity(book); const current = ranked.get(key);
      if (!current || compare(candidate, current) < 0) ranked.set(key, candidate);
    }
  }
  const candidates = [...ranked.values()].sort(compare).slice(0, input.limit);
  if (input.resolve_links) await Promise.all(candidates.filter((candidate) => candidate.md5).slice(0, 3).map(async (candidate) => {
    try {
      const res = await deps.resolveDownloads(candidate.md5!);
      const links = Array.isArray(res) ? res : (res?.links ?? []);
      candidate.links = dedupeLinks(links);
      if (!Array.isArray(res) && res?.errors) sourceErrors.push(...res.errors);
    }
    catch (error) { sourceErrors.push({ source: candidate.source, error: `resolve links: ${(error as Error).message}` }); }
  }));
  const cleanCandidates = candidates.map(({ tuple: _tuple, ...candidate }) => candidate);
  const status = cleanCandidates.length > 0 ? "FOUND" :
    (queries.length > 0 && failedQueries === queries.length) ? "SOURCE_BLOCKED" :
    (work || metadata.records.length > 0) ? "METADATA_ONLY" : "NOT_FOUND";
  return { status, partial: sourceErrors.length > 0 || metadata.errors.length > 0, checkedAt: (deps.now ?? (() => new Date()))().toISOString(), work, queries, candidates: cleanCandidates, metadataRecords: metadata.records, sourceErrors, metadataErrors: metadata.errors };
}
