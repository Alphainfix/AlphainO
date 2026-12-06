/**
 * One comment thread, drawn as Orbit Comments draws every discussion
 * (discussion.js): one grid for every row (an avatar column, then the name
 * line, the text, reactions and actions), replies indented one avatar column
 * per level up to two levels, deeper ones naming the comment they answer.
 *
 * A thread reads from the top: folded, its first comments show (three in the
 * sidebar) and the rest wait under "Show N more replies". Each comment shows
 * its author's avatar and name, the time, "Edited", and its first six lines
 * with Show more; pointing at it (or keyboard focus) shows Like, Dislike,
 * Reply, Edit and More actions (⋯: Copy, Delete, Delete permanently). Its
 * text can be selected and copied (Mod+C, or right-click → Copy, as in the
 * chat); ⋯ → Copy takes the whole comment as written. Reply and
 * Resolve (Reopen) sit side by side under the thread. The composer is
 * Obsidian's own editor, built only when it is first shown: building one for
 * every thread on screen was most of the time a long comment list took to
 * draw. Delete needs no confirmation: for about 8 s the
 * row says Deleted · Undo, then a comment that still has replies stays as a
 * muted "This comment was deleted" placeholder and one without disappears.
 * Delete permanently asks inline first and hides the comment with its replies
 * (a deletion receipt; Undo removes it). Only replying or commenting opens the
 * composer; Send or Mod+Enter posts, Cancel or Escape closes it and keeps the
 * text.
 *
 * Differences from Orbit, for one user: no members, mentions, conflicts or
 * team checks; the user may also delete the assistant's and Claude's comments
 * (never edit them), and resolve any thread.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { Component, Menu, Scope } from 'obsidian';
import { copyText } from '../../clipboard';
import { t } from '../../i18n';
import { UNDO_MS, recentDeletion, wasEdited, type CommentRecord, type ReactionValue } from '../journal';
import { createLiveEditor, type LiveEditor } from './liveEditor';
import { liveMarkdown } from './render';
import { agentChips, onAgentStatus } from './agentStatus';
import { excerpt, flashElement, icon, iconButton, kitButton, language, named, node, personHue, personLabel, relativeTime, renderPerson, setButtonLabel, submitShortcut, textButton, timeNode } from './dom';
import type { CommentsHost, DiscussionDraft } from './types';

const MAX_DEPTH = 2;
export type FoldStyle = 'summary' | 'link' | 'none';
const FOLD_STYLES: FoldStyle[] = ['summary', 'link', 'none'];

export interface DiscussionOptions {
    host: CommentsHost;
    owner: Component;
    threadId: string;
    initiallyOpen?: boolean;
    /** Keep the composer open (a host that has nothing else to offer). */
    showComposer?: boolean;
    /** false: start unfolded (the thread can still fold, unless `foldStyle` is 'none'). */
    collapsed?: boolean;
    /** How many comments, from the top, a folded thread shows. */
    peek?: number;
    foldStyle?: FoldStyle;
    placeholder?: string;
    /** The thread opened or closed (hosts that frame it follow). */
    onToggle?: (open: boolean) => void;
    focusCommentId?: string;
}

export interface DiscussionHandle {
    (): void;
    root: HTMLElement;
    refresh(): void;
    open(options?: { focus?: boolean; scroll?: boolean; reply?: string }): void;
    close(): void;
    reply(id: string): void;
    /** Show one comment (unfold what hides it, scroll, flash); without an id, focus the composer. */
    focus(commentId?: string): boolean;
    compose(): void;
    fold(folded: boolean): void;
    readonly isOpen: boolean;
    readonly isFolded: boolean;
    readonly count: number;
    /** A composer or edit form has focus (or text is being composed). */
    readonly editing: boolean;
    readonly composing: boolean;
}

/** While focus is inside `el`, Escape reaches its own handler instead of closing a surrounding dialog. */
function escapeScope(host: CommentsHost, el: HTMLElement): () => void {
    const keymap = (host.app as unknown as { keymap?: { pushScope?(scope: Scope): void; popScope?(scope: Scope): void } }).keymap;
    if (typeof keymap?.pushScope !== 'function') return () => {};
    let scope: Scope;
    let pushed = false;
    try {
        scope = new Scope(host.app.scope);
        scope.register([], 'Escape', () => true);
    } catch {
        return () => {};
    }
    const pop = () => {
        if (!pushed) return;
        pushed = false;
        try {
            keymap.popScope?.(scope);
        } catch {
            // Already removed.
        }
    };
    el.addEventListener('focusin', () => {
        if (pushed) return;
        try {
            keymap.pushScope?.(scope);
            pushed = true;
        } catch {
            // Keep the defaults.
        }
    });
    el.addEventListener('focusout', (event) => {
        if (!event.relatedTarget || !el.contains(event.relatedTarget as Node)) pop();
    });
    return pop;
}

/** Owner actions behind ⋯: Obsidian's menu, opened under the button. */
function openMenu(button: HTMLElement, entries: Array<{ title: string; icon?: string; warning?: boolean; disabled?: boolean; action: () => void }>): void {
    const menu = new Menu();
    for (const entry of entries) {
        menu.addItem((item) => {
            item.setTitle(t(entry.title));
            if (entry.icon) item.setIcon(entry.icon);
            if (entry.warning) item.setWarning(true);
            if (entry.disabled) item.setDisabled(true);
            item.onClick(() => {
                if (!entry.disabled) entry.action();
            });
        });
    }
    const box = button.getBoundingClientRect();
    menu.showAtPosition({ x: box.left, y: box.bottom + 4 }, button.ownerDocument);
}

/** Undo rows end at their deadline; one timer per store then has every view settle (placeholder or gone). */
const settleTimers = new WeakMap<object, { until: number; timer: number }>();
function settleAt(host: CommentsHost, until: number): void {
    if (!Number.isFinite(until)) return;
    const current = settleTimers.get(host.store);
    if (current && current.until <= until) return;
    if (current) window.clearTimeout(current.timer);
    const timer = window.setTimeout(() => {
        if (settleTimers.get(host.store)?.timer === timer) settleTimers.delete(host.store);
        host.store.notify();
    }, Math.max(0, until - Date.now()) + 80);
    settleTimers.set(host.store, { until, timer });
}

/** Moves a node, keeping focus and IME composition where the browser can (Element.moveBefore). */
function moveNode(parent: HTMLElement, child: HTMLElement): void {
    const move = (parent as unknown as { moveBefore?: (node: Node, before: Node | null) => void }).moveBefore;
    try {
        if (typeof move === 'function' && child.isConnected && parent.isConnected && child.ownerDocument === parent.ownerDocument) {
            move.call(parent, child, null);
            return;
        }
    } catch {
        // Fall back to a plain insertion.
    }
    parent.appendChild(child);
}

type RowKind = 'live' | 'undo' | 'deleted' | 'purged';
interface Entry {
    record: CommentRecord;
    depth: number;
    parent: CommentRecord | null;
    kind: RowKind;
}

/** A comment longer than this many lines shows only these, with Show more. */
export const CLAMP_LINES = 6;
/** Drawn as one box when lines are counted: math, pictures and media (what is inside them is not lines of text). */
const BOXED = 'mjx-container, .katex, math, svg, img, video, iframe, canvas, .math-block';

interface ClampPlan {
    open: boolean;
    /** px from the top of the text where it is cut; null: short enough to show whole; undefined: not laid out. */
    cut: number | null | undefined;
}

/**
 * Where to cut a rendered comment so it shows its first `lines` lines: halfway between the bottom of the last
 * line shown and the top of the next, so no line is cut through. Lines are read from the layout: pieces of
 * text, and boxes (math, pictures) on the same visual line, merge when they overlap by at least half the smaller
 * one; a box more than two lines tall counts as as many lines as it is tall. Only reads layout.
 */
