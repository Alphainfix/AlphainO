// @vitest-environment jsdom
/**
 * The plugin as Obsidian runs it (onload, the layout ready, onunload), against a stand-in Obsidian whose vault is a
 * folder on disk: the comment tools Claude reaches over MCP, settings synced from the other computer, the tabs a
 * saved layout already has when the plugin is turned on, the comment command in Reading view, and the comments
 * folder watched on disk for files from the other computer.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const stand = vi.hoisted(() => ({ registered: [] as string[], views: {} as Record<string, (leaf: unknown) => unknown> }));

vi.mock('obsidian', async () => {
    const stub = await import('./obsidianStub');
    class Component {
        private cleanups: Array<() => void> = [];
        private children: Component[] = [];
        private loaded = false;
        onload?(): unknown;
        onunload?(): unknown;
        /** As Obsidian's: runs onload once. Returns what onload returns, so a test can wait for a plugin's. */
        load(): unknown {
            if (this.loaded) return undefined;
            this.loaded = true;
            const loading = this.onload?.();
            for (const child of this.children) child.load();
            return loading;
        }
        unload(): unknown {
            if (!this.loaded) return undefined;
            this.loaded = false;
            for (const child of this.children.splice(0)) child.unload();
            // Newest first, as Obsidian runs them.
            while (this.cleanups.length) this.cleanups.pop()?.();
            return this.onunload?.();
        }
        addChild<T extends Component>(child: T): T {
            this.children.push(child);
            if (this.loaded) child.load();
            return child;
        }
        removeChild<T extends Component>(child: T): T {
            this.children = this.children.filter((other) => other !== child);
            child.unload();
            return child;
        }
        register(cleanup: () => void): void {
            this.cleanups.push(cleanup);
        }
        registerEvent(ref: { off?: () => void }): void {
            this.register(() => ref.off?.());
        }
        registerDomEvent(el: EventTarget, type: string, listener: EventListener): void {
            el.addEventListener(type, listener);
            this.register(() => el.removeEventListener(type, listener));
        }
        registerInterval(id: number): number {
            this.register(() => window.clearInterval(id));
            return id;
        }
    }
    class Plugin extends Component {
        /** data.json, as this stand-in keeps it. */
        data: unknown = null;
        readonly commands: Array<{ id: string; callback?: () => void; checkCallback?: (checking: boolean) => boolean; editorCheckCallback?: unknown }> = [];
        constructor(
            readonly app: any,
            readonly manifest: any,
        ) {
            super();
        }
        async loadData(): Promise<unknown> {
            return this.data === null ? null : JSON.parse(JSON.stringify(this.data));
        }
        async saveData(data: unknown): Promise<void> {
            this.data = JSON.parse(JSON.stringify(data));
        }
        addCommand(command: Plugin['commands'][number]): void {
            this.commands.push(command);
        }
        registerView(type: string, make: (leaf: unknown) => unknown): void {
            stand.registered.push(type);
            stand.views[type] = make;
            this.app.workspace.viewRegistered?.(type);
            // As Obsidian 1.15: turned off in Settings, the plugin's tabs are taken away.
            this.register(() => {
                if ((this as unknown as { _userDisabled?: boolean })._userDisabled) this.app.workspace.detachLeavesOfType?.(type);
            });
        }
        addRibbonIcon(): HTMLElement {
            return document.createElement('div');
        }
        addSettingTab(): void {}
        registerHoverLinkSource(): void {}
        registerEditorExtension(): void {}
        registerEditorSuggest(): void {}
        registerMarkdownPostProcessor(): void {}
        registerObsidianProtocolHandler(): void {}
    }
    class View extends Component {
        containerEl = document.createElement('div');
        app: unknown;
        constructor(readonly leaf: { app?: unknown } | null) {
            super();
            this.app = leaf?.app;
        }
    }
    class ItemView extends View {
        contentEl = document.createElement('div');
    }
    class MarkdownView extends View {
        file: { path: string } | null = null;
        mode: 'source' | 'preview' = 'source';
        editor = { somethingSelected: () => false, getValue: () => '' };
        getMode(): string {
            return this.mode;
        }
    }
    class PluginSettingTab {
        containerEl = document.createElement('div');
        constructor(
            readonly app: unknown,
            readonly plugin: unknown,
        ) {}
        hide(): void {}
    }
    /** A dialog shows in the document while it is open, so a test can answer it. */
    class Modal {
        modalEl = document.createElement('div');
        titleEl = this.modalEl.appendChild(document.createElement('div'));
        contentEl = this.modalEl.appendChild(document.createElement('div'));
        constructor(readonly app: unknown) {
            this.modalEl.className = 'modal';
        }
        onOpen(): void {}
        onClose(): void {}
        open(): void {
            document.body.appendChild(this.modalEl);
            this.onOpen();
        }
        close(): void {
            if (!this.modalEl.isConnected) return;
            this.modalEl.remove();
            this.onClose();
        }
    }
    class TAbstractFile {}
    class TFile extends TAbstractFile {}
    class TFolder extends TAbstractFile {}
    return {
        ...stub,
        Component,
        Plugin,
        View,
        ItemView,
        MarkdownView,
        MarkdownRenderChild: class extends Component {
            constructor(readonly containerEl: HTMLElement) {
                super();
            }
        },
        MarkdownRenderer: { render: async () => {} },
        PluginSettingTab,
        Setting: class {},
        Modal,
        FuzzySuggestModal: class extends Modal {},
        TAbstractFile,
        TFile,
        TFolder,
        Notice: class {},
        Menu: class {},
        EditorSuggest: class {
            context: unknown = null;
            constructor(readonly app: unknown) {}
        },
        Scope: class {
            register(): void {}
            unregister(): void {}
        },
        Keymap: { isModEvent: () => false },
        setIcon: () => {},
        addIcon: () => {},
        editorInfoField: {},
        prepareFuzzySearch: () => () => null,
        getAllTags: () => [],
    };
});

