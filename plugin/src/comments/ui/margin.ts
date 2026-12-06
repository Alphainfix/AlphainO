/**
 * Margin notes: each thread on the open note as a sticky note beside its
 * passage, in Live Preview, Source mode and Reading view (Orbit Comments'
 * margin.js).
 *
 * - A note shows the first comment's author, time and text (two lines), then
 *   "Whole note", the reply count, Like/Dislike totals and Resolved. Clicking
 *   it (Enter or Space) expands the thread in place; Escape or Collapse thread
 *   folds it again. A thread lost from its passage says so, with Change range.
 *   A thread just deleted keeps one line, "Deleted · Undo", until the undo
 *   window ends.
 * - A new comment is a draft note beside its passage: Send (Mod+Enter) posts
 *   and the draft becomes the thread's note; Cancel or Escape keeps the text.
 * - Folding: while not in use the margin shrinks to markers at the right edge
 *   under a count chip. It opens when the pointer rests near the right edge,
 *   when the cursor or a selection enters commented text, on a click on a
 *   marker or the chip, when a comment starts, and with the command; it folds
 *   again 1.2 s after the pointer left, on Escape inside it and on a click in
 *   the text, never while a draft, reply, edit, menu, confirmation or Undo is
 *   open. Where the margin needs room, opening it moves the text column aside
 *   in one step, keeping the line being read at the same height.
 * - The header (shown when the pointer nears its place): Comments with the
 *   unresolved count, Unresolved / All, Comment on the selection or the whole
 *   note, Show all comments in the sidebar, and "{count} need attention" for
 *   threads lost from their passage.
 *
 * Left out for one user: the changes by other members, and older (packed)
 * resolved threads.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { Component, setIcon, type App, type MarkdownView, type TFile } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { t } from '../../i18n';
import { lineAt, type CommentAnchor } from '../anchor';
import { renderDiscussion, type DiscussionHandle } from './discussion';
import { iconButton, kitButton, language, node, personHue, personLabel, relativeTime, renderPerson, segmented, setButtonLabel, submitShortcut } from './dom';
import { createLiveEditor, type LiveEditor } from './liveEditor';
import { POST_ERRORS, createSender, type Sender } from './popover';
import { readingThreadsAt, renderedSections, sectionAt, sectionTop } from '../reading';
import { liveMarkdown, type LiveMarkdown } from './render';
import { clearMark, markPending, nextFrame, runBusy } from './toolbar';
import type { CommentCapture, CommentsUIHost, PanelAnchor, ThreadTopic } from './types';

const GAP = 8;
const GUTTER = 16;
const COMPACT_BELOW = 640;
const MARKER = 24;
const ESTIMATE = 96;
const DRAFT = 'alphaino-comments-draft';
const HOT_ZONE = 40;
const HOT_DELAY = 150;
const FOLD_DELAY = 1200;
const SCROLL_QUIET = 600;
const CURSOR_REST_MS = 150;
const POST_SETTLE_MS = 15000;
const BAR_BAND = 20;
const BAR_HIDE = 350;
/** Inside an expanded thread, what keeps the margin from folding. */
const IN_USE = '.alphaino-discussion-editor:not([hidden]), .alphaino-discussion-edit, .alphaino-discussion-confirm, .alphaino-discussion-undo, .is-armed';
const PASSAGE_STATES = Object.freeze({
    deleted: 'The commented text was deleted.',
    ambiguous: 'This passage appears more than once in the note.',
    detached: 'The commented text was changed or removed.',
});
type PassageState = '' | keyof typeof PASSAGE_STATES;

/** Why a thread's passage cannot be shown: deleted, ambiguous, detached, or '' (it can). */
export function passageState(topic: ThreadTopic): PassageState {
    if (topic.anchor.kind !== 'range') return '';
    if (topic.source.status === 'attached') return topic.source.deleted ? 'deleted' : '';
    return topic.source.status === 'ambiguous' || topic.source.status === 'detached' ? topic.source.status : '';
}

