import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { notices } = vi.hoisted(() => ({ notices: [] as string[] }));
vi.mock('obsidian', async () => {
    const stub = await import('./obsidianStub');
    return {
        ...stub,
        Notice: class {
            constructor(message: string) {
                notices.push(message);
            }
        },
    };
});

import { copyText, writeClipboard } from '../src/clipboard';

/** A document whose window has its own clipboard, as a pop-out window's has. */
function windowWith(writeText: (text: string) => Promise<void>): Document {
    return { defaultView: { navigator: { clipboard: { writeText } } } } as unknown as Document;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
    notices.length = 0;
    delete (globalThis as { activeDocument?: Document }).activeDocument;
});

describe('copying text', () => {
    it('goes through the clipboard of the window the copy came from', async () => {
        const copied: string[] = [];
        expect(await writeClipboard('a reply', windowWith(async (text) => void copied.push(text)))).toBe(true);
        expect(copied).toEqual(['a reply']);
    });

    it("without one, through Obsidian's active window (the one the menu was opened from)", async () => {
        const copied: string[] = [];
        (globalThis as { activeDocument?: Document }).activeDocument = windowWith(async (text) => void copied.push(text));
        expect(await writeClipboard('the whole chat')).toBe(true);
        expect(copied).toEqual(['the whole chat']);
    });

    it('says Copied, or Could not copy. when the browser refuses (a window without focus)', async () => {
        copyText('a reply', windowWith(async () => {}));
        const refusing = windowWith(async () => {
            throw new Error('Document is not focused.');
        });
        copyText('a reply', refusing);
        copyText('an address', refusing, 'Select the address and copy it.');
        await settle();
        expect(notices).toEqual(['Copied', 'Could not copy.', 'Select the address and copy it.']);
    });

    it('takes a window without a clipboard as a refusal, not an error', async () => {
        const bare = { defaultView: { navigator: {} } } as unknown as Document;
        expect(await writeClipboard('text', bare)).toBe(false);
    });

    it('is the only way AlphainO writes the clipboard: a bare navigator.clipboard is the main window’s', () => {
        const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
        const direct: string[] = [];
        const walk = (dir: string) => {
            for (const name of readdirSync(dir)) {
                const file = path.join(dir, name);
                if (statSync(file).isDirectory()) walk(file);
                else if (/\.(ts|tsx)$/.test(name) && name !== 'clipboard.ts' && readFileSync(file, 'utf8').includes('navigator.clipboard')) {
                    direct.push(path.relative(src, file));
                }
            }
        };
        walk(src);
        expect(direct).toEqual([]);
    });
});