import { IDBFactory } from 'fake-indexeddb';
import { MarkdownView, TFile, TFolder } from 'obsidian';
// The mocked module hands on this same class (it spreads the stand-in).
import { FileSystemAdapter } from './obsidianStub';
import type AlphainOPluginType from '../src/main';
import type { Conversation } from '../src/store/conversations';
import { captureAnchor } from '../src/comments/anchor';
import { CommentStore } from '../src/comments/store';
import { VIEW_TYPE_CHAT } from '../src/view/viewType';

const VIEW_TYPE_COMMENTS = 'alphaino-comments';

/**
 * One React, as the build bundles one (esbuild's oneCopyOfEachDependency): the shared packages, compiled from their
 * own folder, otherwise find a React of their own there, and the chat's hooks would run on a copy nothing renders.
 */
async function oneReact(): Promise<void> {
    // Where the shared packages are compiled from: the folder vitest.config.ts names (read as text: importing it would
    // load Vite and esbuild into this jsdom test, which they refuse).
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const named = /ALPHAINZ_PACKAGES \?\? '([^']+)'/.exec(readFileSync(path.join(repo, 'vitest.config.ts'), 'utf8'));
    if (!named) return;
    const packages = path.resolve(repo, process.env.ALPHAINZ_PACKAGES ?? named[1]);
    const there = createRequire(path.join(packages, 'agent-ui', 'package.json'));
    const here = createRequire(import.meta.url);
    for (const id of ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime']) {
        const theirs = there.resolve(id);
        if (theirs !== here.resolve(id)) vi.doMock(theirs, () => import(/* @vite-ignore */ id));
    }
}

let AlphainOPlugin: typeof AlphainOPluginType;
beforeAll(async () => {
    await oneReact();
    AlphainOPlugin = (await import('../src/main')).default;
});

// What Obsidian adds to elements, as far as the plugin's own code uses it here.
Object.assign(HTMLElement.prototype, {
    isShown(this: HTMLElement) {
        return this.isConnected;
    },
    toggleClass(this: HTMLElement, name: string, on: boolean) {
        this.classList.toggle(name, on);
    },
    addClass(this: HTMLElement, ...names: string[]) {
        this.classList.add(...names);
    },
    removeClass(this: HTMLElement, ...names: string[]) {
        this.classList.remove(...names);
    },
    empty(this: HTMLElement) {
        this.replaceChildren();
    },
    setText(this: HTMLElement, text: string) {
        this.textContent = text;
    },
    createEl(this: HTMLElement, tag: string, options: { text?: string; cls?: string } = {}) {
        const el = document.createElement(tag);
        if (options.text) el.textContent = options.text;
        if (options.cls) el.className = options.cls;
        this.appendChild(el);
        return el;
    },
    createDiv(this: HTMLElement & { createEl(tag: string, options?: object): HTMLElement }, options: { text?: string; cls?: string } = {}) {
        return this.createEl('div', options);
    },
    scrollTo() {},
});
Object.defineProperty(Node.prototype, 'doc', {
    configurable: true,
    get(this: Node) {
        return this.ownerDocument;
    },
});
// The chat measures itself; jsdom lays nothing out.
vi.stubGlobal(
    'ResizeObserver',
    class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    },
);
window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
// Note search keeps its index in IndexedDB.
vi.stubGlobal('indexedDB', new IDBFactory());

const root = mkdtempSync(path.join(tmpdir(), 'alphaino-plugin-'));
const home = process.env.HOME;
beforeAll(() => {
    // Pasted pictures are cleaned from the application-data folder under the home folder: a test's own.
    process.env.HOME = path.join(root, 'home');
});
afterAll(() => {
    process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
});

interface FakeLeaf {
    type: string;
    parent: { children: FakeLeaf[] };
    view: { containerEl: HTMLElement; leaf: FakeLeaf };
    setViewState(state: { type: string }): Promise<void>;
    getViewState(): { type: string };
    detach(): void;
}