function writeText(el: HTMLElement, text: string): void {
    const value = String(text ?? '');
    if (el.textContent !== value) el.textContent = value;
}
function writeAttribute(el: HTMLElement, name: string, value: string | boolean): void {
    const next = String(value);
    if (el.getAttribute(name) !== next) el.setAttribute(name, next);
}
function relabel(el: HTMLElement, label: string): void {
    writeAttribute(el, 'aria-label', t(label));
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export interface NoteItem {
    id: string;
    /** The passage's top (in the scroller's content); whole-note threads go first. */
    anchor?: number;
    height?: number;
    document?: boolean;
    created?: string;
}

export interface PlacedNote extends NoteItem {
    anchor: number;
    height: number;
    top: number;
}

/**
 * Notes stacked beside their passages without overlapping: in passage order
 * (whole-note threads first, then by creation), each pushed down below the
 * one before. The active note stays level with its passage; the notes above
 * it move up to make room, and the whole stack shifts down if they would rise
 * above `top`.
 */
export function layoutNotes(items: NoteItem[], { activeId = '', gap = GAP, top = 0 }: { activeId?: string; gap?: number; top?: number } = {}): PlacedNote[] {
    const notes: PlacedNote[] = items
        .map((item) => ({
            ...item,
            anchor: item.document ? top : Math.max(top, Number.isFinite(item.anchor) ? (item.anchor as number) : top),
            height: Math.max(0, Number(item.height) || 0),
            top: 0,
        }))
        .sort(
            (a, b) =>
                a.anchor - b.anchor
                || Number(Boolean(b.document)) - Number(Boolean(a.document))
                || String(a.created || '').localeCompare(String(b.created || ''))
                || String(a.id).localeCompare(String(b.id)),
        );
    const flow = (list: PlacedNote[], bottom: number) => {
        for (const note of list) {
            note.top = Math.max(note.anchor, bottom + gap);
            bottom = note.top + note.height;
        }
    };
    const index = notes.findIndex((note) => note.id === activeId);
    if (index < 0) {
        flow(notes, top - gap);
        return notes;
    }
    const before = notes.slice(0, index);
    const active = notes[index];
    flow(before, top - gap);
    active.top = active.anchor;
    for (let i = before.length - 1, limit = active.top - gap; i >= 0 && before[i].top + before[i].height > limit; i--) {
        before[i].top = limit - before[i].height;
        limit = before[i].top - gap;
    }
    const shift = Math.max(0, top - Math.min(active.top, ...before.map((note) => note.top)));
    for (const note of [...before, active]) note.top += shift;
    flow(notes.slice(index + 1), active.top + active.height);
    return notes;
}

/** Among threads at the cursor, the innermost passage wins, then the earliest. */
export function pickThread(candidates: Array<{ id: string; from?: number; to?: number; created?: string } | null | undefined> | null | undefined): string {
    const ranked = (candidates || []).filter((item): item is { id: string; from: number; to: number; created?: string } => Boolean(item?.id) && Number.isFinite(item?.from) && Number.isFinite(item?.to));
    ranked.sort(
        (a, b) =>
            a.to - a.from - (b.to - b.from)
            || a.from - b.from
            || String(a.created || '').localeCompare(String(b.created || ''))
            || String(a.id).localeCompare(String(b.id)),
    );
    return ranked[0]?.id || '';
}

// ---------------------------------------------------------------------------
// What the margin needs from the plugin and from its view
// ---------------------------------------------------------------------------

/** A capture a margin draft holds: the passage, and the note it was taken from. */
export interface MarginCapture extends CommentCapture {
    file?: TFile | null;
}

export interface MarginHost extends CommentsUIHost {
    /** Owns the rails' resources (the plugin). */
    readonly owner: Component;
    readonly rails: Set<MarginRail>;
    /** A rail changed (its mode, cards or placement): rail waiters look again. */
    railChanged(): void;
    /** Show or hide the floating "Comments (n)" bubbles (a margin became shown or hidden). */
    syncBubbles(): void;
    /** The floating composer for a capture (a draft that a margin can no longer show). */
    composeFloating(capture: MarginCapture, anchor: PanelAnchor | null): void;
    /** Comment on a source editor's selection, or on its whole note when nothing is selected. */
    captureEditor(view: MarkdownView, selection: boolean): Promise<void>;
    /** Comment on a whole note. */
    captureDocument(view: MarkdownView): Promise<void>;
}

/** Where a thread (or the draft) is in the view: an editor position, a source line, or a rendered element. */
export type RailRef = number | { line?: number; from?: number | null; element?: HTMLElement };

/** A line kept at the same height while the text column moves. */
export interface RailMark {
    y: number;
    topic?: string;
    pos?: number;
    range?: Range;
    el?: Element;
}

export interface RailItem {
    id: string;
    el: HTMLElement;
    document: boolean;
    created: string;
    ref: RailRef | null;
    fixed?: number | null;
}

/** The view a margin sits in: an editor (Live Preview, Source mode) or Reading view. */
export interface RailAdapter {
    kind: 'editor' | 'reading';
    scroller: HTMLElement;
    root: HTMLElement | null;
    path(): string;
    source(): MarkdownView | null;
    /** The text the threads are placed in: the editor's, or the note as saved (null when unknown). */
    text(): string | null;
    content(): HTMLElement | null;
    extent(): HTMLElement | null;
    scale(): [number, number];
    ref(topic: ThreadTopic, rail: MarginRail): RailRef | null;
    draftRef(): RailRef | null;
    setDraft(ref: RailRef | null): void;
    anchors(items: RailItem[], toY: (y: number) => number): Map<string, number>;
    request(rail: MarginRail): void;
    highlight(id: string): void;
    provisional?(id: string, anchor: CommentAnchor, rail: MarginRail): void;
    mark?(kind: 'caret' | 'top'): RailMark | null;
    drift?(mark: RailMark): number;
    focus?(): void;
    captureNew(): Promise<void>;
    init?(rail: MarginRail): void;
    revive?(rail: MarginRail): void;
    teardown?(): void;
    holdAnchor?(on: boolean): void;
}

interface PendingDeletion {
    id: string;
    mode: 'soft' | 'receipt';
    until: number;
    gone?: boolean;
}

interface Measured {
    hidden?: boolean;
    mark: RailMark | null;
    drift: number;
    width: number;
    frame: number;
    contentRight: number;
    bottom: number;
    readable: boolean;
    header: number;
    headerHeight: number;
    chip: number;
    inset: number;
    scrollTop: number;
    scrollLeft: number;
    box: { left: number; top: number; right: number; bottom: number; sx: number; sy: number; capTop: number };
    tops: Map<string, number>;
    heights: Map<string, number>;
}

interface Geometry {
    left: number;
    top: number;
    right: number;
    bottom: number;
    sx: number;
    sy: number;
    capTop: number;
    railLeft: number;
    railWidth: number;
    scrollLeft: number;
    inset: number;
    headerHeight: number;
    bar: { left: number; right: number; top: number; bottom: number } | null;
}

// ---------------------------------------------------------------------------
// A thread's note
// ---------------------------------------------------------------------------

class NoteCard {
    expanded = false;
    document = false;
    created = '';
    readonly owner: Component;
    readonly el: HTMLElement;
    readonly marker: HTMLElement;
    private readonly author: HTMLElement;
    private readonly time: HTMLTimeElement;
    private readonly body: HTMLElement;
    private readonly status: HTMLElement;
    private readonly passage: HTMLElement;
    private readonly foot: HTMLElement;
    private readonly bar: HTMLElement;
    readonly thread: HTMLElement;
    private readonly undoLine: HTMLElement;
    private readonly preview: LiveMarkdown;
    private passageText: HTMLElement | null = null;
    private reattach: HTMLButtonElement | null = null;
    private barLabel: HTMLElement | null = null;
    private range: HTMLButtonElement | null = null;
    fold: HTMLButtonElement | null = null;
    private undoText: HTMLElement | null = null;
    undoButton: HTMLButtonElement | null = null;
    undoError: HTMLElement | null = null;
    private passageInfo: { lost: PassageState; reattaching: boolean; able: boolean } = { lost: '', reattaching: false, able: false };
    private barText = '';
    topic: ThreadTopic | null = null;
    pending: PendingDeletion | null = null;
    ghost = false;
    failure = '';
    discussion: DiscussionHandle | null = null;
    lastTop: number | undefined;
    placedTop = 0;
    private language = '';
    private login: string | null = null;
    private label: string | null = null;
    private text: string | undefined;
    private deleted: boolean | undefined;
    private footSignature = '';
    private passageSignature = '';
    private timeKey = '';

    constructor(
        private readonly rail: MarginRail,
        readonly id: string,
    ) {
        this.owner = new Component();
        rail.owner.addChild(this.owner);
        const el = (this.el = node(rail.list, 'article', 'alphaino-comments-note'));
        el.tabIndex = 0;
        el.setAttribute('aria-expanded', 'false');
        el.dataset.topicId = id;
        this.marker = node(el, 'span', 'alphaino-comments-note-marker');
        this.marker.setAttribute('aria-hidden', 'true');
        const head = node(el, 'div', 'alphaino-comments-note-head');
        this.author = node(head, 'span', 'alphaino-comments-note-author');
        this.time = node(head, 'time', 'alphaino-comments-note-time');
        this.body = node(el, 'div', 'alphaino-comments-note-body markdown-rendered');
        this.status = node(el, 'p', 'alphaino-comments-note-status');
        this.passage = node(el, 'div', 'alphaino-comments-note-passage');
        this.passage.hidden = true;
        this.foot = node(el, 'div', 'alphaino-comments-note-foot');
        this.bar = node(el, 'div', 'alphaino-comments-note-bar');
        this.thread = node(el, 'div', 'alphaino-comments-note-thread');
        this.undoLine = node(el, 'div', 'alphaino-comments-note-undo');
        this.undoLine.setAttribute('role', 'status');
        this.preview = liveMarkdown(rail.app, this.owner, this.body, () => rail.path);
        el.addEventListener('click', (event) => {
            if (this.ghost && !this.expanded) {
                rail.unfold();
                return;
            }
            if (rail.mode === 'compact') {
                rail.popover(id);
                return;
            }
            if (!this.expanded && !(event.target as Element | null)?.closest?.('a, button, input, textarea, select')) rail.activate(id);
        });
        el.addEventListener('keydown', (event) => {
            // An Escape an editor inside used (a link suggestion), or one that only dismisses the input method's candidates, leaves the thread open.
            if (event.key === 'Escape' && this.expanded && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                rail.collapse(id, { focus: true });
                return;
            }
            if (event.target !== el || this.expanded || this.ghost || (event.key !== 'Enter' && event.key !== ' ')) return;
            event.preventDefault();
            if (rail.mode === 'compact') rail.popover(id);
            else rail.activate(id, { focus: true });
        });
        el.addEventListener('focus', () => rail.noteFocused(el));
        el.addEventListener('mouseenter', () => rail.hover(id, true));
        el.addEventListener('mouseleave', () => rail.hover(id, false));
        rail.elToId.set(el, id);
        rail.invalidateHeight(id);
        rail.observe(el);
    }

    private changeRange(event?: Event): void {
        event?.stopPropagation();
        void this.rail.host.run(() => this.rail.host.startRangeChange(this.id, this.rail.path));
    }

    private ensurePassage(): void {
        if (this.passageText) return;
        this.passageText = node(this.passage, 'span', '');
        this.reattach = kitButton(this.passage, { label: t('Change range'), size: 'small', onClick: (event) => this.changeRange(event) });
        this.reattach.classList.add('alphaino-comments-note-reattach');
        this.reattach.dataset.action = 'change-range';
    }

    private ensureBar(): void {
        if (this.fold) return;
        this.barLabel = node(this.bar, 'span', 'alphaino-comments-note-bar-label');
        this.range = kitButton(this.bar, { label: t('Change range'), variant: 'quiet', size: 'small', onClick: (event) => this.changeRange(event) });
        this.range.classList.add('alphaino-comments-note-range');
        this.range.dataset.action = 'change-range';
        this.range.hidden = true;
        this.fold = iconButton(this.bar, 'chevron-up', 'Collapse thread', () => this.rail.collapse(this.id, { focus: true }), 'alphaino-comments-note-fold');
        this.fold.dataset.action = 'collapse';
        this.syncBar();
    }

    private ensureUndo(): void {
        if (this.undoButton) return;
        this.undoText = node(this.undoLine, 'span', '', 'Deleted');
        node(this.undoLine, 'span', 'alphaino-discussion-separator').textContent = '·';
        this.undoButton = kitButton(this.undoLine, {
            label: t('Undo'),
            variant: 'link',
            onClick: (event) => {
                event.stopPropagation();
                this.rail.undo(this);
            },
        });
        this.undoButton.classList.add('alphaino-discussion-undo');
        this.undoButton.dataset.action = 'undo';
        this.undoError = node(this.undoLine, 'span', 'alphaino-discussion-error');
        this.undoError.setAttribute('role', 'alert');
    }

    private syncBar(): void {
        if (!this.fold || !this.barLabel || !this.range) return;
        const { lost, reattaching, able } = this.passageInfo;
        writeText(this.barLabel, this.barText || '');
        relabel(this.fold, 'Collapse thread');
        this.range.hidden = !able || Boolean(lost) || reattaching;
        setButtonLabel(this.range, t('Change range'));
    }

    private syncPassage(): void {
        const { lost, reattaching, able } = this.passageInfo;
        this.passage.hidden = !lost && !reattaching;
        if (!this.passage.hidden) this.ensurePassage();
        if (this.passageText && this.reattach) {
            writeText(this.passageText, reattaching ? t('Select the new passage in the note, then click “Use as the new range”.') : lost ? t(PASSAGE_STATES[lost]) : '');
            this.reattach.hidden = !able && !reattaching;
            setButtonLabel(this.reattach, t(reattaching ? 'Cancel' : 'Change range'));
        }
        this.syncBar();
    }

    update(topic: ThreadTopic, undo: PendingDeletion | null = null): void {
        const host = this.rail.host;
        const root = topic.root;
        const live = topic.comments.filter((record) => !record.deleted).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const headline = root || live[0];
        const deleted = Boolean(headline?.deleted);
        const text = deleted ? undefined : headline?.text;
        const login = deleted ? '' : headline?.owner || '';
        const replies = live.filter((record) => record.id !== headline?.id).length;
        let reactions = { like: 0, dislike: 0 };
        if (!deleted) {
            try {
                reactions = host.store.reactions(headline?.id || topic.id, host.actor);
            } catch {
                reactions = { like: 0, dislike: 0 };
            }
        }
        const label = deleted ? t('This comment was deleted') : personLabel(login);
        const at = deleted ? '' : headline?.createdAt || '';
        this.document = topic.whole;
        this.created = root?.createdAt || at;
        this.el.classList.toggle('is-resolved', Boolean(topic.resolved));
        this.el.classList.toggle('is-document', this.document);
        this.topic = topic;
        this.pending = undo;
        this.ghost = Boolean(undo?.gone);
        this.el.classList.toggle('is-ghost', this.ghost);
        const lang = language();
        if (this.ghost || this.failure) this.ensureUndo();
        if (this.language !== lang) {
            this.language = lang;
            this.passageSignature = '';
            this.timeKey = '';
            if (this.undoButton && this.undoText) {
                writeText(this.undoText, t('Deleted'));
                setButtonLabel(this.undoButton, t('Undo'));
            }
        }
        if (this.undoError) {
            writeText(this.undoError, this.failure || '');
            this.undoError.hidden = !this.failure;
        }
        if (this.login !== login || this.label !== label) {
            this.login = login;
            this.label = label;
            this.author.replaceChildren();
            if (deleted) {
                node(this.author, 'span', 'alphaino-comments-note-ghost').setAttribute('aria-hidden', 'true');
                node(this.author, 'span', 'alphaino-comments-note-name is-deleted').textContent = label;
                this.el.style.removeProperty('--alphaino-person-hue');
            } else {
                try {
                    renderPerson(this.author, login);
                } catch {
                    this.author.replaceChildren();
                }
                node(this.author, 'span', 'alphaino-comments-note-name').textContent = label;
                this.el.style.setProperty('--alphaino-person-hue', String(personHue(login)));
            }
        }
        let sizeChanged = false;
        if (this.text !== text || this.deleted !== deleted) {
            sizeChanged = true;
            this.text = text;
            this.deleted = deleted;
            this.status.hidden = true;
            this.body.hidden = deleted;
            this.status.textContent = '';
            if (!deleted) void this.preview.update(text || '');
        }
        const foot = JSON.stringify([replies, reactions.like, reactions.dislike, Boolean(topic.resolved), this.document, live.length, label, lang]);
        if (foot !== this.footSignature) {
            sizeChanged = true;
            this.footSignature = foot;
            this.foot.replaceChildren();
            if (this.document) node(this.foot, 'span', 'alphaino-ui-chip', 'Whole note').dataset.tone = 'accent';
            if (replies) {
                const count = node(this.foot, 'span', 'alphaino-comments-note-replies');
                setIcon(count, 'message-square');
                node(count, 'span', '').textContent = t(replies === 1 ? '1 reply' : '{count} replies', { count: replies });
            }
            for (const [value, iconName] of [
                ['like', 'thumbs-up'],
                ['dislike', 'thumbs-down'],
            ] as const) {
                if (!reactions[value]) continue;
                const total = node(this.foot, 'span', 'alphaino-comments-note-reaction');
                setIcon(total, iconName);
                node(total, 'span', '').textContent = String(reactions[value]);
                total.title = `${t(value === 'like' ? 'Like' : 'Dislike')} · ${reactions[value]}`;
            }
            if (topic.resolved) node(this.foot, 'span', 'alphaino-ui-chip', 'Resolved').dataset.tone = 'green';
            this.marker.textContent = String(Math.max(1, live.length));
            this.el.setAttribute('aria-label', `${label} · ${t('Comments ({count})', { count: live.length })}`);
            this.barText = this.document ? t('Whole note') : t('{count} comments', { count: live.length });
            this.syncBar();
        }
        const lost = passageState(topic);
        const reattaching = host.reattaching?.id === this.id;
        let able = false;
        try {
            able = !this.document && host.canChangeRange(this.id);
        } catch {
            able = false;
        }
        const passageSig = `${lost}|${reattaching}|${able}|${Boolean(this.ghost)}`;
        if (passageSig !== this.passageSignature) {
            this.passageSignature = passageSig;
            sizeChanged = true;
            this.el.classList.toggle('is-lost', Boolean(lost));
            this.el.classList.toggle('is-reselecting', reattaching);
            this.passageInfo = { lost, reattaching, able };
            this.syncPassage();
        }
        if (sizeChanged) this.rail.invalidateHeight(this.id);
        const timeKey = `${at}|${lang}`;
        if (timeKey !== this.timeKey) {
            this.timeKey = timeKey;
            this.time.dateTime = at;
            this.time.title = at && Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString(lang) : '';
        }
        writeText(this.time, at ? relativeTime(at) : '');
    }

    /** Expand the thread in place (one slim bar above it), or fold it back to the note. */
    expand(open: boolean, { focus = false }: { focus?: boolean } = {}): void {
        if (open === this.expanded || (open && !this.rail.alive)) return;
        this.expanded = open;
        this.el.classList.toggle('is-expanded', open);
        this.el.setAttribute('aria-expanded', String(open));
        this.rail.invalidateHeight(this.id);
        if (!open) {
            const cleanup = this.discussion;
            this.discussion = null;
            cleanup?.();
            return;
        }
        this.ensureBar();
        const rail = this.rail;
        this.discussion = renderDiscussion(this.thread, {
            host: rail.host,
            owner: this.owner,
            threadId: this.id,
            initiallyOpen: true,
            // Like the sidebar: the first three comments, the rest under "Show N more replies".
            collapsed: true,
            peek: 3,
            foldStyle: 'link',
            onToggle: (next) => {
                if (!next) rail.defer(() => rail.collapse(this.id, { focus: true }));
            },
        });
        this.discussion.open({ focus: false, scroll: false });
        if (focus) this.fold?.focus({ preventScroll: true });
    }

    destroy(): void {
        this.expand(false);
        this.rail.unobserve(this.el);
        this.rail.cachedHeights.delete(this.id);
        this.rail.dirtyHeights.delete(this.id);
        this.rail.lines.delete(this.id);
        this.rail.owner.removeChild(this.owner);
        this.el.remove();
    }
}

// ---------------------------------------------------------------------------
// A new comment's draft note
// ---------------------------------------------------------------------------

class DraftCard {
    readonly id = DRAFT;
    readonly document: boolean;
    readonly created = '';
    wantsFocus = true;
    settling: { id: string; timer: number | null } | null = null;
    readonly draftKey: string;
    readonly sender: Sender;
    readonly owner: Component;
    readonly el: HTMLElement;
    readonly editor: LiveEditor;
    private readonly sent: HTMLElement;
    private sentPreview: LiveMarkdown | null = null;
    private sentText: string | undefined;
    private readonly actions: HTMLElement;
    private readonly error: HTMLElement;
    placedTop = 0;

    constructor(
        private readonly rail: MarginRail,
        readonly capture: MarginCapture,
    ) {
        const host = rail.host;
        this.document = capture.anchor.kind === 'document';
        const path = capture.anchor.path;
        const kept = host.composeDrafts;
        // New-comment drafts are kept per note.
        const draftKey = (this.draftKey = path);
        this.sender = createSender<{ id: string }>({
            text: () => this.editor.getValue(),
            write: (text) => host.postCapture(this.capture, text),
            written: () => kept.delete(draftKey),
            sentNode: () => this.sent,
            live: () => rail.alive && rail.draft === this,
            shown: (text) => this.showSent(text),
            posted: (result) => rail.posted(this, result),
            failed: (message) => {
                this.showEditor();
                this.fail(message);
            },
        });
        this.owner = new Component();
        rail.owner.addChild(this.owner);
        const el = (this.el = node(rail.list, 'article', 'alphaino-comments-note is-draft is-expanded'));
        el.setAttribute('aria-label', t('New comment'));
        el.style.setProperty('--alphaino-person-hue', String(personHue(host.actor)));
        const quote = node(el, 'div', `alphaino-comments-note-quote${this.document ? ' is-document' : ''}`);
        if (this.document) node(quote, 'span', '').textContent = t('Whole note');
        else void liveMarkdown(rail.app, this.owner, node(quote, 'div', 'alphaino-comments-quote-render'), path).update(host.passageMarkdown(capture.anchor));
        this.editor = createLiveEditor(rail.app, el, {
            owner: this.owner,
            value: kept.get(draftKey) || '',
            placeholder: t('Comment… (Markdown and math supported)'),
            sourcePath: path,
            className: 'alphaino-discussion-live',
            onChange: (text) => kept.set(draftKey, text),
            onSubmit: () => void this.post(),
            onEscape: () => rail.cancelDraft(),
        });
        this.sent = node(el, 'div', 'alphaino-comments-sent markdown-rendered');
        this.sent.hidden = true;
        const actions = (this.actions = node(el, 'div', 'alphaino-discussion-submit alphaino-comments-note-actions'));
        node(actions, 'span', 'alphaino-discussion-hint').textContent = submitShortcut();
        kitButton(actions, { label: t('Cancel'), variant: 'quiet', size: 'small', onClick: () => rail.cancelDraft() });
        const postButton = kitButton(actions, { label: t('Send'), variant: 'primary', size: 'small', onClick: () => void this.post() });
        postButton.setAttribute('aria-label', t('Send ({shortcut})', { shortcut: submitShortcut() }));
        postButton.dataset.action = 'send';
        this.error = node(el, 'p', 'alphaino-discussion-error');
        this.error.setAttribute('role', 'alert');
        this.error.hidden = true;
        // An Escape that only dismisses the input method's candidates leaves the draft open.
        el.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                rail.cancelDraft();
            }
        });
        rail.elToId.set(el, DRAFT);
        rail.invalidateHeight(DRAFT);
        rail.observe(el);
    }

    get busy(): boolean {
        return this.sender.busy || Boolean(this.settling);
    }

    post(): Promise<void> {
        if (this.settling || !this.rail.alive || this.rail.draft !== this) return Promise.resolve();
        return this.sender.send();
    }

    private showSent(text: string): void {
        this.error.hidden = true;
        this.el.classList.add('is-sent');
        this.editor.el.hidden = true;
        this.actions.hidden = true;
        this.sent.hidden = false;
        if (this.sentText !== text) {
            this.sentText = text;
            this.sent.replaceChildren();
            this.sentPreview ||= liveMarkdown(this.rail.app, this.owner, this.sent, this.capture.anchor.path);
            void this.sentPreview.update(text);
        }
        markPending(this.sent);
        this.rail.invalidateHeight(DRAFT);
    }

    private showEditor(): void {
        clearMark(this.sent);
        this.el.classList.remove('is-sent');
        this.sent.hidden = true;
        this.editor.el.hidden = false;
        this.actions.hidden = false;
        this.rail.invalidateHeight(DRAFT);
        this.editor.focus();
    }

    private fail(message: string): void {
        this.error.textContent = t(POST_ERRORS.includes(message) ? message : 'Not saved. Your draft is kept. Try again.');
        this.error.hidden = false;
        this.rail.invalidateHeight(DRAFT);
    }

    /** Sent: the draft stays (as sent) until the new thread's note appears, at most 15 s. */
    settle(id: string): void {
        this.settling = { id, timer: this.rail.later(POST_SETTLE_MS, () => this.rail.finishDraft(this)) };
    }

    destroy(): void {
        if (this.settling?.timer != null) this.rail.win?.clearTimeout(this.settling.timer);
        this.rail.unobserve(this.el);
        this.rail.cachedHeights.delete(DRAFT);
        this.rail.dirtyHeights.delete(DRAFT);
        this.rail.owner.removeChild(this.owner);
        this.el.remove();
    }
}

