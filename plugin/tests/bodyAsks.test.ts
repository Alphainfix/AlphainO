/**
 * Asking an agent from a note's text (src/comments/bodyAsks.ts): which @ counts, the passage an ask is on, when a
 * line is done, and a run-through in jsdom with the real comment store: "@helper …" typed in the note's own editor
 * becomes a thread once the caret leaves the line, a chip shows at the end of the line, taking the @ out withdraws
 * the ask and Undo brings it back; a paste, undo or text arriving by sync asks nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { EditorState, Text } from '@codemirror/state';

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
import { addresseesOf, bodyAskLogin, mentionSpans } from '../src/agents/asks';
import { askLine, askPassage, createBodyAsks, MAX_ASK_CHARS, outsideWords, pickedMention, typedMentions, type BodyAskHost, type BodyAskRequest } from '../src/comments/bodyAsks';
import { captureAnchor } from '../src/comments/anchor';
import { CommentsController } from '../src/comments/controller';
import type { CommentRecord } from '../src/comments/journal';
import { CommentStore } from '../src/comments/store';
import { setAgentStatusSource } from '../src/comments/ui/agentStatus';
import { DEFAULT_COMMENT_SETTINGS, type CommentSettings } from '../src/comments/ui/types';
import type { FileAdapter } from '../src/store/conversations';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

const record = (text: string, quote: string | null, owner = 'user'): CommentRecord =>
    ({ owner, text, anchor: quote === null ? { kind: 'document' } : { kind: 'range', quote } }) as unknown as CommentRecord;

describe('which @ counts', () => {
    it('finds @names where an address or a path does not have one, in either @', () => {
        const text = 'Ask @Helper, mail a@b.com, see ./@x and ＠scout-2.';
        expect(mentionSpans(text)).toEqual([
            { at: text.indexOf('@Helper'), end: text.indexOf('@Helper') + 7, login: 'helper' },
            { at: text.indexOf('＠scout-2'), end: text.indexOf('＠scout-2') + 8, login: 'scout-2' },
        ]);
    });

    it('knows an ask typed in a note from its comment alone: the user’s, on a passage starting with the @, saying that passage', () => {
        expect(bodyAskLogin(record('@helper what is this?', '@helper what is this?'))).toBe('helper');
        expect(bodyAskLogin(record('@Helper', '@Helper'))).toBe('helper');
        // A comment on the passage that says something else, a passage that does not start with the @, another author, a whole note.
        expect(bodyAskLogin(record('@helper look', '@helper what is this?'))).toBe('');
        expect(bodyAskLogin(record('see @helper', 'see @helper'))).toBe('');
        expect(bodyAskLogin(record('@helper what is this?', '@helper what is this?', 'alphaino'))).toBe('');
        expect(bodyAskLogin(record('@helper', null))).toBe('');
    });

    it('leaves out code, frontmatter, math, comments, links and addresses, by the names Obsidian’s parser gives them', () => {
        for (const names of [['hmd-frontmatter'], ['inline-code'], ['HyperMD-codeblock_HyperMD-codeblock-bg'], ['hmd-codeblock'], ['math'], ['comment'], ['hmd-internal-link'], ['string_url', 'link'], ['url']]) {
            expect(outsideWords(names)).toBe(true);
        }
        for (const names of [[], ['Document'], ['list-1', 'HyperMD-list-line_HyperMD-list-line-1'], ['quote_quote-1'], ['header_header-2'], ['strong'], ['em']]) {
            expect(outsideWords(names)).toBe(false);
        }
    });
});

describe('the @names typing wrote', () => {
    const agents = new Set(['helper']);
    const typing = (doc: string, from: number, insert: string, to = from) => {
        const state = EditorState.create({ doc });
        return state.update({ changes: { from, to, insert }, userEvent: 'input.type' });
    };

    it('counts a name whose @ or letters were typed, not text typed before or after a name already there', () => {
        const typed = typing('First line\n', 11, '@helper what');
        expect(typedMentions(typed.state, typed.changes, agents)).toEqual([{ at: 11, login: 'helper' }]);
        const completed = typing('@help', 5, 'er');
        expect(typedMentions(completed.state, completed.changes, agents)).toEqual([{ at: 0, login: 'helper' }]);
        const after = typing('Ask @helper', 11, ' now');
        expect(typedMentions(after.state, after.changes, agents)).toEqual([]);
        const before = typing('@helper', 0, 'Hi ');
        expect(typedMentions(before.state, before.changes, agents)).toEqual([]);
    });

    it('counts only the agents set up, and none where the parser says it is not the note’s words', () => {
        const typed = typing('', 0, '@scout and @helper');
        expect(typedMentions(typed.state, typed.changes, agents)).toEqual([{ at: 11, login: 'helper' }]);
        expect(typedMentions(typed.state, typed.changes, new Set())).toEqual([]);
        expect(typedMentions(typed.state, typed.changes, agents, () => true)).toEqual([]);
    });
});

describe('the passage an ask is on', () => {
    it('runs from the @ to the end of its line, trailing blanks left out', () => {
        const doc = Text.of(['Intro', '  @helper  tidy this paragraph   ', 'Next']);
        const at = doc.toString().indexOf('@');
        expect(askPassage(doc, at, 'helper')).toEqual({ from: at, to: at + '@helper  tidy this paragraph'.length, line: 2 });
        expect(askPassage(doc, at, 'scout')).toBeNull();
        expect(askPassage(doc, at + 1, 'helper')).toBeNull();
        expect(askPassage(doc, doc.length, 'helper')).toBeNull();
    });

    it(`is at most ${MAX_ASK_CHARS} characters, never cut inside a character`, () => {
        const long = Text.of([`@helper ${'x'.repeat(3000)}`]);
        const passage = askPassage(long, 0, 'helper')!;
        expect(passage.to - passage.from).toBe(MAX_ASK_CHARS);
        const emoji = Text.of([`@helper ${'a'.repeat(MAX_ASK_CHARS - 9)}😀 rest`]);
        expect(askPassage(emoji, 0, 'helper')!.to).toBe(MAX_ASK_CHARS - 1);
    });
});

/** jsdom with the page globals CodeMirror reaches for; `restore` puts them back. */
function page() {
    const dom = new JSDOM('<!doctype html><body><div class="view-content" id="content"></div></body>', { pretendToBeVisual: true });
    const names = ['window', 'Window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'getSelection', 'Node', 'Element', 'HTMLElement'];
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = new Map(names.map((name) => [name, globals[name]]));
    for (const name of names) globals[name] = name === 'window' ? dom.window : typeof dom.window[name] === 'function' && /^[a-z]/.test(name) ? dom.window[name].bind(dom.window) : dom.window[name];
    // CodeMirror measures text with ranges, which jsdom does not lay out.
    const proto = dom.window.Range.prototype as unknown as { getClientRects(): unknown; getBoundingClientRect(): unknown };
    proto.getClientRects = () => [];
    proto.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
    const doc: Document = dom.window.document;
    return {
        dom,
        doc,
        content: doc.getElementById('content') as HTMLElement,
        wait: (ms = 10) => new Promise((resolve) => dom.window.setTimeout(resolve, ms)),
        restore: () => {
            for (const [name, value] of saved) globals[name] = value;
        },
    };
}

describe('when a line is done (an editor in jsdom)', () => {
    async function tracker(doc: string, options: { idleMs?: number; excluded?: (state: EditorState, pos: number) => boolean; agents?: string[] } = {}) {
        const browser = page();
        const { EditorView } = await import('@codemirror/view');
        const asked: BodyAskRequest[] = [];
        const file = Object.assign(new TFile(), { path: 'Note.md' });
        const host = {
            active: true,
            agents: () => new Set(options.agents ?? ['helper']),
            noteOf: () => ({ file, path: 'Note.md' }),
            ask: async (request: BodyAskRequest) => void asked.push(request),
        } satisfies BodyAskHost;
        const asks = createBodyAsks(host, { idleMs: options.idleMs ?? 60_000, excluded: options.excluded ?? (() => false) });
        const view = new EditorView({ state: EditorState.create({ doc, extensions: [asks.extension] }), parent: browser.content });
        const type = (from: number, insert: string, userEvent = 'input.type') => view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent });
        const caretTo = (pos: number) => view.dispatch({ selection: { anchor: pos }, userEvent: 'select' });
        return {
            ...browser,
            view,
            host,
            asks,
            asked,
            type,
            caretTo,
            done: () => {
                view.destroy();
                browser.restore();
            },
        };
    }

    it('asks once the caret leaves the line, with the passage, its line and the text it is in', async () => {
        const { type, caretTo, asked, done } = await tracker('Bees dance.\n\nFlowers.');
        try {
            type(12, '@helper why do they dance?');
            expect(asked).toEqual([]);
            // Moving on the same line is still writing it.
            caretTo(15);
            expect(asked).toEqual([]);
            caretTo(0);
            expect(asked).toHaveLength(1);
            expect(asked[0]).toMatchObject({ path: 'Note.md', from: 12, to: 12 + '@helper why do they dance?'.length, login: 'helper', line: 2, text: 'Bees dance.\n@helper why do they dance?\nFlowers.' });
            // Done once only.
            caretTo(14);
            caretTo(0);
            expect(asked).toHaveLength(1);
        } finally {
            done();
        }
    });

    it('asks nothing for a paste, an undo, text that arrives by sync, or a line no longer holding the @', async () => {
        const { view, type, caretTo, asked, done } = await tracker('One\nTwo\nThree');
        try {
            type(3, ' @helper pasted', 'input.paste');
            caretTo(5);
            type(7, ' @helper back', 'undo');
            caretTo(0);
            view.dispatch({ changes: { from: 0, insert: '@helper synced ' } });
            caretTo(view.state.doc.length);
            expect(asked).toEqual([]);
            // Typed, then taken out again before the line was done.
            type(0, '@helper x ');
            view.dispatch({ changes: { from: 0, to: 1 }, userEvent: 'delete.backward' });
            caretTo(view.state.doc.length);
            expect(asked).toEqual([]);
        } finally {
            done();
        }
    });

    it('asks for a name picked from the @ menu, which Obsidian writes without saying it was typed', async () => {
        const { view, caretTo, asked, done } = await tracker('Line one\n');
        try {
            view.dispatch({ changes: { from: 9, insert: '@helper ' }, selection: { anchor: 17 } });
            view.dispatch({ effects: pickedMention.of({ at: 9, login: 'helper' }) });
            view.dispatch({ changes: { from: 17, insert: 'sum this up' }, selection: { anchor: 28 }, userEvent: 'input.type' });
            caretTo(0);
            expect(asked.map((one) => view.state.doc.sliceString(one.from, one.to))).toEqual(['@helper sum this up']);
        } finally {
            done();
        }
    });

    it('asks after a line has been still long enough, and for every line waiting when flushed or closed', async () => {
        const { view, type, asks, asked, wait, done } = await tracker('A\nB\nC', { idleMs: 40 });
        try {
            type(1, ' @helper idle');
            await wait(15);
            // Still writing it: the clock starts again.
            type(view.state.doc.line(1).to, '!');
            await wait(30);
            expect(asked).toEqual([]);
            await wait(40);
            expect(asked.map((one) => one.line)).toEqual([1]);
            type(view.state.doc.line(2).to, ' @helper flushed');
            asks.flush();
            expect(asked.map((one) => one.line)).toEqual([1, 2]);
            type(view.state.doc.line(3).to, ' @helper closed');
        } finally {
            done();
        }
        expect(asked.map((one) => one.line)).toEqual([1, 2, 3]);
    });

    it('drops an ask wrapped in code before its line was done, and asks for the old note’s lines when another note’s text replaces it', async () => {
        const inCode = (state: EditorState, pos: number) => state.doc.sliceString(pos - 1, pos) === '`';
        const { view, type, caretTo, asked, done } = await tracker('Text\nMore', { excluded: inCode });
        try {
            type(0, '@helper x');
            view.dispatch({ changes: { from: 0, insert: '`' }, userEvent: 'input.type' });
            caretTo(view.state.doc.length);
            expect(asked).toEqual([]);
            type(view.state.doc.length, ' @helper keep');
            const old = view.state.doc.toString();
            view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'Another note' } });
            expect(asked).toHaveLength(1);
            expect(asked[0].text).toBe(old);
            expect(old.slice(asked[0].from, asked[0].to)).toBe('@helper keep');
        } finally {
            done();
        }
    });

    it('asks nothing while the plugin is not running', async () => {
        const { host, type, caretTo, asked, done } = await tracker('Text');
        try {
            (host as { active: boolean }).active = false;
            type(4, ' @helper off');
            caretTo(0);
            expect(asked).toEqual([]);
        } finally {
            done();
        }
    });

    it('asks the name the @ holds at the end, when one login extends another or the name is typed over', async () => {
        const { view, type, caretTo, asked, done } = await tracker('Notes\n', { agents: ['codex', 'codex-cli', 'helper'] });
        try {
            type(6, '@codex');
            type(12, '-cli review this');
            caretTo(0);
            expect(asked.map((one) => [one.login, view.state.doc.sliceString(one.from, one.to)])).toEqual([['codex-cli', '@codex-cli review this']]);
            // The name selected and typed over.
            type(view.state.doc.length, '\n@codex look');
            const at = view.state.doc.toString().lastIndexOf('@codex');
            view.dispatch({ changes: { from: at + 1, to: at + 6, insert: 'helper' }, selection: { anchor: at + 7 }, userEvent: 'input.type' });
            caretTo(0);
            expect(asked.map((one) => one.login)).toEqual(['codex-cli', 'helper']);
        } finally {
            done();
        }
    });
});