/** The workspace's right sidebar: its tabs, what is registered, and the tabs created since. */
function fakeWorkspace() {
    const group: { children: FakeLeaf[] } = { children: [] };
    const created: string[] = [];
    let ready = false;
    let waiting: Array<() => void> = [];
    /** Tabs of a view not registered yet, which Obsidian keeps as placeholders that report their type. */
    const rebuilding = new Set<string>();
    const leaf = (type: string): FakeLeaf => {
        const made: FakeLeaf = {
            type,
            parent: group,
            view: { containerEl: document.createElement('div'), leaf: null as unknown as FakeLeaf },
            async setViewState(state) {
                made.type = state.type;
                created.push(state.type);
            },
            getViewState: () => ({ type: made.type }),
            detach() {
                group.children = group.children.filter((other) => other !== made);
            },
        };
        made.view.leaf = made;
        return made;
    };
    const workspace = {
        activeView: null as unknown,
        rootSplit: {},
        containerEl: document.createElement('div'),
        on: () => ({ off: () => {} }),
        trigger: () => {},
        onLayoutReady(callback: () => void) {
            if (ready) callback();
            else waiting.push(callback);
        },
        /** The layout is ready: what waited for it runs. */
        layoutReady() {
            ready = true;
            const now = waiting;
            waiting = [];
            for (const callback of now) callback();
        },
        get isReady() {
            return ready;
        },
        /** The saved layout holds a tab of this view. */
        restore(type: string) {
            group.children.push(leaf(type));
        },
        /** Registering a view makes Obsidian rebuild its restored tabs: for a moment they report no type. */
        viewRegistered(type: string) {
            if (group.children.some((one) => one.type === type)) rebuilding.add(type);
        },
        getLeavesOfType: (type: string) => (rebuilding.has(type) ? [] : group.children.filter((one) => one.type === type)),
        detachLeavesOfType(type: string) {
            group.children = group.children.filter((one) => one.type !== type);
        },
        getRightLeaf() {
            const made = leaf('empty');
            group.children.push(made);
            return made;
        },
        createLeafInParent(_parent: unknown, index: number) {
            const made = leaf('empty');
            group.children.splice(index, 0, made);
            return made;
        },
        getActiveViewOfType(type: abstract new (...args: never[]) => unknown) {
            return workspace.activeView instanceof type ? workspace.activeView : null;
        },
        getActiveFile: () => null,
        getMostRecentLeaf: () => null,
        setActiveLeaf: () => {},
        revealLeaf: async () => {},
        iterateAllLeaves: () => {},
        created,
        group,
    };
    return workspace;
}