// ---------------------------------------------------------------------------
// The margin
// ---------------------------------------------------------------------------

type TimerName = 'hot' | 'fold' | 'bar' | 'scroll' | 'cursor';

export class MarginRail {
    readonly app: App;
    alive = true;
    readonly cards = new Map<string, NoteCard>();
    /** The line of each thread's passage, when last known. */
    readonly lines = new Map<string, number>();
    topics: ThreadTopic[] = [];
    items: RailItem[] = [];
    readonly cachedHeights = new Map<string, number>();
    readonly dirtyHeights = new Set<string>();
    readonly elToId = new WeakMap<Element, string>();
    private readonly appliedStyles: {
        cardTops: WeakMap<HTMLElement, string>;
        railLeft?: string;
        railWidth?: string;
        chipTop?: string;
        barWidth?: string;
        barEnd?: string;
        railHeight?: string;
    } = { cardTops: new WeakMap() };
    activeId = '';
    pendingActive = '';
    mode: '' | 'wide' | 'reserve' | 'compact' = '';
    private modeKey = '';
    path = '';
    draft: DraftCard | null = null;
    frame: (() => void) | null = null;
    private syncFrame: (() => void) | null = null;
    private labels = '';
    unfolded = false;
    cursorTopic = '';
    private openCount = 0;
    private readonly timers: Record<TimerName, number | null> = { hot: null, fold: null, bar: null, scroll: null, cursor: null };
    private pointerFrame: (() => void) | null = null;
    readonly listeners: Array<() => void> = [];
    private readonly pointer = { x: -1, y: -1, buttons: 0, inside: false, moved: false };
    private scrolledAt = 0;
    private scrollTop = 0;
    private geometry: Geometry | null = null;
    private pendingGlide: { open: boolean; keep: 'top' | 'caret' | { topic: string } } | null = null;
    private glide: { mark: RailMark | null } | null = null;
    private afterGlide: (() => void) | null = null;
    private highlighted = '';
    private filterValue = '';
    /** A Reading view rendered again once to put its sections in place. */
    revived = false;
    readonly doc: Document;
    readonly win: (Window & typeof globalThis) | null;
    readonly owner: Component;
    readonly el: HTMLElement;
    private readonly cap: HTMLElement;
    private readonly header: HTMLElement;
    private readonly titleText: HTMLElement;
    private readonly count: HTMLElement;
    private readonly filter: ReturnType<typeof segmented>;
    private readonly add: HTMLButtonElement;
    private readonly board: HTMLButtonElement;
    private readonly attention: HTMLButtonElement;
    private readonly chip: HTMLButtonElement;
    private readonly chipCount: HTMLElement;
    readonly list: HTMLElement;
    private readonly observer: ResizeObserver | null;

