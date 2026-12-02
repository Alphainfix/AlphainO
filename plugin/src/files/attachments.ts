/**
 * Files dragged or pasted into the message box (owner, 2026-11-30; `功能差距-调研.md` §4).
 *
 * - A file in the vault is kept by its vault path. A file outside the vault is kept by its address on this computer
 *   only (Electron's `webUtils.getPathForFile`; `File.path` is gone since Electron 32) and read when it is used:
 *   attaching it is the user's yes to reading that one file. Its size and modification time are recorded, so a later
 *   read can say the file changed.
 * - A pasted picture has no address: it is saved in this computer's own application-data folder (not the vault, not
 *   synced) and removed after 30 days, as Claude Code does with pasted images.
 * - What the model was given (the whole text of a short file, the start of a long one) is stored with the question,
 *   so the conversation, which syncs, keeps it; on another computer the file itself is "on another computer".
 * - PDFs are read with Obsidian's own pdf.js (`loadPdfJs`); text files as UTF-8, or UTF-16 when they start with its
 *   byte order mark (as Windows writes "Unicode" text).
 * - A record of an attached file comes from the conversation file, which syncs and which anyone who can write the vault
 *   can change: a file outside the vault is read only on the computer the record names (one that names none is read
 *   nowhere), and a vault path only inside the vault and outside the excluded folders.
 */
import { FileSystemAdapter, loadPdfJs, normalizePath, type App } from 'obsidian';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as nodePath from 'path';
import { isExcludedPath } from '../search/paths';

export type AttachmentKind = 'vault' | 'external' | 'local';
export type FileFormat = 'image' | 'pdf' | 'text';

export interface AttachedFile {
    /** A short id the model names the file by (`read_attached_file`). */
    id: string;
    /** In the vault (vault path), outside it (an address on one computer), or a pasted picture kept on one computer. */
    kind: AttachmentKind;
    path: string;
    name: string;
    format: FileFormat;
    mimeType: string;
    /** Size in bytes and modification time (ms) when attached. */
    size: number;
    mtime: number;
    /** The computer an outside file or a pasted picture is on (AlphainO's device id). */
    device?: string;
    /** What the model was given with the question: the whole text, or the start of a long one. Not for pictures. */
    excerpt?: string;
    /** Whether `excerpt` is the whole text. */
    complete?: boolean;
    /** A PDF's page count. */
    pages?: number;
    /** The whole text's length in characters, when known. */
    chars?: number;
    /** Why the text could not be read when it was attached. */
    problem?: string;
}

/** The largest picture the message box takes (its bytes go to the model base64-encoded). */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** The largest PDF or text file (only its text goes anywhere). */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
/** Up to this many characters, a file's whole text goes with the question. */
export const FULL_TEXT_CHARS = 20_000;
/** Otherwise, its start. */
export const PREVIEW_CHARS = 6_000;
/** The most one `read_attached_file` call returns. */
export const READ_CHARS = 30_000;
/** Pasted pictures are kept this long. */
export const PASTED_MAX_AGE_DAYS = 30;

const IMAGE_TYPES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** Extensions read as plain text. */
const TEXT_EXTENSIONS = new Set([
    'md', 'markdown', 'txt', 'text', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'html',
    'htm', 'css', 'tex', 'bib', 'log', 'rst', 'org', 'adoc', 'srt', 'vtt', 'ipynb', 'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
    'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rs', 'go', 'rb', 'php', 'pl', 'sh', 'zsh', 'bash', 'ps1', 'r', 'm',
    'jl', 'lua', 'sql', 'scala', 'dart', 'vue', 'svelte', 'mdx', 'canvas', 'base',
]);

function extensionOf(name: string): string {
    const dot = name.lastIndexOf('.');
    return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** What kind of file this is, or null when AlphainO cannot read it. */
export function formatOf(name: string, mimeType = ''): { format: FileFormat; mimeType: string } | null {
    const extension = extensionOf(name);
    const image = IMAGE_TYPES[extension] ?? (Object.values(IMAGE_TYPES).includes(mimeType) ? mimeType : undefined);
    if (image) return { format: 'image', mimeType: image };
    if (extension === 'pdf' || mimeType === 'application/pdf') return { format: 'pdf', mimeType: 'application/pdf' };
    if (TEXT_EXTENSIONS.has(extension) || (mimeType.startsWith('text/') && extension !== 'rtf')) return { format: 'text', mimeType: mimeType || 'text/plain' };
    return null;
}

/** The kinds the message box takes, for a notice about one it does not. */
export const READABLE_KINDS = 'PDF, text (Markdown, TXT, CSV, code…), PNG, JPEG, GIF, WebP';

/** A dropped or pasted file's address on this computer; '' when it has none (a pasted screenshot, a drag from a web page). */
export function pathOfFile(file: File): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const electron = require('electron') as { webUtils?: { getPathForFile?: (file: File) => string } };
        const path = electron.webUtils?.getPathForFile?.(file);
        if (typeof path === 'string' && path) return path;
    } catch {
        // Not in Electron (tests).
    }
    const legacy = (file as unknown as { path?: unknown }).path;
    return typeof legacy === 'string' ? legacy : '';
}

