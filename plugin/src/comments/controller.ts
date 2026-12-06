/**
 * The comment surfaces and what they share (Orbit Comments' plugin.js, for
 * one user): margin notes, the floating card, the selection pill, the editor
 * marks and Reading view; the drafts kept while Obsidian runs; the saved text
 * of each open note (to place threads in Reading view and to quote passages);
 * the floating "Comments (n)" bubble shown where no margin is; how a passage
 * is captured (an editor selection, a whole note, a Reading-view passage or
 * selection) and staged (a draft note in a shown margin, else the floating
 * card; a pending Change range takes the selection instead); and opening a
 * thread from elsewhere (the note at its passage, flashed, its note expanded
 * or the floating card, the named comment flashed).
 *
 * AlphainO captures from the editor's current text and need not save first:
 * the anchor finds its passage again by its text and context.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { Component, MarkdownView, TFile, type App, type Plugin, type TAbstractFile, type WorkspaceLeaf } from 'obsidian';
import { EditorView } from '@codemirror/view';
import { t } from '../i18n';
import { isExcludedPath } from '../search/paths';
import { MAX_QUOTE, anchorPath, captureAnchor, lineAt, normalized, resolveAnchor, type AnchorResolution, type CommentAnchor } from './anchor';
import { bodyAskLogin } from '../agents/asks';
import { rememberAskLine, type BodyAskRequest } from './bodyAsks';
import { createCommentsExtension, flashLines, type CommentEditors, type EditorHost } from './editorExtension';
import type { CommentActor, CommentThread } from './journal';
import { ReadingMarks, ReadingRails, readingPostProcessor, type ReadingHost, type SectionEntry, type SectionInfo, type Snapshot } from './reading';
import { isLive, type CommentStore } from './store';
import { flashElement, kitButton, setButtonLabel } from './ui/dom';
import { readingRail, type MarginCapture, type MarginRail, type RailRef } from './ui/margin';
import { CommentPopover, type PopoverHost } from './ui/popover';
import { quoteMarkdown } from './ui/ranges';
import { SelectionToolbar, nextFrame, type ToolbarExtra, type ToolbarOwner, type ToolbarSnapshot } from './ui/toolbar';
import { commentSettingsFrom, type CommentCapture, type CommentSettings, type CommentsUIHost, type DiscussionDraft, type PanelAnchor, type ReadingSection, type ThreadSource, type ThreadTopic } from './ui/types';

/** What the controller needs from AlphainO's plugin. */
export interface CommentsControllerHost {
    readonly app: App;
    readonly store: CommentStore;
    /** The plugin: owns the editor extension, the post-processor, the events and every component the surfaces add. */
    readonly plugin: Plugin;
    /** The comment settings as saved (data.json). */
    getSettings(): CommentSettings;
    /** Save new comment settings (the controller then applies them). */
    setSettings(settings: CommentSettings): void;
    excludedFolders(): string[];
    dataFolder(): string;
    /** Show the comments list in the sidebar (for a note). */
    openList(path?: string): Promise<void>;
    /** In-note comments off: the sidebar list takes a new comment on a captured passage (its draft). */
    composeInList(capture: CommentCapture): void;
    /** In-note comments off: the sidebar list shows a thread (a click on an underline, a thread opened from elsewhere). */
    showInList(threadId: string, commentId?: string): void;
    /**
     * Optional: the passage selected in a note's Reading view, found in the note's text (AlphainO's editor
     * context), for the command when no selection pill takes it; offsets count in `text`.
     */
    readingSelection?(path: string): { text: string; from: number; to: number } | null;
    /** Ask AlphainO about a thread. */
    askAbout(threadId: string): void;
    notice(message: string): void;
}

const FLASH_MS = 1700;
const FLASH_SETTLE_MS = 16;
const SETTLE_MS = 1500;
const CHANGED = 'The note changed. Select the passage again.';
const NOT_COMMENTABLE = 'This note does not take comments.';
const MOVED = 'The note was moved or deleted. Select the passage again.';

/** A note's saved text: the raw file (its hash goes into a new anchor) and the text offsets count in. */
interface SnapshotEntry extends Snapshot {
    raw: string;
    file: TFile;
}

interface Bubble {
    path: string;
    host: HTMLElement;
    button: HTMLButtonElement;
    counted: boolean;
}

export class CommentsController implements CommentsUIHost, PopoverHost, EditorHost, ReadingHost, ToolbarOwner {
    readonly app: App;
    readonly store: CommentStore;
    readonly actor: CommentActor = 'user';
    readonly owner: Component;
    readonly drafts = new Map<string, DiscussionDraft>();
    readonly composeDrafts = new Map<string, string>();
    readonly rails = new Set<MarginRail>();
    readonly readingRefresh = new Set<() => void>();
    readonly readingMarks = new Map<Document, ReadingMarks>();
    readonly toolbars = new Map<Document, SelectionToolbar>();
    pauseMarks = 0;
    flashing: { id: string; until: number } | null = null;
    reattaching: { id: string; path: string } | null = null;
    active = true;
    revision = 0;
    sectionsVersion = 0;

    private readonly toolbarLifetimes = new Map<Document, Component>();
    private readonly sections = new Map<string, Set<SectionEntry>>();
    private readonly snapshots = new Map<string, SnapshotEntry>();
    private readonly lastLines = new Map<string, number>();
    /** The text each passage was captured from, to quote it as it renders. */
    private readonly captureTexts = new WeakMap<CommentAnchor, string>();
    private readonly bubbles = new Map<MarkdownView, Bubble>();
    private readonly railWaiters = new Set<() => boolean>();
    private readonly revivedViews = new WeakMap<MarkdownView, number>();
    private readonly contentDirty = new Set<string>();
    private commentsDirty = true;
    private popoverInstance: CommentPopover | null = null;
    private editors: CommentEditors | null = null;
    private readonly readingRails: ReadingRails;
    private viewsStarted = false;
    private viewsFrame: (() => void) | null = null;
    private placeFrame: (() => void) | null = null;
    private readonly placeQueue = new Set<string>();
    private lastMarkdown: MarkdownView | null = null;
    private flashTimer: number | null = null;

    constructor(private readonly host: CommentsControllerHost) {
        this.app = host.app;
        this.store = host.store;
        this.owner = host.plugin;
        this.readingRails = new ReadingRails(this, (view, scroller) => readingRail(this, view, scroller));
    }

    // -----------------------------------------------------------------------
    // Setting up
    // -----------------------------------------------------------------------

