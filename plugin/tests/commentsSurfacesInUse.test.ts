/**
 * The comment surfaces in use, in jsdom: Reading view after its note changed, was rendered again in place or
 * renamed; its underline bars kept inside their pane; the selection pill in a table cell's editor; the flash
 * of a lost passage leaving with the plugin; a comment sent after its note moved; one thread edited in two
 * views; Escape while an input method composes; links and tags in a comment; the floating card's keys and
 * layer; and the sidebar list's rail and order while the user writes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', async () => {
    const stub = await import('./obsidianStub');
    // Obsidian's Component lifecycle: children and registered callbacks go with an unload, once.
    class Component {
        _loaded = false;
        _children: Component[] = [];
        _events: Array<() => void> = [];
        load(): void {
            if (this._loaded) return;
            this._loaded = true;
            this.onload();
            for (const child of this._children.slice()) child.load();
        }
        onload(): void {}
        unload(): void {
            if (!this._loaded) return;
            this._loaded = false;
            while (this._children.length) this._children.pop()?.unload();
            while (this._events.length) this._events.pop()?.();
            this.onunload();
        }
        onunload(): void {}
        addChild<T extends Component>(child: T): T {
            this._children.push(child);
            if (this._loaded) child.load();
            return child;
        }
        removeChild<T extends Component>(child: T): T {
            const index = this._children.indexOf(child);
            if (index !== -1) {
                this._children.splice(index, 1);
                child.unload();
            }
            return child;
        }
        register(callback: () => void): void {
            this._events.push(callback);
        }
    }
    class MarkdownRenderChild extends Component {
        constructor(readonly containerEl: HTMLElement) {
            super();
        }
    }
    class ItemView extends Component {
        readonly containerEl: HTMLElement;
        readonly contentEl: HTMLElement;
        constructor(readonly leaf: unknown) {
            super();
            this.containerEl = document.createElement('div');
            const content = document.createElement('div') as HTMLElement & { empty(): void; addClass(...names: string[]): void };
            content.empty = () => content.replaceChildren();
            content.addClass = (...names) => content.classList.add(...names);
            this.containerEl.appendChild(content);
            this.contentEl = content;
        }
    }
    class Scope {
        readonly keys: string[] = [];
        constructor(readonly parent?: unknown) {}
        register(_modifiers: unknown, key: string): object {
            this.keys.push(key);
            return {};
        }
    }
    class Menu {
        addItem(): this {
            return this;
        }
        showAtPosition(): void {}
    }
    const Keymap = { isModEvent: (event?: MouseEvent | null) => (event?.button === 1 ? 'tab' : Boolean(event?.metaKey || event?.ctrlKey)) };
    // Links and tags drawn as Obsidian draws them: `[[Note]]` and `#tag`.
    const MarkdownRenderer = {
        render: async (_app: unknown, text: string, el: HTMLElement) => {
            const doc = el.ownerDocument;
            const paragraph = doc.createElement('p');
            for (const part of text.split(/(\[\[[^\]]+\]\]|#[\w-]+)/)) {
                if (!part) continue;
                const link = /^\[\[([^\]]+)\]\]$/.exec(part);
                const anchor = doc.createElement('a');
                if (link) {
                    anchor.className = 'internal-link';
                    anchor.setAttribute('data-href', link[1]);
                    anchor.setAttribute('href', link[1]);
                    anchor.textContent = link[1];
                } else if (part.startsWith('#')) {
                    anchor.className = 'tag';
                    anchor.setAttribute('href', part);
                    anchor.textContent = part;
                }
                paragraph.appendChild(link || part.startsWith('#') ? anchor : doc.createTextNode(part));
            }
            el.appendChild(paragraph);
        },
    };
    class MarkdownView {}
    class TFile {}
    return { ...stub, Component, MarkdownRenderChild, ItemView, Scope, Menu, Keymap, MarkdownRenderer, MarkdownView, TFile, setIcon: () => {} };
});

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Component, MarkdownView, Scope, TFile, type App, type Plugin, type WorkspaceLeaf } from 'obsidian';
import { captureAnchor, type CommentAnchor } from '../src/comments/anchor';
import { CommentsController } from '../src/comments/controller';
import { barsOf, liveSectionInfo, piecesOf, readingPostProcessor, readingThreadsAt, type ReadingMarks, type ReadingPiece } from '../src/comments/reading';
import { CommentStore } from '../src/comments/store';
import { CLAMP_LINES, clampCut, renderDiscussion } from '../src/comments/ui/discussion';
import { renderDraftComposer } from '../src/comments/ui/draft';
import { readingRail, type MarginCapture, type MarginHost } from '../src/comments/ui/margin';
import { liveMarkdown } from '../src/comments/ui/render';
import { DEFAULT_COMMENT_SETTINGS, type CommentCapture, type CommentSettings } from '../src/comments/ui/types';
import type { FileAdapter } from '../src/store/conversations';
import type AlphainOPlugin from '../src/main';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

const NOTE = 'Hello brown fox world.\n\nA second paragraph about bees.';

function memoryAdapter(): FileAdapter {
    const files = new Map<string, string>();
    const folders = new Set<string>();
    return {
        exists: async (path) => files.has(path) || folders.has(path),
        mkdir: async (path) => void folders.add(path),
        read: async (path) => files.get(path) ?? Promise.reject(new Error(`no file ${path}`)),
        write: async (path, data) => void files.set(path, data),
        remove: async (path) => void files.delete(path),
        list: async (path) => ({
            files: [...files.keys()].filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/')),
            folders: [...folders].filter((folder) => folder.startsWith(`${path}/`) && !folder.slice(path.length + 1).includes('/')),
        }),
    };
}

/** A store whose clock moves a second at every write, so "newest" is never a tie. */
function newStore(): CommentStore {
    let at = Date.parse('2026-12-01T10:00:00.000Z');
    return new CommentStore(memoryAdapter(), () => 'Agent/.alphaino', undefined, () => new Date((at += 1000)));
}

const passage = (path: string, text: string, quote: string): CommentAnchor => {
    const from = text.indexOf(quote);
    return captureAnchor(path, text, { from, to: from + quote.length });
};

const wait = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// A page: jsdom made the window and document the code under test reads (CodeMirror and React use the globals).
// ---------------------------------------------------------------------------

/** What a test set up (views, controllers, editors), taken down after it, newest first. */
const restores: Array<() => void> = [];
/** The globals a page replaced, put back last. */
const pages: Array<() => void> = [];
afterEach(async () => {
    while (restores.length) restores.pop()?.();
    // jsdom delivers some events a task later (selectionchange, which React listens to): let them arrive while its window is still the global one.
    await wait(10);
    while (pages.length) pages.pop()?.();
});

const GLOBALS = ['window', 'Window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'getSelection', 'Node', 'Element', 'HTMLElement'];

function page(body: string) {
    const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { pretendToBeVisual: true });
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = new Map(GLOBALS.map((name) => [name, globals[name]]));
    for (const name of GLOBALS) globals[name] = name === 'window' ? dom.window : typeof dom.window[name] === 'function' && /^[a-z]/.test(name) ? dom.window[name].bind(dom.window) : dom.window[name];
    pages.push(() => {
        for (const [name, value] of saved) globals[name] = value;
    });
    const doc: Document = dom.window.document;
    return { dom, doc, win: dom.window as Window & typeof globalThis };
}

type Box = { left: number; right: number; top: number; bottom: number };

/** Rectangles for jsdom, which lays nothing out: elements by id, and the lines of every range of text. */
function layout(dom: { window: Window & typeof globalThis }, boxes: Record<string, Box>, lines: () => Box[]): void {
    const rect = (box: Box) => ({ ...box, width: box.right - box.left, height: box.bottom - box.top, x: box.left, y: box.top, toJSON: () => box });
    const none = { left: 0, right: 0, top: 0, bottom: 0 };
    dom.window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        return rect(boxes[this.id] ?? none) as DOMRect;
    };
    const range = dom.window.Range.prototype as unknown as { getClientRects(): unknown; getBoundingClientRect(): unknown };
    range.getClientRects = () => lines().map(rect);
    range.getBoundingClientRect = () => rect(lines()[0] ?? none);
}