export function clampCut(text: HTMLElement, lines = CLAMP_LINES): number | null | undefined {
    if (!text.isConnected || !text.getClientRects().length) return undefined;
    const doc = text.ownerDocument;
    const frame = text.getBoundingClientRect();
    let lineHeight = Number.NaN;
    try {
        const style = doc.defaultView?.getComputedStyle(text);
        lineHeight = parseFloat(style?.lineHeight ?? '');
        if (!Number.isFinite(lineHeight)) lineHeight = parseFloat(style?.fontSize ?? '') * 1.5;
    } catch {
        // Counted from the pieces alone.
    }
    const rows: Array<{ top: number; bottom: number }> = [];
    const add = (top: number, bottom: number) => {
        // Never more than a few lines are kept (counting stops past the cut), so each piece can look at all of them.
        for (let i = rows.length - 1; i >= 0; i -= 1) {
            const row = rows[i];
            const overlap = Math.min(row.bottom, bottom) - Math.max(row.top, top);
            if (overlap >= Math.min(row.bottom - row.top, bottom - top) / 2) {
                row.top = Math.min(row.top, top);
                row.bottom = Math.max(row.bottom, bottom);
                return;
            }
        }
        let at = rows.length;
        while (at > 0 && rows[at - 1].top > top) at -= 1;
        rows.splice(at, 0, { top, bottom });
    };
    const addBox = (top: number, bottom: number) => {
        const height = bottom - top;
        if (!(lineHeight > 0) || height <= lineHeight * 2) {
            add(top, bottom);
            return;
        }
        const count = Math.round(height / lineHeight);
        for (let i = 0; i < count; i += 1) add(top + (height * i) / count, top + (height * (i + 1)) / count);
    };
    // Enough lines to know where the last one shown ends and the next begins.
    const enough = () => rows.length > lines + 1;
    const range = doc.createRange();
    const collect = (parent: Node): boolean => {
        for (let child = parent.firstChild; child; child = child.nextSibling) {
            if (child.nodeType === 3) {
                if (!child.nodeValue?.trim()) continue;
                range.selectNodeContents(child);
                for (const rect of Array.from(range.getClientRects())) {
                    if (rect.width > 0 && rect.height > 0) add(rect.top, rect.bottom);
                    if (enough()) break;
                }
            } else if (child.nodeType === 1) {
                const el = child as Element;
                if (el.matches(BOXED)) {
                    const rect = el.getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) addBox(rect.top, rect.bottom);
                } else if (collect(el)) {
                    return true;
                }
            }
            if (enough()) return true;
        }
        return false;
    };
    collect(text);
    range.detach?.();
    if (rows.length <= lines) return null;
    // A host that scales the panel (an opening popover) scales the rects too; max-height is in layout pixels.
    const scale = text.offsetHeight > 0 && frame.height > 0 ? frame.height / text.offsetHeight : 1;
    const cut = ((rows[lines - 1].bottom + rows[lines].top) / 2 - frame.top) / (scale || 1);
    return cut > 0 ? Math.ceil(cut) : null;
}

