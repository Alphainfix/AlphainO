/**
 * The comment surfaces ported from Orbit Comments. The pure parts: how margin
 * notes stack, which thread the cursor opens, how an editor follows a
 * commented passage through edits (Orbit's R4/R7), how overlapping passages
 * share underline lanes, how a passage is quoted. Then a run-through in jsdom
 * (no layout): a margin note, a draft note and the floating card writing real
 * comments, the editor marks in a CodeMirror view, and the sidebar list taking
 * over while comments in the note are off.
 */
import { describe, expect, it, vi } from 'vitest';
import { ChangeSet, Text } from '@codemirror/state';

vi.mock('obsidian', async () => {
    const stub = await import('./obsidianStub');
    class Component {
        addChild<T>(child: T): T {
            return child;
        }
        removeChild<T>(child: T): T {
            return child;
        }
        register(): void {}
        load(): void {}
        unload(): void {}
    }
    class MarkdownRenderChild extends Component {
        constructor(readonly containerEl: unknown) {
            super();
        }
    }
    class MarkdownView {}
    class TFile {}
    class Scope {
        register(): void {}
    }
    class Menu {}
    return { ...stub, Component, MarkdownRenderChild, MarkdownView, TFile, Scope, Menu, MarkdownRenderer: { render: async () => {} }, setIcon: () => {} };
});

import { createRequire } from 'node:module';
import { Component, MarkdownView, TFile, type App, type Plugin } from 'obsidian';
import { captureAnchor } from '../src/comments/anchor';
import { CommentsController } from '../src/comments/controller';
import { decorationsFollow, linesMoved, mapRange, type HeldRange } from '../src/comments/editorExtension';
import { CommentStore } from '../src/comments/store';
import { layoutNotes, pickThread, readingRail, type MarginHost } from '../src/comments/ui/margin';
import { quoteMarkdown, stackedRanges, threadOwners, underlineStyle } from '../src/comments/ui/ranges';
import { DEFAULT_COMMENT_SETTINGS, type CommentSettings, type ThreadTopic } from '../src/comments/ui/types';
import type { FileAdapter } from '../src/store/conversations';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

/** A change to `text` as an editor makes it, and the texts before and after. */
function edit(text: string, spec: Array<{ from: number; to?: number; insert?: string }>) {
    const before = Text.of(text.split('\n'));
    const changes = ChangeSet.of(spec, before.length);
    const after = changes.apply(before);
    return { before, after, changes };
}

/** The passage `quote` in `text`, held as an editor holds it after placing it. */
function held(text: string, quote: string): HeldRange {
    const from = text.indexOf(quote);
    if (from < 0) throw new Error(`no "${quote}"`);
    return { from, to: from + quote.length };
}

describe('layoutNotes', () => {
    it('stacks notes beside their passages without overlapping, whole-note threads first', () => {
        const placed = layoutNotes(
            [
                { id: 'b', anchor: 100, height: 50 },
                { id: 'a', anchor: 90, height: 30 },
                { id: 'doc', document: true, height: 40 },
                { id: 'c', anchor: 400, height: 20 },
            ],
            { gap: 8, top: 10 },
        );
        expect(placed.map((note) => [note.id, note.top])).toEqual([
            ['doc', 10],
            ['a', 90],
            ['b', 128],
            ['c', 400],
        ]);
    });

    it('keeps the active note level with its passage and moves the ones above it up', () => {
        const placed = layoutNotes(
            [
                { id: 'a', anchor: 100, height: 60 },
                { id: 'b', anchor: 120, height: 40 },
                { id: 'c', anchor: 130, height: 40 },
            ],
            { activeId: 'b', gap: 8, top: 0 },
        );
        const top = Object.fromEntries(placed.map((note) => [note.id, note.top]));
        expect(top.b).toBe(120);
        expect(top.a).toBe(120 - 8 - 60);
        expect(top.c).toBe(120 + 40 + 8);
    });

    it('shifts the stack down when the notes above the active one would rise above the top', () => {
        const placed = layoutNotes(
            [
                { id: 'a', anchor: 10, height: 100 },
                { id: 'b', anchor: 20, height: 40 },
            ],
            { activeId: 'b', gap: 8, top: 0 },
        );
        const top = Object.fromEntries(placed.map((note) => [note.id, note.top]));
        expect(top.a).toBe(0);
        expect(top.b).toBe(108);
    });

    it('orders notes on the same line by creation, then id', () => {
        const placed = layoutNotes([
            { id: 'z', anchor: 50, height: 10, created: '2026-11-01T00:00:00.000Z' },
            { id: 'y', anchor: 50, height: 10, created: '2026-10-01T00:00:00.000Z' },
        ]);
        expect(placed.map((note) => note.id)).toEqual(['y', 'z']);
    });
});