    /**
     * Registers the editor extension, the Reading-view post-processor, the
     * editor menu item and the workspace events, all on the plugin, so its
     * unload removes them; the surfaces themselves go with `destroy`.
     */
    register(): void {
        const plugin = this.host.plugin;
        this.editors = createCommentsExtension(this);
        plugin.registerEditorExtension(this.editors.extension);
        plugin.registerMarkdownPostProcessor(readingPostProcessor(this, this.app));
        plugin.registerEvent(
            this.app.workspace.on('editor-menu', (menu, _editor, view) => {
                if (!(view instanceof MarkdownView) || !view.file || !this.commentable(view.file.path)) return;
                menu.addItem((item) =>
                    item
                        .setTitle(t('Comment on selected text'))
                        .setIcon('message-square-plus')
                        .onClick(() => void this.run(() => this.captureEditor(view, true))),
                );
            }),
        );
        for (const name of ['layout-change', 'active-leaf-change', 'file-open'] as const) plugin.registerEvent(this.app.workspace.on(name as 'layout-change', () => this.scheduleViews()));
        plugin.registerEvent(this.app.workspace.on('window-close', (_win, window) => this.windowClosed(window.document)));
        plugin.registerEvent(
            this.app.vault.on('modify', (file) => {
                if (!(file instanceof TFile) || !this.snapshots.has(file.path)) return;
                this.contentDirty.add(file.path);
                this.scheduleViews();
            }),
        );
        plugin.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.renamed(file, oldPath)));
        plugin.registerEvent(this.app.vault.on('delete', () => this.scheduleViews()));
        plugin.register(this.store.subscribe(() => this.commentsChanged()));
        plugin.register(() => this.destroy());
        this.app.workspace.onLayoutReady(() => {
            if (!this.active) return;
            this.viewsStarted = true;
            this.scheduleViews();
        });
    }

    /** Remove everything the surfaces put outside the plugin's own objects (margins, pills, overlays, classes). */
    destroy(): void {
        if (!this.active) return;
        this.active = false;
        this.popoverInstance?.close();
        this.cancelViewsFrame();
        this.placeFrame?.();
        this.placeFrame = null;
        if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
        this.flashTimer = null;
        for (const rail of [...this.rails]) rail.destroy();
        this.readingRails.clear();
        for (const sections of this.sections.values()) for (const entry of sections) entry.retire?.();
        this.sections.clear();
        for (const marks of [...this.readingMarks.values()]) marks.dispose();
        this.snapshots.clear();
        for (const doc of [...this.toolbars.keys()]) this.dropToolbar(doc);
        for (const entry of this.bubbles.values()) {
            entry.button.remove();
            entry.host.classList.remove('alphaino-comments-source');
        }
        this.bubbles.clear();
        this.lastMarkdown = null;
        this.reattaching = null;
        this.railChanged();
    }

    // -----------------------------------------------------------------------
    // Settings
    // -----------------------------------------------------------------------

    get settings(): CommentSettings {
        return this.host.getSettings();
    }

    updateSettings(patch: Partial<CommentSettings>): void {
        this.host.setSettings(commentSettingsFrom({ ...this.settings, ...patch }));
        this.applySettings();
    }

    /** The settings changed (here or in the settings tab): margins, marks and bubbles follow at once. */
    applySettings(): void {
        if (!this.active) return;
        for (const rail of this.rails) {
            rail.requestSync();
            rail.schedule();
        }
        this.editors?.refresh();
        for (const sections of this.sections.values()) for (const entry of sections) entry.refresh?.();
        if (!this.settings.margin) this.popoverInstance?.close();
        for (const refresh of this.readingRefresh) refresh();
        this.commentsDirty = true;
        this.scheduleViews();
    }

    /** Whether in-note comments are on: margins, the selection pill, floating cards, passage controls. */
    get inNote(): boolean {
        return Boolean(this.settings.margin);
    }

    /** The selection pill shows with in-note comments, and (to confirm it) on the note whose Change range waits. */
    pillWanted(path?: string): boolean {
        return this.inNote || Boolean(this.reattaching && (!path || this.reattaching.path === path));
    }

    /** Excluded folders or the data folder changed: every surface looks again. */
    refresh(): void {
        this.applySettings();
    }

    // -----------------------------------------------------------------------
    // Threads
    // -----------------------------------------------------------------------

    /** Whether a note takes comments: Markdown, not in an excluded folder, not in AlphainO's data folder. */
    commentable(path: string): boolean {
        if (!path || !/\.md$/i.test(path) || !anchorPath(path)) return false;
        if (isExcludedPath(path, this.host.excludedFolders())) return false;
        const data = this.host.dataFolder();
        return !(data && (path === data || path.startsWith(`${data}/`)));
    }

    /** The note an editor shows, when an @ typed in it can ask an agent (bodyAsks.ts): the note's own editor, on a note that takes comments. */
    noteOfEditor(view: EditorView): { file: TFile; path: string } | null {
        if (!this.active) return null;
        try {
            if (view.dom.closest('.alphaino-live-editor')) return null;
        } catch {
            return null;
        }
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            const source = leaf.view;
            if (!(source instanceof MarkdownView) || !source.file) continue;
            const cm = (source.editor as unknown as { cm?: EditorView } | undefined)?.cm;
            if (cm !== view) continue;
            return this.commentable(source.file.path) ? { file: source.file, path: source.file.path } : null;
        }
        return null;
    }

    /**
     * Write an ask typed in a note's text (bodyAsks.ts): a thread for the user on the @ and the rest of its line, saying
     * that passage, unless a live ask to that agent is there already. Offsets are in `request.text`, the editor's text.
     */
    async askFromBody(request: BodyAskRequest): Promise<void> {
        const file = request.file;
        const path = file.path;
        if (!this.active || !this.commentable(path) || this.app.vault.getAbstractFileByPath(path) !== file) return;
        const raw = request.text;
        const plain = (offset: number) => normalized(raw.slice(0, offset)).length;
        const from = plain(request.from);
        const to = plain(request.to);
        if (to <= from) return;
        for (const topic of this.topics(path, raw)) {
            const source = topic.source;
            if (topic.root.deleted || topic.resolved || source.status !== 'attached' || bodyAskLogin(topic.root) !== request.login) continue;
            if ((source.from as number) <= from && from <= (source.to as number)) return;
        }
        const anchor = captureAnchor(path, raw, { from, to });
        const id = crypto.randomUUID();
        rememberAskLine(id, request.line);
        try {
            await this.store.addThread({ actor: this.actor, anchor, text: anchor.quote, id });
        } catch (error) {
            if (!this.active) return;
            const message = t(error instanceof Error && error.message ? error.message : 'The action failed. Refresh and try again.');
            this.host.notice(t('{field}: {value}', { field: t('Note comments'), value: message }));
        }
    }

    /**
     * The @ of an ask typed in the note was taken out by the user's own editing before anyone answered: delete the
     * thread (the outbox withdraws it after the Undo window). A thread with an answer, a question or a report stays.
     */
    async askMarkerGone(threadId: string): Promise<void> {
        const thread = this.store.thread(threadId);
        if (!this.active || !thread || thread.root.deleted || thread.root.resolved || !bodyAskLogin(thread.root)) return;
        if (thread.replies.some((reply) => !reply.deleted)) return;
        await this.store.setDeleted({ actor: this.actor, id: thread.root.id, deleted: true });
    }

    /** The @ came back (undo, redo, or the line pasted where it was cut from) while the deletion can still be undone. */
    async askMarkerBack(threadId: string): Promise<void> {
        if (!this.active || !this.store.pendingUndo([threadId], this.actor)) return;
        await this.store.undoDeletion({ actor: this.actor, id: threadId });
    }

    canWrite(threadId: string): boolean {
        const path = this.store.thread(threadId)?.root.anchor?.path;
        return Boolean(path && this.commentable(path) && this.app.vault.getAbstractFileByPath(path) instanceof TFile);
    }

    pathOf(threadId: string): string {
        return (this.store.record(threadId) ?? this.store.anyRecord(threadId))?.anchor?.path ?? '';
    }

    askAbout(threadId: string): void {
        this.host.askAbout(threadId);
    }

    topics(path: string, text: string | null): ThreadTopic[] {
        const list: ThreadTopic[] = [];
        for (const thread of this.store.threads()) {
            const anchor = thread.root.anchor;
            if (!anchor || anchor.path !== path) continue;
            const comments = [thread.root, ...thread.replies];
            if (!isLive(thread) && !this.pendingUndo(comments.map((record) => record.id))) continue;
            list.push(this.topicFor(thread, anchor, text));
        }
        // A thread the user deleted permanently a moment ago stays (it offers Undo) until its undo window ends.
        for (const thread of this.store.hiddenThreads()) {
            const anchor = thread.root.anchor;
            if (!anchor || anchor.path !== path || !this.pendingUndo([thread.root.id])) continue;
            list.push(this.topicFor(thread, anchor, text));
        }
        return list;
    }

    private topicFor(thread: CommentThread, anchor: CommentAnchor, text: string | null): ThreadTopic {
        return {
            id: thread.root.id,
            root: thread.root,
            comments: [thread.root, ...thread.replies],
            resolved: Boolean(thread.root.resolved),
            anchor,
            whole: anchor.kind === 'document',
            source: this.sourceOf(thread.root.id, anchor, text),
        };
    }

    /** Where a thread's passage is in `text`; a lost one keeps the line it was last seen on. */
    private sourceOf(id: string, anchor: CommentAnchor, text: string | null): ThreadSource {
        if (anchor.kind === 'document') return { status: 'attached', from: 0, to: 0, line: 0, exact: true, quote: '' };
        if (text === null) return { status: 'detached', lastLine: this.lastLines.get(id) };
        let place: AnchorResolution;
        try {
            place = resolveAnchor(anchor, text);
        } catch {
            place = { status: 'detached' };
        }
        if (place.status === 'attached') {
            this.lastLines.set(id, place.line);
            return { status: 'attached', from: place.from, to: place.to, line: place.line, exact: place.exact, deleted: Boolean(place.deleted), quote: place.quote };
        }
        const plain = normalized(text);
        return { status: place.status, lastLine: this.lastLines.get(id) ?? lineAt(plain, Math.min(anchor.from, plain.length)) };
    }

    /** A thread as its note reads now (the open editor's text, else the saved text), or null. */
    topicOf(threadId: string): ThreadTopic | null {
        const thread = this.store.thread(threadId);
        const anchor = thread?.root.anchor;
        if (!thread || !anchor) return null;
        return this.topicFor(thread, anchor, this.textOf(anchor.path));
    }

    /** The current Markdown of a thread's passage, as it renders ('' when it cannot be found). */
    async displayQuote(threadId: string): Promise<string> {
        const thread = this.store.thread(threadId);
        const anchor = thread?.root.anchor;
        if (!thread || !anchor || anchor.kind !== 'range') return '';
        let text = this.textOf(anchor.path);
        if (text === null) {
            const file = this.app.vault.getAbstractFileByPath(anchor.path);
            if (!(file instanceof TFile)) return '';
            text = await this.app.vault.cachedRead(file);
        }
        const source = this.sourceOf(threadId, anchor, text);
        if (source.status !== 'attached' || source.deleted || source.from === undefined || source.to === undefined) return '';
        return quoteMarkdown(normalized(text), source.from, source.to) || source.quote || '';
    }

    /** A note's text as it is now: an open editor's, else the saved text last read, else null. */
    private textOf(path: string): string | null {
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            const view = leaf.view;
            if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === 'source') return view.editor.getValue();
        }
        return this.snapshots.get(path)?.text ?? null;
    }

    pendingUndo(ids: string[]): { id: string; mode: 'soft' | 'receipt'; until: number } | null {
        const found = this.store.pendingUndo(ids, this.actor);
        return found ? { id: found.id, mode: found.mode, until: found.until } : null;
    }

    async undo(id: string): Promise<void> {
        await this.store.undoDeletion({ actor: this.actor, id });
    }

    async run(action: () => unknown): Promise<boolean> {
        try {
            await action();
            return true;
        } catch (error) {
            if (!this.active) return false;
            const message = t(error instanceof Error && error.message ? error.message : 'The action failed. Refresh and try again.');
            this.host.notice(t('{field}: {value}', { field: t('Note comments'), value: message }));
            return false;
        }
    }

    async postCapture(capture: CommentCapture, text: string, reattachId = ''): Promise<{ id: string }> {
        if (!this.active) throw new Error(CHANGED);
        if (!reattachId && !String(text || '').trim()) throw new Error('Enter a comment first.');
        // A passage waiting for its comment follows its note through a rename (the offsets still hold); a
        // note that is gone takes nothing.
        const file = (capture as MarginCapture).file;
        const anchor = file && file.path !== capture.anchor.path && this.fileOf(file.path) === file ? { ...capture.anchor, path: file.path } : capture.anchor;
        if (!this.fileOf(anchor.path)) throw new Error(MOVED);
        if (!this.commentable(anchor.path)) throw new Error(NOT_COMMENTABLE);
        if (reattachId) {
            await this.store.reanchor({ actor: this.actor, threadId: reattachId, anchor });
            return { id: reattachId };
        }
        const thread = await this.store.addThread({ actor: this.actor, anchor, text });
        return { id: thread.root.id };
    }

    passageMarkdown(anchor: CommentAnchor): string {
        if (anchor?.kind !== 'range') return '';
        for (const text of [this.captureTexts.get(anchor), this.snapshots.get(anchor.path)?.text]) {
            if (typeof text === 'string' && text.slice(anchor.from, anchor.to) === anchor.quote) return quoteMarkdown(text, anchor.from, anchor.to) || anchor.quote;
        }
        return quoteMarkdown(anchor.quote, 0, anchor.quote.length) || anchor.quote;
    }

    openList(path?: string): Promise<void> {
        return this.host.openList(path);
    }

    snapshot(path: string): Snapshot | null {
        return this.snapshots.get(path) ?? null;
    }

    readingSections(path: string): ReadingSection[] {
        return [...(this.sections.get(path) ?? [])];
    }

    // -----------------------------------------------------------------------
    // Showing a thread
    // -----------------------------------------------------------------------

    private get popover(): CommentPopover {
        if (!this.popoverInstance) this.popoverInstance = new CommentPopover(this, this.owner);
        return this.popoverInstance;
    }

    /** Show a thread in the floating card beside its passage (its underline, else the note). */
    showThread(threadId: string, { anchor = null, commentId = '' }: { anchor?: PanelAnchor | null; commentId?: string } = {}): void {
        if (!this.active) return;
        if (!this.inNote) {
            this.host.showInList(threadId, commentId || undefined);
            return;
        }
        const element = anchor && typeof anchor !== 'function' ? anchor : null;
        const fresh = element ? this.underlineAnchor(threadId) : null;
        const target: PanelAnchor = element
            ? Object.assign(() => (element.isConnected ? element.getBoundingClientRect() : fresh?.() ?? null), { ownerDocument: element.ownerDocument })
            : anchor || this.underlineAnchor(threadId);
        this.popover.thread(threadId, { anchor: target, commentId });
    }

    composeFloating(capture: MarginCapture, anchor: PanelAnchor | null): void {
        this.popover.compose(capture, anchor);
    }

    /**
     * Open a thread from elsewhere (the comments list, a link): the note at
     * its passage (a lost passage where it was last seen, flashed), then its
     * margin note expanded, or the floating card; `commentId` flashes.
     */
    async reveal(threadId: string, commentId = ''): Promise<void> {
        if (!this.active) return;
        await this.run(() => this.revealThread(threadId, commentId));
    }

    private async revealThread(threadId: string, commentId: string): Promise<void> {
        await this.store.load();
        const id = threadId || this.store.record(commentId)?.documentId || '';
        const thread = this.store.thread(id);
        const anchor = thread?.root.anchor;
        if (!thread || !anchor) throw new Error('This thread is unavailable.');
        const path = anchor.path;
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) throw new Error(t('The note {path} is unavailable. It may have been moved or deleted.', { path }));
        const whole = anchor.kind === 'document';
        const text = this.textOf(path) ?? (await this.app.vault.cachedRead(file));
        const source = this.sourceOf(thread.root.id, anchor, text);
        const attached = !whole && source.status === 'attached';
        const line = whole ? undefined : attached ? source.line : source.lastLine;
        const leaf = await this.openAt(file, line);
        const view = leaf?.view instanceof MarkdownView ? leaf.view : null;
        if (view && !whole && line !== undefined) {
            if (view.getMode() === 'preview') {
                try {
                    view.previewMode.applyScroll(line);
                } catch {
                    // Not rendered yet.
                }
                if (!attached) void this.flashSections(view, line);
            } else {
                const cm = (view.editor as unknown as { cm?: EditorView }).cm;
                if (cm) {
                    if (attached && source.from !== undefined) {
                        const shift = cm.state.doc.sliceString(0, 1) === '﻿' ? 1 : 0;
                        try {
                            cm.dispatch({ effects: EditorView.scrollIntoView(Math.min(cm.state.doc.length, source.from + shift), { y: 'center' }) });
                        } catch {
                            // Destroyed.
                        }
                    } else {
                        try {
                            flashLines(cm, line);
                        } catch {
                            // Destroyed.
                        }
                    }
                }
            }
        }
        await this.focusThread(thread.root.id, { path, commentId, flash: attached });
    }

    /** A tab showing the note (in the main area first), else the most recent main-area tab, else a new one. */
    private async openAt(file: TFile, line?: number): Promise<WorkspaceLeaf | null> {
        const workspace = this.app.workspace;
        const showing = workspace.getLeavesOfType('markdown').filter((leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path);
        let leaf: WorkspaceLeaf | null = showing.find((item) => item.getRoot() === workspace.rootSplit) ?? showing[0] ?? null;
        if (!leaf) {
            const recent = workspace.getMostRecentLeaf(workspace.rootSplit) ?? workspace.getMostRecentLeaf();
            const type = recent?.view?.getViewType();
            const pinned = Boolean(recent && ((recent as unknown as { pinned?: boolean }).pinned || recent.getViewState().pinned));
            leaf = recent && !pinned && recent.getRoot() === workspace.rootSplit && (type === 'markdown' || type === 'empty') ? recent : workspace.getLeaf('tab');
        }
        try {
            await (leaf as unknown as { loadIfDeferred?(): Promise<void> }).loadIfDeferred?.();
        } catch {
            // Loaded already.
        }
        const already = leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path;
        if (!already) await leaf.openFile(file, { active: true, eState: line !== undefined ? { line } : undefined });
        workspace.setActiveLeaf(leaf, { focus: true });
        try {
            await workspace.revealLeaf(leaf);
        } catch {
            // Shown already.
        }
        if (already && line !== undefined && leaf.view instanceof MarkdownView && leaf.view.getMode() === 'preview') {
            try {
                leaf.view.setEphemeralState({ line });
            } catch {
                // Not ready.
            }
        }
        return leaf;
    }

    /** Flash the rendered sections holding a line of a Reading view (they render as they are scrolled to). */
    private async flashSections(view: MarkdownView, line: number): Promise<void> {
        const win = view.containerEl.ownerDocument.defaultView;
        const started = Date.now();
        while (Date.now() - started < 1000 && this.active) {
            await new Promise<void>((resolve) => nextFrame(win, resolve));
            // Obsidian's sections hold their first and last lines as `start` and `end` ({ line, col, offset }).
            const sections = (view.previewMode as unknown as { renderer?: { sections?: Array<{ el?: HTMLElement; start?: { line?: number }; end?: { line?: number } }> } }).renderer?.sections ?? [];
            const hits = sections.filter((section) => {
                const first = section.start?.line;
                const last = section.end?.line ?? first;
                return section.el?.isConnected && section.el.offsetHeight > 0 && Number.isInteger(first) && (first as number) <= line && (last as number) >= line;
            });
            if (hits.length) {
                for (const section of hits) flashElement(section.el, 'center');
                return;
            }
        }
    }

    /** After a note opened: expand the thread's margin note, or show the floating card. */
    private async focusThread(threadId: string, { path = '', commentId = '', flash = true }: { path?: string; commentId?: string; flash?: boolean } = {}): Promise<void> {
        const rail = await this.railFor(path);
        if (!this.active) return;
        if (flash) this.flashThread(threadId);
        if (rail?.shown && rail.cards.has(threadId) && rail.activate(threadId)) {
            if (commentId) {
                window.setTimeout(() => {
                    const card = rail.cards.get(threadId);
                    if (card?.expanded) card.discussion?.focus(commentId);
                }, 260);
            }
            return;
        }
        this.showThread(threadId, { commentId, anchor: this.underlineAnchor(threadId) });
    }

    /** The active note's margin once it has measured itself (at most 1.5 s), or null. */
    private railFor(path: string): Promise<MarginRail | null> {
        return new Promise((resolve) => {
            let timer: number | null = null;
            const finish = (rail: MarginRail | null) => {
                this.railWaiters.delete(check);
                if (timer !== null) window.clearTimeout(timer);
                resolve(rail);
                return true;
            };
            const check = (): boolean => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!this.active) return finish(null);
                if (view?.file?.path !== path) return false;
                if (!this.settings.margin) return finish(null);
                const rail = this.railOf(view);
                return Boolean(rail && rail.path === path && rail.mode) && finish(rail);
            };
            if (check()) return;
            this.railWaiters.add(check);
            timer = window.setTimeout(() => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                finish(view?.file?.path === path ? this.railOf(view) : null);
            }, SETTLE_MS);
        });
    }

    railChanged(): void {
        for (const check of [...this.railWaiters]) check();
    }

    /** A thread's underline (or the note), as a rectangle that follows it. */
    private underlineAnchor(threadId: string): (() => DOMRect | null) & { ownerDocument: Document } {
        const view = this.activeMarkdown();
        let mark: HTMLElement | null = null;
        const current = () => {
            if (!mark?.isConnected || !(mark.dataset.alphainoTopics || '').split(' ').includes(threadId)) mark = this.markOf(view, threadId);
            return mark || view?.contentEl || null;
        };
        return Object.assign(() => current()?.getBoundingClientRect() ?? null, { ownerDocument: view?.contentEl.ownerDocument ?? document });
    }

    private markOf(view: MarkdownView | null, threadId: string): HTMLElement | null {
        const marks = [
            ...Array.from(view?.contentEl.querySelectorAll<HTMLElement>('.alphaino-comment-underline, .alphaino-comment-point, .alphaino-comment-reading-line') ?? []),
            ...Array.from(view?.containerEl.ownerDocument.querySelectorAll<HTMLElement>('.alphaino-comment-reading-line') ?? []),
        ];
        return marks.find((el) => el.isConnected && (el.dataset.alphainoTopics || '').split(' ').includes(threadId)) ?? null;
    }

    /** A thread being shown flashes: its underline in every editor and its Reading-view bars. */
    flashThread(threadId: string): void {
        if (!this.active || !threadId) return;
        this.flashing = { id: threadId, until: Date.now() + FLASH_MS };
        this.editors?.flash(threadId);
        for (const doc of this.documents()) {
            for (const line of Array.from(doc.body?.querySelectorAll<HTMLElement>('.alphaino-comment-reading-line') ?? [])) {
                if ((line.dataset.alphainoTopics || '').split(' ').includes(threadId)) line.classList.add('is-flash');
            }
        }
        if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
        this.flashTimer = window.setTimeout(() => {
            this.flashTimer = null;
            if (this.active) for (const redraw of this.readingRefresh) redraw();
        }, FLASH_MS + FLASH_SETTLE_MS);
    }

    /** Pointing at a thread elsewhere (the comments list) highlights its passage and note. */
    highlightThread(threadId: string | null): void {
        if (!this.active) return;
        const id = threadId ?? '';
        this.editors?.hover(id);
        for (const rail of this.rails) {
            rail.highlight(id ? [id] : []);
            if (rail.adapter.kind === 'reading') rail.hover(id, Boolean(id));
        }
    }

    // -----------------------------------------------------------------------
    // Change range
    // -----------------------------------------------------------------------

    canChangeRange(threadId: string): boolean {
        const thread = this.store.thread(threadId);
        const anchor = thread?.root.anchor;
        return Boolean(anchor && anchor.kind === 'range' && this.canWrite(threadId));
    }

    startRangeChange(threadId: string, path = ''): boolean {
        if (this.reattaching?.id === threadId) {
            this.cancelRangeChange();
            return false;
        }
        const anchor = this.store.thread(threadId)?.root.anchor;
        path ||= anchor?.path || '';
        if (anchor?.kind === 'document') throw new Error('A comment on the whole note has no range to change.');
        if (!this.canChangeRange(threadId) || !path) throw new Error(NOT_COMMENTABLE);
        this.reattaching = { id: threadId, path };
        this.rangeChanged();
        this.host.notice(t('Select the new passage in the note, then click “Use as the new range”.'));
        return true;
    }

    cancelRangeChange(): void {
        if (!this.reattaching) return;
        this.reattaching = null;
        this.rangeChanged();
    }

    private rangeChanged(): void {
        for (const rail of this.rails) rail.requestSync();
        this.popoverInstance?.refreshRange();
        for (const toolbar of this.toolbars.values()) {
            if (!toolbar.snapshot) continue;
            if (this.pillWanted(toolbar.snapshot.path)) toolbar.show(toolbar.snapshot);
            else toolbar.hide();
        }
        // A selection already made shows (or hides) its pill at once.
        this.editors?.reselect();
        for (const refresh of this.readingRefresh) refresh();
    }

    /** The pill's label while a range change waits on this note. */
    selectionLabel(snapshot: ToolbarSnapshot): string {
        return this.reattaching && (!snapshot?.path || snapshot.path === this.reattaching.path) ? 'Use as the new range' : '';
    }

    /** The second pill: Change range for the thread open on this note. */
    selectionExtra(snapshot: ToolbarSnapshot): ToolbarExtra | null {
        if (this.reattaching || !snapshot?.path || snapshot.refused) return null;
        const id = this.activeThread(snapshot.path);
        return id
            ? {
                  label: 'Change range',
                  activate: () => {
                      this.reattaching = { id, path: snapshot.path };
                  },
              }
            : null;
    }

    /** The thread open on a note: the floating card's, else a margin's expanded note or the one at the cursor. */
    activeThread(path: string): string {
        const able = (id: string) => Boolean(id) && this.canChangeRange(id) && this.store.thread(id)?.root.anchor?.path === path;
        const shown = this.popoverInstance?.topicId ?? '';
        if (able(shown)) return shown;
        for (const rail of this.rails) if (rail.alive && rail.path === path) for (const id of [rail.activeId, rail.cursorTopic]) if (able(id)) return id;
        return '';
    }

    // -----------------------------------------------------------------------
    // Capturing a passage
    // -----------------------------------------------------------------------

    /** Mod+Shift+M: the pill's action, else the editor's selection, else the whole note. */
    commentOnSelection(): void {
        const view = this.activeMarkdown();
        const toolbar = view ? this.toolbars.get(view.contentEl.ownerDocument) : null;
        if (toolbar?.snapshot) {
            toolbar.activate();
            return;
        }
        void this.run(() => this.captureActive(true));
    }

    /** Comment on the whole note open in the active pane. */
    commentOnDocument(): void {
        void this.run(() => this.captureActive(false));
    }

    /** "Show comments in the margin": open it and focus it, or fold it and go back to the text. */
    toggleMargin(): void {
        const view = this.activeMarkdown();
        const rail = view ? this.railOf(view) : null;
        if (rail) rail.toggle();
        else if (!this.settings.margin) this.host.notice(t('Comments in the note are turned off in AlphainO’s settings.'));
    }

    private async captureActive(selection: boolean): Promise<void> {
        const view = this.activeMarkdown();
        if (!view?.file) throw new Error('Open a note to comment on it.');
        if (view.getMode() !== 'preview') return this.captureEditor(view, selection);
        const path = view.file.path;
        const picked = selection ? this.host.readingSelection?.(path) : null;
        if (picked && picked.to > picked.from) {
            if (!this.commentable(path)) throw new Error(NOT_COMMENTABLE);
            const anchor = this.capture(path, picked.text, picked.from, picked.to);
            await this.stageCapture(anchor, { view, kind: 'reading', geometry: view.contentEl });
            return;
        }
        return this.captureDocument(view);
    }

    /** The editor's selection (offsets in its current text), or the whole note when nothing is selected or `selection` is false. */
    async captureEditor(view: MarkdownView, selection = true): Promise<void> {
        const file = view?.file;
        const editor = view?.editor;
        const raw = editor?.getValue();
        if (!file || !editor || typeof raw !== 'string') throw new Error('Open a Markdown editor first.');
        const from = selection ? editor.posToOffset(editor.getCursor('from')) : 0;
        const to = selection ? editor.posToOffset(editor.getCursor('to')) : 0;
        const doc = view.contentEl.ownerDocument;
        const range = doc.getSelection();
        // The card goes beside the selection when it is the editor's (a command run from the sidebar has none there).
        const selected = range?.rangeCount && view.contentEl.contains(range.getRangeAt(0).startContainer) ? range.getRangeAt(0).cloneRange() : null;
        const rect = selected ? Object.assign(() => selected.getBoundingClientRect(), { ownerDocument: doc }) : null;
        const plainOffset = (offset: number) => normalized(raw.slice(0, offset)).length;
        await this.captureOffsets(view, raw, plainOffset(from), plainOffset(to), rect, { file, path: file.path });
    }

    /** A passage of an editor's text, unless the note or the editor's text changed since it was selected. */
    async captureOffsets(view: MarkdownView, raw: string, from: number, to: number, geometry: PanelAnchor | null, expected: { file: TFile; path: string }): Promise<void> {
        const { file, path } = expected;
        const same = () => this.active && view.file === file && file.path === path && this.app.vault.getAbstractFileByPath(path) === file;
        if (!same() || view.editor?.getValue() !== raw) throw new Error(CHANGED);
        if (!this.commentable(path)) throw new Error(NOT_COMMENTABLE);
        const anchor = this.capture(path, raw, from, to);
        await this.stageCapture(anchor, { view, kind: 'editor', ref: from + (raw.startsWith('﻿') ? 1 : 0), geometry });
    }

    /** The whole note of a view. */
    async captureDocument(view: MarkdownView): Promise<void> {
        const file = view?.file;
        if (!file) throw new Error('Open a note to comment on it.');
        const path = file.path;
        if (!this.commentable(path)) throw new Error(NOT_COMMENTABLE);
        const raw = view.getMode() === 'source' ? view.editor.getValue() : await this.app.vault.cachedRead(file);
        if (view.file !== file || file.path !== path) throw new Error(CHANGED);
        const anchor = this.capture(path, raw, 0, 0);
        await this.stageCapture(anchor, { view, kind: 'reading', geometry: view.contentEl });
    }

    /** Part of a Reading-view section, already mapped exactly to the saved text. */
    async captureReading(path: string, snapshot: Snapshot, from: number, to: number, geometry: PanelAnchor, container: HTMLElement | null): Promise<void> {
        const entry = this.snapshots.get(path);
        if (!this.active || !entry || entry !== snapshot) throw new Error(CHANGED);
        if (!this.commentable(path)) throw new Error(NOT_COMMENTABLE);
        const anchor = this.capture(path, entry.raw, from, to);
        await this.stageCapture(anchor, { kind: 'reading', element: container, ref: container ? { element: container } : null, geometry });
    }

    /** A whole Reading-view section's source ("Comment on this passage"). */
    async capturePassage(path: string, info: SectionInfo, geometry: HTMLElement | null = null, expectedFile: TFile | null = null): Promise<void> {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || !this.commentable(path) || (expectedFile && expectedFile !== file)) throw new Error(NOT_COMMENTABLE);
        const raw = await this.app.vault.read(file);
        const text = normalized(raw);
        const lines = text.split('\n');
        if (text !== normalized(info.text) || !Number.isInteger(info.lineStart) || !Number.isInteger(info.lineEnd) || info.lineStart < 0 || info.lineEnd < info.lineStart || info.lineEnd >= lines.length) {
            throw new Error('Rendered passage is stale. Reopen the note before commenting.');
        }
        const from = lines.slice(0, info.lineStart).reduce((sum, line) => sum + line.length + 1, 0);
        const to = from + lines.slice(info.lineStart, info.lineEnd + 1).join('\n').length;
        if (!this.active || file.path !== path) throw new Error(CHANGED);
        const anchor = this.capture(path, raw, from, to);
        const element = geometry && typeof geometry.getBoundingClientRect === 'function' && geometry.ownerDocument ? geometry : null;
        await this.stageCapture(anchor, { kind: 'reading', element, ref: element ? { element } : null, geometry });
    }

    /** The anchor of `from`–`to` (normalized offsets) in a note's raw text; `from === to` anchors the whole note. */
    private capture(path: string, raw: string, from: number, to: number): CommentAnchor {
        const text = normalized(raw);
        if (to - from > MAX_QUOTE) throw new Error('This passage is too long to keep as a comment range.');
        if (from !== to && !text.slice(from, to).trim()) throw new Error('Select some text to comment on.');
        const anchor = captureAnchor(path, raw, { from, to });
        this.captureTexts.set(anchor, text);
        return anchor;
    }

    /**
     * A captured passage waits for its comment: a pending Change range takes
     * it as the thread's new passage; otherwise a draft note in a shown margin
     * of that view, else the floating card beside the passage.
     */
    async stageCapture(
        anchor: CommentAnchor,
        { view = null, kind = 'editor', element = null, ref = null, geometry = null }: { view?: MarkdownView | null; kind?: 'editor' | 'reading'; element?: HTMLElement | null; ref?: RailRef | null; geometry?: PanelAnchor | null } = {},
    ): Promise<void> {
        const reattach = this.reattaching;
        const file = view?.file ?? this.fileOf(anchor.path);
        if (reattach && reattach.path === anchor.path) {
            if (anchor.kind !== 'range') throw new Error('Select the new passage first.');
            this.reattaching = null;
            try {
                await this.postCapture({ anchor }, '', reattach.id);
            } finally {
                this.rangeChanged();
            }
            this.editors?.forget(reattach.id);
            await this.reveal(reattach.id);
            return;
        }
        if (!this.inNote) {
            this.host.composeInList({ anchor });
            return;
        }
        const capture: MarginCapture = { anchor, file };
        for (const rail of this.rails) {
            if (!rail.shown || rail.adapter.kind !== kind || !(element ? rail.contains(element) : rail.adapter.source() === view)) continue;
            if (rail.compose(capture, ref)) return;
        }
        this.popover.compose(capture, geometry || element || view?.contentEl || null);
    }

    private fileOf(path: string): TFile | null {
        const file = this.app.vault.getAbstractFileByPath(path);
        return file instanceof TFile ? file : null;
    }

    // -----------------------------------------------------------------------
    // Reading view
    // -----------------------------------------------------------------------

    addSection(entry: SectionEntry): void {
        let sections = this.sections.get(entry.path);
        if (!sections) {
            sections = new Set();
            this.sections.set(entry.path, sections);
        }
        sections.add(entry);
        this.sectionsVersion += 1;
        this.placeReading(entry.path);
    }

    removeSection(entry: SectionEntry): void {
        // A section's path follows its note; until the rename is seen, it is listed under the note's old path.
        let path = entry.path;
        let sections = this.sections.get(path);
        if (!sections?.has(entry)) {
            for (const [listed, set] of this.sections) {
                if (!set.has(entry)) continue;
                path = listed;
                sections = set;
                break;
            }
        }
        if (!sections?.delete(entry)) return;
        if (!sections.size) this.sections.delete(path);
        this.sectionsVersion += 1;
        this.placeReading(entry.path);
    }

    /** Reading margins of a note place their notes again once its sections settle (one frame). */
    private placeReading(path: string): void {
        this.placeQueue.add(path);
        if (this.placeFrame) return;
        this.placeFrame = nextFrame(this.mainWindow(), () => {
            this.placeFrame = null;
            const paths = new Set(this.placeQueue);
            this.placeQueue.clear();
            if (this.active) for (const rail of this.rails) if (rail.adapter.kind === 'reading' && paths.has(rail.path)) rail.place();
        });
    }

    // -----------------------------------------------------------------------
    // Pills, margins and bubbles per view
    // -----------------------------------------------------------------------

    toolbar(doc: Document): SelectionToolbar {
        const known = this.toolbars.get(doc);
        if (known && !known.disposed) return known;
        this.dropToolbar(doc);
        const lifetime = new Component();
        this.owner.addChild(lifetime);
        const toolbar = new SelectionToolbar(doc, this, lifetime);
        this.toolbars.set(doc, toolbar);
        this.toolbarLifetimes.set(doc, lifetime);
        return toolbar;
    }

    private dropToolbar(doc: Document): void {
        this.toolbars.get(doc)?.dispose();
        this.toolbars.delete(doc);
        const lifetime = this.toolbarLifetimes.get(doc);
        this.toolbarLifetimes.delete(doc);
        if (lifetime) this.owner.removeChild(lifetime);
    }

    private windowClosed(doc: Document | undefined): void {
        if (!doc) return;
        this.readingMarks.get(doc)?.dispose();
        this.dropToolbar(doc);
    }

    /** The margin of a view (its editor's, or its Reading view's), or null. */
    railOf(view: MarkdownView): MarginRail | null {
        const kind = view.getMode() === 'preview' ? 'reading' : 'editor';
        for (const rail of this.rails) if (rail.alive && rail.adapter.kind === kind && rail.adapter.source() === view) return rail;
        return null;
    }

    private railShown(view: MarkdownView): boolean {
        return Boolean(this.railOf(view)?.shown);
    }

    syncBubbles(): void {
        if (this.active) for (const [view, entry] of this.bubbles) this.syncBubble(view, entry);
    }

    private syncBubble(view: MarkdownView, entry: Bubble): void {
        entry.button.hidden = this.railShown(view);
        if (entry.button.hidden || entry.counted) return;
        const count = this.store.threadsOn(entry.path).filter((thread) => !thread.root.resolved).length;
        entry.counted = true;
        setButtonLabel(entry.button, t('Comments ({count})', { count }));
    }

    private commentsChanged(): void {
        this.revision += 1;
        this.commentsDirty = true;
        this.scheduleViews();
    }

    private scheduleViews(): void {
        if (!this.active || !this.viewsStarted || this.viewsFrame) return;
        this.viewsFrame = nextFrame(this.mainWindow(), () => {
            this.viewsFrame = null;
            this.updateViews();
        });
    }

    private cancelViewsFrame(): void {
        const cancel = this.viewsFrame;
        this.viewsFrame = null;
        cancel?.();
    }

    /** Bring every view up to date: the notes' saved text, Reading margins, editors, bubbles. */
    private updateViews(): void {
        if (!this.active) return;
        this.cancelViewsFrame();
        const leaves = this.app.workspace.getLeavesOfType('markdown');
        const views: MarkdownView[] = [];
        const docs = new Set<string>();
        for (const leaf of leaves) {
            const view = leaf.view;
            if (!(view instanceof MarkdownView)) continue;
            views.push(view);
            const path = view.file?.path;
            if (path && this.commentable(path)) docs.add(path);
        }
        const all = this.commentsDirty;
        this.commentsDirty = false;
        const reread = [...docs].filter((path) => !this.snapshots.has(path) || this.contentDirty.has(path));
        this.contentDirty.clear();
        for (const path of [...this.snapshots.keys()]) if (!docs.has(path)) this.snapshots.delete(path);
        const dirty = all ? new Set(docs) : new Set(reread);
        this.readingRails.sync(docs, dirty);
        if (all) {
            this.editors?.refresh();
            for (const rail of this.rails) rail.requestSync();
            for (const redraw of this.readingRefresh) redraw();
        }
        this.reviveReadingViews(views, docs);
        const current = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (this.lastMarkdown && !views.includes(this.lastMarkdown)) this.lastMarkdown = null;
        if (current?.file) this.lastMarkdown = current;
        // The "Comments (n)" bubble belongs to in-note comments: it stands in for a margin that cannot show.
        const bubbles = this.inNote;
        for (const [view, entry] of this.bubbles) {
            if (bubbles && views.includes(view) && docs.has(view.file?.path ?? '') && view.file?.path === entry.path) continue;
            entry.button.remove();
            entry.host.classList.remove('alphaino-comments-source');
            this.bubbles.delete(view);
        }
        for (const view of bubbles ? views : []) {
            const path = view.file?.path;
            if (!path || !docs.has(path)) continue;
            let entry = this.bubbles.get(view);
            if (!entry) {
                const host = view.contentEl;
                host.classList.add('alphaino-comments-source');
                const button = kitButton(host, { label: t('Comments ({count})', { count: 0 }), icon: 'message-square', onClick: () => void this.run(() => this.openList(path)) });
                button.classList.add('alphaino-comments-bubble');
                button.dataset.action = 'open-comments';
                entry = { path, host, button, counted: false };
                this.bubbles.set(view, entry);
            }
            if (dirty.has(path)) entry.counted = false;
            this.syncBubble(view, entry);
        }
        if (reread.length) void this.updateSnapshots(reread);
    }

    /** Read the saved text of notes that changed (or just opened), then place their threads again. */
    private async updateSnapshots(paths: string[]): Promise<void> {
        const changed = new Set<string>();
        await Promise.all(
            paths.map(async (path) => {
                const file = this.fileOf(path);
                if (!file) return;
                let raw: string;
                try {
                    raw = await this.app.vault.read(file);
                } catch {
                    return;
                }
                if (!this.active || file.path !== path) return;
                const old = this.snapshots.get(path);
                if (old && old.raw === raw && old.file === file) return;
                this.snapshots.set(path, { raw, text: normalized(raw), file });
                changed.add(path);
            }),
        );
        if (!this.active || !changed.size) return;
        this.editors?.refresh(changed);
        for (const redraw of this.readingRefresh) redraw();
        for (const rail of this.rails) if (rail.adapter.kind === 'reading' && changed.has(rail.path)) rail.requestSync();
        this.reviveReadingViews(
            this.app.workspace
                .getLeavesOfType('markdown')
                .map((leaf) => leaf.view)
                .filter((view): view is MarkdownView => view instanceof MarkdownView),
            changed,
        );
    }

    /** A Reading view rendered before its note took comments has no sections registered: render it once more. */
    private reviveReadingViews(views: MarkdownView[], docs: Set<string>): void {
        for (const view of views) {
            const path = view.file?.path;
            if (!path || !docs.has(path) || view.getMode() !== 'preview') continue;
            const shown = (view.containerEl as HTMLElement & { isShown?(): boolean }).isShown?.() ?? true;
            if (!shown) continue;
            const version = view.file?.stat.mtime ?? 0;
            const sections = this.sections.get(path);
            if (sections && [...sections].some((entry) => entry.el.isConnected && view.contentEl.contains(entry.el))) {
                this.revivedViews.set(view, version);
                continue;
            }
            if (this.revivedViews.get(view) === version) continue;
            this.revivedViews.set(view, version);
            try {
                view.previewMode.rerender(true);
            } catch {
                // Not rendered yet.
            }
        }
    }

    private renamed(file: TAbstractFile, oldPath: string): void {
        if (!this.active || !(file instanceof TFile) || oldPath === file.path) return;
        const text = this.composeDrafts.get(oldPath);
        if (text !== undefined) {
            this.composeDrafts.delete(oldPath);
            if (!this.composeDrafts.has(file.path)) this.composeDrafts.set(file.path, text);
        }
        const snapshot = this.snapshots.get(oldPath);
        if (snapshot) {
            this.snapshots.delete(oldPath);
            this.snapshots.set(file.path, snapshot);
        }
        // Obsidian keeps a renamed note's rendered sections; their path follows the note, so they are listed under it.
        const sections = this.sections.get(oldPath);
        if (sections) {
            for (const entry of [...sections]) {
                if (entry.path === oldPath) continue;
                sections.delete(entry);
                let listed = this.sections.get(entry.path);
                if (!listed) this.sections.set(entry.path, (listed = new Set()));
                listed.add(entry);
            }
            if (!sections.size) this.sections.delete(oldPath);
            this.sectionsVersion += 1;
            this.placeReading(file.path);
        }
        this.scheduleViews();
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    private mainWindow(): Window | null {
        return this.app.workspace.containerEl?.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);
    }

    private documents(): Set<Document> {
        const docs = new Set<Document>();
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            const doc = leaf.view?.containerEl?.ownerDocument;
            if (doc) docs.add(doc);
        }
        return docs;
    }

    /** The note the user works in: the active Markdown view, else the one last active, else the most recent in the main area. */
    private activeMarkdown(): MarkdownView | null {
        const active = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (active) return active;
        if (this.lastMarkdown?.file && this.lastMarkdown.containerEl.isConnected) return this.lastMarkdown;
        const leaf = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
        return leaf?.view instanceof MarkdownView ? leaf.view : null;
    }

    /** Whether a draft or a send is in progress anywhere (a reload would lose it). */
    hasUnsavedWork(): boolean {
        if (!this.active) return false;
        for (const rail of this.rails) if (rail.draft && (rail.draft.busy || rail.draft.editor.getValue().trim())) return true;
        return Boolean(this.popoverInstance?.holdsWork);
    }
}