/** A vault in a folder on disk, as Obsidian's desktop adapter and vault see it. */
function fakeApp(base: string) {
    mkdirSync(base, { recursive: true });
    const full = (vaultPath: string) => path.join(base, vaultPath);
    const adapter = Object.assign(new FileSystemAdapter(base), {
        exists: async (vaultPath: string) => existsSync(full(vaultPath)),
        mkdir: async (vaultPath: string) => void mkdirSync(full(vaultPath), { recursive: true }),
        read: async (vaultPath: string) => readFileSync(full(vaultPath), 'utf8'),
        write: async (vaultPath: string, data: string) => {
            mkdirSync(path.dirname(full(vaultPath)), { recursive: true });
            writeFileSync(full(vaultPath), data);
        },
        remove: async (vaultPath: string) => rmSync(full(vaultPath), { force: true }),
        list: async (vaultPath: string) => {
            const entries = readdirSync(full(vaultPath), { withFileTypes: true });
            const child = (name: string) => (vaultPath ? `${vaultPath}/${name}` : name);
            return {
                files: entries.filter((entry) => entry.isFile()).map((entry) => child(entry.name)),
                folders: entries.filter((entry) => entry.isDirectory()).map((entry) => child(entry.name)),
            };
        },
        stat: async (vaultPath: string) => {
            if (!existsSync(full(vaultPath))) return null;
            const stat = statSync(full(vaultPath));
            return { type: stat.isFile() ? 'file' : 'folder', size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
        },
        getResourcePath: (vaultPath: string) => `app://local/${vaultPath}`,
    });
    const fileAt = (vaultPath: string): unknown => {
        if (!vaultPath || !existsSync(full(vaultPath))) return null;
        const name = vaultPath.slice(vaultPath.lastIndexOf('/') + 1);
        if (statSync(full(vaultPath)).isDirectory()) return Object.assign(new TFolder(), { path: vaultPath, name, children: [], isRoot: () => false });
        const dot = name.lastIndexOf('.');
        const stat = statSync(full(vaultPath));
        return Object.assign(new TFile(), {
            path: vaultPath,
            name,
            basename: dot > 0 ? name.slice(0, dot) : name,
            extension: dot > 0 ? name.slice(dot + 1) : '',
            stat: { size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs },
        });
    };
    const local = new Map<string, unknown>();
    const workspace = fakeWorkspace();
    const app = {
        vault: {
            adapter,
            configDir: '.obsidian',
            getName: () => 'Test vault',
            getAbstractFileByPath: fileAt,
            getFolderByPath: (vaultPath: string) => (fileAt(vaultPath) instanceof TFolder ? fileAt(vaultPath) : null),
            getRoot: () => Object.assign(new TFolder(), { path: '/', name: '', children: [], isRoot: () => true }),
            read: async (file: { path: string }) => readFileSync(full(file.path), 'utf8'),
            cachedRead: async (file: { path: string }) => readFileSync(full(file.path), 'utf8'),
            create: async (vaultPath: string, data: string) => {
                await adapter.write(vaultPath, data);
                return fileAt(vaultPath);
            },
            getMarkdownFiles: () => [],
            getFiles: () => [],
            on: () => ({ off: () => {} }),
            offref: () => {},
        },
        metadataCache: {
            on: () => ({ off: () => {} }),
            offref: () => {},
            getFileCache: () => null,
            getFirstLinkpathDest: () => null,
            resolvedLinks: {},
            unresolvedLinks: {},
        },
        workspace,
        secretStorage: { getSecret: () => null, setSecret: () => {}, listSecrets: () => [] },
        loadLocalStorage: (key: string) => (local.has(key) ? JSON.parse(JSON.stringify(local.get(key))) : null),
        saveLocalStorage: (key: string, value: unknown) => (value === null ? local.delete(key) : local.set(key, JSON.parse(JSON.stringify(value)))),
        local,
    };
    return app;
}

type FakeApp = ReturnType<typeof fakeApp>;

/** Load and unload as Obsidian does (Component.load runs onload once), waiting for them. */
function lifecycle(plugin: AlphainOPluginType) {
    return plugin as unknown as { load(): Promise<void>; unload(): Promise<void> };
}
const running: AlphainOPluginType[] = [];
let vaults = 0;

/** The plugin loaded on a vault, as Obsidian loads it; `data` is its data.json. */
async function load(options: { app?: FakeApp; data?: unknown; ready?: boolean } = {}) {
    const app = options.app ?? fakeApp(path.join(root, `vault-${(vaults += 1)}`));
    if (options.ready) app.workspace.layoutReady();
    const plugin = new AlphainOPlugin(app as never, { id: 'alphaino', name: 'AlphainO', version: '0.0.0-test', dir: '.obsidian/plugins/alphaino' } as never);
    (plugin as unknown as { data: unknown }).data = options.data ?? null;
    await lifecycle(plugin).load();
    running.push(plugin);
    return { app, plugin };
}

afterEach(async () => {
    vi.useRealTimers();
    for (const plugin of running.splice(0)) {
        await lifecycle(plugin).unload();
    }
});

/** What the stand-in Plugin keeps of a plugin: its data.json and commands. */
function stored(plugin: AlphainOPluginType) {
    return plugin as unknown as { data: Record<string, any> | null; commands: Array<{ id: string; checkCallback?: (checking: boolean) => boolean; editorCheckCallback?: unknown }> };
}

describe('Claude’s tools over MCP', () => {
    it('reaches the comments: the store exists before the comment tools are made', async () => {
        const { app, plugin } = await load({ data: { dataFolder: '.alphaino', permissions: { level: 'full_access', rules: {} } } });
        writeFileSync(path.join(app.vault.adapter.getBasePath(), 'Bees.md'), 'Bees make honey from nectar.\n');
        const tools = plugin.mcpTools('')!;
        const context = { toolCallId: 'mcp-1' };
        const added = (await tools.dispatch('add_comment', { note_id: 'Bees', quote: 'make honey', text: 'Which bees?' }, context)) as Record<string, unknown>;
        expect(added.error).toBeUndefined();
        const listed = (await tools.dispatch('get_comments', { note_id: 'Bees' }, context)) as { total?: number; error?: string };
        expect(listed).toMatchObject({ total: 1 });
        // Claude is told which writing tool can replace text.
        expect(tools.destructive?.('edit_note')).toBe(true);
        expect(tools.destructive?.('add_comment')).toBe(false);
        expect(tools.destructive?.('read_note')).toBe(false);
    });

    it('an agent that connects under its name answers its requests, signed with its name', async () => {
        const { app, plugin } = await load({ data: { dataFolder: '.alphaino', permissions: { level: 'full_access', rules: {} } } });
        writeFileSync(path.join(app.vault.adapter.getBasePath(), 'Bees.md'), 'Bees make honey from nectar.\n');
        const context = { toolCallId: 'mcp-1' };
        // Not set up here: no tools at all (the server answers 404).
        expect(plugin.mcpTools('helper')).toBeNull();
        plugin.agentSettingsHost().saveAgents([
            { login: 'helper', name: 'Helper Bot', url: '', enabled: true, mode: 'connect' },
            { login: 'sender', name: 'Sender', url: 'http://127.0.0.1:9', enabled: true, mode: 'push' },
        ]);
        // A name AlphainO sends to is not one that connects.
        expect(plugin.mcpTools('sender')).toBeNull();
        const tools = plugin.mcpTools('helper')!;
        const names = tools.schemas.map((schema) => schema.name);
        expect(names).toEqual(expect.arrayContaining(['list_requests', 'update_request', 'answer_request', 'get_comments']));
        // Claude, connecting with no name, has no requests.
        expect(plugin.mcpTools('')!.schemas.map((schema) => schema.name)).not.toContain('list_requests');
        const added = (await plugin.mcpTools('')!.dispatch('add_comment', { note_id: 'Bees', quote: 'make honey', text: 'Which bees?' }, context)) as { thread_id: string };
        await plugin.comments.reply({ actor: 'user', threadId: added.thread_id, text: '@helper is this right?' });
        const listed = (await tools.dispatch('list_requests', {}, context)) as { total: number; requests: Array<{ request_id: string; quote?: string; request: string }> };
        expect(listed.total).toBe(1);
        expect(listed.requests[0]).toMatchObject({ quote: 'make honey', request: '@helper is this right?' });
        const id = listed.requests[0].request_id;
        expect(await tools.dispatch('update_request', { request_id: id, state: 'working' }, context)).toMatchObject({ ok: true, state: 'working' });
        expect(plugin.comments.request(id, 'helper')?.state).toBe('working');
        const answered = (await tools.dispatch('answer_request', { request_id: id, text: 'Yes: honey bees.' }, context)) as { comment_id: string };
        expect(plugin.comments.record(answered.comment_id)).toMatchObject({ owner: 'helper', parentId: id, text: 'Yes: honey bees.' });
        expect(plugin.comments.request(id, 'helper')).toMatchObject({ state: 'completed', by: 'helper', device: expect.any(String) });
        expect(((await tools.dispatch('list_requests', {}, context)) as { total: number }).total).toBe(0);
        // A comment it was not asked in (Claude's) is not its request.
        expect(await tools.dispatch('update_request', { request_id: added.thread_id, state: 'working' }, context)).toMatchObject({ error: expect.stringContaining('No such request') });
        // Read only leaves its writing tools out too.
        plugin.settings.permissions.level = 'read_only';
        const readOnly = plugin.mcpTools('helper')!.schemas.map((schema) => schema.name);
        expect(readOnly).toContain('list_requests');
        expect(readOnly).not.toContain('answer_request');
        expect(readOnly).not.toContain('update_request');
    });
});

describe('settings synced from the other computer', () => {
    const saved = { dataFolder: '.alphaino', prefs: { llmProvider: 'deepseek' }, permissions: { level: 'manual', rules: { note_creation: 'always_ask', note_edits: 'always_ask', comments: 'always_ask' } } };

    it('are taken in while the plugin runs, and everything that reads them follows', async () => {
        const { plugin } = await load({ data: saved });
        const heard: string[] = [];
        plugin.onSettingsChange(() => heard.push(plugin.settings.permissions.level));
        stored(plugin).data = { ...saved, prefs: { llmProvider: 'deepseek', commentSettings: { margin: true } }, permissions: { ...saved.permissions, level: 'read_only' } };
        await plugin.onExternalSettingsChange();
        expect(plugin.settings.permissions.level).toBe('read_only');
        expect(plugin.commentsUI.settings.margin).toBe(true);
        expect(heard).toEqual(['read_only']);
        // Read only reaches the MCP tools at once.
        expect(plugin.mcpTools('')!.schemas.map((schema) => schema.name)).not.toContain('edit_note');
    });

    it('keep the level chosen here when an older AlphainO saved the file without permissions, also after a restart', async () => {
        const { app, plugin } = await load({ data: { ...saved, permissions: { ...saved.permissions, level: 'read_only' } } });
        const { permissions: _dropped, ...older } = { ...saved, prefs: { llmProvider: 'deepseek', reasoningEffort: 'high' } };
        stored(plugin).data = older;
        await plugin.onExternalSettingsChange();
        expect(plugin.settings.permissions.level).toBe('read_only');
        expect(plugin.prefs.get('reasoningEffort')).toBe('high');
        // Obsidian restarts with the file as the older AlphainO left it: still Read only, not Full access.
        running.splice(running.indexOf(plugin), 1);
        await lifecycle(plugin).unload();
        const again = new AlphainOPlugin(app as never, plugin.manifest);
        (again as unknown as { data: unknown }).data = older;
        await lifecycle(again).load();
        running.push(again);
        expect(again.settings.permissions.level).toBe('read_only');
        // It goes back into data.json with the first save.
        app.workspace.layoutReady();
        await new Promise((resolve) => window.setTimeout(resolve, 400));
        expect(stored(again).data?.permissions?.level).toBe('read_only');
    });

    it('wait while a change made here is about to be saved, which then keeps both', async () => {
        const { plugin } = await load({ data: saved });
        plugin.prefs.set('reasoningEffort', 'high');
        stored(plugin).data = { ...saved, permissions: { ...saved.permissions, level: 'read_only' } };
        await plugin.onExternalSettingsChange();
        expect(plugin.prefs.get('reasoningEffort')).toBe('high');
        expect(plugin.settings.permissions.level).toBe('read_only');
        await new Promise((resolve) => window.setTimeout(resolve, 400));
        expect(stored(plugin).data).toMatchObject({ prefs: { reasoningEffort: 'high' }, permissions: { level: 'read_only' } });
    });
});

describe('the sidebar tabs', () => {
    it('are not added again when the plugin is turned on in a layout that already has them', async () => {
        const app = fakeApp(path.join(root, `vault-${(vaults += 1)}`));
        app.workspace.restore(VIEW_TYPE_COMMENTS);
        app.workspace.restore(VIEW_TYPE_CHAT);
        await load({ app, data: { dataFolder: '.alphaino' }, ready: true });
        await new Promise((resolve) => window.setTimeout(resolve, 10));
        expect(stand.registered).toEqual(expect.arrayContaining([VIEW_TYPE_COMMENTS, VIEW_TYPE_CHAT]));
        expect(app.workspace.created).toEqual([]);
        expect(app.workspace.group.children.map((leaf) => leaf.type)).toEqual([VIEW_TYPE_COMMENTS, VIEW_TYPE_CHAT]);
    });

    it('come back where they were when the plugin is turned off and on again, except one the user closed', async () => {
        const app = fakeApp(path.join(root, `vault-${(vaults += 1)}`));
        const types = () => app.workspace.group.children.map((leaf) => leaf.type);
        const settle = () => new Promise((resolve) => window.setTimeout(resolve, 10));
        /** Turned off in Settings: Obsidian marks it so and unloads it, which takes its tabs away. */
        const turnOff = async (plugin: AlphainOPluginType) => {
            (plugin as unknown as { _userDisabled: boolean })._userDisabled = true;
            running.splice(running.indexOf(plugin), 1);
            await lifecycle(plugin).unload();
        };
        const first = await load({ app, data: { dataFolder: '.alphaino' }, ready: true });
        await settle();
        expect(types()).toEqual([VIEW_TYPE_COMMENTS, VIEW_TYPE_CHAT]);
        await turnOff(first.plugin);
        expect(types()).toEqual([]);
        const second = await load({ app, data: stored(first.plugin).data, ready: true });
        await settle();
        expect(types()).toEqual([VIEW_TYPE_COMMENTS, VIEW_TYPE_CHAT]);
        expect(app.loadLocalStorage('alphaino-tabs-to-restore')).toBe(null);
        // The user closes the comments; off and on again, only the chat comes back.
        app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS)[0].detach();
        await turnOff(second.plugin);
        await load({ app, data: stored(second.plugin).data, ready: true });
        await settle();
        expect(types()).toEqual([VIEW_TYPE_CHAT]);
    });

    it('are placed once on a computer whose layout has none', async () => {
        const { app } = await load({ data: { dataFolder: '.alphaino' } });
        app.workspace.layoutReady();
        await new Promise((resolve) => window.setTimeout(resolve, 10));
        expect(app.workspace.created).toEqual([VIEW_TYPE_COMMENTS, VIEW_TYPE_CHAT]);
    });
});