describe('pickThread', () => {
    it('opens the innermost passage, then the earliest, then the oldest thread', () => {
        expect(
            pickThread([
                { id: 'outer', from: 0, to: 50 },
                { id: 'inner', from: 10, to: 20 },
            ]),
        ).toBe('inner');
        expect(
            pickThread([
                { id: 'later', from: 30, to: 40 },
                { id: 'earlier', from: 10, to: 20 },
            ]),
        ).toBe('earlier');
        expect(
            pickThread([
                { id: 'new', from: 10, to: 20, created: '2026-11-02T00:00:00.000Z' },
                { id: 'old', from: 10, to: 20, created: '2026-11-01T00:00:00.000Z' },
            ]),
        ).toBe('old');
    });

    it('ignores entries without a place and answers "" for none', () => {
        expect(pickThread([{ id: 'x' }, null, { id: '', from: 1, to: 2 }])).toBe('');
        expect(pickThread([])).toBe('');
        expect(pickThread(null)).toBe('');
    });
});

describe('mapRange: a passage follows the edits (R4, R7)', () => {
    const text = 'The quick brown fox jumps over the lazy dog';

    it('never takes text typed right after the passage', () => {
        const range = held(text, 'brown fox');
        const { before, after, changes } = edit(text, [{ from: range.to, insert: 'es' }]);
        const next = mapRange(range, changes, before, after, true);
        expect(after.sliceString(next.from, next.to)).toBe('brown fox');
    });

    it('never takes text typed right before the passage', () => {
        const range = held(text, 'brown fox');
        const { before, after, changes } = edit(text, [{ from: range.from, insert: 'big ' }]);
        const next = mapRange(range, changes, before, after, true);
        expect(after.sliceString(next.from, next.to)).toBe('brown fox');
        expect(next.mapped).toBe(true);
    });

    it('takes text typed inside the passage', () => {
        const range = held(text, 'brown fox');
        const { before, after, changes } = edit(text, [{ from: range.from + 5, insert: ' furry' }]);
        const next = mapRange(range, changes, before, after, true);
        expect(after.sliceString(next.from, next.to)).toBe('brown furry fox');
    });

    it('gives the thread the new text when the whole passage is replaced, and typing on extends it', () => {
        const range = held(text, 'brown fox');
        const first = edit(text, [{ from: range.from, to: range.to, insert: 'red cat' }]);
        const replaced = mapRange(range, first.changes, first.before, first.after, true);
        expect(first.after.sliceString(replaced.from, replaced.to)).toBe('red cat');
        expect(replaced.grow).toBe(true);
        const second = edit(first.after.toString(), [{ from: replaced.to, insert: 's' }]);
        const extended = mapRange(replaced, second.changes, second.before, second.after, true);
        expect(second.after.sliceString(extended.from, extended.to)).toBe('red cats');
    });

    it('leaves a point when the passage is deleted, and undo brings back exactly that passage', () => {
        const range = held(text, 'brown fox');
        const removed = edit(text, [{ from: range.from, to: range.to }]);
        const point = mapRange(range, removed.changes, removed.before, removed.after, true);
        expect(point.from).toBe(point.to);
        expect(point.quote).toBe('brown fox');
        const undone = edit(removed.after.toString(), [{ from: point.from, insert: 'brown fox' }]);
        const back = mapRange(point, undone.changes, undone.before, undone.after, true);
        expect(undone.after.toString()).toBe(text);
        expect([back.from, back.to]).toEqual([range.from, range.to]);
    });

    it('keeps a passage that was cut and pasted elsewhere in one change', () => {
        const range = held(text, 'brown fox');
        const moved = edit(text, [
            { from: range.from, to: range.to + 1 },
            { from: text.length, insert: ' brown fox' },
        ]);
        const next = mapRange(range, moved.changes, moved.before, moved.after, true);
        expect(moved.after.sliceString(next.from, next.to)).toBe('brown fox');
        expect(next.from).toBe(moved.after.toString().lastIndexOf('brown fox'));
    });

    it('does not count a change from outside (a reload) as followed', () => {
        const range = held(text, 'brown fox');
        const { before, after, changes } = edit(text, [{ from: range.from + 5, insert: ' furry' }]);
        const next = mapRange(range, changes, before, after, false);
        expect(next.mapped).toBe(false);
    });

    it('tells when decorations can simply be mapped, and when passages changed lines', () => {
        const range = held(text, 'brown fox');
        const far = edit(text, [{ from: 0, insert: 'Oh. ' }]);
        const next = new Map([['t', mapRange(range, far.changes, far.before, far.after, true)]]);
        expect(decorationsFollow(new Map([['t', range]]), next, far.changes)).toBe(true);
        const edge = edit(text, [{ from: range.to, insert: '!' }]);
        const atEdge = new Map([['t', mapRange(range, edge.changes, edge.before, edge.after, true)]]);
        expect(decorationsFollow(new Map([['t', range]]), atEdge, edge.changes)).toBe(false);
        const lines = edit(text, [{ from: 0, insert: 'Title\n' }]);
        expect(linesMoved(lines.before, lines.after, [[range.from, range.from + 6]])).toBe(true);
        expect(linesMoved(far.before, far.after, [[range.from, range.from + 4]])).toBe(false);
    });
});

