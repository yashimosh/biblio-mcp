// download_book implementation: fetch a file by md5 and save it, without ever
// clobbering an existing file or keeping bytes that are not the requested file.

import { createReadStream, existsSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rename, readdir, rmdir, unlink } from "node:fs/promises";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { downloadToFile } from "./http.js";
import { annas, resolveDownloads } from "./providers/index.js";

/** Largest file download_book will accept. */
const configuredMaxBytes = Number(
  process.env.BIBLIO_MAX_DOWNLOAD_BYTES ?? 500 * 1024 * 1024
);
export const MAX_DOWNLOAD_BYTES = Number.isFinite(configuredMaxBytes) && configuredMaxBytes > 0
  ? configuredMaxBytes : 500 * 1024 * 1024;

// Many mirrors (e.g. Libgen get.php) serve everything as
// application/octet-stream, so content-type alone can't tell an EPUB from a
// PDF. Sniff the actual file signature instead, falling back to content-type
// and finally "bin".
function sniffExt(buffer: Buffer, contentType?: string | null): string {
  if (buffer.length >= 4) {
    if (buffer.subarray(0, 4).toString("latin1") === "%PDF") return "pdf";
    if (buffer.subarray(0, 2).toString("latin1") === "PK") {
      // ZIP-based: EPUB has "mimetype" as the first archive entry naming
      // application/epub+zip; CBZ/plain ZIP won't. Cheap heuristic: scan the
      // first few KB for the EPUB mimetype string.
      const head = buffer.subarray(0, 4096).toString("latin1");
      return head.includes("application/epub+zip") ? "epub" : "zip";
    }
    if (buffer.subarray(0, 4).toString("latin1") === "Rar!") return "rar";
    if (buffer.subarray(60, 68).toString("latin1") === "BOOKMOBI") return "mobi";
    if (buffer.subarray(0, 8).toString("latin1") === "AT&TFORM") return "djvu";
  }
  if (contentType?.includes("epub")) return "epub";
  if (contentType?.includes("pdf")) return "pdf";
  return "bin";
}

/** An HTML (or XHTML) page, whatever content type or size it was served with. */
function looksLikeHtml(head: Buffer): boolean {
  return /^(\xEF\xBB\xBF)?\s*(?:(?:<\?xml[^>]*>|<!--[\s\S]*?-->)\s*)*(<!doctype html|<html|<head|<body)/i.test(
    head.subarray(0, 1024).toString("latin1")
  );
}

export interface DownloadBookArgs {
  md5: string;
  output_dir: string;
  filename?: string;
  overwrite?: boolean;
  use_member_quota?: boolean;
}

/** Recycle an owned temporary path or explicitly approved replacement target. */
export async function recycleOwnedPath(path: string): Promise<void> {
  if (!existsSync(path)) return;
  if (process.platform !== 'win32') {
    if ((await lstat(path)).isDirectory()) {
      for (const child of await readdir(path)) await recycleOwnedPath(join(path, child));
      await rmdir(path);
    } else await unlink(path);
    return;
  }
  const command = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; " +
    "$p=$env:BIBLIO_RECYCLE_PATH; if ([IO.Directory]::Exists($p)) { " +
    "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin') " +
    "} else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin') }";
  await new Promise<void>((done, reject) => {
    const file = 'powershell.exe';
    const args = ["-NoProfile", "-NonInteractive", "-Command", command];
    childProcess.execFile(file, args, {
      windowsHide: true, timeout: 60_000,
      env: { ...process.env, BIBLIO_RECYCLE_PATH: resolve(path) },
    }, (error) => error ? reject(error) : done());
  });
  if (existsSync(path)) throw new Error("path remains after recycling");
}

