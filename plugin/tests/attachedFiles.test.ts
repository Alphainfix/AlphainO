import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { FileSystemAdapter, setPdfJsForTests } from './obsidianStub';
import {
    FULL_TEXT_CHARS,
    PREVIEW_CHARS,
    attachPath,
    changedSince,
    cleanPasted,
    decodeText,
    describeFiles,
    formatOf,
    loadPicture,
    onThisComputer,
    pastedFolder,
    previewOf,
    readPdf,
    savePasted,
    vaultPathOf,
    type AttachedFile,
} from '../src/files/attachments';
import { attachedFileTools, pageRange } from '../src/files/tool';

// Made at once: describe blocks build their apps before any hook runs.
const root = mkdtempSync(path.join(tmpdir(), 'alphaino-files-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(relative: string, content: string | Uint8Array): string {
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    return full;
}

/** An app whose vault is a folder on disk, as the desktop adapter sees it. */
function appWithVault(base: string): App {
    const adapter = Object.assign(new FileSystemAdapter(base), {
        stat: async (vaultPath: string) => {
            const stat = statSync(path.join(base, vaultPath));
            return { type: stat.isFile() ? 'file' : 'folder', size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
        },
        readBinary: async (vaultPath: string) => {
            const bytes = readFileSync(path.join(base, vaultPath));
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
    });
    return { vault: { adapter } } as unknown as App;
}

/** pdf.js stand-in: a "PDF" is a file whose text names one of these documents, each a list of pages. */
const documents = new Map<string, string[]>();
function useFakePdfJs(): void {
    setPdfJsForTests({
        getDocument: ({ data }: { data: Uint8Array }) => {
            const pages = documents.get(new TextDecoder().decode(data));
            // pdf.js transfers the bytes to its worker: the buffer it was given is detached after.
            structuredClone(data.buffer, { transfer: [data.buffer as ArrayBuffer] });
            return {
                promise: pages
                    ? Promise.resolve({
                        numPages: pages.length,
                        getPage: async (page: number) => ({
                            getTextContent: async () => ({
                                items: pages[page - 1].split('\n').map((line, index, all) => ({ str: line, hasEOL: index < all.length - 1 })),
                            }),
                        }),
                        destroy: async () => undefined,
                    })
                    : Promise.reject(new Error('Invalid PDF structure.')),
            };
        },
    });
}

describe('which files the chat takes', () => {
    it('reads PDFs, text and pictures, by extension or by type', () => {
        expect(formatOf('Paper.PDF')).toEqual({ format: 'pdf', mimeType: 'application/pdf' });
        expect(formatOf('notes.md')?.format).toBe('text');
        expect(formatOf('data.csv')?.format).toBe('text');
        expect(formatOf('script.py')?.format).toBe('text');
        expect(formatOf('photo.JPG')).toEqual({ format: 'image', mimeType: 'image/jpeg' });
        expect(formatOf('clipboard', 'image/png')).toEqual({ format: 'image', mimeType: 'image/png' });
        expect(formatOf('readme', 'text/plain')?.format).toBe('text');
        expect(formatOf('download', 'application/pdf')?.format).toBe('pdf');
    });

    it('refuses what it cannot read', () => {
        expect(formatOf('report.docx')).toBeNull();
        expect(formatOf('letter.rtf', 'text/rtf')).toBeNull();
        expect(formatOf('archive.zip', 'application/zip')).toBeNull();
        expect(formatOf('drawing.svg', 'image/svg+xml')).toBeNull();
    });

    it('knows a file in the vault by its address', () => {
        const app = { vault: { adapter: new FileSystemAdapter('/Users/someone/Vault') } } as unknown as App;
        expect(vaultPathOf(app, '/Users/someone/Vault/Papers/Bees.pdf')).toBe('Papers/Bees.pdf');
        expect(vaultPathOf(app, '/Users/someone/Vault/./Papers/../Bees.md')).toBe('Bees.md');
        expect(vaultPathOf(app, '/Users/someone/Vault')).toBeNull();
        expect(vaultPathOf(app, '/Users/someone/Vault2/Bees.pdf')).toBeNull();
        expect(vaultPathOf(app, '/Users/someone/Downloads/Bees.pdf')).toBeNull();
        expect(vaultPathOf({ vault: { adapter: {} } } as unknown as App, '/Users/someone/Vault/Bees.pdf')).toBeNull();
    });
});

/** Text as UTF-16 with its byte order mark, as Windows saves "Unicode" text. */
function utf16(text: string, bigEndian = false): Uint8Array {
    const bytes = bigEndian ? [0xfe, 0xff] : [0xff, 0xfe];
    for (let i = 0; i < text.length; i += 1) {
        const unit = text.charCodeAt(i);
        bytes.push(...(bigEndian ? [unit >> 8, unit & 0xff] : [unit & 0xff, unit >> 8]));
    }
    return new Uint8Array(bytes);
}

describe('reading a file’s text', () => {
    it('takes UTF-16 text by its byte order mark (Notepad’s “Unicode”, PowerShell 5.1’s output), and zero bytes without one as binary', () => {
        const text = 'name,count\r\n蜜蜂,2\r\n';
        expect(decodeText(utf16(text))).toBe(text);
        expect(decodeText(utf16(text, true))).toBe(text);
        expect(decodeText(utf16(text).subarray(2))).toBeNull();
    });

    it('takes UTF-8 text and turns down binary data', () => {
        expect(decodeText(new TextEncoder().encode('﻿蜜蜂 and bees'))).toBe('蜜蜂 and bees');
        expect(decodeText(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).toBeNull();
    });

    it('cuts a long text at a line end', () => {
        expect(previewOf('short')).toBe('short');
        const text = Array.from({ length: 400 }, (_, index) => `Line ${index} of a long file.`).join('\n');
        const preview = previewOf(text);
        expect(preview.length).toBeLessThanOrEqual(PREVIEW_CHARS);
        expect(preview.length).toBeGreaterThan(PREVIEW_CHARS * 0.6);
        expect(text.startsWith(preview)).toBe(true);
        expect(text[preview.length]).toBe('\n');
    });

    it('tells a changed file by its size or time', () => {
        expect(changedSince({ size: 10, mtime: 5000 }, { size: 10, mtime: 5600 })).toBe(false);
        expect(changedSince({ size: 10, mtime: 5000 }, { size: 11, mtime: 5000 })).toBe(true);
        expect(changedSince({ size: 10, mtime: 5000 }, { size: 10, mtime: 9000 })).toBe(true);
    });
});

describe('attaching a file', () => {
    const app = appWithVault(path.join(root, 'vault'));
    beforeAll(useFakePdfJs);

    it('sends a short text whole, and keeps an outside file by its address on this computer', async () => {
        const address = write('outside/notes.txt', 'Bees make honey.\n');
        const file = (await attachPath(app, { kind: 'external', path: address }, 'mac')) as AttachedFile;
        expect(file).toMatchObject({ kind: 'external', path: address, name: 'notes.txt', format: 'text', device: 'mac', complete: true, excerpt: 'Bees make honey.\n', size: 17 });
        expect(file.id).toMatch(/^f[0-9a-f]{6}$/);
    });

    it('reads a UTF-16 file saved on Windows as text', async () => {
        const file = (await attachPath(app, { kind: 'external', path: write('outside/unicode.csv', utf16('a,b\r\n1,2\r\n')) }, 'mac')) as AttachedFile;
        expect(file).toMatchObject({ format: 'text', complete: true, excerpt: 'a,b\r\n1,2\r\n' });
        expect(file.problem).toBeUndefined();
    });

    it('sends the start of a long text', async () => {
        const address = write('outside/long.md', Array.from({ length: 2000 }, (_, index) => `Line ${index} of a long file.`).join('\n'));
        const file = (await attachPath(app, { kind: 'external', path: address }, 'mac')) as AttachedFile;
        expect(file.complete).toBe(false);
        expect(file.chars).toBeGreaterThan(FULL_TEXT_CHARS);
        expect(file.excerpt!.length).toBeLessThanOrEqual(PREVIEW_CHARS);
    });

    it('keeps a vault file by its vault path, with no computer', async () => {
        write('vault/Papers/data.csv', 'species,count\nbee,3\n');
        const file = (await attachPath(app, { kind: 'vault', path: 'Papers/data.csv' }, 'mac')) as AttachedFile;
        expect(file).toMatchObject({ kind: 'vault', path: 'Papers/data.csv', complete: true, excerpt: 'species,count\nbee,3\n' });
        expect(file.device).toBeUndefined();
    });

    it('turns down a missing file, an unknown kind and a file too large', async () => {
        expect(await attachPath(app, { kind: 'external', path: path.join(root, 'outside/nothing.txt') }, 'mac')).toEqual({ refused: 'missing' });
        expect(await attachPath(app, { kind: 'external', path: write('outside/report.docx', 'PK') }, 'mac')).toEqual({ refused: 'type' });
        const big = write('outside/huge.txt', '');
        truncateSync(big, 101 * 1024 * 1024);
        expect(await attachPath(app, { kind: 'external', path: big }, 'mac')).toEqual({ refused: 'size' });
        const picture = write('outside/huge.png', '');
        truncateSync(picture, 9 * 1024 * 1024);
        expect(await attachPath(app, { kind: 'external', path: picture }, 'mac')).toEqual({ refused: 'image-size' });
    });

    it('says when a text file is not text', async () => {
        const file = (await attachPath(app, { kind: 'external', path: write('outside/binary.txt', new Uint8Array([1, 0, 2, 0])) }, 'mac')) as AttachedFile;
        expect(file.problem).toBe('not a text file');
        expect(file.excerpt).toBeUndefined();
    });

    it('reads a PDF’s pages with Obsidian’s pdf.js', async () => {
        documents.set('pdf:short', ['Abstract\nBees make honey.', 'Methods', 'Results']);
        const file = (await attachPath(app, { kind: 'external', path: write('outside/short.pdf', 'pdf:short') }, 'mac')) as AttachedFile;
        expect(file).toMatchObject({ format: 'pdf', pages: 3, complete: true });
        expect(file.excerpt).toBe('[page 1]\nAbstract\nBees make honey.\n\n[page 2]\nMethods\n\n[page 3]\nResults');
    });

    it('leaves the caller’s bytes readable after pdf.js took its copy', async () => {
        documents.set('pdf:twice', ['A', 'B']);
        const bytes = new TextEncoder().encode('pdf:twice');
        expect((await readPdf(bytes)).pages).toBe(2);
        expect((await readPdf(bytes, 2, 2)).texts).toEqual([{ page: 2, text: 'B' }]);
    });

    it('sends the start of a long PDF and says a scan has no text', async () => {
        documents.set('pdf:long', Array.from({ length: 8 }, (_, index) => `Page ${index + 1}\n${'Bees. '.repeat(1500)}`));
        const long = (await attachPath(app, { kind: 'external', path: write('outside/long.pdf', 'pdf:long') }, 'mac')) as AttachedFile;
        expect(long).toMatchObject({ pages: 8, complete: false });
        expect(long.excerpt!.length).toBeLessThanOrEqual(PREVIEW_CHARS);
        documents.set('pdf:scan', ['', '']);
        const scan = (await attachPath(app, { kind: 'external', path: write('outside/scan.pdf', 'pdf:scan') }, 'mac')) as AttachedFile;
        expect(scan).toMatchObject({ pages: 2, problem: 'no text layer (a scan?)' });
        const broken = (await attachPath(app, { kind: 'external', path: write('outside/broken.pdf', 'not a pdf') }, 'mac')) as AttachedFile;
        expect(broken.problem).toBe('Invalid PDF structure.');
    });
});

describe('pasted pictures', () => {
    const home = process.env.HOME;
    afterEach(() => {
        process.env.HOME = home;
    });

    it('are kept in this computer’s application-data folder and cleaned after 30 days', async () => {
        process.env.HOME = path.join(root, 'home');
        expect(await cleanPasted()).toBe(0);
        const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        const file = (await savePasted(new File([bytes], 'image.png', { type: 'image/png' }), 'mac')) as AttachedFile;
        expect(file).toMatchObject({ kind: 'local', name: '', format: 'image', mimeType: 'image/png', size: bytes.length, device: 'mac' });
        expect(path.dirname(file.path)).toBe(pastedFolder());
        expect(pastedFolder().startsWith(path.join(root, 'home'))).toBe(true);
        expect(new Uint8Array(readFileSync(file.path))).toEqual(bytes);
        expect(await loadPicture({} as App, file, 'mac')).toEqual({ mimeType: 'image/png', base64: Buffer.from(bytes).toString('base64') });
        expect(await loadPicture({} as App, file, 'windows')).toBeNull();
        expect(await cleanPasted(30, Date.now())).toBe(0);
        expect(await cleanPasted(30, Date.now() + 31 * 24 * 3600 * 1000)).toBe(1);
        expect(existsSync(file.path)).toBe(false);
    });

    it('keep a named picture’s name and turn down anything but a picture', async () => {
        process.env.HOME = path.join(root, 'home');
        const named = (await savePasted(new File([new Uint8Array([1])], 'diagram.jpg', { type: 'image/jpeg' }), 'mac')) as AttachedFile;
        expect(named.name).toBe('diagram.jpg');
        expect(named.path.endsWith('.jpg')).toBe(true);
        expect(await savePasted(new File(['text'], 'notes.txt', { type: 'text/plain' }), 'mac')).toEqual({ refused: 'type' });
    });
});

describe('what the model is told', () => {
    const base = { size: 2048, mtime: 0 };
    it('describes each file, with no address outside the vault', () => {
        const lines = describeFiles([
            { ...base, id: 'f000001', kind: 'vault', path: 'Papers/data.csv', name: 'data.csv', format: 'text', mimeType: 'text/csv', excerpt: 'bee,3', complete: true },
            { ...base, id: 'f000002', kind: 'external', path: '/Users/someone/Downloads/Bees.pdf', name: 'Bees.pdf', format: 'pdf', mimeType: 'application/pdf', device: 'mac', pages: 12, excerpt: '[page 1]\nAbstract', complete: false, chars: 48000 },
            { ...base, id: 'f000003', kind: 'local', path: '/Users/someone/Library/x.png', name: '', format: 'image', mimeType: 'image/png', device: 'mac' },
            { ...base, id: 'f000004', kind: 'external', path: '/Users/someone/scan.pdf', name: 'scan.pdf', format: 'pdf', mimeType: 'application/pdf', device: 'mac', pages: 2, excerpt: '', complete: true, problem: 'no text layer (a scan?)' },
        ]);
        const text = lines.join('\n');
        expect(lines[0]).toMatch(/read_attached_file/);
        expect(text).toContain('data.csv (id f000001): a text file, 2 KB, in the vault at "Papers/data.csv". Its whole text:\n"""\nbee,3\n"""');
        expect(text).toContain('Bees.pdf (id f000002): a PDF of 12 pages, 2 KB, on the user’s computer, outside the vault. The start of its text (48,000 characters in all); read the rest by pages');
        expect(text).toContain('Pasted picture (id f000003): a picture on the user’s computer, outside the vault, shown with this message');
        expect(text).toContain('could not be read when it was attached (no text layer (a scan?))');
        expect(text).not.toContain('/Users/someone');
        expect(describeFiles([])).toEqual([]);
    });

    it('treats a vault file as on every computer, an outside one only where it was attached', () => {
        const file = { ...base, id: 'f1', path: 'x', name: 'x', format: 'text' as const, mimeType: 'text/plain' };
        expect(onThisComputer({ ...file, kind: 'vault' }, 'windows')).toBe(true);
        expect(onThisComputer({ ...file, kind: 'external', device: 'mac' }, 'mac')).toBe(true);
        expect(onThisComputer({ ...file, kind: 'external', device: 'mac' }, 'windows')).toBe(false);
        // AlphainO names the computer in every record of an outside file or a pasted picture: one without is read nowhere.
        expect(onThisComputer({ ...file, kind: 'external' }, 'mac')).toBe(false);
        expect(onThisComputer({ ...file, kind: 'local', device: '' }, 'mac')).toBe(false);
    });
});

describe('read_attached_file', () => {
    const app = appWithVault(path.join(root, 'vault'));
    beforeAll(useFakePdfJs);

    it('reads page ranges as people write them', () => {
        expect(pageRange(undefined, 9)).toEqual({ from: 1, to: 9 });
        expect(pageRange('4', 9)).toEqual({ from: 4, to: 4 });
        expect(pageRange('4-7', 9)).toEqual({ from: 4, to: 7 });
        expect(pageRange('4–12', 9)).toEqual({ from: 4, to: 9 });
        expect(pageRange(3, 9)).toEqual({ from: 3, to: 3 });
        for (const bad of ['0', '10', '7-4', 'two', '1,3']) expect(pageRange(bad, 9)).toBeNull();
    });

    async function attached(relative: string, content: string, device = 'mac'): Promise<AttachedFile> {
        return (await attachPath(app, { kind: 'external', path: write(relative, content) }, device)) as AttachedFile;
    }

    it('reads a text file by lines', async () => {
        const file = await attached('read/lines.txt', Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n'));
        const tools = attachedFileTools({ app, files: () => [file], device: 'mac' });
        expect(tools.schemas.map((schema) => schema.name)).toEqual(['read_attached_file']);
        expect(await tools.dispatch('read_attached_file', { file_id: file.id, start_line: 3, end_line: 5 }, { toolCallId: 'c' })).toEqual({
            file_id: file.id,
            name: 'lines.txt',
            lines: '3–5 of 10',
            text: 'line 3\nline 4\nline 5',
        });
        expect(await tools.dispatch('read_attached_file', { file_id: 'lines.txt', start_line: 11 }, { toolCallId: 'c' })).toEqual({ error: 'lines.txt has 10 lines.' });
    });

    it('cuts a long read and says where to go on', async () => {
        const file = await attached('read/long.txt', Array.from({ length: 1000 }, (_, index) => `${String(index + 1).padStart(4, '0')} ${'x'.repeat(94)}`).join('\n'));
        const tools = attachedFileTools({ app, files: () => [file], device: 'mac' });
        const result = (await tools.dispatch('read_attached_file', { file_id: file.id }, { toolCallId: 'c' })) as { lines: string; note: string; text: string };
        expect(result.lines).toBe('1–300 of 1000');
        expect(result.note).toBe('Cut to fit: read on from line 301.');
    });

    it('reads a PDF by pages', async () => {
        documents.set('pdf:three', ['One', 'Two\nmore', 'Three']);
        const file = await attached('read/three.pdf', 'pdf:three');
        const tools = attachedFileTools({ app, files: () => [file], device: 'mac' });
        expect(await tools.dispatch('read_attached_file', { file_id: file.id, pages: '2' }, { toolCallId: 'c' })).toEqual({
            file_id: file.id,
            name: 'three.pdf',
            pages: '2 of 3',
            text: '[page 2]\nTwo\nmore',
        });
        expect(await tools.dispatch('read_attached_file', { file_id: file.id, pages: '2-3' }, { toolCallId: 'c' })).toMatchObject({ pages: '2–3 of 3' });
        expect(await tools.dispatch('read_attached_file', { file_id: file.id, pages: '9' }, { toolCallId: 'c' })).toEqual({
            error: 'Pages "9" are not in three.pdf, which has 3 pages.',
        });
    });

    it('reads only files attached in this chat, and no pictures', async () => {
        const file = await attached('read/only.txt', 'text');
        const picture: AttachedFile = { id: 'fpic000', kind: 'local', path: '/nowhere.png', name: 'shot.png', format: 'image', mimeType: 'image/png', size: 1, mtime: 0, device: 'mac' };
        const tools = attachedFileTools({ app, files: () => [file, picture], device: 'mac' });
        expect(await tools.dispatch('read_attached_file', { file_id: 'f999999' }, { toolCallId: 'c' })).toEqual({
            error: `No file "f999999" is attached to this chat. Attached: ${file.id} (only.txt).`,
        });
        expect(await tools.dispatch('read_attached_file', { file_id: 'fpic000' }, { toolCallId: 'c' })).toMatchObject({ error: expect.stringMatching(/is a picture/) });
    });

    it('reads what a record names only inside the vault, outside the excluded folders, or on the computer it names', async () => {
        // The records come from the conversation file, which anyone who can write the vault can change.
        write('vault/Private/plans.txt', 'private plans');
        const key = write('outside/key.txt', 'not for the model');
        const record = (kind: AttachedFile['kind'], where: string, device?: string): AttachedFile => ({
            id: 'fx00001', kind, path: where, name: 'notes.txt', format: 'text', mimeType: 'text/plain', size: 1, mtime: 0, ...(device ? { device } : {}),
        });
        const read = (file: AttachedFile) =>
            attachedFileTools({ app, files: () => [file], device: 'mac', excludedFolders: () => ['Private'] }).dispatch('read_attached_file', { file_id: file.id }, { toolCallId: 'c' });
        expect(await read(record('vault', '../outside/key.txt'))).toEqual({ error: 'This is not a path inside the vault.' });
        expect(await read(record('vault', key))).toEqual({ error: 'This is not a path inside the vault.' });
        expect(await read(record('vault', 'Private/plans.txt'))).toMatchObject({ error: expect.stringMatching(/left out of AlphainO/) });
        expect(await read(record('external', key))).toMatchObject({ elsewhere: true });
        expect(await read(record('external', key, 'mac'))).toMatchObject({ text: 'not for the model' });
        // A picture the same: not shown to the model.
        const picture = { ...record('vault', '../outside/key.txt'), format: 'image' as const, mimeType: 'image/png' };
        expect(await loadPicture(app, picture, 'mac')).toBeNull();
        expect(await loadPicture(app, { ...picture, path: 'Private/plans.txt' }, 'mac', ['Private'])).toBeNull();
    });

    it('says a file is on another computer, gone, or a new version', async () => {
        const file = await attached('read/moving.txt', 'first version');
        const elsewhere = attachedFileTools({ app, files: () => [file], device: 'windows' });
        expect(await elsewhere.dispatch('read_attached_file', { file_id: file.id }, { toolCallId: 'c' })).toMatchObject({ elsewhere: true });

        const tools = attachedFileTools({ app, files: () => [file], device: 'mac' });
        expect(await tools.dispatch('read_attached_file', { file_id: file.id }, { toolCallId: 'c' })).not.toHaveProperty('version');
        const address = path.join(root, 'read/moving.txt');
        writeFileSync(address, 'second, longer version');
        utimesSync(address, new Date(), new Date(Date.now() + 60_000));
        expect(await tools.dispatch('read_attached_file', { file_id: file.id }, { toolCallId: 'c' })).toMatchObject({
            text: 'second, longer version',
            version: expect.stringMatching(/changed since it was attached/),
        });
        rmSync(address);
        expect(await tools.dispatch('read_attached_file', { file_id: file.id }, { toolCallId: 'c' })).toMatchObject({ error: expect.stringMatching(/no longer where it was attached/) });
    });
});

describe('a question with files', () => {
    const pdf: AttachedFile = {
        id: 'f00000a', kind: 'external', path: '/Users/someone/Downloads/Bees.pdf', name: 'Bees.pdf', format: 'pdf', mimeType: 'application/pdf',
        size: 4096, mtime: 1, device: 'mac', pages: 2, excerpt: '[page 1]\nAbstract', complete: true,
    };
    const shot: AttachedFile = { id: 'f00000b', kind: 'local', path: '/x/shot.png', name: '', format: 'image', mimeType: 'image/png', size: 9, mtime: 1, device: 'mac' };

    it('stores its files with it, and tells the model what they hold', async () => {
        const { newRun } = await import('../src/agent/runTurn');
        const { describeContext, filesOf, questionForModel } = await import('../src/agent/quote');
        const run = newRun({ id: 'r1', threadId: 't', question: 'What is this about?', model: 'm', providerLabel: 'P', now: new Date(), context: { files: [pdf] } });
        expect(filesOf(run.user_prompt)).toEqual([pdf]);
        expect(filesOf(run.user_prompt)[0]).not.toBe(pdf);
        expect(describeContext(run.user_prompt)).toContain('Bees.pdf (id f00000a): a PDF of 2 pages');
        expect(questionForModel(run.user_prompt)).toContain('What is this about?');
        // A message that is only files still asks something.
        const bare = newRun({ id: 'r2', threadId: 't', question: '', model: 'm', providerLabel: 'P', now: new Date(), context: { files: [pdf] } });
        expect(questionForModel(bare.user_prompt)).toContain('What is in the attached file?');
        const picture = newRun({ id: 'r3', threadId: 't', question: '', model: 'm', providerLabel: 'P', now: new Date(), context: { files: [shot] } });
        expect(questionForModel(picture.user_prompt)).toContain('What does this show?');
    });
});