describe('underline lanes', () => {
    it('cuts overlapping passages into segments and keeps each in one lane', () => {
        const segments = stackedRanges(
            [
                { id: 'a:user', topicId: 'a', owner: 'user', from: 0, to: 10 },
                { id: 'b:claude', topicId: 'b', owner: 'claude', from: 5, to: 15 },
                { id: 'c:alphaino', topicId: 'c', owner: 'alphaino', from: 20, to: 25 },
            ],
            100,
        );
        expect(segments.map((segment) => [segment.from, segment.to, segment.marks.map((mark) => `${mark.topicId}${mark.lane}`).join(' ')])).toEqual([
            [0, 5, 'a0'],
            [5, 10, 'a0 b1'],
            [10, 15, 'b1'],
            [20, 25, 'c0'],
        ]);
        const style = underlineStyle(segments[1].marks);
        expect(style).toContain('padding-bottom:6px');
        // A lane keeps its height from one segment to the next, whatever their depths: lane 0 1 px under the text, lane 1 4 px.
        const below = (css: string) => {
            const padding = Number(/padding-bottom:(\d+)px/.exec(css)?.[1]);
            return [...css.matchAll(/left bottom (\d+)px/g)].map((match) => padding - Number(match[1]) - 2);
        };
        expect(segments.map((segment) => below(underlineStyle(segment.marks)))).toEqual([[1], [1, 4], [4], [1]]);
    });

    it('leaves out ranges that are empty or past the text', () => {
        expect(stackedRanges([{ id: 'x:user', owner: 'user', from: 4, to: 4 }], 10)).toEqual([]);
        expect(stackedRanges([{ id: 'x:user', owner: 'user', from: 4, to: 40 }], 10)).toEqual([]);
    });

    it('gives each unresolved thread one lane per author of a comment still there', () => {
        const record = (id: string, owner: string, deleted = false) => ({ id, owner, deleted }) as unknown as ThreadTopic['root'];
        const topic = (id: string, resolved: boolean, comments: ThreadTopic['comments']) => ({ id, resolved, comments }) as unknown as ThreadTopic;
        const owners = threadOwners([
            topic('open', false, [record('1', 'user'), record('2', 'claude'), record('3', 'user'), record('4', 'alphaino', true)]),
            topic('done', true, [record('5', 'user')]),
        ]);
        expect(owners.get('open')?.owners).toEqual(['user', 'claude']);
        expect(owners.get('done')).toEqual({ resolved: true, owners: [] });
    });
});