/** The vault path of a file given by its address, or null when it is outside the vault. */
export function vaultPathOf(app: App, absolute: string): string | null {
    const adapter = app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return null;
    const base = nodePath.resolve(adapter.getBasePath());
    const full = nodePath.resolve(absolute);
    const relative = nodePath.relative(base, full);
    if (!relative || relative.startsWith('..') || nodePath.isAbsolute(relative)) return null;
    return normalizePath(relative.split(nodePath.sep).join('/'));
}

/** This computer's application-data folder for AlphainO (not the vault, not synced). */
export function localDataFolder(): string {
    const home = os.homedir();
    if (process.platform === 'darwin') return nodePath.join(home, 'Library', 'Application Support', 'AlphainO');
    if (process.platform === 'win32') return nodePath.join(process.env.APPDATA || nodePath.join(home, 'AppData', 'Roaming'), 'AlphainO');
    return nodePath.join(process.env.XDG_DATA_HOME || nodePath.join(home, '.local', 'share'), 'AlphainO');
}

/** Where pasted pictures are kept on this computer. */
export function pastedFolder(): string {
    return nodePath.join(localDataFolder(), 'pasted');
}

/** A short id for an attached file. */
export function newFileId(): string {
    return `f${crypto.randomUUID().replace(/-/g, '').slice(0, 6)}`;
}

/**
 * Whether an outside file or a pasted picture is on this computer: its record names this computer. A record that
 * names none was not written by AlphainO (every one it writes for such a file does), so it is not read anywhere.
 */
export function onThisComputer(file: AttachedFile, device: string): boolean {
    return file.kind === 'vault' || (typeof file.device === 'string' && file.device !== '' && file.device === device);
}

/** Whether a vault path stays inside the vault: relative, with no ".." step out of it. */
export function insideVault(path: string): boolean {
    if (!path || nodePath.isAbsolute(path) || /^[a-zA-Z]:/.test(path)) return false;
    return !path.split(/[\\/]/).includes('..');
}

/** Why a file attached in the vault cannot be read now: its path leaves the vault, or is in an excluded folder; null when it can. */
export function vaultRefusal(file: Pick<AttachedFile, 'kind' | 'path'>, excludedFolders: readonly string[]): string | null {
    if (file.kind !== 'vault') return null;
    if (!insideVault(file.path)) return 'This is not a path inside the vault.';
    if (isExcludedPath(normalizePath(file.path), excludedFolders)) return 'That file is in a folder left out of AlphainO (Settings → Excluded folders), so it cannot be read.';
    return null;
}

/** A file's size and modification time now, or null when it is gone. */
export async function statFile(app: App, file: Pick<AttachedFile, 'kind' | 'path'>): Promise<{ size: number; mtime: number } | null> {
    try {
        if (file.kind === 'vault') {
            if (!insideVault(file.path)) return null;
            const stat = await app.vault.adapter.stat(file.path);
            return stat && stat.type === 'file' ? { size: stat.size, mtime: stat.mtime } : null;
        }
        const stat = await fs.stat(file.path);
        return stat.isFile() ? { size: stat.size, mtime: stat.mtimeMs } : null;
    } catch {
        return null;
    }
}

/** A file's bytes. */
export async function readBytes(app: App, file: Pick<AttachedFile, 'kind' | 'path'>): Promise<Uint8Array> {
    if (file.kind === 'vault') {
        if (!insideVault(file.path)) throw new Error('This is not a path inside the vault.');
        return new Uint8Array(await app.vault.adapter.readBinary(file.path));
    }
    return new Uint8Array(await fs.readFile(file.path));
}

/** Whether the file has changed since it was attached. */
export function changedSince(file: Pick<AttachedFile, 'size' | 'mtime'>, now: { size: number; mtime: number }): boolean {
    return now.size !== file.size || Math.abs(now.mtime - file.mtime) > 1000;
}

/**
 * Text that starts with UTF-16's byte order mark (Windows Notepad's "Unicode", the output of `>` in Windows
 * PowerShell 5.1, Excel's "Unicode Text"), or null when the bytes start with none. Its zero bytes are part of the text.
 */