    constructor(
        readonly host: MarginHost,
        readonly adapter: RailAdapter,
    ) {
        this.app = host.app;
        const scroller = adapter.scroller;
        this.doc = scroller.ownerDocument;
        this.win = this.doc.defaultView;
        this.owner = new Component();
        host.owner.addChild(this.owner);
        const el = (this.el = node(scroller, 'div', `alphaino-comments-margin is-${adapter.kind}`));
        el.setAttribute('role', 'complementary');
        el.setAttribute('aria-label', t('Comments'));
        // The editor never sees the margin's clicks and keys (a click there is not a click in the text).
        for (const type of ['mousedown', 'pointerdown', 'keydown']) el.addEventListener(type, (event) => event.stopPropagation());
        el.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 && this.fold({ focusText: true })) event.preventDefault();
        });
        const cap = (this.cap = node(el, 'div', 'alphaino-comments-margin-top'));
        const header = (this.header = node(cap, 'header', 'alphaino-comments-margin-header'));
        const title = node(header, 'span', 'alphaino-comments-margin-title');
        this.titleText = node(title, 'span', '');
        this.count = node(title, 'span', 'alphaino-ui-count');
        this.filter = segmented(header, {
            label: t('Filter'),
            value: host.settings.showResolved ? 'all' : 'unresolved',
            options: [
                { id: 'unresolved', label: t('Unresolved') },
                { id: 'all', label: t('All') },
            ],
            onChange: (id) => {
                const value = id === 'all';
                if (Boolean(host.settings.showResolved) !== value) host.updateSettings({ showResolved: value });
            },
        });
        this.filter.el.classList.add('alphaino-comments-margin-filter');
        this.filter.el.dataset.group = 'resolved';
        const tools = node(header, 'div', 'alphaino-comments-margin-tools');
        this.add = iconButton(tools, 'message-square-plus', 'Comment on the selection or the whole note', () => void host.run(() => adapter.captureNew()));
        this.board = iconButton(tools, 'message-square-text', 'Show all comments in the sidebar', () => void host.run(() => host.openList(this.path)));
        this.attention = kitButton(header, { label: t('{count} need attention', { count: 0 }), icon: 'triangle-alert', variant: 'quiet', size: 'small', onClick: () => this.showLost() });
        this.attention.classList.add('alphaino-comments-margin-attention');
        this.attention.hidden = true;
        this.chip = node(cap, 'button', 'alphaino-ui-chip alphaino-comments-margin-chip');
        this.chip.type = 'button';
        this.chip.hidden = true;
        this.chip.setAttribute('aria-expanded', 'false');
        this.chip.setAttribute('aria-label', t('Show comments ({count})', { count: 0 }));
        setIcon(node(this.chip, 'span', 'alphaino-comments-margin-chip-icon'), 'message-square');
        this.chipCount = node(this.chip, 'span', '');
        this.chip.addEventListener('click', (event) => {
            if (this.unfold() && event.detail === 0) this.focusInside();
        });
        this.list = node(el, 'div', 'alphaino-comments-margin-notes');
        const Observer = this.win?.ResizeObserver;
        this.observer = Observer
            ? new Observer((entries) => {
                  for (const entry of entries) {
                      const id = this.elToId.get(entry.target);
                      if (!id) continue;
                      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect?.height;
                      if (Number.isFinite(height) && height > 0) {
                          this.cachedHeights.set(id, height);
                          this.dirtyHeights.delete(id);
                      } else this.dirtyHeights.add(id);
                  }
                  this.schedule();
              })
            : null;
        this.listen(scroller, 'pointermove', (event) => this.pointerMoved(event as PointerEvent), { passive: true });
        this.listen(
            scroller,
            'pointerleave',
            () => {
                this.pointer.inside = false;
                this.track();
            },
            { passive: true },
        );
        this.listen(scroller, 'pointerdown', () => this.clear('hot'), { capture: true, passive: true });
        this.listen(scroller, 'scroll', () => this.scrolled(), { passive: true });
        adapter.init?.(this);
        host.rails.add(this);
    }

    get shown(): boolean {
        return this.alive && (this.mode === 'wide' || this.mode === 'reserve');
    }
    get foldable(): boolean {
        return this.host.settings.marginAutoFold !== false;
    }
    get isFolded(): boolean {
        return this.foldable && !this.unfolded;
    }
    get markersShown(): boolean {
        return this.mode === 'compact' || this.isFolded;
    }
    get hasContent(): boolean {
        return Boolean(this.draft) || this.topics.length > 0 || this.openCount > 0;
    }
    get followsText(): boolean {
        return this.items.length > 0;
    }
    contains(el: Node | null | undefined): boolean {
        return Boolean(el) && this.adapter.scroller.contains(el as Node);
    }
    observe(el: Element): void {
        try {
            this.observer?.observe(el);
        } catch {
            // Detached.
        }
    }
    unobserve(el: Element): void {
        try {
            this.observer?.unobserve(el);
        } catch {
            // Detached.
        }
    }
    invalidateHeight(id: string): void {
        if (id) this.dirtyHeights.add(id);
    }
    listen(target: EventTarget | null | undefined, type: string, callback: (event: Event) => void, options?: AddEventListenerOptions | boolean): void {
        target?.addEventListener(type, callback, options);
        this.listeners.push(() => target?.removeEventListener(type, callback, options));
    }
    defer(callback: () => void): void {
        this.win?.setTimeout(() => {
            if (this.alive) callback();
        }, 0);
    }
    later(ms: number, callback: () => void): number | null {
        return this.win?.setTimeout
            ? this.win.setTimeout(() => {
                  if (this.alive) callback();
              }, ms)
            : null;
    }
    private clear(name: TimerName): void {
        const timer = this.timers[name];
        if (timer != null) this.win?.clearTimeout(timer);
        this.timers[name] = null;
    }
    schedule(): void {
        if (this.alive) this.adapter.request(this);
    }
    requestSync(): void {
        if (!this.alive || this.syncFrame !== null) return;
        this.syncFrame = nextFrame(this.win, () => {
            this.syncFrame = null;
            this.sync();
        });
    }

    /** Read the note's threads again and bring the notes up to date. */
    sync(): void {
        if (!this.alive) return;
        const host = this.host;
        const path = (this.path = this.adapter.path());
        const showResolved = Boolean(host.settings.showResolved);
        if (this.draft && !this.draftBelongs(path)) this.cancelDraft(false);
        const text = this.adapter.text();
        if (text === null && path && this.cards.size === 0) {
            // The note's saved text is not read yet (Reading view): the threads are placed once it is.
            this.applyState();
            this.place();
            host.railChanged();
            return;
        }
        let topics: ThreadTopic[] = [];
        try {
            topics = path && host.commentable(path) ? host.topics(path, text) : [];
        } catch {
            topics = [];
        }
        const pending = (topic: ThreadTopic) => {
            try {
                return host.pendingUndo(topic.comments.map((record) => record.id));
            } catch {
                return null;
            }
        };
        const live = (topic: ThreadTopic) => topic.comments.some((record) => !record.deleted);
        const undo = new Map<string, PendingDeletion>();
        const listed = new Set(topics.map((topic) => topic.id));
        topics = topics.filter((topic) => {
            if (live(topic)) return true;
            const found = pending(topic);
            if (found) undo.set(topic.id, { ...found, gone: true });
            return Boolean(found);
        });
        // A thread deleted for good a moment ago keeps its note ("Deleted · Undo") until the undo window ends.
        for (const [id, card] of this.cards) {
            const found = !listed.has(id) && card.topic ? pending(card.topic) : null;
            if (found && card.topic) {
                undo.set(id, { ...found, gone: true });
                topics.push(card.topic);
            }
        }
        const open = topics.filter((topic) => !topic.resolved && !undo.get(topic.id)?.gone);
        const attention = open.filter((topic) => passageState(topic)).length;
        this.openCount = open.length;
        this.syncHeader({ open: open.length, attention, ready: Boolean(path), showResolved });
        this.topics = topics.filter((topic) => showResolved || !topic.resolved);
        const keep = new Set<string>();
        for (const topic of this.topics) {
            keep.add(topic.id);
            let card = this.cards.get(topic.id);
            if (!card) {
                card = new NoteCard(this, topic.id);
                this.cards.set(topic.id, card);
            }
            card.update(topic, undo.get(topic.id) || null);
            if (topic.source.status === 'attached' && Number.isInteger(topic.source.line)) this.lines.set(topic.id, topic.source.line as number);
        }
        for (const [id, card] of this.cards) {
            if (keep.has(id)) continue;
            card.destroy();
            this.cards.delete(id);
            if (this.activeId === id) this.activeId = '';
        }
        if (this.topics.some((topic) => topic.anchor.kind === 'range')) this.adapter.revive?.(this);
        if (this.draft?.settling && this.cards.has(this.draft.settling.id)) this.finishDraft(this.draft);
        this.applyState();
        if (this.pendingActive && this.cards.has(this.pendingActive)) {
            const id = this.pendingActive;
            this.pendingActive = '';
            if (this.activate(id)) {
                host.railChanged();
                return;
            }
        }
        this.place();
        host.railChanged();
    }

    private syncHeader({ open, attention, ready, showResolved }: { open: number; attention: number; ready: boolean; showResolved: boolean }): void {
        const lang = language();
        const labels = `${lang}|${open}|${attention}|${ready}`;
        if (labels !== this.labels) {
            this.labels = labels;
            writeText(this.titleText, t('Comments'));
            writeText(this.count, String(open));
            this.count.hidden = !open;
            this.attention.hidden = !attention;
            setButtonLabel(this.attention, t('{count} need attention', { count: attention }));
            this.filter.relabel({ all: t('All'), unresolved: t('Unresolved') });
            writeAttribute(this.filter.el, 'aria-label', t('Filter'));
            this.add.disabled = !ready;
            relabel(this.add, 'Comment on the selection or the whole note');
            relabel(this.board, 'Show all comments in the sidebar');
            writeAttribute(this.el, 'aria-label', t('Comments'));
            writeText(this.chipCount, open ? String(open) : '');
            this.chip.dataset.tone = attention ? 'orange' : 'accent';
            writeAttribute(this.chip, 'aria-label', t('Show comments ({count})', { count: open }));
        }
        const filter = showResolved ? 'all' : 'unresolved';
        if (this.filterValue !== filter) {
            this.filterValue = filter;
            this.filter.set(filter);
        }
    }

    /** Whether the draft still belongs here: the same note, also after a rename. */
    private draftBelongs(path: string): boolean {
        const capture = this.draft?.capture;
        if (!capture) return false;
        if (capture.anchor.path === path) return true;
        const file = this.adapter.source()?.file;
        return Boolean(capture.file) && capture.file === file && file?.path === path;
    }

    /** Which notes go where: every note with a place, the draft at its passage. */
    place(): void {
        if (!this.alive) return;
        const { scroller } = this.adapter;
        if (this.el.parentNode !== scroller && scroller.isConnected) scroller.appendChild(this.el);
        const items: RailItem[] = [];
        for (const topic of this.topics) {
            const card = this.cards.get(topic.id);
            if (!card) continue;
            const ref = card.document ? null : this.adapter.ref(topic, this);
            const fixed = ref == null && card.ghost && Number.isFinite(card.lastTop) ? (card.lastTop as number) : null;
            if (!card.document && ref == null && fixed === null) {
                card.el.hidden = true;
                continue;
            }
            items.push({ id: topic.id, el: card.el, document: card.document, created: card.created, ref, fixed });
        }
        if (this.draft) items.push({ id: DRAFT, el: this.draft.el, document: this.draft.document, created: '', ref: this.draft.document ? null : this.adapter.draftRef() });
        this.items = items;
        this.schedule();
    }

    private inset(scroller: HTMLElement): number {
        try {
            return parseFloat(this.win?.getComputedStyle(scroller).paddingTop ?? '') || 0;
        } catch {
            return 0;
        }
    }

    /** Measure (no writes): the pane, the text column, each note's passage and height. */
    read(): Measured | { hidden: true } | null {
        if (!this.alive || !this.el.isConnected) return null;
        const { scroller } = this.adapter;
        const box = scroller.getBoundingClientRect();
        if (!box.width || !scroller.clientWidth) return { hidden: true };
        const [sx, sy] = this.adapter.scale();
        const inset = this.inset(scroller);
        const toY = (y: number) => (y - box.top) / sy + scroller.scrollTop;
        const toX = (x: number) => (x - box.left) / sx + scroller.scrollLeft;
        const content = this.adapter.content()?.getBoundingClientRect();
        const extent = this.adapter.extent()?.getBoundingClientRect();
        const tops = this.adapter.anchors(this.items, toY);
        const cap = this.cap.getBoundingClientRect();
        for (const item of this.items) if (item.fixed != null && !tops.has(item.id)) tops.set(item.id, item.fixed);
        const mark = this.pendingGlide ? this.markPlace(this.pendingGlide.keep, tops, scroller) : null;
        const drift = !this.pendingGlide && this.glide?.mark ? this.driftOf(this.glide.mark, tops, scroller) : 0;
        return {
            mark,
            drift,
            width: scroller.clientWidth,
            frame: Math.round(box.width / (sx || 1)),
            contentRight: content ? toX(content.right) : 0,
            bottom: extent ? toY(extent.bottom) : 0,
            readable: Boolean(this.adapter.root?.classList.contains('is-readable-line-width')),
            header: (this.header.offsetHeight || 0) + inset,
            headerHeight: this.header.offsetHeight || 0,
            chip: this.chip.offsetHeight || 0,
            inset,
            scrollTop: scroller.scrollTop,
            scrollLeft: scroller.scrollLeft,
            box: { left: box.left, top: box.top, right: box.left + scroller.clientWidth * sx, bottom: box.top + scroller.clientHeight * sy, sx, sy, capTop: cap.top },
            tops,
            heights: new Map(
                this.items.map((item) => {
                    let height = !this.dirtyHeights.has(item.id) ? this.cachedHeights.get(item.id) ?? 0 : 0;
                    if (!(height > 0)) {
                        height = item.el.offsetHeight || 0;
                        if (height > 0) {
                            this.cachedHeights.set(item.id, height);
                            this.dirtyHeights.delete(item.id);
                        }
                    }
                    return [item.id, height] as [string, number];
                }),
            ),
        };
    }

    /** Lay out (writes only). Returns true when another measure is due (the mode changed). */
    write(measured: Measured | { hidden: true } | null): boolean {
        if (!measured || measured.hidden || !this.alive) return false;
        const m = measured as Measured;
        const width = this.host.settings.marginWidth || 280;
        const fold = this.foldable;
        const key = `${m.frame ?? m.width}|${width}|${m.readable}|${fold}`;
        if (this.mode === 'reserve' && key !== this.modeKey) {
            this.reserve(false);
            this.mode = '';
            return true;
        }
        if (this.mode !== 'reserve') {
            const room = m.width - m.contentRight >= width + 2 * GUTTER;
            const mode = room ? 'wide' : m.width >= COMPACT_BELOW && this.adapter.root ? 'reserve' : 'compact';
            if (mode !== this.mode) {
                this.setMode(mode, key, width);
                if (mode === 'reserve') return true;
            }
        }
        const markers = this.markersShown;
        const chip = markers && !this.chip.hidden ? m.chip || 22 : 0;
        const left = markers
            ? m.width - MARKER - 4
            : this.mode === 'wide'
              ? m.contentRight + Math.min(48, Math.max(GUTTER, (m.width - m.contentRight - width) / 2))
              : m.width - width - GUTTER;
        if (this.pendingGlide) {
            const glide = this.pendingGlide;
            this.pendingGlide = null;
            if (this.mode === 'reserve') {
                this.startGlide(glide.open, m.mark);
                return true;
            }
        }
        const ending = Boolean(this.glide);
        if (ending && Math.abs(m.drift) >= 0.5) this.adapter.scroller.scrollTop += m.drift;
        const railLeft = Math.max(0, Math.round(left));
        const railWidth = markers ? MARKER : width;
        const applied = this.appliedStyles;
        const leftPx = `${railLeft}px`;
        const widthPx = `${railWidth}px`;
        if (applied.railLeft !== leftPx) {
            applied.railLeft = leftPx;
            this.el.style.left = leftPx;
        }
        if (applied.railWidth !== widthPx) {
            applied.railWidth = widthPx;
            this.el.style.width = widthPx;
        }
        const capTop = this.mode === 'compact' ? `${Math.round(m.inset)}px` : '0px';
        if (applied.chipTop !== capTop) {
            applied.chipTop = capTop;
            this.chip.style.top = capTop;
        }
        const cluster = markers && !this.chip.hidden ? 24 : 0;
        const barEnd = cluster ? cluster + 4 : 0;
        const barRight = railLeft + railWidth - barEnd;
        const barLeft = markers ? barRight - width : railLeft;
        const barW = `${width}px`;
        const barE = `${barEnd}px`;
        if (applied.barWidth !== barW) {
            applied.barWidth = barW;
            this.el.style.setProperty('--alphaino-comments-bar-width', barW);
        }
        if (applied.barEnd !== barE) {
            applied.barEnd = barE;
            this.el.style.setProperty('--alphaino-comments-bar-end', barE);
        }
        const placed = layoutNotes(
            this.items
                .filter((item) => m.tops.has(item.id))
                .map((item) => ({ id: item.id, anchor: m.tops.get(item.id), height: m.heights.get(item.id) || (markers ? MARKER : ESTIMATE), document: item.document, created: item.created })),
            { activeId: markers ? '' : this.draft ? DRAFT : this.activeId, gap: markers ? 2 : GAP, top: markers ? (chip ? m.inset + chip + 6 : 0) : m.header + GAP },
        );
        const tops = new Map(placed.map((note) => [note.id, note]));
        let bottom = m.bottom;
        let revealedHeight = false;
        for (const item of this.items) {
            const note = tops.get(item.id);
            const wasHidden = item.el.hidden;
            item.el.hidden = !note;
            if (note) {
                if (wasHidden && !((m.heights.get(item.id) ?? 0) > 0)) {
                    this.dirtyHeights.add(item.id);
                    revealedHeight = true;
                }
                const noteTop = `${Math.round(note.top)}px`;
                if (applied.cardTops.get(item.el) !== noteTop) {
                    applied.cardTops.set(item.el, noteTop);
                    item.el.style.setProperty('--alphaino-comments-note-top', noteTop);
                }
                const placedCard = this.cards.get(item.id) || (item.id === DRAFT ? this.draft : null);
                if (placedCard) placedCard.placedTop = Math.round(note.top);
                bottom = Math.max(bottom, note.top + note.height + GAP);
            }
            const card = this.cards.get(item.id);
            if (card && m.tops.has(item.id)) card.lastTop = m.tops.get(item.id);
        }
        if (revealedHeight && !this.observer) this.schedule();
        const railHeight = `${Math.ceil(Math.max(0, bottom))}px`;
        if (applied.railHeight !== railHeight) {
            applied.railHeight = railHeight;
            this.el.style.height = railHeight;
        }
        this.scrollTop = m.scrollTop;
        const clientX = (x: number) => m.box.left + (x - m.scrollLeft) * m.box.sx;
        this.geometry = {
            ...m.box,
            railLeft,
            railWidth,
            scrollLeft: m.scrollLeft,
            inset: m.inset,
            headerHeight: m.headerHeight,
            bar: { left: clientX(barLeft), right: clientX(barRight), top: m.box.capTop, bottom: m.box.capTop + m.headerHeight * m.box.sy },
        };
        if (this.draft?.wantsFocus && tops.has(DRAFT)) {
            const draft = this.draft;
            draft.wantsFocus = false;
            this.defer(() => {
                if (this.draft === draft) draft.editor.focus();
            });
        }
        if (ending) this.endGlide();
        this.host.railChanged();
        return false;
    }

    private setMode(mode: 'wide' | 'reserve' | 'compact', key: string, width: number): void {
        const shown = this.shown;
        this.mode = mode;
        this.modeKey = key;
        this.reserve(mode === 'reserve', width);
        this.el.classList.toggle('is-compact', mode === 'compact');
        if (mode === 'compact') {
            for (const card of this.cards.values()) card.expand(false);
            this.activeId = '';
            this.unfolded = false;
            if (this.draft) this.defer(() => this.draftToPopover());
        }
        this.applyState();
        if (shown !== this.shown) this.defer(() => this.host.syncBubbles());
    }

    /** Make room beside the text: the text column moves aside (in one step while the margin opens). */
    private reserve(on: boolean, width = 0): void {
        const root = this.adapter.root;
        if (!root) return;
        const glide = on && this.foldable;
        root.classList.toggle('alphaino-comments-reserve', on && !glide);
        root.classList.toggle('alphaino-comments-glide', glide);
        if (on) root.style.setProperty('--alphaino-comments-reserve', `${width + 2 * GUTTER}px`);
        else root.style.removeProperty('--alphaino-comments-reserve');
        if (glide) this.glideTo(this.unfolded ? 1 : 0);
        else root.style.removeProperty('--alphaino-comments-glide');
    }

    private glideTo(value: number): void {
        this.adapter.root?.style.setProperty('--alphaino-comments-glide', String(value));
    }

    private startGlide(open: boolean, mark: RailMark | null): void {
        this.glideTo(open ? 1 : 0);
        if (!this.glide) this.host.pauseMarks = (this.host.pauseMarks || 0) + 1;
        this.glide = { mark };
        this.el.classList.add('is-gliding');
        if (mark) this.adapter.holdAnchor?.(true);
    }

    private endGlide(): void {
        if (!this.glide) return;
        const after = this.afterGlide;
        this.afterGlide = null;
        this.glide = null;
        this.adapter.holdAnchor?.(false);
        this.el.classList.remove('is-gliding');
        this.host.pauseMarks = Math.max(0, (this.host.pauseMarks || 0) - 1);
        if (!this.host.pauseMarks) for (const redraw of this.host.readingRefresh) redraw();
        this.defer(() => {
            after?.();
            this.track();
        });
    }

    /** The line to keep level while the text column moves: an opened thread's passage, the caret's line, or the top line. */
    private markPlace(keep: 'top' | 'caret' | { topic: string }, tops: Map<string, number>, scroller: HTMLElement): RailMark | null {
        if (typeof keep === 'object' && keep.topic && tops.has(keep.topic)) {
            const y = (tops.get(keep.topic) as number) - scroller.scrollTop;
            if (y >= 0 && y <= scroller.clientHeight) return { topic: keep.topic, y };
        }
        return this.adapter.mark?.(keep === 'caret' ? 'caret' : 'top') || null;
    }

    private driftOf(mark: RailMark, tops: Map<string, number>, scroller: HTMLElement): number {
        if (mark.topic) return tops.has(mark.topic) ? (tops.get(mark.topic) as number) - scroller.scrollTop - mark.y : 0;
        return this.adapter.drift?.(mark) || 0;
    }

    applyState(): void {
        if (!this.alive) return;
        if (!this.foldable) {
            this.cursorTopic = '';
            this.clear('hot');
            this.clear('fold');
        }
        const foldable = this.foldable && this.shown;
        const folded = foldable && !this.unfolded;
        this.el.classList.toggle('is-foldable', foldable);
        this.el.classList.toggle('is-folded', folded);
        writeAttribute(this.chip, 'aria-expanded', String(foldable && !folded));
        this.chip.hidden = !folded || !this.hasContent;
        if (!this.barAvailable) this.setHeader(false);
        const buttons = this.foldable && this.markersShown;
        for (const card of this.cards.values()) {
            if (buttons) card.el.setAttribute('role', 'button');
            else card.el.removeAttribute('role');
        }
    }

    private setOpen(open: boolean, { keep = 'top' }: { keep?: 'top' | 'caret' | { topic: string } } = {}): void {
        open = Boolean(open);
        if (!this.foldable || open === this.unfolded) {
            this.applyState();
            return;
        }
        this.unfolded = open;
        this.clear('hot');
        this.clear('fold');
        this.setHeader(false);
        this.pointer.moved = false;
        if (this.geometry) this.geometry = { ...this.geometry, railWidth: 0, bar: null };
        if (!open) {
            for (const card of this.cards.values()) {
                card.expand(false);
                card.el.classList.remove('is-active');
            }
            this.activeId = '';
        }
        if (this.mode === 'reserve' && this.adapter.root) this.pendingGlide = { open, keep };
        this.applyState();
        this.place();
        if (open) this.track();
    }

    unfold(): boolean {
        if (!this.alive || !this.shown || !this.foldable) return false;
        this.setOpen(true);
        return true;
    }

    fold({ focusText = false }: { focusText?: boolean } = {}): boolean {
        if (!this.alive || !this.shown || !this.foldable || !this.unfolded || this.holds({ keyboard: true })) return false;
        const inside = this.el.contains(this.doc.activeElement);
        this.setOpen(false, { keep: 'caret' });
        if (focusText && inside) {
            this.adapter.focus?.();
            const active = this.doc.activeElement as HTMLElement | null;
            if (active && this.el.contains(active)) active.blur?.();
        }
        return true;
    }

    /** The command "Show comments in the margin": open and focus it, or fold it and go back to the text. */
    toggle(): void {
        if (!this.alive) return;
        if (!this.shown) {
            if (this.cursorTopic) this.popover(this.cursorTopic);
            return;
        }
        if (this.el.contains(this.doc.activeElement)) {
            if (!this.fold({ focusText: true }) && !this.foldable) this.adapter.focus?.();
            return;
        }
        this.unfold();
        this.focusInside();
    }

    private focusInside(): void {
        const g = this.geometry;
        const top = this.scrollTop || 0;
        const bottom = top + (g ? g.bottom - g.top : Number.POSITIVE_INFINITY);
        const visible = (card: NoteCard | undefined): card is NoteCard => Boolean(card) && !(card as NoteCard).el.hidden && (card as NoteCard).el.isConnected;
        const active = this.cards.get(this.activeId);
        const cursor = this.cards.get(this.cursorTopic);
        const inView = [...this.cards.values()]
            .filter(visible)
            .map((card) => [card, card.placedTop || 0] as [NoteCard, number])
            .filter(([, y]) => y >= top && y < bottom)
            .sort((a, b) => a[1] - b[1]);
        const target = visible(active) && active.expanded && active.fold ? active.fold : visible(cursor) ? cursor.el : inView[0]?.[0].el || (this.add.disabled ? this.board : this.add);
        target.focus({ preventScroll: true });
    }

    noteFocused(el: HTMLElement): void {
        if (this.isFolded && this.shown && el.matches(':focus-visible')) this.setOpen(true);
    }

    /** Whether something in use keeps the margin open: a draft, a reply, an edit, a menu, a confirmation, an Undo, selected text. */
    private holds({ keyboard = false }: { keyboard?: boolean } = {}): boolean {
        if (this.draft || (this.host.reattaching && this.cards.has(this.host.reattaching.id))) return true;
        for (const card of this.cards.values()) if (card.pending || (card.expanded && card.thread.querySelector(IN_USE))) return true;
        if (this.doc.body?.querySelector(':scope > .menu')) return true;
        if (keyboard) return false;
        // Text selected in a comment, to copy it: folding would take it away. A click elsewhere ends it, and the fold follows.
        if (this.holdsSelection()) return true;
        const active = this.doc.activeElement;
        if (active && this.el.contains(active) && (active.matches(':focus-visible') || active.closest('.alphaino-live-editor'))) return true;
        return Boolean(this.list.matches(':hover'));
    }

    /** The page's selection lies in the margin. */
    private holdsSelection(): boolean {
        const selection = this.doc.getSelection();
        return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(this.el));
    }

    /** The cursor (or a selection) is in a thread's passage: after a short rest, that thread opens. */
    cursorAt(id: string): void {
        id = this.alive && this.foldable ? String(id || '') : '';
        if (id === this.cursorTopic) return;
        this.cursorTopic = id;
        this.clear('cursor');
        if (!id) {
            this.scheduleFold();
            return;
        }
        if (this.shown) {
            this.timers.cursor = this.later(CURSOR_REST_MS, () => {
                this.timers.cursor = null;
                if (this.cursorTopic === id && this.cards.has(id)) this.activate(id, { keep: 'caret' });
            });
        }
    }

    /** A click in the text outside any underline folds the margin. */
    textClick(): void {
        if (this.foldable && this.shown && this.unfolded && !this.glide && !this.holds()) this.setOpen(false, { keep: 'caret' });
    }

    private pointerMoved(event: PointerEvent): void {
        const p = this.pointer;
        if (event.clientX !== p.x || event.clientY !== p.y) p.moved = true;
        p.x = event.clientX;
        p.y = event.clientY;
        p.buttons = event.buttons || 0;
        p.inside = true;
        if (!this.shown || this.pointerFrame !== null) return;
        this.pointerFrame = nextFrame(this.win, () => {
            this.pointerFrame = null;
            this.track();
        });
    }

    /** Where the pointer is: in the hot zone at the right edge, over the open margin, or near the header's place. */
    private near(): { hot: boolean; over: boolean; band: boolean } {
        const g = this.geometry;
        const p = this.pointer;
        if (!g || !p.inside || p.x < g.left || p.x > g.right || p.y < g.top || p.y > g.bottom) return { hot: false, over: false, band: false };
        const left = g.left + (g.railLeft - g.scrollLeft) * (g.sx || 1);
        const b = g.bar;
        const onBar = Boolean(b) && this.headerShown && p.x >= (b as NonNullable<Geometry['bar']>).left && p.x <= (b as NonNullable<Geometry['bar']>).right && p.y >= (b as NonNullable<Geometry['bar']>).top && p.y <= (b as NonNullable<Geometry['bar']>).bottom;
        const edge = p.x >= g.right - HOT_ZONE;
        const hot = edge && !onBar;
        const band = Boolean(b) && p.x >= (b as NonNullable<Geometry['bar']>).left - BAR_BAND && p.x <= (b as NonNullable<Geometry['bar']>).right + BAR_BAND && p.y <= (b as NonNullable<Geometry['bar']>).bottom + BAR_BAND && (onBar || !(this.isFolded && edge));
        return { hot, over: !this.markersShown && p.x >= left && p.x <= left + g.railWidth * (g.sx || 1), band };
    }

    track(): void {
        if (!this.alive) return;
        if (!this.shown) {
            this.clear('hot');
            this.setHeader(false);
            return;
        }
        const near = this.near();
        if (!this.foldable || this.glide) this.clear('hot');
        else if (!this.unfolded) {
            if (!near.hot || this.pointer.buttons || !this.hasContent) this.clear('hot');
            else if (this.timers.hot == null) {
                this.timers.hot = this.later(HOT_DELAY, () => {
                    this.timers.hot = null;
                    if (!this.unfolded && !this.glide && this.near().hot && !this.pointer.buttons) this.setOpen(true);
                });
            }
        } else if (near.hot || near.over) this.clear('fold');
        else this.scheduleFold();
        this.updateHeader(near);
    }

    private scheduleFold(delay = FOLD_DELAY): void {
        if (!this.alive || !this.foldable || !this.unfolded || this.timers.fold != null) return;
        this.timers.fold = this.later(delay, () => {
            this.timers.fold = null;
            this.tryFold();
        });
    }

    private tryFold(): void {
        if (!this.alive || !this.foldable || !this.unfolded || !this.shown) return;
        const near = this.near();
        if (near.hot || near.over) return;
        if (this.glide || this.cursorTopic || this.holds()) {
            this.scheduleFold();
            return;
        }
        this.setOpen(false);
    }

    private get headerShown(): boolean {
        return this.el.classList.contains('is-header-shown');
    }

    private setHeader(on: boolean): void {
        if (!on) this.clear('bar');
        this.el.classList.toggle('is-header-shown', Boolean(on));
    }

    private get barAvailable(): boolean {
        return this.shown && Boolean(this.geometry?.bar) && !this.glide && !this.pendingGlide && (!this.isFolded || !this.chip.hidden);
    }

    /** The header shows while the pointer is near its place (not right after a scroll), and hides shortly after it leaves. */
    private updateHeader(near = this.near()): void {
        if (!this.barAvailable) {
            this.setHeader(false);
            return;
        }
        const shown = this.headerShown;
        if (near.band || (shown && this.header.matches(':hover'))) {
            if (!shown && !this.pointer.moved) return;
            const wait = SCROLL_QUIET - (Date.now() - this.scrolledAt);
            if (!shown && wait > 0) {
                if (this.timers.bar == null) {
                    this.timers.bar = this.later(wait + 16, () => {
                        this.timers.bar = null;
                        this.updateHeader();
                    });
                }
                return;
            }
            this.clear('bar');
            this.setHeader(true);
            return;
        }
        if (!shown) {
            this.clear('bar');
            return;
        }
        if (this.timers.bar == null) {
            this.timers.bar = this.later(BAR_HIDE, () => {
                this.timers.bar = null;
                if (!this.near().band && !this.header.matches(':hover')) this.setHeader(false);
            });
        }
    }

    private scrolled(): void {
        this.scrolledAt = Date.now();
        this.pointer.moved = false;
        try {
            this.scrollTop = this.adapter.scroller.scrollTop;
        } catch {
            this.scrollTop = 0;
        }
        if (this.timers.scroll == null) {
            this.el.classList.add('is-scrolling');
            this.timers.scroll = this.later(SCROLL_QUIET, () => this.scrollSettled());
        }
        this.setHeader(false);
    }

    private scrollSettled(): void {
        const wait = SCROLL_QUIET - (Date.now() - this.scrolledAt);
        if (wait > 0) {
            this.timers.scroll = this.later(wait, () => this.scrollSettled());
            return;
        }
        this.timers.scroll = null;
        this.el.classList.remove('is-scrolling');
    }

    /** Expand one thread's note (the others fold); a folded margin opens first. */
    activate(id: string, { focus = false, keep = null }: { focus?: boolean; keep?: 'top' | 'caret' | { topic: string } | null } = {}): boolean {
        const card = this.cards.get(id);
        if (!this.shown || !card || (card.el.hidden && !this.items.some((item) => item.id === id))) return false;
        if (this.isFolded) this.setOpen(true, { keep: keep || { topic: id } });
        for (const [other, entry] of this.cards) if (other !== id) entry.expand(false);
        this.activeId = id;
        for (const entry of this.cards.values()) entry.el.classList.toggle('is-active', entry.id === id);
        const expand = () => {
            if (this.alive && this.activeId === id && this.cards.get(id) === card) {
                card.expand(true, { focus });
                this.place();
            }
        };
        if (this.pendingGlide || this.glide) {
            this.afterGlide = expand;
            this.place();
        } else expand();
        return true;
    }

    collapse(id: string, { focus = false }: { focus?: boolean } = {}): void {
        const card = this.cards.get(id);
        if (!card || !this.alive) return;
        card.expand(false);
        card.el.classList.remove('is-active');
        if (this.activeId === id) this.activeId = '';
        this.place();
        if (focus && card.el.isConnected) card.el.focus({ preventScroll: true });
    }

    /** Pointing at a note highlights its passage. */
    hover(id: string, on: boolean): void {
        try {
            this.adapter.highlight(on ? id : '');
        } catch {
            // The view is gone.
        }
    }

    /** Pointing at an underline highlights its notes. */
    highlight(ids: string[]): void {
        const key = ids.join(' ');
        if (key === this.highlighted) return;
        this.highlighted = key;
        for (const [id, card] of this.cards) card.el.classList.toggle('is-hovered', ids.includes(id));
    }

    /** A draft note for a new comment at `ref` (the margin opens; any other draft goes). */
    compose(capture: MarginCapture, ref: RailRef | null): boolean {
        if (!this.shown) return false;
        if (this.isFolded) this.setOpen(true, { keep: 'caret' });
        this.cancelDraft(false);
        for (const card of this.cards.values()) {
            card.expand(false);
            card.el.classList.remove('is-active');
        }
        this.activeId = '';
        this.adapter.setDraft(ref);
        this.draft = new DraftCard(this, capture);
        this.place();
        return true;
    }

    /** Close the draft (its text stays for the next draft on this note). */
    cancelDraft(focusSource = true): void {
        const draft = this.draft;
        if (!draft) return;
        this.draft = null;
        draft.destroy();
        this.adapter.setDraft(null);
        this.place();
        if (focusSource) this.adapter.focus?.();
    }

    posted(draft: DraftCard, result: { id: string } | null | undefined): void {
        this.host.composeDrafts.delete(draft.draftKey);
        if (!result?.id) {
            this.finishDraft(draft);
            this.requestSync();
            return;
        }
        this.adapter.provisional?.(result.id, draft.capture.anchor, this);
        this.pendingActive = result.id;
        draft.settle(result.id);
        this.requestSync();
    }

    finishDraft(draft: DraftCard): void {
        if (this.draft !== draft) return;
        this.draft = null;
        draft.destroy();
        this.adapter.setDraft(null);
        this.place();
    }

    /** A draft the margin can no longer show (it became compact) moves into the floating composer with its text. */
    private draftToPopover(): void {
        const draft = this.draft;
        if (!draft || this.shown || draft.busy) return;
        const capture = draft.capture;
        const anchor = this.adapter.scroller;
        this.draft = null;
        draft.destroy();
        this.adapter.setDraft(null);
        this.place();
        void this.host.run(() => this.host.composeFloating(capture, anchor));
    }

    popover(topicId: string): void {
        const card = this.cards.get(topicId);
        void this.host.run(() => this.host.showThread(topicId, { anchor: card?.el?.isConnected ? card.el : null }));
    }

    /** The first unresolved thread lost from its passage. */
    showLost(): void {
        const topic = this.topics.find((item) => passageState(item) && !item.resolved);
        if (!topic) return;
        if (this.shown) {
            this.unfold();
            this.activate(topic.id, { focus: true });
        } else this.popover(topic.id);
    }

    undo(card: NoteCard): void {
        const entry = card.pending;
        if (!entry || !this.alive) return;
        card.failure = '';
        void runBusy(card.undoButton, () => this.host.undo(entry.id))
            .catch(() => {
                card.failure = t('The action failed. Refresh and try again.');
            })
            .finally(() => {
                if (!this.alive) return;
                if (card.undoError) {
                    writeText(card.undoError, card.failure);
                    card.undoError.hidden = !card.failure;
                }
                this.requestSync();
            });
    }

    destroy(): void {
        if (!this.alive) return;
        this.alive = false;
        for (const cancel of [this.syncFrame, this.frame, this.pointerFrame]) cancel?.();
        this.syncFrame = null;
        this.frame = null;
        this.pointerFrame = null;
        if (this.glide) {
            this.glide = null;
            this.adapter.holdAnchor?.(false);
            this.host.pauseMarks = Math.max(0, (this.host.pauseMarks || 0) - 1);
        }
        this.afterGlide = null;
        for (const name of Object.keys(this.timers) as TimerName[]) this.clear(name);
        for (const off of this.listeners.splice(0)) off();
        this.observer?.disconnect();
        this.draft?.destroy();
        this.draft = null;
        for (const card of this.cards.values()) card.destroy();
        this.cards.clear();
        this.items = [];
        this.reserve(false);
        this.el.remove();
        this.adapter.teardown?.();
        try {
            this.adapter.highlight('');
        } catch {
            // The view is gone.
        }
        this.host.owner.removeChild(this.owner);
        this.host.rails.delete(this);
        this.host.syncBubbles();
    }
}

