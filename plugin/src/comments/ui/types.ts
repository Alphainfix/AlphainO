/**
 * What the comment surfaces (threads, margin notes, the floating card, the
 * selection pill, the editor marks) need from the plugin: the counterpart of
 * the Orbit Comments plugin object those views call, for one user.
 */
import type { App, Component } from 'obsidian';
import type { CommentAnchor } from '../anchor';
import type { CommentActor, CommentRecord } from '../journal';
import type { CommentStore } from '../store';

/** Orbit Comments' settings (per vault here: data.json syncs). */
export interface CommentSettings {
    /**
     * In-note comments: notes beside the text in Live Preview, Source mode and Reading view, the pill beside a
     * selection, floating cards and Reading view's "Comment on this passage". Off by default: threads are written
     * and read in the sidebar list, and a click on an underline shows its thread there.
     */
    margin: boolean;
    /** Fold the margin to markers at the right edge while it is not in use. */
    marginAutoFold: boolean;
    /** 220–400 px. */
    marginWidth: number;
    /** Keep resolved threads as notes (the margin header's Unresolved / All). */
    showResolved: boolean;
    /** The comments list in the sidebar: which threads and in what order. */
    listFilter: 'open' | 'resolved' | 'all';
    listSort: 'position' | 'recent';
}

export const MARGIN_WIDTH = Object.freeze({ min: 220, max: 400, step: 10 });

export const DEFAULT_COMMENT_SETTINGS: CommentSettings = Object.freeze({
    // In-note comments (the margin, the selection pill, floating cards) are a switch, off until turned on
    // (the owner, 11-30): by default threads live in the sidebar list.
    margin: false,
    marginAutoFold: true,
    marginWidth: 280,
    showResolved: false,
    listFilter: 'open',
    listSort: 'position',
}) as CommentSettings;

/** Each missing or invalid value falls back to its default (Orbit's settingsFrom). */
export function commentSettingsFrom(data: unknown): CommentSettings {
    const source = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    const width = source.marginWidth;
    return {
        margin: typeof source.margin === 'boolean' ? source.margin : DEFAULT_COMMENT_SETTINGS.margin,
        marginAutoFold: typeof source.marginAutoFold === 'boolean' ? source.marginAutoFold : DEFAULT_COMMENT_SETTINGS.marginAutoFold,
        marginWidth: Number.isInteger(width) && (width as number) >= MARGIN_WIDTH.min && (width as number) <= MARGIN_WIDTH.max ? (width as number) : DEFAULT_COMMENT_SETTINGS.marginWidth,
        showResolved: typeof source.showResolved === 'boolean' ? source.showResolved : DEFAULT_COMMENT_SETTINGS.showResolved,
        listFilter: source.listFilter === 'resolved' || source.listFilter === 'all' ? source.listFilter : 'open',
        listSort: source.listSort === 'recent' ? 'recent' : 'position',
    };
}

/** A thread's state in its views: the composer's text and what is open, kept while Obsidian runs. */
export interface DiscussionDraft {
    text: string;
    open: boolean;
    toggled?: boolean;
    /** The comment being answered ('' = the thread). */
    parentId: string;
    compose?: boolean;
    editId?: string;
    editText?: string;
    /** The text the comment being edited had when editing began. */
    editOriginal?: string;
    /** Unsaved edits of other comments of the thread, kept while another is edited. */
    editDrafts?: Record<string, string>;
    confirm?: { id: string } | null;
    folded?: boolean;
    /** Roots whose folded replies were shown. */
    replies?: string[];
    /** Comments shown in full (past the six-line clamp). */
    unclamped?: string[];
}

/** What a thread view needs. */
export interface CommentsHost {
    readonly app: App;
    readonly store: CommentStore;
    /** Who the interface writes as: the user. */
    readonly actor: CommentActor;
    /** Per thread (`document:<thread id>`), kept while Obsidian runs. */
    readonly drafts: Map<string, DiscussionDraft>;
    /** Whether the thread's note can take comments now (it exists and is not in an excluded folder). */
    canWrite(threadId: string): boolean;
    /** The note a thread's links resolve against. */
    pathOf(threadId: string): string;
    /** Ask AlphainO about a thread (the chat gets its passage and comment). */
    askAbout?(threadId: string): void;
    /** Open the note at a thread's passage and show the thread there. */
    reveal?(threadId: string, commentId?: string): void;
}

/** A passage (or whole note) about to be commented on. */
export interface CommentCapture {
    anchor: CommentAnchor;
}

/** Owner of a view's rendering resources. */
export type Owner = Component;