function utf16Text(bytes: Uint8Array): string | null {
    const little = bytes[0] === 0xff && bytes[1] === 0xfe;
    const big = bytes[0] === 0xfe && bytes[1] === 0xff;
    if (bytes.length < 2 || (!little && !big)) return null;
    let units = bytes.subarray(0, bytes.length - (bytes.length % 2));
    if (big) {
        // Read as little-endian once each pair is swapped (the mark too, which the decoder then drops).
        const swapped = new Uint8Array(units.length);
        for (let i = 0; i < units.length; i += 2) {
            swapped[i] = units[i + 1];
            swapped[i + 1] = units[i];
        }
        units = swapped;
    }
    return new TextDecoder('utf-16le').decode(units);
}

/** The text of a file: UTF-8, or UTF-16 with its byte order mark; null when the bytes are not text. */
export function decodeText(bytes: Uint8Array): string | null {
    const utf16 = utf16Text(bytes);
    if (utf16 !== null) return utf16;
    const head = bytes.subarray(0, Math.min(bytes.length, 8192));
    if (head.includes(0)) return null;
    return new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
}

interface PdfText {
    pages: number;
    /** The pages read, from `from`, each with its page number. */
    texts: Array<{ page: number; text: string }>;
}

/** A PDF open in pdf.js: its page count, and the text of pages `from`–`to` (1-based, inclusive) up to about `maxChars`. */
export interface OpenPdf {
    pages: number;
    read(from: number, to: number, maxChars?: number): Promise<PdfText['texts']>;
}

/**
 * Open a PDF with Obsidian's pdf.js for `use`, and close it after. pdf.js hands the bytes it is given over to its
 * worker (their buffer is detached), so it gets its own copy: the caller's bytes stay readable.
 */
export async function withPdf<T>(bytes: Uint8Array, use: (pdf: OpenPdf) => Promise<T>): Promise<T> {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
    try {
        const pages: number = doc.numPages;
        const read = async (from: number, to: number, maxChars = Number.POSITIVE_INFINITY) => {
            const texts: PdfText['texts'] = [];
            let total = 0;
            for (let page = Math.max(1, from); page <= Math.min(pages, to); page += 1) {
                const content = await (await doc.getPage(page)).getTextContent();
                const text = (content.items as Array<{ str?: string; hasEOL?: boolean }>)
                    .map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : ''))
                    .join('')
                    .replace(/[ \t]+\n/g, '\n')
                    .replace(/\n{3,}/g, '\n\n')
                    .trim();
                texts.push({ page, text });
                total += text.length;
                if (total > maxChars) break;
            }
            return texts;
        };
        return await use({ pages, read });
    } finally {
        void doc.destroy?.();
    }
}

/** Text of a PDF's pages `from`–`to` (1-based, inclusive), read with Obsidian's pdf.js; stops past `maxChars`. */
export async function readPdf(bytes: Uint8Array, from = 1, to = Number.POSITIVE_INFINITY, maxChars = Number.POSITIVE_INFINITY): Promise<PdfText> {
    return withPdf(bytes, async (pdf) => ({ pages: pdf.pages, texts: await pdf.read(from, to, maxChars) }));
}

/** Pages as the model reads them: each after a `[page N]` line. */
export function pagesText(texts: PdfText['texts']): string {
    return texts.map(({ page, text }) => `[page ${page}]\n${text || '(no text on this page)'}`).join('\n\n');
}

/** The start of a long text, cut at a line end near `limit`. */
export function previewOf(text: string, limit = PREVIEW_CHARS): string {
    if (text.length <= limit) return text;
    const cut = text.lastIndexOf('\n', limit);
    return text.slice(0, cut > limit * 0.6 ? cut : limit).trimEnd();
}

/** Read what goes with the question: the whole text of a short file, the start of a long one. */
export async function withExcerpt(app: App, file: AttachedFile): Promise<AttachedFile> {
    if (file.format === 'image') return file;
    try {
        const bytes = await readBytes(app, file);
        if (file.format === 'pdf') {
            const read = await readPdf(bytes, 1, Number.POSITIVE_INFINITY, FULL_TEXT_CHARS);
            const text = pagesText(read.texts);
            const all = read.texts.length === read.pages;
            const complete = all && text.length <= FULL_TEXT_CHARS;
            const words = read.texts.reduce((sum, page) => sum + page.text.length, 0);
            if (all && words === 0) return { ...file, pages: read.pages, excerpt: '', complete: true, problem: 'no text layer (a scan?)' };
            return { ...file, pages: read.pages, excerpt: complete ? text : previewOf(text), complete, chars: all ? text.length : undefined };
        }
        const text = decodeText(bytes);
        if (text === null) return { ...file, problem: 'not a text file' };
        const complete = text.length <= FULL_TEXT_CHARS;
        return { ...file, excerpt: complete ? text : previewOf(text), complete, chars: text.length };
    } catch (error) {
        return { ...file, problem: error instanceof Error ? error.message : String(error) };
    }
}