describe('the surfaces in a page (jsdom)', () => {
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

    async function setup(margin = true) {
        const dom = new JSDOM(
            '<!doctype html><body><div class="view-content"><div class="markdown-preview-view" id="scroller"><div class="markdown-preview-sizer"><div><p>Hello brown fox world.</p></div></div></div></div></body>',
            { pretendToBeVisual: true },
        );
        const globals = globalThis as unknown as { window?: unknown; document?: unknown };
        const saved = { window: globals.window, document: globals.document };
        globals.window = dom.window;
        globals.document = dom.window.document;
        const doc: Document = dom.window.document;
        const store = new CommentStore(memoryAdapter(), () => 'Agent/.alphaino');
        const from = NOTE.indexOf('brown fox');
        await store.addThread({ actor: 'claude', anchor: captureAnchor('Note.md', NOTE, { from, to: from + 'brown fox'.length }), text: 'A fox?' });
        const file = Object.assign(new TFile(), { path: 'Note.md', extension: 'md', stat: { mtime: 1 } });
        const app = {
            workspace: { getLeavesOfType: () => [], containerEl: doc.body, getActiveViewOfType: () => null, getMostRecentLeaf: () => null, rootSplit: {}, onLayoutReady: () => {}, on: () => ({}) },
            vault: { getAbstractFileByPath: (path: string) => (path === 'Note.md' ? file : null), cachedRead: async () => NOTE, read: async () => NOTE, on: () => ({}) },
        };
        let settings: CommentSettings = { ...DEFAULT_COMMENT_SETTINGS, margin, marginAutoFold: false };
        const listed: string[] = [];
        const shownInList: string[] = [];
        const controller = new CommentsController({
            app: app as unknown as App,
            store,
            plugin: new Component() as unknown as Plugin,
            getSettings: () => settings,
            setSettings: (next) => {
                settings = next;
            },
            excludedFolders: () => [],
            dataFolder: () => 'Agent/.alphaino',
            openList: async () => {},
            askAbout: () => {},
            notice: () => {},
            composeInList: (capture) => listed.push(capture.anchor.quote),
            showInList: (id) => shownInList.push(id),
        });
        (controller as unknown as { snapshots: Map<string, unknown> }).snapshots.set('Note.md', { raw: NOTE, text: NOTE, file });
        const restore = () => {
            controller.destroy();
            globals.window = saved.window;
            globals.document = saved.document;
        };
        return { dom, doc, store, controller, listed, shownInList, restore, scroller: doc.getElementById('scroller') as HTMLElement, view: Object.assign(new (MarkdownView as unknown as new () => object)(), { file, previewMode: { rerender() {} } }) };
    }

    const frames = (win: Window) => new Promise<void>((resolve) => win.requestAnimationFrame(() => win.setTimeout(resolve, 0)));

    it('places a thread as a margin note, takes a new comment in a draft note and cleans up after itself', async () => {
        const { dom, doc, store, controller, restore, scroller, view } = await setup();
        try {
            const [topic] = controller.topics('Note.md', NOTE);
            expect(topic.source).toMatchObject({ status: 'attached', exact: true, quote: 'brown fox' });
            const rail = readingRail(controller as unknown as MarginHost, view as unknown as MarkdownView, scroller);
            rail.sync();
            expect(rail.cards.size).toBe(1);
            expect(scroller.querySelector('.alphaino-comments-margin .alphaino-comments-note-name')?.textContent).toBe('Claude');
            // A shown margin takes a new comment as a draft note; Send writes it and the draft settles into its note.
            rail.mode = 'wide';
            const from = NOTE.indexOf('bees');
            expect(rail.compose({ anchor: captureAnchor('Note.md', NOTE, { from, to: from + 4 }) }, null)).toBe(true);
            const input = scroller.querySelector('.is-draft textarea') as HTMLTextAreaElement;
            input.value = 'Which bees?';
            input.dispatchEvent(new dom.window.Event('input'));
            (scroller.querySelector('.is-draft [data-action="send"]') as HTMLButtonElement).click();
            for (let i = 0; i < 5 && rail.cards.size < 2; i++) await frames(dom.window);
            expect(store.threads().map((thread) => thread.root.text)).toEqual(['A fox?', 'Which bees?']);
            expect(rail.cards.size).toBe(2);
            expect(rail.draft).toBe(null);
            // The new thread's note opens, with its thread drawn in it.
            const created = store.threads()[1].root.id;
            expect(rail.activeId).toBe(created);
            expect(rail.cards.get(created)?.el.querySelector('.alphaino-discussion .alphaino-discussion-comment')).not.toBe(null);
            controller.destroy();
            expect(doc.querySelector('.alphaino-comments-margin, .alphaino-comment-selection, .alphaino-ui-overlay')).toBe(null);
        } finally {
            restore();
        }
    });

    it('writes a comment in the floating card, which then shows the new thread', async () => {
        const { dom, doc, store, controller, restore } = await setup();
        try {
            const from = NOTE.indexOf('second');
            controller.composeFloating({ anchor: captureAnchor('Note.md', NOTE, { from, to: from + 6 }) }, null);
            const card = doc.querySelector('.alphaino-comments-popover') as HTMLElement;
            expect(card.querySelector('.alphaino-comments-popover-title')?.textContent).toBe('New comment');
            const input = card.querySelector('textarea') as HTMLTextAreaElement;
            input.value = 'Second?';
            input.dispatchEvent(new dom.window.Event('input'));
            (card.querySelector('[data-action="send"]') as HTMLButtonElement).click();
            for (let i = 0; i < 5 && !doc.querySelector('.alphaino-comments-popover-thread'); i++) await frames(dom.window);
            expect(store.threads()).toHaveLength(2);
            expect(doc.querySelector('.alphaino-comments-popover-thread .alphaino-discussion')).not.toBe(null);
            controller.destroy();
            expect(doc.querySelector('.alphaino-comments-popover, .alphaino-comments-popover-anchor')).toBe(null);
        } finally {
            restore();
        }
    });

    it('with comments in the note off, hands new comments and threads to the sidebar list', async () => {
        const { controller, listed, shownInList, store, restore } = await setup(false);
        try {
            const from = NOTE.indexOf('bees');
            await controller.stageCapture(captureAnchor('Note.md', NOTE, { from, to: from + 4 }));
            expect(listed).toEqual(['bees']);
            const id = store.threads()[0].root.id;
            controller.showThread(id);
            expect(shownInList).toEqual([id]);
            expect(controller.pillWanted()).toBe(false);
        } finally {
            restore();
        }
    });
});

