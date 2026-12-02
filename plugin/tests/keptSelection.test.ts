/**
 * A selected passage stays drawn in its note while the page's own selection is elsewhere (in the chat, say):
 * which passage is drawn, where, and when it goes.
 */
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { EditorSelection as CMSelection, EditorState } from '@codemirror/state';

vi.mock('obsidian', async () => {
    const { StateField } = await import('@codemirror/state');
    // Obsidian's field naming the file an editor shows.
    const editorInfoField = StateField.define<{ file: { path: string; extension: string } | null }>({ create: () => ({ file: null }), update: (value) => value });
    class MarkdownView {
        containerEl: any;
        file: any;
        editor: any;
        constructor(containerEl: any, file: any, source: string) {
            this.containerEl = containerEl;
            this.file = file;
            this.editor = { getValue: () => source };
        }
    }
    return { MarkdownView, editorInfoField, getLanguage: () => 'en' };
});

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

import { MarkdownView, editorInfoField } from 'obsidian';
import { EditorContext, type EditorSelection } from '../src/context/editorContext';
import { KEPT_HIGHLIGHT, KeptSelection, editorRange, pageSelectionIn, type KeptSelectionHost } from '../src/context/keptSelection';
import { LINE_END_ATTR, LINE_START_ATTR } from '../src/context/readingSelection';

/** A page with a note in Reading view, a message box beside it, and the browser's highlight registry. */
function page() {
    const dom = new JSDOM(
        `<!doctype html><body>
            <div class="workspace-leaf-content" id="note"><div class="markdown-reading-view"><div class="markdown-preview-view"><div class="markdown-preview-sizer">
                <div ${LINE_START_ATTR}="0" ${LINE_END_ATTR}="0"><p id="para">The passage the user asks about.</p></div>
            </div></div></div></div>
            <div class="alphainz-root"><textarea id="box"></textarea><p id="answer">An answer in the chat.</p></div>
        </body>`,
    );
    const win = dom.window;
    (globalThis as any).Element = win.Element;
    (globalThis as any).Node = win.Node;
    const highlights = new Map<string, { ranges: AbstractRange[] }>();
    win.CSS = { highlights };
    win.Highlight = class {
        ranges: AbstractRange[];
        constructor(...ranges: AbstractRange[]) {
            this.ranges = ranges;
        }
    };
    return { doc: win.document as Document, highlights };
}

function select(doc: Document, node: Node, start: number, end: number) {
    const range = doc.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const selection = doc.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
}

/** The text a highlight covers. */
function textOf(doc: Document, highlight: { ranges: AbstractRange[] } | undefined): string | null {
    const kept = highlight?.ranges[0];
    if (!kept) return null;
    const range = doc.createRange();
    range.setStart(kept.startContainer, kept.startOffset);
    range.setEnd(kept.endContainer, kept.endOffset);
    return range.toString();
}

function readingSetup() {
    const { doc, highlights } = page();
    const file = { path: 'Note.md', extension: 'md' };
    const view = new (MarkdownView as any)(doc.getElementById('note'), file, 'The passage the user asks about.');
    const app: any = { workspace: { getLeavesOfType: (type: string) => (type === 'markdown' ? [{ view }] : []) }, metadataCache: {} };
    const ctx = new EditorContext(app);
    let shown = true;
    const kept = new KeptSelection({
        selection: () => ctx.current.selection,
        inPage: () => ctx.selectionInPage,
        editors: () => [],
        shown: () => shown,
    });
    const para = doc.getElementById('para')!.firstChild!;
    const read = () => (ctx as any).readReadingSelection(doc);
    return { doc, highlights, ctx, kept, para, read, hide: () => (shown = false) };
}

