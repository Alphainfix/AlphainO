/**
 * `read_attached_file`: the model reads more of a file the user attached to this chat (a PDF by pages, a text file
 * by lines), when the preview that came with the question is not enough. Only files attached in this chat can be
 * read: the model has no way to name any other file outside the vault. A file attached on another computer is said
 * to be there; one that changed since it was attached is read as it is now, and the result says it is a new version.
 */
import type { App } from 'obsidian';
import type { ToolSchema } from '@beaver/agent-llm/types';
import type { ToolSet } from '../agent/tools';
import { READ_CHARS, changedSince, decodeText, onThisComputer, pagesText, readBytes, statFile, vaultRefusal, withPdf, type AttachedFile } from './attachments';

export const READ_ATTACHED_FILE_SCHEMA: ToolSchema = {
    name: 'read_attached_file',
    description:
        'Read more of a file the user attached to this chat (dragged into or pasted into the message box), when the text that came with '
        + 'the message is only its start: a PDF by pages, a text file by lines. Only the files attached in this chat can be read, by the '
        + 'id the message gives; nothing else outside the vault is reachable. Pictures were shown with their message and have no text here.',
    parameters: {
        type: 'object',
        properties: {
            file_id: { type: 'string', description: 'The file’s id, from the message it came with (e.g. "f3a9c21").' },
            pages: { type: 'string', description: 'For a PDF: a page or a range, e.g. "4" or "4-7". Default: from page 1 as far as fits.' },
            start_line: { type: 'integer', description: 'For a text file: the first line to read (1-based). Default 1.' },
            end_line: { type: 'integer', description: 'For a text file: the last line to read. Default: as far as fits.' },
        },
        required: ['file_id'],
    },
};

/** "4", "4-7", "4–7" → a page range within 1..pages. */
export function pageRange(spec: unknown, pages: number): { from: number; to: number } | null {
    if (spec === undefined || spec === null || spec === '') return { from: 1, to: pages };
    const match = String(spec).trim().match(/^(\d+)\s*(?:[-–—]\s*(\d+))?$/);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] ? Number(match[2]) : from;
    if (from < 1 || from > pages || to < from) return null;
    return { from, to: Math.min(to, pages) };
}

export interface AttachedFileToolsOptions {
    app: App;
    /** The files attached anywhere in this chat, the new question's included. */
    files: () => readonly AttachedFile[];
    /** This computer's id. */
    device: string;
    /** The folders left out of AlphainO (Settings → Excluded folders): a vault file in one is not read. */
    excludedFolders?: () => readonly string[];
}

export function attachedFileTools(options: AttachedFileToolsOptions): ToolSet {
    return {
        schemas: [READ_ATTACHED_FILE_SCHEMA],
        dispatch: async (_name, args) => {
            const id = typeof args.file_id === 'string' ? args.file_id.trim() : '';
            const files = options.files();
            const file = files.find((one) => one.id === id) ?? files.find((one) => one.name === id);
            if (!file) {
                const known = files.filter((one) => one.format !== 'image').map((one) => `${one.id} (${one.name})`);
                return { error: `No file "${id}" is attached to this chat.${known.length > 0 ? ` Attached: ${known.join(', ')}.` : ''}` };
            }
            if (file.format === 'image') return { error: `${file.name || 'This'} is a picture: it was shown with its message, and has no text to read.` };
            if (!onThisComputer(file, options.device)) {
                return {
                    error: `${file.name} was attached on another computer and is not on this one. What it said then is in the message it came with.`,
                    elsewhere: true,
                };
            }
            const refused = vaultRefusal(file, options.excludedFolders?.() ?? []);
            if (refused) return { error: refused };
            const now = await statFile(options.app, file);
            if (!now) return { error: `${file.name} is no longer where it was attached (moved, renamed or deleted). What it said then is in the message it came with.` };
            const version = changedSince(file, now) ? 'This file has changed since it was attached: this is the new version, which may differ from the text that came with the message.' : undefined;
            try {
                const bytes = await readBytes(options.app, file);
                if (file.format === 'pdf') {
                    // One opening for the page count and the pages.
                    return await withPdf(bytes, async (pdf) => {
                        const range = pageRange(args.pages, pdf.pages);
                        if (!range) return { error: `Pages "${String(args.pages)}" are not in ${file.name}, which has ${pdf.pages} page${pdf.pages === 1 ? '' : 's'}.` };
                        const texts = await pdf.read(range.from, range.to, READ_CHARS);
                        let text = pagesText(texts);
                        const last = texts.length > 0 ? texts[texts.length - 1].page : range.from;
                        let cut = last < range.to;
                        if (text.length > READ_CHARS) {
                            text = `${text.slice(0, READ_CHARS)}…`;
                            cut = true;
                        }
                        return {
                            file_id: file.id,
                            name: file.name,
                            pages: `${range.from}${last > range.from ? `–${last}` : ''} of ${pdf.pages}`,
                            ...(cut ? { note: `Cut to fit: ask for fewer pages, from page ${last}.` } : {}),
                            ...(version ? { version } : {}),
                            text,
                        };
                    });
                }
                const whole = decodeText(bytes);
                if (whole === null) return { error: `${file.name} is not a text file.` };
                const lines = whole.split('\n');
                const start = Math.max(1, Number.isInteger(args.start_line) ? (args.start_line as number) : 1);
                if (start > lines.length) return { error: `${file.name} has ${lines.length} lines.` };
                const end = Math.min(lines.length, Number.isInteger(args.end_line) ? Math.max(start, args.end_line as number) : lines.length);
                const taken: string[] = [];
                let size = 0;
                let line = start;
                for (; line <= end; line += 1) {
                    const next = lines[line - 1];
                    if (size + next.length + 1 > READ_CHARS && taken.length > 0) break;
                    taken.push(next);
                    size += next.length + 1;
                }
                const lastLine = start + taken.length - 1;
                return {
                    file_id: file.id,
                    name: file.name,
                    lines: `${start}–${lastLine} of ${lines.length}`,
                    ...(lastLine < end ? { note: `Cut to fit: read on from line ${lastLine + 1}.` } : {}),
                    ...(version ? { version } : {}),
                    text: taken.join('\n'),
                };
            } catch (error) {
                return { error: `${file.name} could not be read: ${error instanceof Error ? error.message : String(error)}` };
            }
        },
    };
}