export async function downloadBook(args: DownloadBookArgs) {
  const { output_dir, filename, overwrite } = args;
  if (overwrite && process.platform !== 'win32') return { saved: false, reason: 'overwrite needs the Recycle Bin, Windows only' };
  if (!isAbsolute(output_dir)) return { saved: false, reason: "output_dir must be an absolute path." };
  const hash = args.md5.toLowerCase();
  const dir = resolve(output_dir);

  // The file always lands directly in output_dir: a name carrying a path
  // separator, a drive/stream colon or ".." is refused, not interpreted.
  if (
    filename !== undefined &&
    (!filename.trim() || /[\\/:<>"|?*\x00-\x1f]/.test(filename) || /[ .]$/.test(filename) ||
      /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(filename.split(".")[0].trimEnd()))
  )
    return {
      saved: false,
      reason: "filename must be a valid bare file name, without reserved Windows names or characters.",
    };
  const exists = (path: string) => ({
    saved: false,
    reason: `${path} already exists. Pass overwrite: true to replace it.`,
  });
  const refuseDirectory = async (path: string) => {
    try {
      if (!(await lstat(path)).isFile()) throw new Error("target must be a regular file, not a directory or symbolic link");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  };
  if (filename) {
    try { await refuseDirectory(join(dir, filename)); }
    catch (e) { return { saved: false, reason: (e as Error).message }; }
  }
  // Checked before any request, so a refused call costs no member quota.
  if (filename && !overwrite && existsSync(join(dir, filename)))
    return exists(join(dir, filename));

  const { links, errors: sourceErrors } = await resolveDownloads(hash);
  const errors = sourceErrors.map((e) => `${e.source}: ${e.error}`);
  const direct = links.filter((l) => l.direct);
  if (direct.length === 0 && !args.use_member_quota)
    return {
      saved: false,
      reason: "No direct download link resolved. Use these links manually.",
      errors,
      links,
    };

  // Downloads land in a private temp dir first; output_dir is created and
  // written only once a file has passed every check.
  const tmpDir = await mkdtemp(join(tmpdir(), "biblio-"));
  const parts: string[] = [];
  let result: Record<string, unknown> = { saved: false, errors, links };
  let memberAttempted = false;
  try {
    for (let i = 0; ; i++) {
      if (i === direct.length) {
        if (!args.use_member_quota || memberAttempted) break;
        memberAttempted = true;
        try {
          const member = await annas.fastDownload(hash);
          links.push(member);
          direct.push(member);
        } catch (e) {
          errors.push(`annas member: ${(e as Error).message}`);
          break;
        }
      }
      const candidate = direct[i];
      let file;
      const tmp = join(tmpDir, String(i));
      try {
        file = await downloadToFile(candidate.url, tmp, MAX_DOWNLOAD_BYTES);
        if (looksLikeHtml(file.head)) throw new Error("got HTML, not a file");
        if (file.md5 !== hash)
          throw new Error(`MD5 mismatch (got ${file.md5}), file discarded`);
      } catch (e) {
        errors.push(`${candidate.label}: ${(e as Error).message}`);
        continue;
      }

      const path = join(dir, filename ?? `${hash}.${sniffExt(file.head, file.contentType)}`);
      let backup: string | undefined;
      try {
        await refuseDirectory(path);
        await mkdir(dir, { recursive: true });
        const part = join(dir, `.biblio-${randomUUID()}.part`);
        const stage = await open(part, "wx");
        parts.push(part);
        try {
          await pipeline(createReadStream(tmp), stage.createWriteStream());
        } finally {
          await stage.close();
        }
        if (overwrite && existsSync(path)) {
          await refuseDirectory(path);
          backup = join(dir, `.biblio-${randomUUID()}.backup`);
          await rename(path, backup);
        }
        // Complete bytes become visible at once; a concurrent target is never clobbered.
        await link(part, path);
        if (backup) parts.push(backup);
      } catch (e) {
        if (backup) {
          try { await rename(backup, path); }
          catch (restoreError) {
            result = { saved: false, reason: `Could not restore ${path}: ${(restoreError as Error).message}`, retained_backup_path: backup };
            break;
          }
        }
        // A good file that cannot be placed: another mirror would not help.
        result = (e as NodeJS.ErrnoException).code === "EEXIST" ? exists(path) :
          { saved: false, reason: `Could not write ${path}: ${(e as Error).message}` };
        break;
      }
      result = {
        saved: true,
        path,
        bytes: file.bytes,
        md5_verified: true,
        via: candidate.label,
        ...(errors.length ? { errors } : {}),
      };
      break;
    }
  } finally {
    const retained: string[] = [];
    for (const path of [...parts, tmpDir]) {
      try {
        await recycleOwnedPath(path);
      } catch (e) {
        retained.push(path);
        console.error(`NOT RECYCLED, left in place: ${path}: ${(e as Error).message}`);
      }
    }
    if (retained.length) result.retained_cleanup_paths = retained;
  }
  return result;
}