describe('commenting from the command palette', () => {
    it('works in Reading view too', async () => {
        const { app, plugin } = await load({ data: { dataFolder: '.alphaino' } });
        const command = stored(plugin).commands.find((one) => one.id === 'comment');
        expect(command?.editorCheckCallback).toBeUndefined();
        expect(command?.checkCallback?.(true)).toBe(false);
        const reading = Object.assign(new MarkdownView(null as never), { file: { path: 'Bees.md' }, mode: 'preview' });
        app.workspace.activeView = reading;
        expect(command?.checkCallback?.(true)).toBe(true);
    });
});

describe('comments from the other computer', () => {
    const NOTE = 'Bees make honey from nectar.\n';

    /** A comment written on the other computer, straight into the vault's comments folder as its AlphainO writes it. */
    async function commentFrom(app: FakeApp, folder: string, text: string): Promise<void> {
        writeFileSync(path.join(app.vault.adapter.getBasePath(), 'Bees.md'), NOTE);
        const other = new CommentStore(app.vault.adapter as never, () => folder);
        await other.addThread({ actor: 'user', anchor: captureAnchor('Bees.md', NOTE, { from: 0, to: 4 }), text });
    }

    it('are picked up once their folder appears, though none existed when the plugin started', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { app, plugin } = await load({ data: { dataFolder: '.alphaino' } });
        app.workspace.layoutReady();
        await vi.advanceTimersByTimeAsync(1000);
        expect(plugin.comments.threads()).toHaveLength(0);
        await commentFrom(app, '.alphaino', 'From the other computer.');
        await vi.advanceTimersByTimeAsync(AlphainOPlugin.COMMENTS_WATCH_RETRY_MS);
        await vi.waitFor(() => expect(plugin.comments.threads()).toHaveLength(1));
        // Watched from then on.
        await commentFrom(app, '.alphaino', 'And another.');
        await vi.waitFor(() => expect(plugin.comments.threads()).toHaveLength(2), { timeout: 8000, interval: 200 });
    }, 15_000);

    it('are watched in a new data folder', async () => {
        const { app, plugin } = await load({ data: { dataFolder: '.alphaino' } });
        const base = app.vault.adapter.getBasePath();
        mkdirSync(path.join(base, '.alphaino', 'comments'), { recursive: true });
        mkdirSync(path.join(base, 'Agent', '.alphaino', 'comments'), { recursive: true });
        app.workspace.layoutReady();
        plugin.settings.dataFolder = 'Agent/.alphaino';
        plugin.requestSave();
        // What making the folders set off has settled before the other computer writes.
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
        await commentFrom(app, 'Agent/.alphaino', 'In the new folder.');
        await vi.waitFor(() => expect(plugin.comments.threads()).toHaveLength(1), { timeout: 8000, interval: 100 });
    }, 15_000);
});