/**
 * Where a thread's passage is in a note's current text (Orbit's topic.source):
 * attached (with offsets; `deleted` when only a point is left), ambiguous
 * (the passage appears more than once) or detached (not found). `lastLine`
 * is where it was last seen, for placing a lost thread.
 */
export interface ThreadSource {
    status: 'attached' | 'detached' | 'ambiguous';
    from?: number;
    to?: number;
    /** Zero-based line of `from`. */
    line?: number;
    exact?: boolean;
    deleted?: boolean;
    /** The passage as it reads now. */
    quote?: string;
    lastLine?: number;
}

/** A thread as the margin, the floating card and the editor marks see it (Orbit's document topic). */
export interface ThreadTopic {
    /** The thread's id: its first comment's id. */
    id: string;
    /** Its first comment (it may be deleted while replies remain). */
    root: CommentRecord;
    /** Every comment of the thread, root first, deleted ones included. */
    comments: CommentRecord[];
    resolved: boolean;
    anchor: CommentAnchor;
    /** On the whole note rather than a passage. */
    whole: boolean;
    source: ThreadSource;
}

/** Something the floating card can be placed beside: an element, or a function giving the current rectangle. */
export type PanelAnchor = HTMLElement | ((() => DOMRect | { left: number; right: number; top: number; bottom: number } | null) & { ownerDocument?: Document });

/** A rendered Reading-view section: its element and the source lines it came from (getSectionInfo). */
export interface ReadingSection {
    el: HTMLElement;
    path: string;
    info: { text: string; lineStart: number; lineEnd: number };
}

/**
 * What the margin, the floating card, the selection pill, the editor marks and
 * the Reading view need from the plugin: Orbit Comments' plugin object, for one
 * user. Implemented by `CommentsController` (src/comments/controller.ts).
 */
export interface CommentsUIHost extends CommentsHost {
    readonly settings: CommentSettings;
    updateSettings(patch: Partial<CommentSettings>): void;
    /** New-comment drafts kept per note path while Obsidian runs (Escape or Cancel keeps the text). */
    readonly composeDrafts: Map<string, string>;
    /**
     * The threads on a note with their places in `text` (the editor's text, or
     * the saved note's; null when unknown: every range thread is then detached):
     * live threads, resolved ones included, plus threads whose deletion the user
     * can still undo in place.
     */
    topics(path: string, text: string | null): ThreadTopic[];
    /** The newest of the user's deletions among `ids` still undoable in place, or null. */
    pendingUndo(ids: string[]): { id: string; mode: 'soft' | 'receipt'; until: number } | null;
    /** Undo the user's deletion of a comment (soft delete or receipt). */
    undo(id: string): Promise<void>;
    /** Run an action a click started; a failure shows as a notice. Returns whether it succeeded. */
    run(action: () => unknown): Promise<boolean>;
    /** Write a new thread on a captured passage, or (reattachId) move that thread to it. */
    postCapture(capture: CommentCapture, text: string, reattachId?: string): Promise<{ id: string }>;
    /** Display Markdown of a captured passage: whole Markdown spans, as it renders in the note. */
    passageMarkdown(anchor: CommentAnchor): string;
    /** Open the sidebar's comment list (the counterpart of Orbit's "Show all comments on the Board"). */
    openList(path?: string): Promise<void>;
    /** Show a thread in the floating card beside its passage (no margin, a narrow pane, or the margin turned off). */
    showThread(threadId: string, options?: { anchor?: PanelAnchor | null; commentId?: string }): void;
    /** The thread waiting for its new passage (Change range), or null. */
    reattaching: { id: string; path: string } | null;
    /** Start (or, called again for the same thread, cancel) choosing a thread's new passage. */
    startRangeChange(threadId: string, path?: string): boolean;
    cancelRangeChange(): void;
    /** Whether a thread's passage can be chosen again (a range thread on a writable note). */
    canChangeRange(threadId: string): boolean;
    /** Whether a note takes comments: Markdown, not in an excluded folder, not in AlphainO's data folder. */
    commentable(path: string): boolean;
    /** The saved text of an open note, as last read (Reading view alignment and capture), or null. */
    snapshot(path: string): { text: string } | null;
    /** Rendered Reading-view sections registered for a note. */
    readingSections(path: string): ReadingSection[];
    /** Above zero while a margin glides the text column (Reading underlines pause). */
    pauseMarks: number;
    /** Redraws of the Reading-view underlines. */
    readonly readingRefresh: Set<() => void>;
    /** A thread being shown flashes until this time. */
    flashing: { id: string; until: number } | null;
}