// ---------------------------------------------------------------------------
// The two views
// ---------------------------------------------------------------------------

/** What an editor margin reads from its editor (the comments extension's instance). */
export interface EditorRailSource {
    readonly view: EditorView;
    readonly ctx: { path: string; source: MarkdownView } | null;
    /** The passages the editor shows, by thread. */
    readonly anchors: Map<string, { from: number; to: number }>;
    draftPos: number | null;
    hover(id: string): void;
    provisional(id: string, anchor: CommentAnchor): void;
}

/** The margin of a Live Preview or Source mode editor. */
export function editorRail(host: MarginHost, cm: EditorRailSource): MarginRail {
    const view = cm.view;
    return new MarginRail(host, {
        kind: 'editor',
        scroller: view.scrollDOM,
        root: (view.dom.closest('.markdown-source-view') as HTMLElement | null) || null,
        path: () => cm.ctx?.path || '',
        source: () => cm.ctx?.source || null,
        text: () => view.state.doc.toString(),
        content: () => view.contentDOM,
        extent: () => (view.contentDOM.closest('.cm-sizer') as HTMLElement | null) || view.contentDOM,
        scale: () => [view.scaleX || 1, view.scaleY || 1],
        ref: (topic) => {
            const range = cm.anchors.get(topic.id);
            if (range) return range.from;
            const line = topic.source.lastLine;
            const doc = view.state.doc;
            return Number.isInteger(line) ? doc.line(Math.min(doc.lines, (line as number) + 1)).from : null;
        },
        draftRef: () => cm.draftPos,
        setDraft: (pos) => {
            cm.draftPos = typeof pos === 'number' && Number.isInteger(pos) ? pos : null;
        },
        anchors(items, toY) {
            const tops = new Map<string, number>();
            const top = toY(view.documentTop);
            const size = view.state.doc.length;
            for (const item of items) {
                if (item.document) tops.set(item.id, 0);
                else if (typeof item.ref === 'number' && Number.isInteger(item.ref)) tops.set(item.id, top + view.lineBlockAt(Math.max(0, Math.min(item.ref, size))).top);
            }
            return tops;
        },
        request(rail) {
            const job = {
                key: rail,
                read: () => rail.read(),
                write: (measured: ReturnType<MarginRail['read']>) => {
                    if (rail.write(measured)) view.requestMeasure(job);
                },
            };
            view.requestMeasure(job);
        },
        highlight: (id) => cm.hover(id),
        provisional: (id, anchor) => cm.provisional(id, anchor),
        mark(kind) {
            if (kind !== 'caret') return null;
            const head = view.state.selection.main.head;
            const at = view.coordsAtPos(head);
            const box = view.scrollDOM.getBoundingClientRect();
            return at && at.top >= box.top && at.bottom <= box.bottom ? { pos: head, y: at.top - box.top } : null;
        },
        drift(mark) {
            const at = view.coordsAtPos(Math.min(mark.pos ?? 0, view.state.doc.length));
            return at ? at.top - view.scrollDOM.getBoundingClientRect().top - mark.y : 0;
        },
        focus: () => {
            try {
                view.focus();
            } catch {
                // Detached.
            }
        },
        captureNew: () => {
            const source = cm.ctx?.source;
            if (!source?.editor) throw new Error('Open a Markdown editor first.');
            return host.captureEditor(source, true);
        },
    });
}