export function renderDiscussion(parent: HTMLElement, options: DiscussionOptions): DiscussionHandle {
    const { host, owner, threadId } = options;
    const { store, actor } = host;
    const peek = Number.isInteger(options.peek) && (options.peek as number) >= 0 ? (options.peek as number) : 1;
    const foldStyle: FoldStyle = options.foldStyle && FOLD_STYLES.includes(options.foldStyle) ? options.foldStyle : 'summary';
    const foldedByDefault = options.collapsed !== false;
    const key = `document:${threadId}`;
    if (!host.drafts.has(key)) host.drafts.set(key, { text: '', open: false, parentId: '' });
    const draft = host.drafts.get(key) as DiscussionDraft;
    const doc = parent.ownerDocument;
    const component = new Component();
    owner.addChild(component);
    let alive = true;
    let busy = false;
    let expanded = Boolean(draft.toggled ? draft.open : draft.open || options.initiallyOpen);
    let actionError = '';
    let rowError: { id: string; message: string } | null = null;
    let count = 0;
    let signature = '';
    let commentsOwner: Component | null = null;
    let editOwner: Component | null = null;
    let editEditor: LiveEditor | null = null;
    let editForm: HTMLElement | null = null;
    let editError: HTMLElement | null = null;
    let pendingRebuild = false;
    // A rebuild put off for text selected in the thread waits for the selection to go (selectionchange).
    let awaitingSelection = false;
    let focusWanted = false;
    let lastEditor: LiveEditor | null = null;
    let watching = false;
    let times: Array<[HTMLTimeElement, string]> = [];
    let clamps: Array<[HTMLElement, HTMLButtonElement, string]> = [];
    let measureTimer: number | null = null;
    // Comments shown last time: one a receipt hid a moment ago keeps an Undo row where it was.
    let lastShown = new Map<string, CommentRecord>();
    let confirmBox: HTMLElement | null = null;
    let releaseConfirm = () => {};
    let focusAfter: { kind: 'undo' | 'confirm' | 'more'; id?: string } | null = null;
    const rows = new Map<string, HTMLElement>();
    // Rendered comment texts, kept across rebuilds of the rows so Markdown and math are not drawn again (Orbit's bodies).
    const bodies = new Map<string, { text: string; el: HTMLElement; more: HTMLButtonElement; owner: Component }>();
    const articles = new Map<string, HTMLElement>();
    const undoButtons = new Map<string, HTMLButtonElement>();
    const moreButtons = new Map<string, HTMLButtonElement>();

    const root = node(parent, 'section', 'alphaino-discussion');
    const toggle = kitButton(root, { icon: 'message-square', variant: 'quiet', size: 'small' });
    toggle.classList.add('alphaino-discussion-toggle');
    const badge = node(toggle, 'span', 'alphaino-ui-btn-label alphaino-discussion-count');
    const body = node(root, 'div', 'alphaino-discussion-body');
    const status = node(body, 'p', 'alphaino-discussion-status');
    status.setAttribute('role', 'status');
    const fold = node(body, 'button', 'alphaino-discussion-fold');
    fold.type = 'button';
    fold.hidden = true;
    const thread = node(body, 'div', 'alphaino-discussion-thread');
    // A conversation reads from the top, so "Show N more" sits under the comments it continues;
    // the summary style stays a header line above them.
    if (foldStyle !== 'summary') body.insertBefore(fold, thread.nextSibling);
    const empty = node(body, 'p', 'alphaino-discussion-empty', 'No comments yet.');
    empty.hidden = true;
    // Reply and Resolve sit side by side under the thread, where they are easy to reach.
    const footerRow = node(body, 'div', 'alphaino-discussion-foot');
    const start = node(footerRow, 'button', 'alphaino-ui-btn mod-quiet mod-small alphaino-discussion-start');
    start.type = 'button';
    icon(node(start, 'span', 'alphaino-discussion-start-icon'), 'message-square-plus');
    const startLabel = node(start, 'span', '');
    const resolveButton = node(footerRow, 'button', 'alphaino-ui-btn mod-quiet mod-small alphaino-discussion-resolve');
    resolveButton.type = 'button';
    resolveButton.hidden = true;
    const resolveIcon = node(resolveButton, 'span', 'alphaino-discussion-resolve-icon');
    const resolveLabel = node(resolveButton, 'span', '');
    const slot = node(body, 'div', 'alphaino-discussion-compose-slot');
    // The composer is a row of the same grid: the writer's avatar, then everything else in the body column.
    const editorBox = node(slot, 'div', 'alphaino-discussion-editor');
    const editorAvatar = node(editorBox, 'div', 'alphaino-discussion-avatar');
    renderPerson(editorAvatar, actor);
    const editorMain = node(editorBox, 'div', 'alphaino-discussion-editor-main');
    const context = node(editorMain, 'div', 'alphaino-discussion-context');
    const contextText = node(context, 'span', '');
    iconButton(context, 'x', 'Cancel reply', () => {
        stopReply();
        composer.focus();
    });

    const sourcePath = () => host.pathOf(threadId);
    const markdown = (text: string, target: HTMLElement, renderOwner: Component) => liveMarkdown(host.app, renderOwner, target, sourcePath).update(text);
    // The composer is Obsidian's own editor, which is costly to build: it is made the first time it is shown
    // (Reply, a draft, a host that keeps it open), not for every thread on screen.
    let composerEditor: LiveEditor | null = null;
    function makeComposer(): LiveEditor {
        if (composerEditor) return composerEditor;
        composerEditor = createLiveEditor(host.app, editorMain, {
            owner: component,
            value: draft.text || '',
            sourcePath,
            placeholder: options.placeholder || t('Comment… (Markdown and math supported)'),
            className: 'alphaino-discussion-live',
            onChange: (text) => {
                draft.text = text;
                updateComposer();
            },
            onSubmit: () => submit(),
            onEscape: () => cancelCompose(),
        });
        editorMain.insertBefore(composerEditor.el, footer);
        return composerEditor;
    }
    /** The composer as the rest of the thread uses it: until it is made there is nothing to read, move or lay out. */
    const composer = {
        get composing(): boolean {
            return Boolean(composerEditor?.composing);
        },
        getValue: (): string => (composerEditor ? composerEditor.getValue() : draft.text || ''),
        setValue: (value: string): void => composerEditor?.setValue(value),
        hasFocus: (): boolean => Boolean(composerEditor?.hasFocus()),
        layout: (): void => composerEditor?.layout(),
        focus: (): void => makeComposer().focus(),
    };
    const footer = node(editorMain, 'div', 'alphaino-discussion-submit');
    node(footer, 'span', 'alphaino-discussion-hint').textContent = submitShortcut();
    const cancel = textButton(footer, 'Cancel', 'mod-quiet mod-small alphaino-discussion-cancel');
    const post = textButton(footer, 'Send', 'mod-primary mod-small alphaino-discussion-post');
    named(post, t('Send ({shortcut})', { shortcut: submitShortcut() }));
    const error = node(editorMain, 'p', 'alphaino-discussion-error');
    error.setAttribute('role', 'alert');

    const records = () => store.threadRecords(threadId);
    const available = () => Boolean(store.thread(threadId)) && host.canWrite(threadId);
    const resolvedTopic = () => Boolean(store.record(threadId)?.resolved);

    /** `row` scopes an error to the comment that caused it; otherwise it shows at the composer. */
    async function write(callback: () => Promise<unknown>, row = '', { topic = true }: { topic?: boolean } = {}): Promise<boolean> {
        if (busy || !alive) return false;
        actionError = '';
        rowError = null;
        busy = true;
        refresh();
        try {
            await store.load();
            if (topic && !available()) throw new Error(t('This thread is unavailable or read-only. Your draft is kept.'));
            await callback();
            signature = '';
            return true;
        } catch (failure) {
            const message = failure instanceof Error && failure.message ? failure.message : t(row ? 'The action failed. Refresh and try again.' : 'Could not save the comment. Your draft is kept.');
            if (row) rowError = { id: row, message: t(message) };
            else actionError = t(message);
            return false;
        } finally {
            busy = false;
            if (alive) refresh();
        }
    }

    function submit(): void {
        if (!alive) return;
        updateComposer();
        if (post.disabled) return;
        void write(async () => {
            const text = draft.text || '';
            const parentId = draft.parentId || '';
            if (!text.trim()) throw new Error('Enter a comment first.');
            if (parentId) {
                const target = store.record(parentId);
                if (!target || target.deleted) throw new Error('The reply target is unavailable. Your draft is kept.');
            }
            await store.reply({ actor, threadId, parentId: parentId || undefined, text });
            if (draft.text === text) {
                draft.text = '';
                if (alive) composer.setValue('');
            }
            if (draft.parentId === parentId) draft.parentId = '';
            // The composer closes after a post; focus moves to the control that opens it again.
            draft.compose = false;
            focusWanted = false;
            if (alive) {
                window.setTimeout(() => {
                    if (alive && !start.hidden && !body.hidden && (doc.activeElement === doc.body || !doc.activeElement)) start.focus({ preventScroll: true });
                }, 0);
            }
        });
    }
    post.addEventListener('click', submit);
    cancel.addEventListener('click', () => cancelCompose());

    function startReply(record: CommentRecord): void {
        draft.parentId = record.id;
        expanded = true;
        draft.open = true;
        actionError = '';
        refresh();
        composer.layout();
        composer.focus();
    }
    function stopReply(): void {
        draft.parentId = '';
        refresh();
    }
    /** Escape and Cancel close the composer; the text stays as a draft for the next reply or comment. */
    function cancelCompose(): void {
        if (options.showComposer && !draft.parentId) {
            setOpen(false);
            if (toggle.isConnected && !toggle.hidden) toggle.focus({ preventScroll: true });
            return;
        }
        draft.compose = false;
        draft.parentId = '';
        actionError = '';
        focusWanted = false;
        refresh();
        if (!start.hidden) start.focus({ preventScroll: true });
    }
    function openComposer(): void {
        draft.compose = true;
        expanded = true;
        draft.open = true;
        refresh();
        composer.layout();
        composer.focus();
    }
    /** The one composer moves under the comment being answered, or back to the thread's end. */
    function placeComposer(): void {
        const target = (draft.parentId && rows.get(draft.parentId)) || slot;
        if (editorBox.parentNode === target) return;
        const focused = composer.hasFocus();
        moveNode(target, editorBox);
        if (focused && !composer.hasFocus()) composer.focus();
    }
    /** Rebuilding the rows would replace a form the user works in; wait until focus leaves it. */
    function editingInThread(): boolean {
        const active = doc.activeElement;
        const replying = Boolean(draft.parentId) && thread.contains(editorBox) && (editorBox.contains(active) || composer.hasFocus() || composer.composing);
        // This view's edit form, also when another view has since moved the thread's edit to another comment.
        const editing = Boolean(editEditor) && (Boolean(editForm?.contains(active)) || Boolean(editEditor?.hasFocus()) || Boolean(editEditor?.composing));
        const confirming = Boolean(draft.confirm) && Boolean(confirmBox?.contains(active));
        return replying || editing || confirming;
    }
    /** Text selected in the thread, to copy it: rebuilding the rows would drop the selection too. */
    function selectingInThread(): boolean {
        const selection = doc.getSelection();
        return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(thread));
    }
    /** A click elsewhere ends a selection without moving the focus, so the put-off rebuild listens for the selection. */
    function awaitSelection(on: boolean): void {
        if (on === awaitingSelection) return;
        awaitingSelection = on;
        if (on) doc.addEventListener('selectionchange', selectionMoved);
        else doc.removeEventListener('selectionchange', selectionMoved);
    }
    function selectionMoved(): void {
        if (alive && pendingRebuild && selectingInThread()) return;
        awaitSelection(false);
        // A form in use still holds the rebuild; leaving it (focusout) brings it.
        if (alive && pendingRebuild && !editingInThread()) refresh();
    }

    /** This view's edit form goes at once (the rows are not rebuilt while a form has the focus). */
    function closeEditForm(): void {
        if (lastEditor && lastEditor === editEditor) lastEditor = null;
        if (editOwner) component.removeChild(editOwner);
        editOwner = null;
        editEditor = null;
        editForm?.remove();
        editForm = null;
        editError = null;
    }

    /**
     * The thread's draft names the comment being edited (`editId`), and every view of the thread shares it. A
     * view keeps its form until it is drawn again, so two views can hold forms for different comments: each
     * form saves its own text, and only the form of the comment being edited writes the draft's edit fields.
     */
    function editComment(row: HTMLElement, record: CommentRecord): void {
        const form = (editForm = node(row, 'div', 'alphaino-discussion-edit'));
        if (editOwner) component.removeChild(editOwner);
        editOwner = new Component();
        component.addChild(editOwner);
        const editingHere = () => draft.editId === record.id;
        /** The edit of this comment is over: the draft lets go of it (unless another view moved on to another comment), and the form goes. */
        const finish = () => {
            if (draft.editDrafts) delete draft.editDrafts[record.id];
            if (editingHere()) {
                draft.editId = '';
                draft.editText = '';
                draft.editOriginal = '';
            }
            if (editEditor === formEditor) closeEditForm();
        };
        const cancelEdit = () => {
            finish();
            signature = '';
            actionError = '';
            refresh();
        };
        const save = () => {
            if (saveButton.disabled) return;
            void write(async () => {
                const current = store.record(record.id);
                if (!current || current.owner !== actor) throw new Error('Only the comment owner can edit it.');
                const saved = formEditor.getValue();
                if (!saved.trim()) throw new Error('Enter comment text.');
                await store.edit({ actor, id: current.id, text: saved });
                // Typed on during the save: the form stays open with the newer text.
                if (formEditor.getValue() === saved) finish();
            }, '');
        };
        const formEditor = createLiveEditor(host.app, form, {
            owner: editOwner,
            value: draft.editText ?? '',
            sourcePath,
            className: 'alphaino-discussion-live',
            onChange: (text) => {
                draft.editDrafts = draft.editDrafts ?? {};
                if (text !== record.text) draft.editDrafts[record.id] = text;
                else delete draft.editDrafts[record.id];
                if (editingHere()) draft.editText = text;
            },
            onSubmit: save,
            onEscape: cancelEdit,
        });
        editEditor = formEditor;
        const buttons = node(form, 'div', 'alphaino-discussion-submit');
        textButton(buttons, 'Cancel', 'mod-quiet mod-small', cancelEdit);
        const saveButton = textButton(buttons, 'Save comment', 'mod-primary mod-small', save);
        saveButton.disabled = busy || !available() || record.owner !== actor;
        editError = node(form, 'p', 'alphaino-discussion-error');
        editError.setAttribute('role', 'alert');
    }

    /** Reaction totals are small pills under the text (click to toggle your own); the hover bar adds one. */
    function reactions(main: HTMLElement, tools: HTMLElement | null, record: CommentRecord): void {
        const summary = store.reactions(record.id, actor);
        const disabled = busy || !available();
        const pills = node(main, 'div', 'alphaino-discussion-reactions');
        const react = (value: ReactionValue) => () => {
            void write(async () => {
                await store.react({ actor, commentId: record.id, value: summary.own === value ? 'neutral' : value });
            }, record.id);
        };
        for (const [value, iconName, label] of [['like', 'thumbs-up', 'Like'], ['dislike', 'thumbs-down', 'Dislike']] as const) {
            if (tools) {
                const quick = iconButton(tools, iconName, label, react(value), 'alphaino-discussion-action alphaino-comment-reaction');
                quick.setAttribute('aria-pressed', String(summary.own === value));
                quick.disabled = disabled;
            }
            const total = summary[value];
            if (!total) continue;
            const pill = kitButton(pills, { icon: iconName, label: String(total), size: 'small', tooltip: `${t(label)} · ${total}`, pressed: summary.own === value, disabled, onClick: react(value) });
            pill.classList.add('alphaino-discussion-reaction');
            pill.classList.toggle('is-own', summary.own === value);
        }
        if (!pills.children.length) pills.remove();
    }

    function softDelete(record: CommentRecord): void {
        void write(async () => {
            await store.setDeleted({ actor, id: record.id, deleted: true });
            if (draft.parentId === record.id) draft.parentId = '';
            if (draft.editId === record.id) {
                draft.editId = '';
                draft.editText = '';
            }
        }, record.id).then((done) => {
            if (done) settleFocus(record.id);
        });
    }
    /** Restores a soft delete (an Undo row or a placeholder's Restore) or removes the user's own receipt. */
    function restoreComment(record: CommentRecord, mode: 'soft' | 'receipt'): void {
        void write(
            async () => {
                if (mode === 'soft') await store.setDeleted({ actor, id: record.id, deleted: false });
                else await store.undoDeletion({ actor, id: record.id });
            },
            record.id,
            { topic: mode !== 'receipt' },
        ).then((done) => {
            if (!done) return;
            focusAfter = { kind: 'more', id: record.id };
            if (alive) applyFocus();
        });
    }
    /** Full deletion after the inline confirmation: a receipt hides the comment, its replies and their reactions. */
    function purgeComment(record: CommentRecord): void {
        void write(async () => {
            await store.purge({ actor, id: record.id });
            draft.confirm = null;
            const gone = (id: string | undefined) => Boolean(id) && !store.record(id as string);
            if (gone(draft.parentId)) draft.parentId = '';
            if (gone(draft.editId)) {
                draft.editId = '';
                draft.editText = '';
            }
        }, record.id).then((done) => {
            if (done) settleFocus(record.id);
        });
    }
    /** After a deletion, focus moves to the row's Undo, else to the control that starts a comment. */
    function settleFocus(id: string): void {
        focusAfter = { kind: 'undo', id };
        if (alive) applyFocus();
    }
    function applyFocus(): void {
        const target = focusAfter;
        focusAfter = null;
        if (!target || !alive) return;
        const el =
            target.kind === 'undo' ? undoButtons.get(target.id ?? '')
            : target.kind === 'confirm' ? confirmBox?.querySelector<HTMLElement>('.alphaino-discussion-confirm-cancel')
            : moreButtons.get(target.id ?? '');
        const fallback = !start.hidden && !body.hidden ? start : toggle;
        try {
            (el && el.isConnected ? el : fallback).focus({ preventScroll: true });
        } catch {
            // Detached.
        }
    }
    function openConfirm(record: CommentRecord): void {
        draft.confirm = { id: record.id };
        rowError = null;
        signature = '';
        focusAfter = { kind: 'confirm' };
        refresh();
        applyFocus();
    }
    function closeConfirm(id: string): void {
        draft.confirm = null;
        signature = '';
        focusAfter = { kind: 'more', id };
        refresh();
        applyFocus();
    }
    /** The inline confirmation says what disappears; Cancel has the focus and Escape cancels. */
    function confirmPanel(main: HTMLElement, record: CommentRecord, replies: number): void {
        const box = (confirmBox = node(main, 'div', 'alphaino-discussion-confirm'));
        box.setAttribute('role', 'group');
        const question = replies
            ? t(replies === 1 ? 'Delete this comment and its reply?' : 'Delete this comment and its {count} replies?', { count: replies })
            : t('Delete this comment?');
        named(box, question);
        node(box, 'p', 'alphaino-discussion-confirm-title').textContent = question;
        node(box, 'p', 'alphaino-discussion-confirm-text', replies ? 'They disappear from every view. The records stay in the comments folder, and Undo brings them back.' : 'It disappears from every view. The record stays in the comments folder, and Undo brings it back.');
        const buttons = node(box, 'div', 'alphaino-discussion-submit');
        textButton(buttons, 'Cancel', 'mod-quiet mod-small alphaino-discussion-confirm-cancel', () => closeConfirm(record.id));
        const remove = textButton(buttons, 'Delete permanently', 'mod-danger mod-small alphaino-discussion-confirm-delete', () => purgeComment(record));
        remove.disabled = busy;
        remove.setAttribute('aria-busy', String(busy));
        box.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeConfirm(record.id);
            }
        });
        releaseConfirm = escapeScope(host, box);
    }

    /**
     * A comment longer than CLAMP_LINES lines shows its first CLAMP_LINES, cut between that line and the next;
     * Show more reveals the rest. `measure` only reads (so every comment is measured in one layout), `applyClamp` only writes.
     */
    function measure(text: HTMLElement, id: string): ClampPlan | null {
        if (!alive || !text.isConnected) return null;
        return { open: (draft.unclamped ?? []).includes(id), cut: clampCut(text) };
    }
    function applyClamp(text: HTMLElement, more: HTMLButtonElement, plan: ClampPlan | null): void {
        // Not laid out (a closed thread): keep what it had until it is measured again.
        if (!plan || plan.cut === undefined) return;
        const long = plan.cut !== null;
        const clamped = long && !plan.open;
        text.classList.toggle('alphaino-ui-clamp', clamped);
        text.style.maxHeight = clamped ? `${plan.cut}px` : '';
        more.hidden = !long;
        setButtonLabel(more, t(plan.open ? 'Show less' : 'Show more'));
        more.setAttribute('aria-expanded', String(plan.open));
    }
    function scheduleMeasure(): void {
        if (measureTimer !== null || !alive) return;
        measureTimer = window.setTimeout(() => {
            measureTimer = null;
            if (!alive) return;
            const plans = clamps.map(([text, , id]) => measure(text, id));
            clamps.forEach(([text, more], index) => applyClamp(text, more, plans[index]));
        }, 30);
    }
    const ResizeObserverClass = doc.defaultView?.ResizeObserver;
    const resizes = ResizeObserverClass ? new ResizeObserverClass(() => scheduleMeasure()) : null;

    const isFolded = () => foldStyle !== 'none' && (draft.folded ?? foldedByDefault);
    function renderFold(folded: boolean, order: Entry[], hiddenCount: number): void {
        fold.replaceChildren();
        fold.className = `alphaino-discussion-fold is-${foldStyle}`;
        fold.setAttribute('aria-expanded', String(!folded));
        if (foldStyle === 'link') {
            fold.textContent = folded ? t(hiddenCount === 1 ? 'Show 1 more reply' : 'Show {count} more replies', { count: hiddenCount }) : t('Show less');
            return;
        }
        // The chevron sits in the avatar column; the summary starts where comment bodies start.
        icon(node(fold, 'span', 'alphaino-discussion-fold-icon'), folded ? 'chevron-right' : 'chevron-down');
        const line = node(fold, 'span', 'alphaino-discussion-fold-main');
        const byTime = [...order].sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt));
        if (folded) {
            const people = node(line, 'span', 'alphaino-discussion-people');
            for (const login of [...new Set([...byTime].reverse().map((entry) => entry.record.owner).filter(Boolean))].slice(0, 3)) renderPerson(people, login);
        }
        node(line, 'span', 'alphaino-discussion-fold-count').textContent = t('{count} comments', { count: order.length });
        if (!folded) return;
        node(line, 'span', 'alphaino-discussion-excerpt').textContent = excerpt(order[0]?.record.text ?? '');
        const last = byTime[byTime.length - 1]?.record.createdAt ?? '';
        if (Number.isFinite(Date.parse(last))) times.push([timeNode(line, last, 'alphaino-discussion-time'), last]);
    }

    /** Own deletions still undoable in place, by comment id; comments a receipt hid since last time come back as ghosts. */
    function pendingUndo(list: CommentRecord[]): { undo: Map<string, { mode: 'soft' | 'receipt'; until: number }>; ghosts: CommentRecord[] } {
        const now = Date.now();
        const undo = new Map<string, { mode: 'soft' | 'receipt'; until: number }>();
        const present = new Set(list.map((record) => record.id));
        const ghosts: CommentRecord[] = [];
        for (const record of list) {
            const found = recentDeletion(record, null, actor, now);
            if (found) undo.set(record.id, found);
        }
        for (const [id, previous] of lastShown) {
            if (present.has(id)) continue;
            const hidden = store.hidden(id);
            const found = recentDeletion(null, hidden, actor, now);
            if (!found) continue;
            // Only the topmost comment of one deletion gets a row.
            const parentRecord = lastShown.get(previous.parentId);
            if (parentRecord && !present.has(parentRecord.id) && store.hidden(parentRecord.id)?.receipt === found.receipt) continue;
            undo.set(id, found);
            ghosts.push(previous);
        }
        for (const found of undo.values()) settleAt(host, found.until);
        return { undo, ghosts };
    }

    function bodyFor(id: string, text: string): { text: string; el: HTMLElement; more: HTMLButtonElement; owner: Component } {
        const known = bodies.get(id);
        if (known && known.text === text) return known;
        if (known) dropBody(id);
        const holder = doc.createElement('div');
        const el = node(holder, 'div', 'alphaino-discussion-text alphaino-ui-markdown');
        const more = kitButton(holder, { label: t('Show more'), variant: 'link' });
        more.classList.add('alphaino-discussion-more-text');
        more.hidden = true;
        more.addEventListener('click', () => {
            const open = new Set(draft.unclamped ?? []);
            if (open.has(id)) open.delete(id);
            else open.add(id);
            draft.unclamped = [...open];
            applyClamp(el, more, measure(el, id));
        });
        const renderOwner = new Component();
        component.addChild(renderOwner);
        const entry = { text, el, more, owner: renderOwner };
        bodies.set(id, entry);
        void markdown(text, el, renderOwner).then(
            () => {
                const rendered = el.firstElementChild;
                if (rendered && resizes) resizes.observe(rendered);
                scheduleMeasure();
            },
            () => {},
        );
        return entry;
    }
    function dropBody(id: string): void {
        const entry = bodies.get(id);
        if (!entry) return;
        bodies.delete(id);
        component.removeChild(entry.owner);
        entry.el.remove();
        entry.more.remove();
    }

    function renderComments(list: CommentRecord[]): void {
        const folded = isFolded();
        const { undo, ghosts } = pendingUndo(list);
        const writable = available();
        const reactionState = list.map((record) => {
            const summary = store.reactions(record.id, actor);
            return [summary.like, summary.dislike, summary.own];
        });
        const next = JSON.stringify([
            list.map((record) => [record.id, record.heads, record.deleted, record.resolved]),
            ghosts.map((record) => record.id),
            [...undo.keys()],
            sourcePath(),
            reactionState,
            // Where each ask to an agent is (Settings → Agents): a new state redraws the row.
            list.map((record) => agentChips(record).map((chip) => [chip.label, chip.tone, chip.tooltip])),
            writable,
            draft.editId,
            draft.confirm,
            busy,
            folded,
            rowError,
            language(),
        ]);
        if (next === signature) {
            placeComposer();
            return;
        }
        const selecting = selectingInThread();
        if (selecting || editingInThread()) {
            pendingRebuild = true;
            if (selecting) awaitSelection(true);
            return;
        }
        pendingRebuild = false;
        awaitSelection(false);
        signature = next;
        if (thread.contains(editorBox)) moveNode(slot, editorBox);
        if (lastEditor && lastEditor === editEditor) lastEditor = null;
        if (commentsOwner) component.removeChild(commentsOwner);
        if (editOwner) component.removeChild(editOwner);
        editOwner = null;
        editEditor = null;
        editForm = null;
        editError = null;
        releaseConfirm();
        releaseConfirm = () => {};
        confirmBox = null;
        commentsOwner = new Component();
        component.addChild(commentsOwner);
        resizes?.disconnect();
        thread.replaceChildren();
        rows.clear();
        articles.clear();
        undoButtons.clear();
        moreButtons.clear();
        times = [];
        clamps = [];
        const purgedIds = new Set(ghosts.map((record) => record.id));
        const all = [...list, ...ghosts];
        const byId = new Map(all.map((record) => [record.id, record]));
        // A conversation reads in time order.
        all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const children = new Map<string, CommentRecord[]>();
        for (const record of all) {
            const parentId = byId.has(record.parentId) && record.parentId !== record.id ? record.parentId : '';
            if (!children.has(parentId)) children.set(parentId, []);
            (children.get(parentId) as CommentRecord[]).push(record);
        }
        const kindOf = (record: CommentRecord): RowKind => (undo.has(record.id) ? 'undo' : purgedIds.has(record.id) ? 'purged' : record.deleted ? 'deleted' : 'live');
        // A deleted comment stays as a placeholder only while something under it is still shown (post-order, cycle-safe).
        const visible = new Set<string>();
        const visited = new Set<string>();
        for (const first of all) {
            const stack: Array<[CommentRecord, boolean]> = [[first, false]];
            while (stack.length) {
                const [record, exit] = stack.pop() as [CommentRecord, boolean];
                if (exit) {
                    if (['live', 'undo'].includes(kindOf(record)) || (children.get(record.id) ?? []).some((child) => visible.has(child.id))) visible.add(record.id);
                    continue;
                }
                if (visited.has(record.id)) continue;
                visited.add(record.id);
                stack.push([record, true]);
                for (const child of children.get(record.id) ?? []) if (!visited.has(child.id)) stack.push([child, false]);
            }
        }
        // Display order: depth-first, cycle-safe; replies stay nested under a placeholder at their own depth.
        const order: Entry[] = [];
        const seen = new Set<string>();
        const walk = (first: CommentRecord[]) => {
            const pending: Array<[CommentRecord, number, CommentRecord | null]> = first.map((record) => [record, 0, null] as [CommentRecord, number, CommentRecord | null]).reverse();
            while (pending.length) {
                const [record, depth, parentRecord] = pending.pop() as [CommentRecord, number, CommentRecord | null];
                if (seen.has(record.id)) continue;
                seen.add(record.id);
                if (!visible.has(record.id)) continue;
                order.push({ record, depth, parent: parentRecord, kind: kindOf(record) });
                pending.push(...(children.get(record.id) ?? []).map((child) => [child, depth + 1, record] as [CommentRecord, number, CommentRecord | null]).reverse());
            }
        };
        walk(children.get('') ?? []);
        for (const record of all) if (!seen.has(record.id)) walk([record]);
        // A conversation reads from the top. Folded, its first `peek` live comments stay visible with whatever sits
        // between them (placeholders, undo rows), and the rest fold under them behind one control. A comment being
        // answered, edited or confirmed for deletion is never hidden.
        const live = order.filter((entry) => entry.kind === 'live');
        const pinned = new Set([draft.parentId, draft.editId, draft.confirm?.id].filter(Boolean) as string[]);
        const shownLive = Math.max(peek, 1);
        const lastKept = live[shownLive - 1];
        const kept = new Set(order.slice(0, lastKept ? order.indexOf(lastKept) + 1 : order.length).map((entry) => entry.record.id));
        const foldable = foldStyle !== 'none' && live.length > shownLive;
        const foldedNow = foldable && folded && order.every((entry) => !pinned.has(entry.record.id) || kept.has(entry.record.id));
        fold.hidden = !foldable;
        root.classList.toggle('is-folded', foldedNow);
        if (foldable) renderFold(foldedNow, live, live.length - shownLive);
        // Live replies of a comment (the thread's first comment takes its whole thread): what a full deletion takes along.
        const liveReplies = (record: CommentRecord): number => {
            if (record.id === threadId) return list.filter((item) => item.id !== record.id && !item.deleted).length;
            let total = 0;
            const stack = [...(children.get(record.id) ?? [])];
            const counted = new Set([record.id]);
            while (stack.length) {
                const item = stack.pop() as CommentRecord;
                if (counted.has(item.id)) continue;
                counted.add(item.id);
                if (kindOf(item) === 'live') total += 1;
                stack.push(...(children.get(item.id) ?? []));
            }
            return total;
        };
        const shown = new Map<string, CommentRecord>();
        const usedBodies = new Set<string>();
        for (const entry of order) {
            const { record, depth, parent: parentRecord, kind } = entry;
            if (kind !== 'purged') shown.set(record.id, record);
            // The user's own comments, and (their vault) the assistant's and Claude's for deleting.
            const own = record.owner === actor;
            const mayDelete = own || actor === 'user';
            const placeholderRow = kind !== 'live';
            const row = node(thread, 'article', 'alphaino-discussion-comment');
            row.dataset.commentId = record.id;
            articles.set(record.id, row);
            row.classList.toggle('is-reply', depth > 0);
            row.classList.toggle('is-deep', depth > MAX_DEPTH);
            row.classList.toggle('is-placeholder', placeholderRow);
            row.classList.toggle('is-undo', kind === 'undo');
            row.classList.toggle('is-resolved', !placeholderRow && !record.parentId && record.resolved);
            row.style.setProperty('--discussion-depth', String(Math.min(depth, MAX_DEPTH)));
            row.hidden = kind !== 'undo' && foldedNow && !kept.has(record.id);
            const avatar = node(row, 'div', 'alphaino-discussion-avatar');
            const main = node(row, 'div', 'alphaino-discussion-main');
            if (placeholderRow) {
                // Deleted: a neutral avatar and one muted line; no name, text, reactions or reply.
                node(avatar, 'span', 'alphaino-discussion-ghost').setAttribute('aria-hidden', 'true');
                const line = node(main, 'div', 'alphaino-discussion-meta alphaino-discussion-deleted');
                if (kind === 'undo') {
                    node(line, 'span', 'alphaino-discussion-deleted-text', 'Deleted');
                    node(line, 'span', 'alphaino-discussion-separator').textContent = '·';
                    const mode = undo.get(record.id)?.mode ?? 'soft';
                    const restore = kitButton(line, { label: t('Undo'), variant: 'link', size: 'small', disabled: busy, onClick: () => restoreComment(record, mode) });
                    restore.classList.add('alphaino-discussion-undo');
                    undoButtons.set(record.id, restore);
                } else {
                    node(line, 'span', 'alphaino-discussion-deleted-text', 'This comment was deleted');
                }
                // A placeholder can be restored, or deleted for good with the replies it keeps.
                if (kind === 'deleted' && mayDelete) {
                    const tools = node(row, 'div', 'alphaino-discussion-actions');
                    const more = iconButton(tools, 'more-horizontal', 'More actions', () =>
                        openMenu(more, [
                            { title: 'Restore', icon: 'rotate-ccw', disabled: busy || !writable, action: () => restoreComment(record, 'soft') },
                            { title: 'Delete permanently', icon: 'trash-2', warning: true, disabled: busy || !writable, action: () => openConfirm(record) },
                        ]),
                        'alphaino-discussion-action',
                    );
                    more.setAttribute('aria-haspopup', 'menu');
                    moreButtons.set(record.id, more);
                }
                if (draft.confirm?.id === record.id && mayDelete) confirmPanel(main, record, liveReplies(record));
            } else {
                row.style.setProperty('--alphaino-person-hue', String(personHue(record.owner)));
                renderPerson(avatar, record.owner);
                rows.set(record.id, main);
                const meta = node(main, 'div', 'alphaino-discussion-meta');
                node(meta, 'span', 'alphaino-discussion-author-name').textContent = personLabel(record.owner);
                // Deeper answers name the comment they answer.
                if (depth > 0 && parentRecord) {
                    node(meta, 'span', 'alphaino-discussion-reply-to').textContent = `↳ ${kindOf(parentRecord) === 'live' ? personLabel(parentRecord.owner) : t('Deleted comment')}`;
                }
                if (Number.isFinite(Date.parse(record.createdAt))) times.push([timeNode(meta, record.createdAt, 'alphaino-discussion-time'), record.createdAt]);
                if (wasEdited(record)) node(meta, 'span', 'alphaino-discussion-edited', 'Edited');
                if (!record.parentId && record.resolved) {
                    const chip = node(meta, 'span', 'alphaino-ui-chip alphaino-discussion-badge', 'Resolved');
                    chip.dataset.tone = 'green';
                }
                // An ask to an agent: where it is (sent, queued, answered…).
                for (const agentChip of agentChips(record)) {
                    const chip = node(meta, 'span', 'alphaino-ui-chip alphaino-discussion-badge alphaino-discussion-agent');
                    chip.textContent = agentChip.label;
                    chip.dataset.tone = agentChip.tone;
                    chip.setAttribute('aria-label', agentChip.tooltip);
                }
                const tools = node(row, 'div', 'alphaino-discussion-actions');
                const editing = own && draft.editId === record.id;
                if (!editing) {
                    const shown = bodyFor(record.id, record.text);
                    main.appendChild(shown.el);
                    main.appendChild(shown.more);
                    usedBodies.add(record.id);
                    clamps.push([shown.el, shown.more, record.id]);
                }
                reactions(main, tools, record);
                const origin = (() => {
                    let item: CommentRecord | undefined = record;
                    const visitedIds = new Set<string>();
                    while (item?.parentId && byId.has(item.parentId) && !visitedIds.has(item.id)) {
                        visitedIds.add(item.id);
                        item = byId.get(item.parentId);
                    }
                    return item;
                })();
                const replyButton = iconButton(tools, 'reply', 'Reply', () => startReply(record), 'alphaino-discussion-action');
                replyButton.disabled = busy || !writable || Boolean(origin?.resolved);
                if (own) {
                    const edit = iconButton(
                        tools,
                        'pencil',
                        'Edit',
                        () => {
                            if (draft.editId === record.id) {
                                editEditor?.focus();
                                return;
                            }
                            // An edit left half-done on another comment keeps its text for when it is opened again.
                            if (draft.editId && draft.editText !== (draft.editOriginal ?? '')) draft.editDrafts = { ...(draft.editDrafts ?? {}), [draft.editId]: draft.editText ?? '' };
                            const original = record.text || '';
                            const kept = draft.editDrafts?.[record.id];
                            draft.editId = record.id;
                            draft.editOriginal = original;
                            draft.editText = kept !== undefined ? kept : original;
                            signature = '';
                            actionError = '';
                            refresh();
                            editEditor?.focus();
                        },
                        'alphaino-discussion-action',
                    );
                    edit.disabled = busy || !writable;
                }
                // Resolve and Reopen live under the thread, beside Reply (the footer row).
                // ⋯: Ask AlphainO (on a thread's first comment), Copy, Delete (soft; replies stay under a placeholder) and,
                // on a thread's first comment or a comment with replies, Delete permanently (inline confirmation).
                const replies = liveReplies(record);
                const entries: Array<{ title: string; icon?: string; warning?: boolean; disabled?: boolean; action: () => void }> = [];
                if (!record.parentId && host.askAbout) entries.push({ title: 'Ask AlphainO about this', icon: 'alphaino-panda', action: () => host.askAbout?.(threadId) });
                // The whole comment as written (its Markdown); a selection is copied with Mod+C or right-click → Copy.
                entries.push({ title: 'Copy', icon: 'copy', action: () => copyText(record.text, doc) });
                if (mayDelete) {
                    entries.push({ title: 'Delete', icon: 'trash', disabled: busy || !writable, action: () => softDelete(record) });
                    if (!record.parentId || replies) entries.push({ title: 'Delete permanently', icon: 'trash-2', warning: true, disabled: busy || !writable, action: () => openConfirm(record) });
                }
                if (entries.length) {
                    const more = iconButton(tools, 'more-horizontal', 'More actions', () => openMenu(more, entries), 'alphaino-discussion-action');
                    more.setAttribute('aria-haspopup', 'menu');
                    moreButtons.set(record.id, more);
                }
                if (editing) editComment(main, record);
                if (draft.confirm?.id === record.id && mayDelete) confirmPanel(main, record, replies);
            }
            if (rowError?.id === record.id) {
                const failure = node(main, 'p', 'alphaino-discussion-error');
                failure.textContent = rowError.message;
                failure.setAttribute('role', 'alert');
            }
        }
        for (const id of [...bodies.keys()]) if (!usedBodies.has(id)) dropBody(id);
        lastShown = shown;
        // A confirmation whose comment is gone closes.
        if (draft.confirm && !confirmBox) draft.confirm = null;
        placeComposer();
        scheduleMeasure();
    }

    function showError(): void {
        const target = draft.editId && editError && thread.contains(editError) ? editError : editorBox.hidden ? status : error;
        for (const el of [error, editError]) {
            if (el && el !== target) {
                el.textContent = '';
                el.hidden = true;
            }
        }
        if (target !== status) {
            target.textContent = actionError;
            target.hidden = !actionError;
        } else if (actionError) {
            status.textContent = actionError;
            status.hidden = false;
        }
    }
    function updateComposer(): void {
        const writable = available();
        post.disabled = busy || !writable || resolvedTopic() || !(draft.text || '').trim();
        post.setAttribute('aria-busy', String(busy));
        toggle.classList.toggle('has-draft', Boolean((draft.text || '').trim()));
    }
    function restoreFocus(): void {
        // A host re-render may detach and re-attach this section; give the editor its focus back.
        if (!focusWanted || !lastEditor || body.hidden || !root.isConnected) return;
        const active = doc.activeElement;
        if (active && active !== doc.body && active !== doc.documentElement) return;
        try {
            lastEditor.focus();
        } catch {
            // The editor was replaced.
        }
    }
    function refresh(): void {
        if (!alive) return;
        const list = records();
        const writable = available();
        if (composer.getValue() !== (draft.text || '') && !composer.hasFocus()) composer.setValue(draft.text || '');
        // Deleted comments and placeholders are not comments: counts leave them out.
        count = list.filter((record) => !record.deleted).length;
        const open = expanded;
        const hasDraft = Boolean((draft.text || '').trim());
        body.hidden = !open;
        root.classList.toggle('is-open', open);
        toggle.setAttribute('aria-expanded', String(open));
        named(toggle, t('Discussion ({count})', { count }));
        badge.textContent = count ? String(count) : '';
        badge.hidden = !count;
        const resolved = resolvedTopic();
        const composing = writable && (Boolean(options.showComposer) || Boolean(draft.compose) || Boolean(draft.parentId));
        editorBox.hidden = !(composing || (hasDraft && !writable));
        if (!editorBox.hidden) makeComposer();
        start.hidden = !editorBox.hidden || !writable || resolved;
        startLabel.textContent = t(hasDraft ? 'Continue your draft' : 'Reply');
        // Resolve sits beside Reply (Reopen in its place once resolved), where it is always in reach.
        resolveButton.hidden = !editorBox.hidden || !writable || !store.thread(threadId);
        resolveButton.disabled = busy;
        resolveButton.dataset.resolved = String(resolved);
        resolveIcon.replaceChildren();
        icon(resolveIcon, resolved ? 'rotate-ccw' : 'check-circle-2');
        resolveLabel.textContent = t(resolved ? 'Reopen' : 'Resolve');
        named(resolveButton, t(resolved ? 'Reopen' : 'Mark as resolved'));
        footerRow.hidden = start.hidden && resolveButton.hidden;
        const gone = !store.thread(threadId);
        status.hidden = writable || (gone && !hasDraft);
        status.textContent = writable ? '' : t(hasDraft ? 'This thread is unavailable or read-only. Your draft is kept.' : 'Comments are read-only here.');
        const replyRecord = list.find((record) => record.id === draft.parentId);
        context.hidden = !draft.parentId;
        contextText.textContent = draft.parentId ? t('Replying to {member}', { member: replyRecord ? personLabel(replyRecord.owner) : t('Unavailable comment') }) : '';
        updateComposer();
        try {
            renderComments(list);
        } catch (failure) {
            status.hidden = false;
            status.textContent = t('Comments need attention: {reason}', { reason: String((failure as Error)?.message ?? failure) });
        }
        // An open, writable thread with nothing to read says so above its Reply control.
        empty.hidden = !writable || resolved || !editorBox.hidden || thread.children.length > 0;
        for (const [time, at] of times) {
            const text = relativeTime(at);
            if (time.textContent !== text) time.textContent = text;
        }
        if (open && clamps.length) scheduleMeasure();
        showError();
        restoreFocus();
    }
    function setOpen(next: boolean, { focus = false }: { focus?: boolean } = {}): void {
        const changed = expanded !== Boolean(next);
        expanded = Boolean(next);
        draft.open = expanded;
        if (!expanded) {
            focusWanted = false;
            watch(false);
        }
        refresh();
        if (expanded) {
            composer.layout();
            scheduleMeasure();
            if (focus && !editorBox.hidden) composer.focus();
        }
        if (changed && alive && options.onToggle) {
            try {
                options.onToggle(expanded);
            } catch {
                // A host callback never breaks the thread.
            }
        }
    }
    /** An empty thread opened on purpose starts with the composer: there is nothing to read yet. */
    function composeIfEmpty(): void {
        if (!count && available() && !resolvedTopic()) draft.compose = true;
    }
    function openInline({ focus = true, scroll = false, reply = '' }: { focus?: boolean; scroll?: boolean; reply?: string } = {}): void {
        if (!alive) return;
        const target = reply ? store.record(reply) : null;
        if (target && !target.deleted) draft.parentId = target.id;
        if (focus) composeIfEmpty();
        setOpen(true, { focus });
        if (scroll) {
            try {
                (editorBox.hidden ? root : editorBox).scrollIntoView({ block: 'nearest' });
            } catch {
                // Detached.
            }
        }
    }
    /** Shows one comment: unfolds what hides it, scrolls to it and flashes it; a comment that is gone flashes the thread. */
    function focusComment(id: string): boolean {
        if (!alive) return false;
        if (records().some((record) => record.id === id)) draft.folded = false;
        signature = '';
        setOpen(true);
        const row = articles.get(id);
        window.setTimeout(() => {
            if (alive) flashElement(row?.isConnected ? row : root, row ? 'center' : 'nearest');
        }, 60);
        return Boolean(row);
    }
    toggle.addEventListener('click', () => {
        draft.toggled = true;
        if (!expanded) composeIfEmpty();
        setOpen(!expanded, { focus: true });
    });
    start.addEventListener('click', () => openComposer());
    resolveButton.addEventListener('click', () => {
        const resolved = resolvedTopic();
        void write(async () => {
            await store.setResolved({ actor, threadId, resolved: !resolved });
        });
    });
    fold.addEventListener('click', () => {
        draft.folded = !isFolded();
        signature = '';
        refresh();
    });

    // Right-click on text selected in the thread: Copy, as in the chat (Obsidian's views get no menu of their own).
    // The composer and the edit form are Obsidian's editor, with its own menu. Only the thread's own editors count:
    // in-note comments sit in the note's editor (its scroller), whose menus give way to a handled event.
    root.addEventListener('contextmenu', (event) => {
        const target = event.target as Element | null;
        if (event.defaultPrevented || !target?.closest) return;
        const field = target.closest('.cm-editor, textarea, input, [contenteditable="true"]');
        if (field && root.contains(field)) return;
        const selection = doc.getSelection();
        const range = selection && !selection.isCollapsed && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
        const text = range && range.intersectsNode(root) ? (selection?.toString() ?? '') : '';
        if (!text.trim()) return;
        event.preventDefault();
        const menu = new Menu();
        menu.addItem((item) =>
            item
                .setTitle(t('Copy'))
                .setIcon('copy')
                .onClick(() => copyText(text, doc)),
        );
        menu.showAtMouseEvent(event);
    });
    // A button pressed in the thread (Edit, Like, Show more…) means the user has moved on from text selected there: the
    // selection goes, so what the button changes is drawn at once (Obsidian's buttons take no part in selecting, so a
    // press alone keeps it). In the capture phase, ahead of the button's own handler.
    root.addEventListener(
        'click',
        (event) => {
            const control = (event.target as Element | null)?.closest?.('button, a, [role="button"], input, select, textarea');
            if (control && root.contains(control) && selectingInThread()) doc.getSelection()?.removeAllRanges();
        },
        true,
    );

    // Focus bookkeeping: an editor that had focus when its host re-rendered gets it back, unless the user moved on.
    const outside = (event: Event) => {
        if (!root.contains(event.target as Node)) {
            focusWanted = false;
            watch(false);
        }
    };
    function watch(on: boolean): void {
        if (on === watching) return;
        watching = on;
        if (on) doc.addEventListener('pointerdown', outside, true);
        else doc.removeEventListener('pointerdown', outside, true);
    }
    root.addEventListener('focusin', (event) => {
        const editor = [composerEditor, editEditor].find((item) => item?.el.contains(event.target as Node));
        if (editor) {
            focusWanted = true;
            lastEditor = editor;
            watch(true);
        }
    });
    root.addEventListener('focusout', (event) => {
        if (event.relatedTarget && !root.contains(event.relatedTarget as Node)) {
            focusWanted = false;
            watch(false);
        }
        if (pendingRebuild) {
            window.setTimeout(() => {
                if (alive && pendingRebuild && !editingInThread()) refresh();
            }, 0);
        }
    });

    const unsubscribe = store.subscribe(() => refresh());
    const unsubscribeAgents = onAgentStatus(() => refresh());
    const teardown = () => {
        unsubscribe();
        unsubscribeAgents();
        watch(false);
        awaitSelection(false);
        releaseConfirm();
        resizes?.disconnect();
        if (measureTimer !== null) {
            window.clearTimeout(measureTimer);
            measureTimer = null;
        }
        root.remove();
    };
    const cleanup = (() => {
        if (!alive) return;
        alive = false;
        teardown();
        owner.removeChild(component);
    }) as DiscussionHandle;
    // Unloading the owner also tears it down.
    component.register(() => {
        if (!alive) return;
        alive = false;
        teardown();
    });
    Object.assign(cleanup, {
        root,
        refresh,
        open: openInline,
        close: () => setOpen(false),
        reply: (id: string) => openInline({ reply: id }),
        focus: (commentId?: string) => {
            if (commentId) return focusComment(commentId);
            composer.focus();
            return true;
        },
        compose: () => openComposer(),
        fold: (folded: boolean) => {
            draft.folded = Boolean(folded);
            signature = '';
            refresh();
        },
    });
    Object.defineProperties(cleanup, {
        isOpen: { get: () => expanded },
        isFolded: { get: () => isFolded() },
        count: { get: () => count },
        editing: { get: () => Boolean(composer.hasFocus() || composer.composing || editEditor?.hasFocus() || editEditor?.composing) },
        composing: { get: () => Boolean(composer.composing || editEditor?.composing) },
    });
    refresh();
    if (options.focusCommentId) {
        const id = options.focusCommentId;
        window.setTimeout(() => focusComment(id), 0);
    }
    return cleanup;
}

/** How long a deleted comment's Undo row lasts, for hosts that keep a vanished thread on screen meanwhile. */
export const UNDO_WINDOW_MS = UNDO_MS;