describe('who an ask typed in a note asks', () => {
    it('is only the agent whose @ starts it; another @ on its line is that agent’s own ask', () => {
        const root = { ...record('@helper @scout compare your answers', '@helper @scout compare your answers'), id: 'a' } as CommentRecord;
        const agents = new Set(['helper', 'scout']);
        expect(addresseesOf(root, { root, replies: [] } as never, agents)).toEqual(['helper']);
        expect(addresseesOf(root, { root, replies: [] } as never, new Set(['scout']))).toEqual([]);
        // A comment that is not an ask typed in a note asks every agent it names, as before.
        const comment = { ...record('@helper and @scout, what is this?', 'the passage'), id: 'b' } as CommentRecord;
        expect(addresseesOf(comment, { root: comment, replies: [] } as never, agents)).toEqual(['helper', 'scout']);
    });
});

/** A vault folder tree in memory, behaving like Obsidian's adapter (full paths in listings). */
function memoryAdapter(files = new Map<string, string>(), folders = new Set<string>()): FileAdapter {
    return {
        exists: async (path) => files.has(path) || folders.has(path),
        mkdir: async (path) => void folders.add(path),
        read: async (path) => {
            const text = files.get(path);
            if (text === undefined) throw new Error(`no file ${path}`);
            return text;
        },
        write: async (path, data) => void files.set(path, data),
        remove: async (path) => void files.delete(path),
        list: async (path) => ({
            files: [...files.keys()].filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/')),
            folders: [...folders].filter((folder) => folder.startsWith(`${path}/`) && !folder.slice(path.length + 1).includes('/')),
        }),
    };
}