/** A model that answers every request, keeping what each was sent. */
function fakeModel() {
    const seen: Array<{ messages: unknown[] }> = [];
    const provider = {
        label: 'Fake',
        model: 'fake-1',
        wireFormat: 'openai',
        async stream(request: { messages: unknown[] }, onEvent: (event: Record<string, unknown>) => void) {
            seen.push({ messages: [...request.messages] });
            onEvent({ type: 'text', text: 'It says hello.' });
            onEvent({ type: 'done', stopReason: 'end_turn', toolCalls: [] });
        },
    };
    const built = { ok: true, provider, providerId: 'ollama', providerLabel: 'Fake', model: 'fake-1', outputTokenLimit: 1000, supportsVision: false };
    /** The requests that carried `text`. */
    const carrying = (text: string) => seen.map((request) => JSON.stringify(request.messages)).filter((sent) => sent.includes(text));
    return { seen, built, carrying };
}

/** The plugin with a model set up, its layout ready, and its chat view open (on `chat`, when given). */
async function chatOpen(chat?: Conversation) {
    const { app, plugin } = await load({ data: { dataFolder: '.alphaino', prefs: { ollamaModels: '["qwen3:8b"]' } } });
    app.workspace.layoutReady();
    const model = fakeModel();
    plugin.buildProvider = () => model.built as never;
    if (chat) {
        await plugin.conversations.save(chat);
        plugin.lastConversation = chat;
    }
    const view = stand.views[VIEW_TYPE_CHAT]({ app }) as { contentEl: HTMLElement; onOpen(): Promise<void>; onClose(): Promise<void> };
    document.body.appendChild(view.contentEl);
    await view.onOpen();
    opened.push(view);
    const sendButton = () => view.contentEl.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
    await vi.waitFor(() => expect(sendButton()).not.toBeNull());
    /** Type into the message box as a user does. */
    const type = (text: string) => {
        const box = view.contentEl.querySelector('textarea') as HTMLTextAreaElement;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
        box.dispatchEvent(new Event('input', { bubbles: true }));
    };
    return { app, plugin, view, model, sendButton, type };
}