describe('Reading view: the passage stays drawn while the page’s selection is in the chat', () => {
    it('is drawn once the selection moves into the message box, and not while it is still the page’s own', () => {
        const { doc, highlights, ctx, kept, para, read } = readingSetup();
        select(doc, para, 4, 11);
        read();
        expect(ctx.current.selection?.text).toBe('passage');
        kept.refresh();
        // Still the page's selection: the browser shows it, a second coat would darken it.
        expect(highlights.has(KEPT_HIGHLIGHT)).toBe(false);

        // Clicking into the message box: the page's selection is there now, the chat still offers the passage.
        select(doc, doc.getElementById('box')!, 0, 0);
        read();
        expect(ctx.current.selection?.text).toBe('passage');
        kept.refresh();
        expect(textOf(doc, highlights.get(KEPT_HIGHLIGHT))).toBe('passage');

        // Selecting text in the chat's answers does not take it away either.
        select(doc, doc.getElementById('answer')!.firstChild!, 0, 9);
        kept.refresh();
        expect(textOf(doc, highlights.get(KEPT_HIGHLIGHT))).toBe('passage');
    });

    it('goes when the user clicks back into the note, and when the selection there collapses', () => {
        const { doc, highlights, ctx, kept, para, read } = readingSetup();
        select(doc, para, 4, 11);
        read();
        select(doc, doc.getElementById('box')!, 0, 0);
        kept.refresh();
        expect(highlights.has(KEPT_HIGHLIGHT)).toBe(true);

        // A click in the note: the page's selection is back there, even before the chat notices it collapsed.
        select(doc, para, 2, 2);
        kept.refresh();
        expect(highlights.has(KEPT_HIGHLIGHT)).toBe(false);
        read();
        expect(ctx.current.selection).toBeNull();
        expect(ctx.selectionInPage).toBeNull();
    });

    it('is drawn where the same text was selected last, not where it was selected first', () => {
        const { doc, highlights, kept, read } = readingSetup();
        const sizer = doc.querySelector('.markdown-preview-sizer')!;
        sizer.insertAdjacentHTML('beforeend', `<div ${LINE_START_ATTR}="1" ${LINE_END_ATTR}="1"><p id="again">And the passage again.</p></div>`);
        select(doc, doc.getElementById('para')!.firstChild!, 4, 11);
        read();
        const again = doc.getElementById('again')!.firstChild!;
        select(doc, again, 8, 15);
        read();
        select(doc, doc.getElementById('box')!, 0, 0);
        kept.refresh();
        const range = highlights.get(KEPT_HIGHLIGHT)!.ranges[0];
        expect(range.startContainer).toBe(again);
        expect(textOf(doc, highlights.get(KEPT_HIGHLIGHT))).toBe('passage');
    });

    it('is not drawn while no AlphainO view is on screen, or once the note is drawn again', () => {
        const first = readingSetup();
        select(first.doc, first.para, 4, 11);
        first.read();
        select(first.doc, first.doc.getElementById('box')!, 0, 0);
        first.hide();
        first.kept.refresh();
        expect(first.highlights.has(KEPT_HIGHLIGHT)).toBe(false);

        const second = readingSetup();
        select(second.doc, second.para, 4, 11);
        second.read();
        select(second.doc, second.doc.getElementById('box')!, 0, 0);
        second.kept.refresh();
        expect(second.highlights.has(KEPT_HIGHLIGHT)).toBe(true);
        // Obsidian draws the note again (switching it to the editor and back): the old range is gone with it.
        second.doc.getElementById('note')!.remove();
        second.kept.refresh();
        expect(second.highlights.has(KEPT_HIGHLIGHT)).toBe(false);
    });

    it('a renamed note keeps its passage drawn; another note in view drops it', () => {
        const { doc, ctx, para, read } = readingSetup();
        select(doc, para, 4, 11);
        read();
        const inPage = ctx.selectionInPage;
        ctx.renamed({ path: 'Renamed.md' } as any, 'Note.md');
        expect(ctx.current.selection?.path).toBe('Renamed.md');
        expect(ctx.selectionInPage).toBe(inPage);
        ctx.deleted('Renamed.md');
        expect(ctx.selectionInPage).toBeNull();
    });

    it('disposing takes the highlight out', () => {
        const { doc, highlights, kept, para, read } = readingSetup();
        select(doc, para, 4, 11);
        read();
        select(doc, doc.getElementById('box')!, 0, 0);
        kept.refresh();
        expect(highlights.has(KEPT_HIGHLIGHT)).toBe(true);
        kept.dispose();
        expect(highlights.has(KEPT_HIGHLIGHT)).toBe(false);
    });
});