describe('the editor marks in a CodeMirror view (jsdom)', () => {
    it('underlines a thread in its author\'s lane, follows an edit, and leaves a dot where a deleted passage was', async () => {
        const NOTE = 'Hello brown fox world.';
        const dom = new JSDOM('<!doctype html><body><div class="view-content" id="content"></div></body>', { pretendToBeVisual: true });
        // CodeMirror reaches for the page's globals.
        const names = ['window', 'Window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'getSelection', 'Node', 'Element', 'HTMLElement'];
        const globals = globalThis as unknown as Record<string, unknown>;
        const saved = new Map(names.map((name) => [name, globals[name]]));
        for (const name of names) globals[name] = name === 'window' ? dom.window : typeof dom.window[name] === 'function' && /^[a-z]/.test(name) ? dom.window[name].bind(dom.window) : dom.window[name];
        const doc: Document = dom.window.document;
        // CodeMirror measures text with ranges, which jsdom does not lay out.
        const proto = dom.window.Range.prototype as unknown as { getClientRects(): unknown; getBoundingClientRect(): unknown };
        proto.getClientRects = () => [];
        proto.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
        const store = new CommentStore(
            {
                exists: async () => false,
                mkdir: async () => {},
                read: async () => '',
                write: async () => {},
                remove: async () => {},
                list: async () => ({ files: [], folders: [] }),
            },
            () => 'Agent/.alphaino',
        );
        const from = NOTE.indexOf('brown fox');
        await store.addThread({ actor: 'user', anchor: captureAnchor('Note.md', NOTE, { from, to: from + 9 }), text: 'Why brown?' });
        const file = Object.assign(new TFile(), { path: 'Note.md', extension: 'md', stat: { mtime: 1 } });
        const content = doc.getElementById('content') as HTMLElement;
        const source = Object.assign(new (MarkdownView as unknown as new () => object)(), { file, contentEl: content, editor: { cm: null as unknown, getValue: () => '' }, getMode: () => 'source' });
        const app = {
            workspace: { getLeavesOfType: () => [{ view: source }], containerEl: doc.body, getActiveViewOfType: () => null, getMostRecentLeaf: () => null, rootSplit: {}, onLayoutReady: () => {}, on: () => ({}) },
            vault: { getAbstractFileByPath: () => file, cachedRead: async () => NOTE, read: async () => NOTE, on: () => ({}) },
        };
        let settings: CommentSettings = { ...DEFAULT_COMMENT_SETTINGS, margin: false };
        const controller = new CommentsController({
            app: app as unknown as App,
            store,
            plugin: new Component() as unknown as Plugin,
            getSettings: () => settings,
            setSettings: (next) => {
                settings = next;
            },
            excludedFolders: () => [],
            dataFolder: () => 'Agent/.alphaino',
            openList: async () => {},
            askAbout: () => {},
            notice: () => {},
            composeInList: () => {},
            showInList: () => {},
        });
        const { EditorState } = await import('@codemirror/state');
        const { EditorView } = await import('@codemirror/view');
        const { createCommentsExtension } = await import('../src/comments/editorExtension');
        const editors = createCommentsExtension(controller);
        // What register() does, without the plugin's registrations.
        (controller as unknown as { editors: unknown }).editors = editors;
        let view: InstanceType<typeof EditorView> | null = null;
        try {
            // The editor's view is the note's own (main) editor, so it shows the note's threads.
            const parent = doc.createElement('div');
            content.appendChild(parent);
            view = new EditorView({ state: EditorState.create({ doc: NOTE, extensions: [editors.extension] }), parent });
            source.editor.cm = view;
            editors.refresh();
            await new Promise((resolve) => dom.window.setTimeout(resolve, 20));
            const mark = view.contentDOM.querySelector('.alphaino-comment-underline') as HTMLElement;
            expect(mark?.textContent).toBe('brown fox');
            expect(mark.style.paddingBottom).toBe('3px');
            // Typing right after the passage stays out of it.
            view.dispatch({ changes: { from: from + 9, insert: 'es' }, userEvent: 'input.type' });
            expect(view.contentDOM.querySelector('.alphaino-comment-underline')?.textContent).toBe('brown fox');
            // Deleting it leaves a dot; undoing (here: typing it back) brings the underline back.
            view.dispatch({ changes: { from, to: from + 9 }, userEvent: 'delete' });
            expect(view.contentDOM.querySelector('.alphaino-comment-point')).not.toBe(null);
            view.dispatch({ changes: { from, insert: 'brown fox' }, userEvent: 'undo' });
            expect(view.contentDOM.querySelector('.alphaino-comment-underline')?.textContent).toBe('brown fox');
            // With comments in the note off, a selection shows no pill, and the editor has no margin.
            view.dispatch({ selection: { anchor: 0, head: 5 } });
            expect(controller.toolbars.get(doc)?.snapshot ?? null).toBe(null);
            expect(controller.rails.size).toBe(0);
            // Turned on, the note's editor gets its margin, with the thread's note in it.
            controller.updateSettings({ margin: true });
            await new Promise((resolve) => dom.window.setTimeout(resolve, 40));
            const [rail] = controller.rails;
            expect(rail?.adapter.kind).toBe('editor');
            expect(rail?.cards.size).toBe(1);
            controller.destroy();
            expect(doc.querySelector('.alphaino-comments-margin')).toBe(null);
        } finally {
            view?.destroy();
            controller.destroy();
            for (const [name, value] of saved) globals[name] = value;
        }
    });
});

describe('quoteMarkdown', () => {
    it('widens a passage to whole inline spans and keeps a code passage inside its fence', () => {
        const note = 'See `some code` and [[Link|alias]] here.\n\n```js\nconst a = 1;\nconst b = 2;\n```';
        const from = note.indexOf('code`');
        expect(quoteMarkdown(note, from, from + 4)).toBe('`some code`');
        const inside = note.indexOf('const b');
        expect(quoteMarkdown(note, inside, inside + 'const b = 2;'.length)).toBe('```js\nconst b = 2;\n```');
    });
});