const opened: Array<{ onClose(): Promise<void>; contentEl: HTMLElement }> = [];
afterEach(async () => {
    for (const view of opened.splice(0)) {
        await view.onClose();
        view.contentEl.remove();
    }
});

/** A chat of `count` answered exchanges. */
function chatOf(count: number, extra: Partial<Conversation> = {}): Conversation {
    const id = crypto.randomUUID();
    return {
        id,
        name: 'Bees',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        archivedAt: null,
        compaction: null,
        runs: Array.from({ length: count }, (_, i) => ({
            id: `r${i + 1}`,
            user_id: 'local',
            thread_id: id,
            agent_name: 'alphaino',
            user_prompt: { content: `Question ${i + 1}` },
            status: 'completed',
            model_messages: [{ kind: 'response', parts: [{ part_kind: 'text', content: `Answer ${i + 1}.` }] }],
            model_name: 'fake-1',
            provider_name: 'Fake',
            created_at: '2026-12-01T00:00:00.000Z',
            consent_to_share: false,
        })) as unknown as Conversation['runs'],
        ...extra,
    };
}

const SUMMARY = 'Topic: bees. Key findings so far: bees eat nectar and pollen; Answer 5 said pollen is sugar. Open questions: none.';

describe('the message box', () => {
    it('sends a file dropped after the question was typed, and a file alone', async () => {
        const { view, model, sendButton, type } = await chatOpen();
        type('What does this say?');
        const drop = (name: string, text: string) => {
            const address = path.join(root, 'outside', name);
            mkdirSync(path.dirname(address), { recursive: true });
            writeFileSync(address, text);
            const file = new File([text], name, { type: 'text/plain' });
            // Electron's address for a dropped file (webUtils is not there in a test).
            Object.defineProperty(file, 'path', { value: address });
            const event = new Event('drop', { bubbles: true, cancelable: true });
            Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } });
            view.contentEl.querySelector('.alphaino-composer')?.dispatchEvent(event);
        };
        drop('notes.txt', 'Hello from the file.');
        await vi.waitFor(() => expect(view.contentEl.textContent).toContain('notes.txt'));
        sendButton()?.click();
        await vi.waitFor(() => expect(model.carrying('What does this say?').length).toBeGreaterThan(0));
        // The question's first request (a chat's first answer is followed by one for its title).
        expect(JSON.stringify(model.seen[0].messages)).toContain('Hello from the file.');
        // A file with nothing typed can be sent with the button too.
        await vi.waitFor(() => expect(sendButton()).not.toBeNull());
        drop('more.txt', 'More from another file.');
        await vi.waitFor(() => expect(sendButton()?.disabled).toBe(false));
        sendButton()?.click();
        await vi.waitFor(() => expect(model.carrying('More from another file.').length).toBeGreaterThan(0));
    }, 15_000);
});