/** The margin of a Reading view (`scroller` is its `.markdown-preview-view`). */
export function readingRail(host: MarginHost, markdownView: MarkdownView, scroller: HTMLElement): MarginRail {
    const sizer = () => (scroller.querySelector('.markdown-preview-sizer') as HTMLElement | null) || scroller;
    let draftRef: RailRef | null = null;
    let positioned = true;
    try {
        positioned = scroller.ownerDocument.defaultView?.getComputedStyle(scroller).position !== 'static';
    } catch {
        // Keep it as it is.
    }
    if (!positioned) scroller.classList.add('alphaino-comments-margin-host');
    const pathOf = () => markdownView.file?.path || '';
    const threadsAt = (rail: MarginRail, range: Range) => readingThreadsAt(host, pathOf(), range).map((item) => ({ ...item, created: rail.cards.get(item.id)?.created }));
    return new MarginRail(host, {
        kind: 'reading',
        scroller,
        root: scroller,
        init: (rail) => {
            rail.observe(scroller);
            if (sizer() !== scroller) rail.observe(sizer());
            const doc = scroller.ownerDocument;
            const win = doc.defaultView;
            let frame: (() => void) | null = null;
            const caret = () => {
                frame = null;
                const selection = doc.getSelection();
                const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
                if (!rail.alive || !range || !scroller.contains(range.startContainer) || rail.el.contains(range.startContainer)) return;
                rail.cursorAt(pickThread(threadsAt(rail, range)));
            };
            rail.listen(doc, 'selectionchange', () => {
                if (frame === null) frame = nextFrame(win, caret);
            });
            rail.listen(scroller, 'click', (event) => {
                if ((event.target as Element | null)?.closest?.('a, button, input, textarea, select, label, .alphaino-comments-margin')) return;
                const selection = doc.getSelection();
                const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
                if (range && !range.collapsed) return;
                if (range && scroller.contains(range.startContainer) && threadsAt(rail, range).length) return;
                rail.textClick();
            });
            rail.listeners.push(() => {
                const cancel = frame;
                frame = null;
                cancel?.();
            });
        },
        // A Reading view rendered before the comments loaded has no sections registered: render it once more.
        revive: (rail) => {
            if (rail.revived || host.readingSections(pathOf()).length) return;
            rail.revived = true;
            try {
                markdownView.previewMode?.rerender?.(true);
            } catch {
                // Not rendered yet.
            }
        },
        teardown: () => {
            if (!positioned) scroller.classList.remove('alphaino-comments-margin-host');
        },
        path: pathOf,
        source: () => markdownView,
        text: () => host.snapshot(pathOf())?.text ?? null,
        content: sizer,
        extent: sizer,
        scale: () => [1, 1],
        ref: (topic, rail) => {
            const attached = topic.source.status === 'attached';
            const line = attached ? topic.source.line : rail.lines.get(topic.id) ?? topic.source.lastLine;
            return Number.isInteger(line) ? { line: line as number, from: attached ? topic.source.from ?? null : null } : null;
        },
        draftRef: () => draftRef,
        setDraft: (ref) => {
            draftRef = ref || null;
        },
        anchors(items, toY) {
            const tops = new Map<string, number>();
            const path = pathOf();
            const snapshot = path ? host.snapshot(path) : null;
            const sections = snapshot ? renderedSections(host, path, scroller, snapshot) : [];
            for (const item of items) {
                if (item.document) {
                    tops.set(item.id, 0);
                    continue;
                }
                const ref = typeof item.ref === 'object' ? item.ref : null;
                const element = ref?.element;
                if (element) {
                    if (element.isConnected && scroller.contains(element)) tops.set(item.id, toY(element.getBoundingClientRect().top));
                    continue;
                }
                const section = snapshot && ref && Number.isInteger(ref.line) ? sectionAt(sections, ref.line as number) : null;
                if (section && snapshot) tops.set(item.id, toY(sectionTop(section.el, section.info, snapshot, ref?.from ?? null) ?? section.el.getBoundingClientRect().top));
            }
            return tops;
        },
        request(rail) {
            if (rail.frame !== null || !rail.alive) return;
            rail.frame = nextFrame(rail.win, () => {
                rail.frame = null;
                for (let i = 0; i < 3 && rail.write(rail.read()); i++);
            });
        },
        highlight: (id) => {
            for (const line of scroller.ownerDocument.body?.querySelectorAll<HTMLElement>('.alphaino-comment-reading-line') ?? []) {
                line.classList.toggle('is-hovered', Boolean(id) && (line.dataset.alphainoTopics || '').split(' ').includes(id));
            }
        },
        provisional: (id, anchor, rail) => {
            const snapshot = host.snapshot(anchor.path);
            if (anchor.kind === 'range' && snapshot && typeof snapshot.text === 'string') rail.lines.set(id, lineAt(snapshot.text, Math.max(0, Math.min(anchor.from, snapshot.text.length))));
        },
        focus: () => {
            try {
                scroller.focus({ preventScroll: true });
            } catch {
                // Detached.
            }
        },
        mark(kind) {
            const box = scroller.getBoundingClientRect();
            const doc = scroller.ownerDocument;
            const inView = (rect: DOMRect | null | undefined): rect is DOMRect => Boolean(rect) && (rect as DOMRect).height > 0 && (rect as DOMRect).top >= box.top && (rect as DOMRect).top <= box.bottom;
            if (kind === 'caret') {
                const selection = doc.getSelection();
                const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
                const rect = range && scroller.contains(range.startContainer) ? range.getClientRects()[0] || range.getBoundingClientRect() : null;
                if (range && inView(rect)) return { range, y: rect.top - box.top };
            }
            for (const block of Array.from(sizer().children)) {
                const rect = block.getBoundingClientRect();
                if (rect.height > 0 && rect.bottom > box.top + 1) return { el: block, y: rect.top - box.top };
            }
            return null;
        },
        drift(mark) {
            const rect = mark.range ? mark.range.getClientRects()[0] || mark.range.getBoundingClientRect() : mark.el?.isConnected ? mark.el.getBoundingClientRect() : null;
            return rect && rect.height > 0 ? rect.top - scroller.getBoundingClientRect().top - mark.y : 0;
        },
        holdAnchor: (on) => {
            scroller.style.overflowAnchor = on ? 'none' : '';
        },
        captureNew: () => host.captureDocument(markdownView),
    });
}