interface ControllerOptions {
    margin?: boolean;
    settings?: Partial<CommentSettings>;
    workspace?: Record<string, unknown>;
    app?: Record<string, unknown>;
    files?: Map<string, TFile>;
    text?: () => string;
}

/** The comments controller over an in-memory vault (`files`), as the plugin builds it, without its registrations. */
function controllerFor(doc: Document, store: CommentStore, options: ControllerOptions = {}) {
    let settings: CommentSettings = { ...DEFAULT_COMMENT_SETTINGS, margin: Boolean(options.margin), marginAutoFold: false, ...options.settings };
    const settingsListeners = new Set<() => void>();
    const files = options.files ?? new Map<string, TFile>();
    const text = options.text ?? (() => NOTE);
    const listed: CommentCapture[] = [];
    const shownInList: string[] = [];
    const app = {
        workspace: { getLeavesOfType: () => [], containerEl: doc.body, getActiveViewOfType: () => null, getMostRecentLeaf: () => null, rootSplit: {}, onLayoutReady: () => {}, on: () => ({}), offref: () => {}, ...options.workspace },
        vault: { getAbstractFileByPath: (path: string) => files.get(path) ?? null, cachedRead: async () => text(), read: async () => text(), on: () => ({}), offref: () => {} },
        ...options.app,
    };
    const controller = new CommentsController({
        app: app as unknown as App,
        store,
        plugin: new Component() as unknown as Plugin,
        getSettings: () => settings,
        setSettings: (next) => {
            settings = next;
            for (const listener of settingsListeners) listener();
        },
        excludedFolders: () => [],
        dataFolder: () => 'Agent/.alphaino',
        openList: async () => {},
        askAbout: () => {},
        notice: () => {},
        composeInList: (capture) => listed.push(capture),
        showInList: (id) => shownInList.push(id),
    });
    restores.push(() => controller.destroy());
    return { controller, app, files, listed, shownInList, settingsListeners };
}

const noteFile = (path: string) => Object.assign(new TFile(), { path, extension: 'md', stat: { mtime: 1 } });

// ---------------------------------------------------------------------------
// Reading view
// ---------------------------------------------------------------------------