/** A file from the vault, or from this computer outside it, ready to attach (its text read); null when unreadable. */
export async function attachPath(app: App, location: { kind: 'vault' | 'external'; path: string }, device: string): Promise<AttachedFile | { refused: string }> {
    const name = location.path.split(/[\\/]/).pop() || location.path;
    const kind = formatOf(name);
    if (!kind) return { refused: 'type' };
    const stat = await statFile(app, location);
    if (!stat) return { refused: 'missing' };
    const limit = kind.format === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (stat.size > limit) return { refused: kind.format === 'image' ? 'image-size' : 'size' };
    const file: AttachedFile = {
        id: newFileId(),
        kind: location.kind,
        path: location.path,
        name,
        format: kind.format,
        mimeType: kind.mimeType,
        size: stat.size,
        mtime: stat.mtime,
        ...(location.kind === 'external' ? { device } : {}),
    };
    return withExcerpt(app, file);
}

/** Keep a pasted picture in this computer's application-data folder. */
export async function savePasted(file: File, device: string): Promise<AttachedFile | { refused: string }> {
    const kind = formatOf(file.name || '', file.type);
    if (!kind || kind.format !== 'image') return { refused: 'type' };
    if (file.size > MAX_IMAGE_BYTES) return { refused: 'image-size' };
    const folder = pastedFolder();
    await fs.mkdir(folder, { recursive: true });
    const extension = Object.entries(IMAGE_TYPES).find(([, type]) => type === kind.mimeType)?.[0] ?? 'png';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = nodePath.join(folder, `${stamp}-${crypto.randomUUID().slice(0, 8)}.${extension}`);
    await fs.writeFile(path, new Uint8Array(await file.arrayBuffer()));
    const stat = await fs.stat(path);
    const name = file.name && file.name !== 'image.png' ? file.name : '';
    return { id: newFileId(), kind: 'local', path, name, format: 'image', mimeType: kind.mimeType, size: stat.size, mtime: stat.mtimeMs, device };
}

/** Remove pasted pictures older than `days` from this computer. */
export async function cleanPasted(days = PASTED_MAX_AGE_DAYS, now = Date.now()): Promise<number> {
    const folder = pastedFolder();
    let removed = 0;
    let names: string[];
    try {
        names = await fs.readdir(folder);
    } catch {
        return 0;
    }
    for (const name of names) {
        const path = nodePath.join(folder, name);
        try {
            const stat = await fs.stat(path);
            if (stat.isFile() && now - stat.mtimeMs > days * 24 * 3600 * 1000) {
                await fs.unlink(path);
                removed += 1;
            }
        } catch {
            // Gone already.
        }
    }
    return removed;
}

/** A picture's bytes for the model, or null when it cannot be read here. */
export async function loadPicture(
    app: App,
    file: AttachedFile,
    device: string,
    excludedFolders: readonly string[] = [],
): Promise<{ mimeType: string; base64: string } | null> {
    if (file.format !== 'image' || !onThisComputer(file, device) || vaultRefusal(file, excludedFolders)) return null;
    try {
        const bytes = await readBytes(app, file);
        return { mimeType: file.mimeType, base64: Buffer.from(bytes).toString('base64') };
    } catch {
        return null;
    }
}

/** A size as people read it. */
export function sizeLabel(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/** How the model is told about the files a question carries (it reads English). */
export function describeFiles(files: readonly AttachedFile[]): string[] {
    if (files.length === 0) return [];
    const lines = ['Files the user attached to this message (`read_attached_file` reads more of one, by its id):'];
    for (const file of files) {
        const where = file.kind === 'vault' ? `in the vault at "${file.path}"` : 'on the user’s computer, outside the vault';
        const name = file.name || 'Pasted picture';
        if (file.format === 'image') {
            lines.push(`- ${name} (id ${file.id}): a picture ${where}, shown with this message to a model that can see pictures.`);
            continue;
        }
        const what = file.format === 'pdf' ? `a PDF${file.pages ? ` of ${file.pages} page${file.pages === 1 ? '' : 's'}` : ''}` : 'a text file';
        const head = `- ${name} (id ${file.id}): ${what}, ${sizeLabel(file.size)}, ${where}.`;
        if (file.problem) {
            lines.push(`${head} Its text could not be read when it was attached (${file.problem}).`);
            continue;
        }
        const length = file.chars ? ` (${file.chars.toLocaleString('en-US')} characters in all)` : '';
        lines.push(`${head} ${file.complete ? 'Its whole text:' : `The start of its text${length}; read the rest by ${file.format === 'pdf' ? 'pages' : 'lines'} when the question needs it:`}`);
        lines.push(`"""\n${(file.excerpt ?? '').trim()}\n"""`);
    }
    return lines;
}