/** An editor as the drawing reads it: its state, the part it has drawn, and where a position is in its text. */
function editor(doc: Document, text: string, path: string, anchor: number, head: number) {
    const content = doc.createElement('div');
    content.className = 'cm-content';
    content.textContent = text;
    doc.getElementById('note')!.appendChild(content);
    const node = content.firstChild!;
    const state = EditorState.create({
        doc: text,
        selection: CMSelection.single(anchor, head),
        extensions: [(editorInfoField as any).init(() => ({ file: { path, extension: 'md' } }))],
    });
    return { state, viewport: { from: 0, to: text.length }, contentDOM: content, domAtPos: (pos: number) => ({ node, offset: pos }) } as any;
}

const offered = (path: string, from: number, to: number, text: string): EditorSelection => ({
    path,
    text,
    from,
    to,
    fromLine: 1,
    toLine: 1,
    source: '',
    mode: 'source',
});

describe('An editor: the selection it holds is drawn while the page’s selection is elsewhere', () => {
    it('draws the rendered text between the selection’s ends, only in the editor of that note holding that selection', () => {
        const { doc } = page();
        const view = editor(doc, 'Hello world here', 'Note.md', 6, 11);
        expect(textOf(doc, { ranges: [editorRange(view, offered('Note.md', 6, 11, 'world'))!] })).toBe('world');
        // Another note, another selection, or one the chat has not caught up with yet: not this editor's to draw.
        expect(editorRange(view, offered('Other.md', 6, 11, 'world'))).toBeNull();
        expect(editorRange(view, offered('Note.md', 0, 5, 'Hello'))).toBeNull();
        expect(editorRange(view, { ...offered('Note.md', 6, 11, 'world'), mode: 'reading' })).toBeNull();
    });

    it('draws only the part the editor has rendered', () => {
        const { doc } = page();
        const view = editor(doc, 'Hello world here', 'Note.md', 0, 16);
        view.viewport = { from: 6, to: 11 };
        expect(textOf(doc, { ranges: [editorRange(view, offered('Note.md', 0, 16, 'Hello world here'))!] })).toBe('world');
        view.viewport = { from: 16, to: 16 };
        expect(editorRange(view, offered('Note.md', 0, 16, 'Hello world here'))).toBeNull();
    });

    it('is drawn while the page’s selection is in the chat and not while it is in the editor', () => {
        const { doc, highlights } = page();
        const view = editor(doc, 'Hello world here', 'Note.md', 6, 11);
        const host: KeptSelectionHost = { selection: () => offered('Note.md', 6, 11, 'world'), inPage: () => null, editors: () => [view], shown: () => true };
        const kept = new KeptSelection(host);
        select(doc, view.contentDOM.firstChild, 6, 11);
        kept.refresh();
        expect(highlights.has(KEPT_HIGHLIGHT)).toBe(false);
        select(doc, doc.getElementById('box')!, 0, 0);
        kept.refresh();
        expect(textOf(doc, highlights.get(KEPT_HIGHLIGHT))).toBe('world');
        expect(pageSelectionIn(view.contentDOM)).toBe(false);
    });

    it('typing in the chat (the page’s selection moving at every key) does not draw the same passage again', () => {
        const { doc, highlights } = page();
        const view = editor(doc, 'Hello world here', 'Note.md', 6, 11);
        let offer = offered('Note.md', 6, 11, 'world');
        const kept = new KeptSelection({ selection: () => offer, inPage: () => null, editors: () => [view], shown: () => true });
        const set = vi.spyOn(highlights, 'set');
        const answer = doc.getElementById('answer')!.firstChild!;
        select(doc, answer, 0, 0);
        kept.refresh();
        select(doc, answer, 1, 1);
        kept.refresh();
        select(doc, answer, 2, 2);
        kept.refresh();
        expect(set).toHaveBeenCalledTimes(1);
        // Another passage is drawn at once.
        view.state = view.state.update({ selection: CMSelection.single(0, 5) }).state;
        offer = offered('Note.md', 0, 5, 'Hello');
        kept.refresh();
        expect(set).toHaveBeenCalledTimes(2);
        expect(textOf(doc, highlights.get(KEPT_HIGHLIGHT))).toBe('Hello');
    });
});