describe('Reading view as the note changes', () => {
    const READING_VIEW =
        '<div class="view-header" id="header"></div><div class="view-content" id="pane"><div class="markdown-preview-view" id="scroller"><div class="markdown-preview-sizer"><div id="s1"><p>Hello brown fox world.</p></div></div></div></div>';

    /** A rendered section `s1` of Note.md (its first paragraph, in `html`) and Claude's thread on "brown fox". */
    async function reading(html = READING_VIEW) {
        const { dom, doc } = page(html);
        const store = newStore();
        const thread = await store.addThread({ actor: 'claude', anchor: passage('Note.md', NOTE, 'brown fox'), text: 'A fox?' });
        const file = noteFile('Note.md');
        let saved = NOTE;
        const made = controllerFor(doc, store, { files: new Map([['Note.md', file]]), text: () => saved });
        const snapshots = (made.controller as unknown as { snapshots: Map<string, unknown> }).snapshots;
        snapshots.set('Note.md', { raw: NOTE, text: NOTE, file });
        // Obsidian's renderer: getSectionInfo answers with the lines now, and owns the children the post-processor adds.
        let info = { text: NOTE, lineStart: 0, lineEnd: 0 };
        const section = doc.getElementById('s1') as HTMLElement;
        const renderer = new Component();
        renderer.load();
        const postProcess = readingPostProcessor(made.controller, made.app as unknown as App);
        const process = () =>
            postProcess(section, {
                sourcePath: file.path,
                getSectionInfo: (el: HTMLElement) => (el === section ? info : null),
                addChild: (child: Component) => renderer.addChild(child),
            } as never);
        const words = section.querySelector('p')?.firstChild as Text;
        const caret = (offset: number) => {
            const range = doc.createRange();
            range.setStart(words, offset);
            range.collapse(true);
            return range;
        };
        return {
            ...made,
            dom,
            doc,
            store,
            thread,
            file,
            section,
            renderer,
            process,
            caret,
            words,
            marks: () => made.controller.readingMarks.get(doc) as ReadingMarks,
            /** The note is saved with new text and Obsidian moves this section's lines. */
            change(text: string, lineStart: number) {
                saved = text;
                snapshots.set(file.path, { raw: text, text, file });
                info = { text, lineStart, lineEnd: lineStart };
            },
        };
    }

    it('finds a section\'s threads and comments on its passage after a change above it (Obsidian keeps the section and moves its lines)', async () => {
        const r = await reading();
        r.process();
        expect(readingThreadsAt(r.controller, 'Note.md', r.caret(8)).map((hit) => hit.id)).toEqual([r.thread.root.id]);
        r.change(`New intro line.\n\n${NOTE}`, 2);
        // Lines are read once per run of script; the note changes between two runs.
        await Promise.resolve();
        expect(readingThreadsAt(r.controller, 'Note.md', r.caret(8)).map((hit) => hit.id)).toEqual([r.thread.root.id]);
        const [entry] = r.controller.readingSections('Note.md');
        await r.controller.capturePassage('Note.md', entry.info, r.section, r.file);
        expect(r.listed.map((capture) => capture.anchor.quote)).toEqual(['Hello brown fox world.']);
    });

    it('reads a section\'s lines once per run of script, and keeps the last answer while Obsidian has none', async () => {
        let answer: { text: string; lineStart: number; lineEnd: number } | null = { text: 'a\nb', lineStart: 1, lineEnd: 1 };
        let reads = 0;
        const info = liveSectionInfo(
            () => {
                reads += 1;
                return answer;
            },
            { text: 'a\nb', lineStart: 0, lineEnd: 0 },
        );
        expect([info.lineStart, info.lineEnd, info.text]).toEqual([1, 1, 'a\nb']);
        expect(reads).toBe(1);
        // A view rendered again answers with no text until it is parsed again; a replaced section has no answer.
        answer = { text: '', lineStart: 5, lineEnd: 5 };
        await Promise.resolve();
        expect([info.lineStart, info.text]).toEqual([1, 'a\nb']);
        answer = null;
        await Promise.resolve();
        expect(info.lineStart).toBe(1);
        answer = { text: 'x\na\nb', lineStart: 2, lineEnd: 2 };
        await Promise.resolve();
        expect({ ...info }).toEqual({ text: 'x\na\nb', lineStart: 2, lineEnd: 2 });
    });

    it('keeps one entry for a section processed again in place, and none once it is rendered away', async () => {
        const r = await reading();
        layout(r.dom, { pane: { left: 0, right: 600, top: 0, bottom: 700 }, scroller: { left: 0, right: 600, top: 0, bottom: 700 }, s1: { left: 0, right: 600, top: 20, bottom: 60 } }, () => [{ left: 60, right: 140, top: 22, bottom: 40 }]);
        r.process();
        // Obsidian's rerender(true) (any plugin turned on or off, or AlphainO reviving a view): the same element again.
        r.process();
        expect(r.controller.readingSections('Note.md')).toHaveLength(1);
        expect(r.section.classList.contains('alphaino-comments-section')).toBe(true);
        (r.marks() as unknown as { draw(): void }).draw();
        expect(r.doc.querySelectorAll('.alphaino-comment-reading-line')).toHaveLength(1);
        r.renderer.unload();
        expect(r.controller.readingSections('Note.md')).toHaveLength(0);
        expect(r.section.classList.contains('alphaino-comments-section')).toBe(false);
    });

    it('follows a renamed note: its sections are listed under the new path, and a click on commented text still opens the thread', async () => {
        const r = await reading();
        r.process();
        r.file.path = 'Renamed.md';
        r.files.delete('Note.md');
        r.files.set('Renamed.md', r.file);
        (r.controller as unknown as { renamed(file: TFile, oldPath: string): void }).renamed(r.file, 'Note.md');
        await r.store.noteMoved('user', 'Note.md', 'Renamed.md');
        expect(r.controller.readingSections('Note.md')).toHaveLength(0);
        expect(r.controller.readingSections('Renamed.md')).toHaveLength(1);
        // In-note comments are off: a click in commented text shows its thread in the sidebar list.
        const selection = r.doc.getSelection() as Selection;
        selection.removeAllRanges();
        selection.addRange(r.caret(8));
        r.words.parentElement?.dispatchEvent(new r.dom.window.MouseEvent('click', { bubbles: true }));
        await wait();
        expect(r.shownInList).toEqual([r.thread.root.id]);
        r.renderer.unload();
        expect(r.controller.readingSections('Renamed.md')).toHaveLength(0);
    });

    it('moves the bars with the text when a sidebar opens or closes, though the section keeps its size', async () => {
        const r = await reading();
        // jsdom has no ResizeObserver: a stand-in that records what it watches and can report a change.
        const observers: Array<{ targets: Set<Element>; callback: () => void }> = [];
        (r.dom.window as unknown as Record<string, unknown>).ResizeObserver = class {
            readonly targets = new Set<Element>();
            constructor(readonly callback: () => void) {
                observers.push(this);
            }
            observe(target: Element) {
                this.targets.add(target);
            }
            unobserve(target: Element) {
                this.targets.delete(target);
            }
            disconnect() {
                this.targets.clear();
            }
        };
        // The pane is 1000 px wide and the note's column (readable line width, 700 px) sits in its middle.
        let line: Box = { left: 200, right: 280, top: 200, bottom: 218 };
        const boxes: Record<string, Box> = {
            pane: { left: 0, right: 1000, top: 100, bottom: 700 },
            scroller: { left: 0, right: 1000, top: 100, bottom: 700 },
            s1: { left: 150, right: 850, top: 150, bottom: 250 },
        };
        layout(r.dom, boxes, () => [line]);
        r.process();
        const bars = () => Array.from(r.doc.querySelectorAll<HTMLElement>('.alphaino-comment-reading-line')).map((bar) => [bar.style.top, bar.style.left, bar.style.width]);
        (r.marks() as unknown as { draw(): void }).draw();
        expect(bars()).toEqual([['219px', '200px', '80px']]);
        const [observer] = observers;
        const scroller = r.doc.getElementById('scroller') as HTMLElement;
        // Besides the section: its column and the scrollers around it.
        for (const el of [scroller.querySelector('.markdown-preview-sizer'), scroller, r.doc.getElementById('pane')]) expect(observer.targets.has(el as Element)).toBe(true);
        // The left sidebar opens: the pane loses 300 px and the column moves right 150 px; only the pane changes size.
        boxes.pane = boxes.scroller = { left: 300, right: 1000, top: 100, bottom: 700 };
        boxes.s1 = { left: 300, right: 1000, top: 150, bottom: 250 };
        line = { left: 350, right: 430, top: 200, bottom: 218 };
        observer.callback();
        await wait(50);
        expect(bars()).toEqual([['219px', '350px', '80px']]);
        // When the sidebar's animation ends, Obsidian takes the sections out and puts them back at the same size:
        // a draw in between finds none, and putting them back has to bring the bars back.
        const section = r.doc.getElementById('s1') as HTMLElement;
        const column = section.parentElement as HTMLElement;
        section.remove();
        observer.callback();
        await wait(50);
        expect(bars()).toEqual([]);
        expect(observer.targets.has(column)).toBe(true);
        column.appendChild(section);
        await wait(50);
        expect(bars()).toEqual([['219px', '350px', '80px']]);
    });

    it('draws a passage\'s bar only inside its pane: never over the view header, and cut at the pane\'s sides', async () => {
        const r = await reading();
        let line: Box = { left: 60, right: 140, top: 40, bottom: 58 };
        layout(r.dom, { pane: { left: 0, right: 800, top: 100, bottom: 700 }, scroller: { left: 50, right: 400, top: 100, bottom: 700 }, s1: { left: 50, right: 400, top: 30, bottom: 250 } }, () => [line]);
        r.process();
        const draw = () => {
            (r.marks() as unknown as { draw(): void }).draw();
            return Array.from(r.doc.querySelectorAll<HTMLElement>('.alphaino-comment-reading-line')).map((bar) => [bar.style.top, bar.style.left, bar.style.width]);
        };
        // Scrolled up under the header (the pane's text starts at 100 px).
        expect(draw()).toEqual([]);
        // In the pane, starting left of its edge.
        line = { left: 10, right: 140, top: 200, bottom: 218 };
        expect(draw()).toEqual([['219px', '50px', '90px']]);
    });

    it('cuts an embedded note\'s bars at the editor around the embed', async () => {
        const r = await reading(
            '<div class="view-content" id="pane"><div class="cm-scroller" id="editor"><div class="markdown-embed"><div class="markdown-preview-view" id="embed"><div class="markdown-preview-sizer"><div id="s1"><p>Hello brown fox world.</p></div></div></div></div></div></div>',
        );
        let line: Box = { left: 60, right: 140, top: 40, bottom: 58 };
        // The embed is scrolled partly above the editor's top (80 px).
        layout(
            r.dom,
            { pane: { left: 0, right: 600, top: 80, bottom: 700 }, editor: { left: 0, right: 600, top: 80, bottom: 700 }, embed: { left: 20, right: 580, top: 30, bottom: 300 }, s1: { left: 20, right: 580, top: 30, bottom: 120 } },
            () => [line],
        );
        r.process();
        const draw = () => {
            (r.marks() as unknown as { draw(): void }).draw();
            return Array.from(r.doc.querySelectorAll<HTMLElement>('.alphaino-comment-reading-line')).map((bar) => bar.style.top);
        };
        expect(draw()).toEqual([]);
        line = { left: 60, right: 140, top: 100, bottom: 118 };
        expect(draw()).toEqual(['119px']);
    });

    it('flashes the section where a lost thread was last seen', async () => {
        const { doc } = page('<div id="view"><div id="first"><p>One</p></div><div id="second"><p>Two</p></div></div>');
        const { controller } = controllerFor(doc, newStore());
        // Obsidian's rendered sections: their element and their first and last lines.
        const section = (id: string, line: number) => {
            const el = doc.getElementById(id) as HTMLElement;
            Object.defineProperty(el, 'offsetHeight', { value: 20 });
            return { el, start: { line, col: 0, offset: 0 }, end: { line, col: 3, offset: 3 } };
        };
        const view = { containerEl: doc.getElementById('view'), previewMode: { renderer: { sections: [section('first', 0), section('second', 2)] } } };
        await (controller as unknown as { flashSections(view: unknown, line: number): Promise<void> }).flashSections(view, 2);
        expect(doc.getElementById('second')?.classList.contains('alphaino-flash')).toBe(true);
        expect(doc.getElementById('first')?.classList.contains('alphaino-flash')).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// Editors
// ---------------------------------------------------------------------------

describe('the comments in editors', () => {
    async function editors(margin: boolean) {
        const { dom, doc } = page('<div class="view-content" id="content"></div>');
        // CodeMirror measures text with ranges, which jsdom does not lay out.
        const range = dom.window.Range.prototype as unknown as { getClientRects(): unknown; getBoundingClientRect(): unknown };
        range.getClientRects = () => [];
        range.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
        const { EditorState, Compartment } = await import('@codemirror/state');
        const { EditorView } = await import('@codemirror/view');
        const { createCommentsExtension, flashLines } = await import('../src/comments/editorExtension');
        const store = newStore();
        const file = noteFile('Note.md');
        const content = doc.getElementById('content') as HTMLElement;
        let main: InstanceType<typeof EditorView> | null = null;
        // Obsidian's Editor reads the note's own editor, also while a table cell has its own editor inside it.
        const source = Object.assign(new (MarkdownView as unknown as new () => object)(), {
            file,
            contentEl: content,
            editor: {
                get cm() {
                    return main;
                },
                getValue: () => main?.state.doc.toString() ?? '',
            },
            getMode: () => 'source',
        });
        const made = controllerFor(doc, store, { margin, files: new Map([['Note.md', file]]), workspace: { getLeavesOfType: () => [{ view: source }], getActiveViewOfType: () => source } });
        const extension = createCommentsExtension(made.controller);
        // What register() does, without the plugin's registrations.
        (made.controller as unknown as { editors: unknown }).editors = extension;
        const views: Array<InstanceType<typeof EditorView>> = [];
        restores.push(() => {
            for (const view of views) view.destroy();
        });
        const editor = (doc_: string, parent: HTMLElement, extensions: unknown[]) => {
            const view = new EditorView({ state: EditorState.create({ doc: doc_, extensions: extensions as never }), parent });
            views.push(view);
            return view;
        };
        const mainParent = doc.createElement('div');
        content.appendChild(mainParent);
        main = editor(NOTE, mainParent, [extension.extension]);
        return { dom, doc, store, file, content, main, editor, extension, flashLines, Compartment, EditorView, ...made };
    }

    it('shows the selection pill for the note\'s own editor, not for an editor nested in it (a table cell)', async () => {
        const e = await editors(true);
        const cellParent = e.doc.createElement('div');
        cellParent.className = 'table-cell-wrapper';
        e.main.dom.appendChild(cellParent);
        const cell = e.editor('apple pie', cellParent, [e.extension.extension]);
        let focused: unknown = null;
        for (const view of [e.main, cell]) {
            Object.defineProperty(view, 'hasFocus', { get: () => focused === view });
            view.coordsAtPos = () => ({ left: 10, right: 20, top: 10, bottom: 20 });
        }
        focused = cell;
        cell.dispatch({ selection: { anchor: 0, head: 5 } });
        await wait(40);
        expect(e.controller.toolbars.get(e.doc)?.snapshot ?? null).toBe(null);
        focused = e.main;
        e.main.dispatch({ selection: { anchor: 6, head: 11 } });
        await wait(40);
        expect(e.controller.toolbars.get(e.doc)?.snapshot?.path).toBe('Note.md');
    });

    it('takes the flash of a lost passage away with the comments\' extension, and adds nothing to another editor', async () => {
        const e = await editors(false);
        // Obsidian keeps plugins' editor extensions in one compartment and reconfigures it when a plugin unloads.
        const plugins = new e.Compartment();
        const parent = e.doc.createElement('div');
        e.content.appendChild(parent);
        const view = e.editor('one\ntwo\nthree', parent, [plugins.of(e.extension.extension)]);
        e.flashLines(view, 1);
        expect(view.contentDOM.querySelector('.alphaino-flash')?.textContent).toBe('two');
        view.dispatch({ effects: plugins.reconfigure([]) });
        expect(view.contentDOM.querySelector('.alphaino-flash')).toBe(null);
        const plain = e.editor('one\ntwo', parent, []);
        const sources = plain.state.facet(e.EditorView.decorations).length;
        e.flashLines(plain, 0);
        expect(plain.state.facet(e.EditorView.decorations).length).toBe(sources);
        expect(plain.contentDOM.querySelector('.alphaino-flash')).toBe(null);
    });
});

// ---------------------------------------------------------------------------
// Sending a comment
// ---------------------------------------------------------------------------

describe('a comment sent after its note moved', () => {
    it('lands on the note\'s new path after a rename, and is refused once the note is gone', async () => {
        const { doc } = page('');
        const store = newStore();
        const file = noteFile('Note.md');
        const { controller, files } = controllerFor(doc, store, { files: new Map([['Note.md', file]]) });
        const fox: MarginCapture = { anchor: passage('Note.md', NOTE, 'brown fox'), file };
        const bees: MarginCapture = { anchor: passage('Note.md', NOTE, 'bees'), file };
        // Renamed while the draft was open (the same file object, a new path).
        file.path = 'Renamed.md';
        files.delete('Note.md');
        files.set('Renamed.md', file);
        const { id } = await controller.postCapture(fox, 'Moved with its note');
        expect(store.thread(id)?.root.anchor?.path).toBe('Renamed.md');
        files.clear();
        await expect(controller.postCapture(bees, 'Its note is gone')).rejects.toThrow('The note was moved or deleted. Select the passage again.');
        await expect(controller.postCapture({ anchor: bees.anchor }, 'Its note is gone')).rejects.toThrow('The note was moved or deleted. Select the passage again.');
        expect(store.threads().map((thread) => thread.root.text)).toEqual(['Moved with its note']);
    });
});

// ---------------------------------------------------------------------------
// Threads, drafts and the floating card
// ---------------------------------------------------------------------------

describe('one thread edited in two views', () => {
    async function twoViews() {
        const { dom, doc } = page('<div id="list"></div><div id="margin"></div>');
        const store = newStore();
        const thread = await store.addThread({ actor: 'user', anchor: passage('Note.md', NOTE, 'brown fox'), text: 'ROOT TEXT' });
        const reply = await store.reply({ actor: 'user', threadId: thread.root.id, text: 'REPLY TEXT' });
        const host = { app: { workspace: { containerEl: doc.body } }, store, actor: 'user', drafts: new Map(), canWrite: () => true, pathOf: () => 'Note.md' } as never;
        const owner = new Component();
        owner.load();
        restores.push(() => owner.unload());
        const list = renderDiscussion(doc.getElementById('list') as HTMLElement, { host, owner, threadId: thread.root.id, initiallyOpen: true, collapsed: true, peek: 2, foldStyle: 'link' });
        const margin = renderDiscussion(doc.getElementById('margin') as HTMLElement, { host, owner, threadId: thread.root.id, initiallyOpen: true, collapsed: false, foldStyle: 'none' });
        const editButton = (view: { root: HTMLElement }, id: string) => view.root.querySelector(`[data-comment-id="${id}"] button[aria-label="Edit"]`) as HTMLButtonElement;
        const form = (view: { root: HTMLElement }, id: string) => view.root.querySelector(`[data-comment-id="${id}"] .alphaino-discussion-edit`) as HTMLElement | null;
        const type = (box: HTMLElement, text: string) => {
            const input = box.querySelector('textarea') as HTMLTextAreaElement;
            input.focus();
            input.value = text;
            input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        };
        const save = async (box: HTMLElement) => {
            const button = Array.from(box.querySelectorAll('button')).find((item) => item.textContent === 'Save comment') as HTMLButtonElement;
            button.focus();
            button.click();
            await wait(20);
        };
        return { store, thread, reply, list, margin, editButton, form, type, save };
    }

    it('saves the text of the form saved, though the other view has moved on to editing another comment', async () => {
        const v = await twoViews();
        v.editButton(v.list, v.reply.id).click();
        v.type(v.form(v.list, v.reply.id) as HTMLElement, 'REPLY EDITED');
        // Over to the margin: edit the thread's first comment there. The list's form stays on screen.
        v.editButton(v.margin, v.thread.root.id).click();
        expect(v.form(v.margin, v.thread.root.id)).not.toBe(null);
        await v.save(v.form(v.list, v.reply.id) as HTMLElement);
        expect(v.store.record(v.reply.id)?.text).toBe('REPLY EDITED');
        expect(v.store.record(v.thread.root.id)?.text).toBe('ROOT TEXT');
        // The list's form for the reply is gone; the margin still edits the first comment.
        expect(v.form(v.list, v.reply.id)).toBe(null);
        expect(v.form(v.margin, v.thread.root.id)).not.toBe(null);
    });

    it('does not save one comment\'s text into another', async () => {
        const v = await twoViews();
        v.editButton(v.margin, v.thread.root.id).click();
        v.editButton(v.list, v.reply.id).click();
        v.type(v.form(v.list, v.reply.id) as HTMLElement, 'REPLY EDITED');
        // Back to the margin's untouched form for the first comment.
        await v.save(v.form(v.margin, v.thread.root.id) as HTMLElement);
        expect(v.store.record(v.thread.root.id)?.text).toBe('ROOT TEXT');
        expect(v.store.record(v.reply.id)?.text).toBe('REPLY TEXT');
        // The reply's edit is still open in the list with what was typed.
        expect((v.form(v.list, v.reply.id)?.querySelector('textarea') as HTMLTextAreaElement).value).toBe('REPLY EDITED');
    });
});

describe('Escape while an input method composes (Chinese, Japanese…)', () => {
    /** Escape on `target` as macOS sends it when it only dismisses the candidates. */
    const imeEscape = (win: Window & typeof globalThis, target: HTMLElement) => {
        target.dispatchEvent(new win.CompositionEvent('compositionstart', { bubbles: true }));
        target.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    };
    const escape = (win: Window & typeof globalThis, target: HTMLElement, init: KeyboardEventInit = {}) => {
        const event = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
        target.dispatchEvent(event);
        return event;
    };

    it('keeps the sidebar list\'s new-comment draft open', async () => {
        const { win, doc } = page('<div id="slot"></div>');
        const host = { app: { workspace: { containerEl: doc.body } }, store: newStore(), actor: 'user', drafts: new Map(), composeDrafts: new Map(), canWrite: () => true, pathOf: () => 'Note.md', passageMarkdown: () => 'brown fox', postCapture: async () => ({ id: 'x' }) } as never;
        const owner = new Component();
        owner.load();
        restores.push(() => owner.unload());
        let cancelled = 0;
        const draft = renderDraftComposer(doc.getElementById('slot') as HTMLElement, { host, owner, capture: { anchor: passage('Note.md', NOTE, 'brown fox') }, onPosted: () => {}, onCancel: () => cancelled++ });
        imeEscape(win, draft.el.querySelector('textarea') as HTMLTextAreaElement);
        expect(cancelled).toBe(0);
        escape(win, draft.el);
        expect(cancelled).toBe(1);
    });

    it('keeps a margin\'s draft note open and its expanded thread expanded', async () => {
        const { win, doc } = page('<div class="view-content"><div class="markdown-preview-view" id="scroller"><div class="markdown-preview-sizer"><div><p>Hello brown fox world.</p></div></div></div></div>');
        const store = newStore();
        const thread = await store.addThread({ actor: 'claude', anchor: passage('Note.md', NOTE, 'brown fox'), text: 'A fox?' });
        const file = noteFile('Note.md');
        const { controller } = controllerFor(doc, store, { margin: true, files: new Map([['Note.md', file]]) });
        (controller as unknown as { snapshots: Map<string, unknown> }).snapshots.set('Note.md', { raw: NOTE, text: NOTE, file });
        const view = Object.assign(new (MarkdownView as unknown as new () => object)(), { file, previewMode: { rerender() {} } });
        const rail = readingRail(controller as unknown as MarginHost, view as unknown as MarkdownView, doc.getElementById('scroller') as HTMLElement);
        rail.sync();
        rail.mode = 'wide';
        // The draft note.
        expect(rail.compose({ anchor: passage('Note.md', NOTE, 'bees') }, null)).toBe(true);
        imeEscape(win, rail.draft?.el.querySelector('textarea') as HTMLTextAreaElement);
        expect(rail.draft).not.toBe(null);
        escape(win, rail.draft?.el as HTMLElement);
        expect(rail.draft).toBe(null);
        // The expanded thread: Escape folds it, except while composing or when something inside used it (a link suggestion).
        expect(rail.activate(thread.root.id)).toBe(true);
        const card = rail.cards.get(thread.root.id);
        expect(card?.expanded).toBe(true);
        // The composer is built when Reply opens it.
        (card?.el.querySelector('.alphaino-discussion-start') as HTMLButtonElement).click();
        imeEscape(win, card?.el.querySelector('textarea') as HTMLTextAreaElement);
        expect(card?.expanded).toBe(true);
        const used = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        used.preventDefault();
        card?.thread.dispatchEvent(used);
        expect(card?.expanded).toBe(true);
        escape(win, card?.thread as HTMLElement);
        expect(card?.expanded).toBe(false);
    });
});

describe('links and tags in a comment', () => {
    function workspace(doc: Document) {
        const opened: unknown[][] = [];
        const hovered: Array<Record<string, unknown>> = [];
        const searched: string[] = [];
        const app = {
            workspace: {
                containerEl: doc.body,
                openLinkText: async (...args: unknown[]) => void opened.push(args),
                trigger: (name: string, data: Record<string, unknown>) => {
                    if (name === 'hover-link') hovered.push(data);
                },
            },
            internalPlugins: { getEnabledPluginById: (id: string) => (id === 'global-search' ? { openGlobalSearch: (query: string) => searched.push(query) } : null) },
        };
        return { app, opened, hovered, searched };
    }

    it('open as in a note: a click opens the linked note, the middle button in a new tab, pointing shows its preview, a tag searches', async () => {
        const { win, doc } = page('<div id="thread"></div>');
        const { app, opened, hovered, searched } = workspace(doc);
        const store = newStore();
        const thread = await store.addThread({ actor: 'alphaino', anchor: passage('Folder/Note.md', NOTE, 'brown fox'), text: 'See [[Other note]] and #idea' });
        const host = { app, store, actor: 'user', drafts: new Map(), canWrite: () => true, pathOf: () => 'Folder/Note.md' } as never;
        const owner = new Component();
        owner.load();
        restores.push(() => owner.unload());
        renderDiscussion(doc.getElementById('thread') as HTMLElement, { host, owner, threadId: thread.root.id, initiallyOpen: true, collapsed: false, foldStyle: 'none' });
        await wait();
        const link = doc.querySelector('.alphaino-discussion-text a.internal-link') as HTMLElement;
        const click = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
        link.dispatchEvent(click);
        // Electron would refuse the link's own navigation; the click is Obsidian's instead.
        expect(click.defaultPrevented).toBe(true);
        link.dispatchEvent(new win.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
        expect(opened).toEqual([
            ['Other note', 'Folder/Note.md', false],
            ['Other note', 'Folder/Note.md', 'tab'],
        ]);
        link.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true }));
        expect(hovered).toHaveLength(1);
        expect(hovered[0]).toMatchObject({ source: 'preview', targetEl: link, linktext: 'Other note', sourcePath: 'Folder/Note.md' });
        (doc.querySelector('.alphaino-discussion-text a.tag') as HTMLElement).dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        expect(searched).toEqual(['tag:#idea']);
    });

    it('open once when the same element was rendered into twice, against the newest render\'s note', async () => {
        const { win, doc } = page('<div id="target"></div>');
        const { app, opened } = workspace(doc);
        const owner = new Component();
        owner.load();
        restores.push(() => owner.unload());
        const target = doc.getElementById('target') as HTMLElement;
        await liveMarkdown(app as unknown as App, owner, target, 'First.md').update('[[A]]');
        await liveMarkdown(app as unknown as App, owner, target, () => 'Second.md').update('[[B]]');
        (target.querySelector('a.internal-link') as HTMLElement).dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        expect(opened).toEqual([['B', 'Second.md', false]]);
    });
});

describe('the floating card', () => {
    it('takes Escape and lets every other key go on to the workspace (and from there the active view)', async () => {
        const { doc } = page('');
        const pushed: Array<InstanceType<typeof Scope> & { keys: string[]; parent?: unknown }> = [];
        const appScope = new Scope();
        const workspaceScope = new Scope(appScope);
        const file = noteFile('Note.md');
        const { controller } = controllerFor(doc, newStore(), {
            margin: true,
            files: new Map([['Note.md', file]]),
            workspace: { scope: workspaceScope },
            app: { scope: appScope, keymap: { pushScope: (scope: never) => pushed.push(scope), popScope: () => {} } },
        });
        controller.composeFloating({ anchor: passage('Note.md', NOTE, 'bees') }, null);
        const card = pushed.find((scope) => scope.keys.join() === 'Escape');
        expect(card?.parent).toBe(workspaceScope);
    });

    it('sits under Obsidian\'s link suggestions, modals and menus', () => {
        const css = readFileSync(new URL('../styles/comments.css', import.meta.url), 'utf8');
        const layer = /--alphaino-ui-z-overlay:\s*var\(--layer-([a-z]+),\s*(\d+)\)/.exec(css);
        expect(layer?.[1]).toBe('popover');
        // --layer-modal is 50, --layer-notice (link suggestions) 60, --layer-menu 65.
        expect(Number(layer?.[2])).toBeLessThan(50);
        expect(css).toMatch(/z-index:\s*var\(--alphaino-ui-z-overlay,\s*var\(--layer-popover,\s*30\)\)/);
    });
});

// ---------------------------------------------------------------------------
// The sidebar list
// ---------------------------------------------------------------------------

describe('the comments list', () => {
    /** The list's view on Note.md with three threads, written in order (the last is the newest). */
    async function list(sort: CommentSettings['listSort']) {
        const { win, doc } = page('<button id="outside">Outside</button>');
        (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        const { act } = await import('react');
        const { CommentsView } = await import('../src/comments/CommentsView');
        const scrolled: Array<{ thread: string | null; block?: string }> = [];
        win.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, options?: boolean | ScrollIntoViewOptions) {
            scrolled.push({ thread: this.getAttribute('data-thread'), block: typeof options === 'object' ? options.block : undefined });
        };
        const store = newStore();
        const threads = [];
        for (const quote of ['brown fox', 'second paragraph', 'bees']) threads.push(await store.addThread({ actor: 'claude', anchor: passage('Note.md', NOTE, quote), text: `About ${quote}` }));
        const ids = threads.map((thread) => thread.root.id);
        const file = noteFile('Note.md');
        const made = controllerFor(doc, store, { files: new Map([['Note.md', file]]), settings: { listSort: sort } });
        const highlighted: Array<string | null> = [];
        made.controller.highlightThread = (id) => void highlighted.push(id);
        const plugin = {
            app: made.app,
            commentsUI: made.controller,
            comments: store,
            editorContext: { current: { note: 'Note.md' }, subscribe: () => () => {} },
            prefs: { get: (key: string) => (key === 'conversationRail' ? true : undefined) },
            onSettingsChange: (listener: () => void) => {
                made.settingsListeners.add(listener);
                return () => made.settingsListeners.delete(listener);
            },
            takeCommentDraft: () => null,
            onCommentRequest: () => () => {},
        };
        const view = new CommentsView({} as WorkspaceLeaf, plugin as unknown as AlphainOPlugin);
        doc.body.appendChild(view.containerEl);
        await act(async () => {
            await view.onOpen();
            await wait(10);
        });
        restores.push(() => void act(() => void view.onClose()));
        const order = () => Array.from(doc.querySelectorAll<HTMLElement>('.alphaino-comments-list [data-thread]')).map((card) => card.dataset.thread);
        const card = (id: string) => doc.querySelector(`.alphaino-comments-list [data-thread="${id}"]`) as HTMLElement;
        return { win, doc, act, store, ids, order, card, scrolled, highlighted, controller: made.controller };
    }

    it('brings the thread of a mark on the rail to the top of the list and shows its passage in the note', async () => {
        const l = await list('position');
        expect(l.order()).toEqual(l.ids);
        const marks = l.doc.querySelectorAll<HTMLButtonElement>('.conversation-rail-mark');
        await l.act(async () => {
            marks[2].click();
        });
        expect(l.scrolled.filter((entry) => entry.thread === l.ids[2])).toEqual([{ thread: l.ids[2], block: 'start' }]);
        expect(l.highlighted).toEqual([l.ids[2]]);
    });

    it('keeps the cards in their order while the user writes in one, and sorts them again afterwards', async () => {
        const l = await list('recent');
        const [oldest, middle, newest] = l.ids;
        expect(l.order()).toEqual([newest, middle, oldest]);
        // Reply in the middle thread's card.
        await l.act(async () => {
            (l.card(middle).querySelector('.alphaino-discussion-start') as HTMLButtonElement).click();
        });
        const input = l.card(middle).querySelector('textarea') as HTMLTextAreaElement;
        expect(l.doc.activeElement).toBe(input);
        // A comment arrives in the oldest thread (Claude over MCP, say), which makes it the newest.
        await l.act(async () => {
            await l.store.reply({ actor: 'claude', threadId: oldest, text: 'Later' });
            await wait(10);
        });
        expect(l.order()).toEqual([newest, middle, oldest]);
        expect(l.doc.activeElement).toBe(input);
        // On to the composer's Send button: still writing.
        await l.act(async () => {
            (l.card(middle).querySelector('.alphaino-discussion-post') as HTMLButtonElement).focus();
        });
        expect(l.order()).toEqual([newest, middle, oldest]);
        await l.act(async () => {
            (l.doc.getElementById('outside') as HTMLButtonElement).focus();
        });
        expect(l.order()).toEqual([oldest, newest, middle]);
    });
});

// ---------------------------------------------------------------------------
// The Reading view's underline bars
// ---------------------------------------------------------------------------

describe('the underline bars in Reading view', () => {
    const mark = (id: string, lane: number, hue = 210) => ({ id, topicId: id.split(':')[0], owner: id.split(':')[1], lane, hue });
    const bar = (topicId: string, left: number, right: number, top: number, hue = 210) => ({ topicId, hue, left, right, top });

    it('draws one bar per line and author, level along the line: 1 px under the text, the lanes 3 px apart', () => {
        const segments = [
            { from: 0, to: 10, marks: [mark('a:alphaino', 0, 270), mark('a:user', 1)] },
            { from: 10, to: 20, marks: [mark('a:alphaino', 0, 270), mark('a:user', 1), mark('b:user', 2)] },
        ];
        const pieces: ReadingPiece[] = [
            // Line one: text, inline code (its text sits a little higher), then the second segment.
            { segment: 0, left: 10, right: 100, top: 231, bottom: 250 },
            { segment: 0, left: 100, right: 130, top: 234, bottom: 249 },
            { segment: 1, left: 130, right: 200, top: 231, bottom: 250 },
            // Line two: text, and a piece reaching lower (a subscript's text): the whole line hangs from it.
            { segment: 1, left: 10, right: 60, top: 255, bottom: 274 },
            { segment: 1, left: 60, right: 120, top: 258, bottom: 276 },
        ];
        expect(barsOf(pieces, segments)).toEqual([
            bar('a', 10, 200, 251, 270),
            bar('a', 10, 200, 254),
            bar('b', 130, 200, 257),
            bar('a', 10, 120, 277, 270),
            bar('a', 10, 120, 280),
            bar('b', 10, 120, 283),
        ]);
    });

    it('leaves a line\'s indentation and list, task and quote markers out of the editor\'s underline', async () => {
        const { underlinedParts } = await import('../src/comments/editorExtension');
        const { Text } = await import('@codemirror/state');
        const lines = ['- item one', '    - [ ] sub item', '> quoted', '1. numbered', 'plain'];
        const doc = Text.of(lines);
        const parts = underlinedParts(doc, 0, doc.length).map((part) => doc.sliceString(part.from, part.to));
        expect(parts).toEqual(['item one', 'sub item', 'quoted', 'numbered', 'plain']);
        // A passage that starts inside a line keeps its start.
        const start = doc.line(2).from + '    - [ ] sub '.length;
        expect(underlinedParts(doc, start, doc.line(3).to).map((part) => doc.sliceString(part.from, part.to))).toEqual(['item', 'quoted']);
    });

    it('keeps a tall piece on its own line when it only reaches into the next one', () => {
        const segments = [{ from: 0, to: 10, marks: [mark('a:user', 0)] }];
        const pieces: ReadingPiece[] = [
            { segment: 0, left: 10, right: 100, top: 279, bottom: 298 },
            { segment: 0, left: 100, right: 160, top: 282, bottom: 308 },
            { segment: 0, left: 10, right: 80, top: 303, bottom: 322 },
        ];
        expect(barsOf(pieces, segments)).toEqual([bar('a', 10, 160, 309), bar('a', 10, 80, 323)]);
    });

    it('underlines a formula by its box on each line, never by the hidden copy of its text', () => {
        const { dom, doc } = page(
            '<div id="s"><p>Before <span class="math math-inline"><mjx-container id="inline" style="display: inline"><mjx-math></mjx-math><mjx-assistive-mml><math><mi>x</mi><mo>=</mo><mn>1</mn></math></mjx-assistive-mml></mjx-container></span> after.</p>' +
                '<div class="math math-block"><mjx-container id="display" display="true" style="display: block"><mjx-math id="typeset"></mjx-math><mjx-assistive-mml><math><mi>y</mi></math></mjx-assistive-mml></mjx-container></div></div>',
        );
        const section = doc.getElementById('s') as HTMLElement;
        const walker = doc.createTreeWalker(section, 4);
        const nodes: Text[] = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
        const at = (text: string) => nodes.findIndex((node) => node.textContent === text);
        const box = (left: number, right: number, top: number, bottom: number) => ({ left, right, top, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => null });
        // jsdom lays nothing out: the text runs where a page would have them, and the hidden copy at the formula's corner.
        const runs = new Map<Text, ReturnType<typeof box>[]>([
            [nodes[at('Before ')], [box(10, 60, 100, 119)]],
            [nodes[at(' after.')], [box(90, 140, 100, 119)]],
            [nodes[at('x')], [box(60, 66, 96, 104)]],
            [nodes[at('=')], [box(66, 72, 96, 104)]],
        ]);
        (dom.window.Range.prototype as unknown as { getClientRects(): unknown }).getClientRects = function (this: Range) {
            return runs.get(this.startContainer as Text) ?? [];
        };
        // The inline formula's container is level with the text (its typeset part would reach lower); the display formula is centred.
        (doc.getElementById('inline') as HTMLElement).getClientRects = () => [box(60, 90, 100, 119)] as unknown as DOMRectList;
        (doc.getElementById('display') as HTMLElement).getBoundingClientRect = () => box(0, 600, 130, 170) as DOMRect;
        (doc.getElementById('typeset') as HTMLElement).getBoundingClientRect = () => box(250, 350, 132, 168) as DOMRect;
        const rendered = nodes.map((node) => node.textContent).join('');
        const inline = { from: 0, to: rendered.indexOf(' after.') + ' after.'.length };
        const display = { from: rendered.lastIndexOf('y'), to: rendered.length };
        const pieces = piecesOf(doc, section, nodes, [inline, display]);
        expect(pieces.map(({ segment, left, right, top, bottom }) => [segment, left, right, top, bottom])).toEqual([
            [0, 10, 60, 100, 119],
            [0, 60, 90, 100, 119],
            [0, 90, 140, 100, 119],
            [1, 250, 350, 132, 168],
        ]);
        const segments = [
            { from: 0, to: 5, marks: [mark('a:user', 0)] },
            { from: 6, to: 9, marks: [mark('b:user', 0)] },
        ];
        expect(barsOf(pieces, segments)).toEqual([bar('a', 10, 140, 120), bar('b', 250, 350, 169)]);
    });
});

describe('a thread read from the top', () => {
    async function thread(texts: string[]) {
        const { dom, doc, win } = page('<div id="slot"></div>');
        const store = newStore();
        const first = await store.addThread({ actor: 'user', anchor: passage('Note.md', NOTE, 'brown fox'), text: texts[0] });
        const replies = [];
        for (const text of texts.slice(1)) replies.push(await store.reply({ actor: 'claude', threadId: first.root.id, text }));
        const host = { app: { workspace: { containerEl: doc.body } }, store, actor: 'user', drafts: new Map(), canWrite: () => true, pathOf: () => 'Note.md' } as never;
        const owner = new Component();
        owner.load();
        restores.push(() => owner.unload());
        const view = renderDiscussion(doc.getElementById('slot') as HTMLElement, { host, owner, threadId: first.root.id, initiallyOpen: true, collapsed: true, peek: 3, foldStyle: 'link' });
        restores.push(() => view());
        const shown = () => Array.from(view.root.querySelectorAll<HTMLElement>('.alphaino-discussion-comment')).filter((row) => !row.hidden).map((row) => row.dataset.commentId);
        const ids = [first.root.id, ...replies.map((reply) => reply.id)];
        return { dom, doc, win, store, view, shown, ids, fold: view.root.querySelector('.alphaino-discussion-fold') as HTMLButtonElement };
    }

    it('shows the first three comments and folds the later ones under them', async () => {
        const v = await thread(['First', 'Second', 'Third', 'Fourth', 'Fifth']);
        expect(v.shown()).toEqual(v.ids.slice(0, 3));
        expect(v.fold.hidden).toBe(false);
        expect(v.fold.textContent).toBe('Show 2 more replies');
        // Under the comments it continues.
        expect(v.view.root.querySelector('.alphaino-discussion-thread')?.nextElementSibling).toBe(v.fold);
        v.fold.click();
        expect(v.shown()).toEqual(v.ids);
        expect(v.fold.textContent).toBe('Show less');
        v.fold.click();
        expect(v.shown()).toEqual(v.ids.slice(0, 3));
    });

    it('shows three comments whole, with nothing to unfold', async () => {
        const v = await thread(['First', 'Second', 'Third']);
        expect(v.shown()).toEqual(v.ids);
        expect(v.fold.hidden).toBe(true);
    });

    it('unfolds to show a later comment asked for', async () => {
        const v = await thread(['First', 'Second', 'Third', 'Fourth', 'Fifth']);
        v.view.focus(v.ids[4]);
        expect(v.shown()).toEqual(v.ids);
    });

    it('puts Resolve beside Reply under the thread, not on each comment', async () => {
        const v = await thread(['First', 'Second']);
        const foot = v.view.root.querySelector('.alphaino-discussion-foot') as HTMLElement;
        const reply = foot.querySelector('.alphaino-discussion-start') as HTMLButtonElement;
        const resolve = foot.querySelector('.alphaino-discussion-resolve') as HTMLButtonElement;
        expect([foot.hidden, reply.hidden, resolve.hidden]).toEqual([false, false, false]);
        expect(resolve.textContent).toBe('Resolve');
        expect(resolve.getAttribute('aria-label')).toBe('Mark as resolved');
        expect(v.view.root.querySelector('.alphaino-discussion-actions button[aria-label="Mark as resolved"]')).toBe(null);
        resolve.click();
        await wait(20);
        expect(v.store.record(v.ids[0])?.resolved).toBe(true);
        expect(resolve.textContent).toBe('Reopen');
        expect(reply.hidden).toBe(true);
        resolve.click();
        await wait(20);
        expect(v.store.record(v.ids[0])?.resolved).toBe(false);
        expect([reply.hidden, resolve.textContent]).toEqual([false, 'Resolve']);
    });

    it('builds the composer only when Reply opens it', async () => {
        const v = await thread(['First', 'Second']);
        expect(v.view.root.querySelectorAll('.alphaino-discussion-live').length).toBe(0);
        expect(v.view.editing).toBe(false);
        (v.view.root.querySelector('.alphaino-discussion-start') as HTMLButtonElement).click();
        expect(v.view.root.querySelectorAll('.alphaino-discussion-live').length).toBe(1);
        // Writing hides Reply and Resolve; Cancel brings them back, with the same composer.
        expect((v.view.root.querySelector('.alphaino-discussion-foot') as HTMLElement).hidden).toBe(true);
        (v.view.root.querySelector('.alphaino-discussion-cancel') as HTMLButtonElement).click();
        expect((v.view.root.querySelector('.alphaino-discussion-foot') as HTMLElement).hidden).toBe(false);
        (v.view.root.querySelector('.alphaino-discussion-start') as HTMLButtonElement).click();
        expect(v.view.root.querySelectorAll('.alphaino-discussion-live').length).toBe(1);
    });

    it('cuts a comment longer than six lines between its sixth and seventh line, and Show more shows it whole', async () => {
        const v = await thread(['LONG', 'short']);
        const proto = v.win.HTMLElement.prototype as unknown as Record<string, unknown>;
        const rect = (top: number, bottom: number) => ({ left: 0, right: 200, top, bottom, width: 200, height: bottom - top, x: 0, y: top });
        const textOf = (el: Element) => el.closest('.alphaino-discussion-text');
        proto.getBoundingClientRect = function (this: HTMLElement) {
            return textOf(this) === this ? rect(100, 300) : rect(0, 0);
        };
        proto.getClientRects = function (this: HTMLElement) {
            return textOf(this) === this ? [rect(100, 300)] : [];
        };
        // LONG wraps to ten lines 20 px apart; short is one line.
        (v.win.Range.prototype as unknown as Record<string, unknown>).getClientRects = function (this: Range) {
            const text = this.startContainer.nodeValue ?? '';
            const lines = text === 'LONG' ? 10 : 1;
            return Array.from({ length: lines }, (_, i) => rect(102 + 20 * i, 117 + 20 * i));
        };
        v.view.refresh();
        await wait(80);
        const textFor = (id: string) => v.view.root.querySelector(`[data-comment-id="${id}"] .alphaino-discussion-text`) as HTMLElement;
        const moreFor = (id: string) => v.view.root.querySelector(`[data-comment-id="${id}"] .alphaino-discussion-more-text`) as HTMLButtonElement;
        // Line 6 ends at 217, line 7 starts at 222: cut at 219.5, 120 px below the top of the text.
        expect(textFor(v.ids[0]).style.maxHeight).toBe('120px');
        expect(textFor(v.ids[0]).classList.contains('alphaino-ui-clamp')).toBe(true);
        expect([moreFor(v.ids[0]).hidden, moreFor(v.ids[0]).textContent]).toEqual([false, 'Show more']);
        expect([textFor(v.ids[1]).style.maxHeight, moreFor(v.ids[1]).hidden]).toEqual(['', true]);
        moreFor(v.ids[0]).click();
        expect(textFor(v.ids[0]).style.maxHeight).toBe('');
        expect(moreFor(v.ids[0]).textContent).toBe('Show less');
    });
});

describe('where a long comment is cut', () => {
    type Piece = [number, number];
    /** A text element at top 100, its line height 20 px, with each text node's line boxes from `pieces` (by text). */
    function laidOut(html: string, pieces: Record<string, Piece[]>, boxes: Record<string, Piece> = {}) {
        const { doc } = page(`<div id="text" style="line-height: 20px">${html}</div>`);
        const text = doc.getElementById('text') as HTMLElement;
        const rect = ([top, bottom]: Piece) => ({ left: 0, right: 200, top, bottom, width: 200, height: bottom - top, x: 0, y: top });
        text.getBoundingClientRect = () => rect([100, 400]) as DOMRect;
        text.getClientRects = () => [rect([100, 400])] as unknown as DOMRectList;
        Object.defineProperty(text, 'offsetHeight', { value: 300 });
        for (const [id, box] of Object.entries(boxes)) (doc.getElementById(id) as HTMLElement).getBoundingClientRect = () => rect(box) as DOMRect;
        let current: Node | null = null;
        doc.createRange = () =>
            ({
                selectNodeContents(node: Node) {
                    current = node;
                },
                getClientRects: () => (pieces[(current?.nodeValue ?? '').trim()] ?? []).map(rect),
                detach() {},
            }) as unknown as Range;
        return text;
    }
    const lines = (count: number, from = 102): Piece[] => Array.from({ length: count }, (_, i) => [from + 20 * i, from + 15 + 20 * i] as Piece);

    it('keeps six lines whole and cuts the seventh away', () => {
        expect(CLAMP_LINES).toBe(6);
        expect(clampCut(laidOut('<p>a</p>', { a: lines(6) }))).toBe(null);
        expect(clampCut(laidOut('<p>a</p>', { a: lines(7) }))).toBe(120);
    });

    it('counts pieces of one line as one (a word in code, a link)', () => {
        const html = '<p>a<code>b</code></p>';
        const a = lines(6);
        const b = a.map(([top, bottom]) => [top - 1, bottom + 1] as Piece);
        expect(clampCut(laidOut(html, { a, b }))).toBe(null);
        expect(clampCut(laidOut(html, { a: lines(7), b: lines(7).map(([top, bottom]) => [top - 1, bottom + 1] as Piece) }))).toBe(120);
    });

    it('takes a formula as its box and never reads the hidden copy of its text', () => {
        // The assistive copy would add lines of its own if it were read.
        const html = '<p>a <mjx-container id="math"><mjx-math>x</mjx-math><mjx-assistive-mml>hidden</mjx-assistive-mml></mjx-container></p>';
        expect(clampCut(laidOut(html, { a: lines(6), x: lines(1, 500), hidden: lines(3, 600) }, { math: [101, 118] }))).toBe(null);
    });

    it('counts a tall picture as the lines it covers', () => {
        // One line, a picture five lines tall, one more line: seven; the cut falls under the picture.
        const html = '<p>a</p><p><img id="picture"></p><p>c</p>';
        expect(clampCut(laidOut(html, { a: [[102, 117]], c: [[222, 237]] }, { picture: [120, 220] }))).toBe(121);
    });

    it('says nothing about a comment that is not laid out (its thread closed)', () => {
        const text = laidOut('<p>a</p>', { a: lines(8) });
        text.getClientRects = () => [] as unknown as DOMRectList;
        expect(clampCut(text)).toBe(undefined);
    });
});

describe('text selected in an in-note comment, to copy it', () => {
    /** A Reading view's margin, folding by itself (the default), with one thread expanded. */
    async function expandedNote() {
        const { win, doc } = page('<div class="view-content"><div class="markdown-preview-view" id="scroller"><div class="markdown-preview-sizer"><div><p>Hello brown fox world.</p></div></div></div></div>');
        const store = newStore();
        const thread = await store.addThread({ actor: 'claude', anchor: passage('Note.md', NOTE, 'brown fox'), text: 'A fox in the passage?' });
        const file = noteFile('Note.md');
        const { controller } = controllerFor(doc, store, { margin: true, settings: { marginAutoFold: true }, files: new Map([['Note.md', file]]) });
        (controller as unknown as { snapshots: Map<string, unknown> }).snapshots.set('Note.md', { raw: NOTE, text: NOTE, file });
        const view = Object.assign(new (MarkdownView as unknown as new () => object)(), { file, previewMode: { rerender() {} } });
        const rail = readingRail(controller as unknown as MarginHost, view as unknown as MarkdownView, doc.getElementById('scroller') as HTMLElement);
        rail.sync();
        rail.mode = 'wide';
        expect(rail.activate(thread.root.id)).toBe(true);
        const card = rail.cards.get(thread.root.id);
        if (!card) throw new Error('no card');
        expect(card.expanded).toBe(true);
        await wait(10); // The comment's Markdown is drawn a moment later.
        const text = card.thread.querySelector('.alphaino-discussion-text');
        if (!text) throw new Error('no comment text');
        const selection = doc.getSelection() as Selection;
        const range = doc.createRange();
        range.selectNodeContents(text);
        selection.removeAllRanges();
        selection.addRange(range);
        expect(selection.toString()).toContain('A fox in the passage?');
        return { win, doc, store, thread, rail, card, text, selection };
    }

    it('keeps the margin open while the selection is in it, and folds it once the selection is gone', async () => {
        const { rail, card, selection } = await expandedNote();
        const tryFold = () => (rail as unknown as { tryFold(): void }).tryFold();
        // The pointer left a while ago (the fold timer runs out), or a click lands in the note's text.
        tryFold();
        rail.textClick();
        expect(rail.isFolded).toBe(false);
        expect(card.expanded).toBe(true);
        expect(selection.toString()).toContain('A fox in the passage?');
        // Folding from the keyboard is asked for: it still folds.
        expect(rail.fold()).toBe(true);
        expect(rail.isFolded).toBe(true);
        rail.unfold();
        selection.removeAllRanges();
        tryFold();
        expect(rail.isFolded).toBe(true);
        expect(card.expanded).toBe(false);
    });

    it('does not draw the thread again under the selection: a reply arriving waits until the selection goes', async () => {
        const { win, doc, store, thread, card, text, selection } = await expandedNote();
        await store.reply({ actor: 'user', threadId: thread.root.id, text: 'Yes, a quick one.' });
        await wait(10);
        expect(card.thread.textContent).not.toContain('Yes, a quick one.');
        expect(text.isConnected).toBe(true);
        expect(selection.toString()).toContain('A fox in the passage?');
        // A click elsewhere: the selection goes, and the thread catches up.
        selection.removeAllRanges();
        doc.dispatchEvent(new win.Event('selectionchange'));
        await wait(10);
        expect(card.thread.textContent).toContain('Yes, a quick one.');
    });

    it('lets the selection go when a button in the thread is pressed, so what the button changes shows at once', async () => {
        const { card, selection } = await expandedNote();
        const like = card.thread.querySelector('button.alphaino-comment-reaction');
        expect(like?.getAttribute('aria-label')).toBe('Like');
        (like as HTMLButtonElement).click();
        await wait(20);
        expect(selection.isCollapsed).toBe(true);
        expect(card.thread.querySelector('.alphaino-discussion-reaction.is-own')).not.toBe(null);
    });
});