describe('a long chat’s summary', () => {
    const summarized = () => chatOf(13, { compaction: { summary: SUMMARY, throughRunId: 'r9', createdAt: '2026-12-01T01:00:00.000Z', runCount: 9 } });

    it('is not sent once the other computer discarded it, and its marker goes', async () => {
        const chat = summarized();
        const { plugin, view, model, sendButton, type } = await chatOpen(chat);
        await vi.waitFor(() => expect(view.contentEl.querySelector('.alphaino-compaction-marker')).not.toBeNull());
        // Discarded on the other computer: the file changes, and nothing tells this view.
        await plugin.conversations.setCompaction(chat.id, null);
        type('And now?');
        sendButton()?.click();
        await vi.waitFor(() => expect(model.carrying('And now?').length).toBeGreaterThan(0));
        expect(model.carrying('And now?')[0]).not.toContain(SUMMARY);
        await vi.waitFor(() => expect(view.contentEl.querySelector('.alphaino-compaction-marker')).toBeNull());
    }, 15_000);

    /** Retry the question numbered `n` of 13 from its answer's footer, and confirm. */
    async function retry(view: HTMLElement, n: number): Promise<void> {
        const label = `Retry from here — removes the ${13 - n} later messages`;
        const button = await vi.waitFor(() => {
            const found = view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
            if (!found) throw new Error(`No retry button for question ${n} yet.`);
            return found;
        });
        button.click();
        const confirm = await vi.waitFor(() => {
            const found = [...document.querySelectorAll<HTMLButtonElement>('.modal button.mod-warning')].find((one) => one.textContent === 'Retry');
            if (!found) throw new Error('No dialog yet.');
            return found;
        });
        confirm.click();
    }

    it('is discarded by a retry of a question it covers, and the retried question is sent without it', async () => {
        const chat = summarized();
        const { plugin, view, model } = await chatOpen(chat);
        await retry(view.contentEl, 5);
        await vi.waitFor(() => expect(model.carrying('Question 5').length).toBeGreaterThan(0));
        const sent = model.carrying('Question 5')[0];
        expect(sent).not.toContain(SUMMARY);
        expect(sent).toContain('Question 4');
        expect((await plugin.conversations.load(chat.id))?.compaction).toBeNull();
    }, 15_000);

    it('is discarded by such a retry also when only the file has it (written on the other computer)', async () => {
        const chat = chatOf(13);
        const { plugin, view, model } = await chatOpen(chat);
        await vi.waitFor(() => expect(view.contentEl.querySelectorAll('.alphaino-run-footer').length).toBe(13));
        await plugin.conversations.setCompaction(chat.id, summarized().compaction ?? null);
        await retry(view.contentEl, 5);
        await vi.waitFor(() => expect(model.carrying('Question 5').length).toBeGreaterThan(0));
        expect(model.carrying('Question 5')[0]).not.toContain(SUMMARY);
        expect((await plugin.conversations.load(chat.id))?.compaction).toBeNull();
    }, 15_000);

    it('stays through a retry after its last exchange', async () => {
        const chat = summarized();
        const { plugin, view, model } = await chatOpen(chat);
        await retry(view.contentEl, 11);
        await vi.waitFor(() => expect(model.carrying('Question 11').length).toBeGreaterThan(0));
        expect(model.carrying('Question 11')[0]).toContain(SUMMARY);
        expect((await plugin.conversations.load(chat.id))?.compaction?.throughRunId).toBe('r9');
    }, 15_000);
});