describe('an ask typed in a note, with the comment store (jsdom)', () => {
    /** A note open in its own editor, with the real store, comments controller, editor marks and ask tracker. */
    async function noteHarness(NOTE: string) {
        const browser = page();
        const { doc, content, wait } = browser;
        const { EditorView } = await import('@codemirror/view');
        const { createCommentsExtension } = await import('../src/comments/editorExtension');
        const store = new CommentStore(memoryAdapter(), () => 'Agent/.alphaino');
        const file = Object.assign(new TFile(), { path: 'Note.md', extension: 'md', stat: { mtime: 1 } });
        const source = Object.assign(new (MarkdownView as unknown as new () => object)(), { file, contentEl: content, editor: { cm: null as unknown, getValue: () => '' }, getMode: () => 'source' });
        const app = {
            workspace: { getLeavesOfType: () => [{ view: source }], containerEl: doc.body, getActiveViewOfType: () => null, getMostRecentLeaf: () => null, rootSplit: {}, onLayoutReady: () => {}, on: () => ({}) },
            vault: { getAbstractFileByPath: (path: string) => (path === 'Note.md' ? file : null), cachedRead: async () => NOTE, read: async () => NOTE, on: () => ({}) },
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
        const editors = createCommentsExtension(controller);
        // What register() does, without the plugin's registrations.
        (controller as unknown as { editors: unknown }).editors = editors;
        const asks = createBodyAsks(
            {
                get active() {
                    return controller.active;
                },
                agents: () => new Set(['helper']),
                noteOf: (view) => controller.noteOfEditor(view),
                ask: (request) => controller.askFromBody(request),
            },
            { excluded: () => false },
        );
        setAgentStatusSource({ statuses: (one) => (bodyAskLogin(one) ? [{ agent: 'helper', name: 'Helper Bot', kind: 'submitted' }] : []), subscribe: () => () => {} });
        const parent = doc.createElement('div');
        content.appendChild(parent);
        const view = new EditorView({ state: EditorState.create({ doc: NOTE, extensions: [editors.extension, asks.extension] }), parent });
        source.editor.cm = view;
        editors.refresh();
        await wait(20);
        const type = (from: number, insert: string, userEvent = 'input.type') => view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent });
        /** Type an ask at `at`, leave its line, and let the editor learn of the thread (the plugin refreshes its editors on every change). */
        const ask = async (at: number, text: string) => {
            type(at, text);
            view.dispatch({ selection: { anchor: 0 }, userEvent: 'select' });
            await wait(20);
            editors.refresh();
            await wait(20);
            return store.threads().find((thread) => thread.root.text === text.trim())!;
        };
        const refresh = async () => {
            editors.refresh();
            await wait(20);
        };
        const chip = () => view.contentDOM.querySelector('.alphaino-body-ask') as HTMLElement | null;
        return {
            store,
            file,
            controller,
            view,
            wait,
            type,
            ask,
            refresh,
            chip,
            close: () => {
                view.destroy();
                controller.destroy();
                setAgentStatusSource(null);
                browser.restore();
            },
        };
    }

    it('becomes a thread on its passage, shows a chip after its line, is withdrawn when its @ goes and back with Undo', async () => {
        const { store, file, controller, view, wait, type, refresh, chip, close } = await noteHarness('Bees dance.\n\nFlowers.');
        try {
            const ASK = '@helper why do they dance?';
            type(12, ASK);
            view.dispatch({ selection: { anchor: 0 }, userEvent: 'select' });
            await wait(20);
            const [thread] = store.threads();
            expect(thread?.root).toMatchObject({ owner: 'user', text: ASK, anchor: { kind: 'range', path: 'Note.md', quote: ASK } });
            expect(bodyAskLogin(thread.root)).toBe('helper');
            expect(askLine(thread.root.id)).toBe(2);
            await refresh();
            expect(chip()?.dataset.alphainoTopics).toBe(thread.root.id);
            expect(chip()?.closest('.cm-line')?.textContent).toContain(ASK);
            // Words typed on after it was asked go before the chip, and ask nothing more.
            type(12 + ASK.length, ' Thanks!');
            view.dispatch({ selection: { anchor: 0 }, userEvent: 'select' });
            await wait(20);
            expect(store.threads()).toHaveLength(1);
            const line = chip()?.closest('.cm-line') as HTMLElement;
            expect(line.textContent?.indexOf('Thanks!')).toBeLessThan(line.textContent!.indexOf(chip()!.textContent!));
            // Typing the same @ again on that place does not ask twice.
            await controller.askFromBody({ file: file as never, path: 'Note.md', text: view.state.doc.toString(), from: 12, to: 12 + ASK.length, login: 'helper', line: 2 });
            expect(store.threads()).toHaveLength(1);
            // Taking the @ out withdraws it (the thread is deleted, so its outbox withdraws after the Undo window).
            view.dispatch({ changes: { from: 12, to: 13 }, userEvent: 'delete.backward' });
            await wait(20);
            expect(store.thread(thread.root.id)?.root.deleted).toBe(true);
            await refresh();
            expect(chip()).toBeNull();
            // Undo puts the @ back, and with it the ask.
            view.dispatch({ changes: { from: 12, insert: '@' }, userEvent: 'undo' });
            await wait(20);
            expect(store.thread(thread.root.id)?.root.deleted).toBe(false);
            await refresh();
            expect(chip()?.dataset.alphainoTopics).toBe(thread.root.id);
            // Once someone answered, taking the @ out leaves the thread alone.
            await store.reply({ actor: 'helper' as never, threadId: thread.root.id, text: 'They tell the hive where flowers are.', parentId: thread.root.id });
            await refresh();
            view.dispatch({ changes: { from: 12, to: 13 }, userEvent: 'delete.backward' });
            await wait(20);
            expect(store.thread(thread.root.id)?.root.deleted).toBe(false);
        } finally {
            close();
        }
    });

    it('is not withdrawn when an agent’s edit or a sync takes the @ away, even as the user types on elsewhere', async () => {
        const { store, view, wait, type, ask, refresh, close } = await noteHarness('Bees dance.\n\nFlowers.\n\nEnd.');
        try {
            const first = await ask(12, '@helper translate this');
            // The agent's edit_note (its own user event) puts its text where the @ and the request were.
            view.dispatch({ changes: { from: 12, to: 12 + '@helper translate this'.length, insert: 'Les abeilles dansent.' }, userEvent: 'alphaino.edit' });
            await refresh();
            type(view.state.doc.length, ' More.');
            await wait(20);
            expect(store.thread(first.root.id)?.root.deleted).toBe(false);
            // A sync (no user event) that takes another ask's @ away.
            const flowers = view.state.doc.toString().indexOf('Flowers.') + 'Flowers.'.length;
            const second = await ask(flowers, ' @helper why?');
            const at = view.state.doc.toString().indexOf('@helper why?');
            view.dispatch({ changes: { from: at, to: at + 1 } });
            await refresh();
            type(view.state.doc.length, ' Again.');
            await wait(20);
            expect(store.thread(second.root.id)?.root.deleted).toBe(false);
        } finally {
            close();
        }
    });

    it('stays deleted when deleted in the comments, while the user types elsewhere', async () => {
        const { store, view, wait, type, ask, refresh, close } = await noteHarness('Bees dance.\n\nFlowers.');
        try {
            const thread = await ask(12, '@helper why?');
            await store.setDeleted({ actor: 'user', id: thread.root.id, deleted: true });
            await refresh();
            type(view.state.doc.length, ' More.');
            await wait(20);
            expect(store.thread(thread.root.id)?.root.deleted).toBe(true);
        } finally {
            close();
        }
    });
});

describe('the store’s queued writes', () => {
    it('reach a listener that leaves once they are made: an ask flushed at unload still gets to the outbox', async () => {
        const store = new CommentStore(memoryAdapter(), () => 'Agent/.alphaino');
        const heard: string[] = [];
        const stop = store.onLocalWrite((change) => heard.push(change.kind));
        const anchor = captureAnchor('Note.md', 'Hello world', { from: 0, to: 5 });
        void store.addThread({ actor: 'user', anchor, text: 'Hello' });
        await store.settled().then(stop);
        expect(heard).toEqual(['thread']);
        await store.addThread({ actor: 'user', anchor, text: 'Again' });
        expect(heard).toEqual(['thread']);
    });
});
