/**
 * Comments in the editor (Live Preview and Source mode), as Orbit Comments
 * draws them (editor-extension.js): view-only decorations, never a change to
 * the note.
 *
 * - Each unresolved thread's passage is underlined in its authors' colours,
 *   one lane per author, overlapping passages stacked (ui/ranges.ts). A
 *   passage that was deleted leaves a dot where it was.
 * - The passages follow every edit: text typed at a passage's edges never
 *   joins it, typing inside it does, replacing the whole passage gives the
 *   thread the new text (and typing on extends it), deleting it leaves a point
 *   that remembers the text, and undo (or pasting the text back, or moving
 *   it) brings back exactly that passage. A file changed from outside is not
 *   followed: its passages are found again.
 * - When the comments change, each passage is found again in the editor's
 *   text: an exact place (the anchor's offsets still hold) wins; otherwise a
 *   passage this editor followed through the user's own edits stays where it
 *   is; otherwise the place the anchor resolves to. (Orbit also records such
 *   followed places as hint files for other devices; AlphainO has none.)
 * - Pointing at an underline highlights its margin note; clicking it opens
 *   the note (or the floating card); the cursor resting in a passage opens it
 *   in a folded margin. Selecting text shows the selection pill.
 * - One margin per main editor while margins are on (ui/margin.ts).
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { StateEffect, StateField, type ChangeSet, type Extension, type Text, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { MarkdownView, type TFile } from 'obsidian';
import { bodyAskLogin, mentionSpans } from '../agents/asks';
import { commonPrefix, commonSuffix, type CommentAnchor } from './anchor';
import type { CommentRecord } from './journal';
import { agentChips, onAgentStatus, type AgentChip } from './ui/agentStatus';
import { personHue, personLabel } from './ui/dom';
import { editorRail, pickThread, type EditorRailSource, type MarginHost, type MarginRail } from './ui/margin';
import { stackedRanges, threadOwners, underlineStyle, type OwnedRange } from './ui/ranges';
import type { SelectionToolbar } from './ui/toolbar';
import type { PanelAnchor } from './ui/types';

/** A line's indentation and list, task or quote markers: formatting, not the passage, so never underlined. */
const LINE_PREFIX = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)(?:\[.\](?:[ \t]+|$))?)?/;

/** A passage's parts to underline, line by line, each without its line's prefix (see LINE_PREFIX). */
export function underlinedParts(doc: { lineAt(pos: number): { from: number; to: number; text: string } }, from: number, to: number): Array<{ from: number; to: number }> {
    const parts: Array<{ from: number; to: number }> = [];
    for (let at = from; at < to; ) {
        const line = doc.lineAt(at);
        const start = Math.max(at, line.from + (LINE_PREFIX.exec(line.text)?.[0].length ?? 0));
        const end = Math.min(to, line.to);
        if (end > start) parts.push({ from: start, to: end });
        at = line.to + 1;
    }
    return parts;
}

/** What the editor marks need from the plugin beyond the margin's. */
export interface EditorHost extends MarginHost {
    readonly active: boolean;
    readonly toolbars: Map<Document, SelectionToolbar>;
    toolbar(doc: Document): SelectionToolbar;
    /** Whether the selection pill shows on a note (in-note comments on, or its Change range waiting). */
    pillWanted(path?: string): boolean;
    /** Comment on `from`–`to` of `raw` (the editor's text when the pill was shown), unless the note changed since. */
    captureOffsets(view: MarkdownView, raw: string, from: number, to: number, geometry: PanelAnchor | null, expected: { file: TFile; path: string }): Promise<void>;
    /** The user's editing took out the @ of an ask typed in the note (bodyAsks.ts), or brought it back. */
    askMarkerGone(threadId: string): Promise<void>;
    askMarkerBack(threadId: string): Promise<void>;
}

/** An ask typed in the note (bodyAsks.ts), as an editor holds it: its agent and where its thread stands. */
interface HeldAsk {
    login: string;
    root: CommentRecord;
    resolved: boolean;
    /** Deleted (its deletion can still be undone in place). */
    deleted: boolean;
    /** Someone answered in the thread (an answer, a question, a report): taking the @ out no longer withdraws it. */
    answered: boolean;
}

/** Whether an @name of `login` starts at `pos` in `doc` (a real one: nothing that makes it part of a word before it). */
/**
 * Whether an @name of `login` is still where an ask typed in the note holds its passage: on the passage's first line,
 * touching the passage. An @ put back by Undo lands just before the passage as the editor follows it (text inserted
 * at a passage's start stays out of it), so touching counts, not only starting it.
 */
function mentionHeld(doc: Text, range: { from: number; to: number }, login: string): boolean {
    if (range.from < 0 || range.from >= doc.length || range.to <= range.from) return false;
    const line = doc.lineAt(range.from);
    return mentionSpans(line.text).some((span) => span.login === login && line.from + span.at <= range.to && line.from + span.end >= range.from);
}

/** The chips after an ask typed in the note: where it stands with its agent (the comment rows' chips). */
class AskChip extends WidgetType {
    constructor(
        readonly topicId: string,
        readonly chips: AgentChip[],
    ) {
        super();
    }
    eq(other: AskChip): boolean {
        return (
            other.topicId === this.topicId &&
            other.chips.length === this.chips.length &&
            other.chips.every((chip, index) => chip.label === this.chips[index].label && chip.tone === this.chips[index].tone && chip.tooltip === this.chips[index].tooltip)
        );
    }
    toDOM(view: EditorView): HTMLElement {
        const doc = view.dom.ownerDocument;
        const el = doc.createElement('span');
        el.className = 'alphaino-body-ask';
        el.dataset.alphainoTopics = this.topicId;
        for (const chip of this.chips) {
            const part = doc.createElement('span');
            part.className = 'alphaino-ui-chip alphaino-body-ask-chip';
            part.dataset.tone = chip.tone;
            part.textContent = chip.label;
            part.setAttribute('aria-label', chip.tooltip);
            part.title = chip.tooltip;
            el.appendChild(part);
        }
        return el;
    }
    ignoreEvent(): boolean {
        return false;
    }
}

/** A passage as the editor shows it, with what it needs to follow edits. */
export interface HeldRange {
    from: number;
    to: number;
    /** Followed through the user's own edits (it wins over a passage found again from the anchor). */
    mapped?: boolean;
    /** Lost track of: kept at its old offsets until found again. */
    loose?: boolean;
    /** Replaced as a whole: typing on at its end extends it. */
    grow?: boolean;
    /** The passage's text, kept while it is a point (deleted), so undo or a paste brings it back. */
    quote?: string;
    cutPrefix?: string;
    cutSuffix?: string;
}

/** Whether a view is a comment composer (Obsidian's editor embedded in a comment), where comments are not drawn. */
function isLiveEditorView(view: EditorView): boolean {
    try {
        return Boolean(view.dom.closest('.alphaino-live-editor'));
    } catch {
        return false;
    }
}

const SLACK = 64;
const GROWTH = 400;
const CONTEXT = 16;
const MIN_CONTEXT = 4;
const MIN_QUOTE_WEIGHT = 8;

/** Length with CJK characters counted more (they carry about as much as a short word). */
function weightedLength(text: string): number {
    let score = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) score += 3;
        else if (code >= 0x3000) score += 2.5;
        else score += 1;
    }
    return score;
}
function keptBefore(expected: string, actual: string): number {
    const kept = commonSuffix(expected, actual);
    return kept ? weightedLength(expected.slice(expected.length - kept)) : 0;
}
function keptAfter(expected: string, actual: string): number {
    const kept = commonPrefix(expected, actual);
    return kept ? weightedLength(expected.slice(0, kept)) : 0;
}
function cutContext(before: Text | null, from: number, to: number): Partial<HeldRange> {
    if (!before) return {};
    const quote = before.sliceString(from, to);
    if (!quote) return {};
    const cutPrefix = before.sliceString(Math.max(0, from - CONTEXT), from);
    const cutSuffix = before.sliceString(to, Math.min(before.length, to + CONTEXT));
    return { quote, ...(cutPrefix ? { cutPrefix } : {}), ...(cutSuffix ? { cutSuffix } : {}) };
}

const USER_EVENTS = ['input', 'delete', 'undo', 'redo', 'move', 'paste', 'drop'];
/** Whether the user made the change (typing, deleting, undo, a paste or a drop), not a reload from disk. */
const localEdit = (transactions: readonly Transaction[]) => transactions.some((tr) => typeof tr.isUserEvent === 'function' && USER_EVENTS.some((event) => tr.isUserEvent(event)));

interface Change {
    fromA: number;
    toA: number;
    fromB: number;
    toB: number;
}

/** Where a moved passage landed: its text in another change of the same transaction (cut and paste, drag). */
function findMovedHit(all: Change[], exclude: Change | null, moving: string, range: HeldRange, after: Text): { from: number; to: number } | null {
    const weighted = weightedLength(moving);
    if (weighted < MIN_QUOTE_WEIGHT && !range.cutPrefix && !range.cutSuffix) {
        for (const change of all) {
            if (change === exclude || change.toB <= change.fromB) continue;
            if (after.sliceString(change.fromB, change.toB) === moving) return { from: change.fromB, to: change.toB };
        }
        return null;
    }
    const hasContext = Boolean(range.cutPrefix || range.cutSuffix);
    const hits: Array<{ from: number; to: number; score: number; exactPaste: boolean }> = [];
    for (const change of all) {
        if (change === exclude || change.toB <= change.fromB) continue;
        const text = after.sliceString(change.fromB, change.toB);
        for (let at = text.indexOf(moving); at !== -1 && hits.length < 50; at = text.indexOf(moving, at + 1)) {
            const abs = change.fromB + at;
            let score = 0;
            if (range.cutPrefix) score += keptBefore(range.cutPrefix, after.sliceString(Math.max(0, abs - CONTEXT), abs));
            if (range.cutSuffix) score += keptAfter(range.cutSuffix, after.sliceString(abs + moving.length, Math.min(after.length, abs + moving.length + CONTEXT)));
            hits.push({ from: abs, to: abs + moving.length, score, exactPaste: text === moving });
        }
    }
    if (!hits.length) return null;
    if (hits.length === 1 && (weighted >= MIN_QUOTE_WEIGHT || hits[0].score >= MIN_CONTEXT || hits[0].exactPaste)) return hits[0];
    if (hasContext) {
        hits.sort((a, b) => b.score - a.score);
        if (hits[0].score >= MIN_CONTEXT && (hits.length === 1 || hits[0].score > hits[1].score)) return hits[0];
    }
    return null;
}

/**
 * A held passage through one transaction's changes (`local`: the user made
 * them). Typing at an edge never joins it; typing inside does; a change that
 * covers it gives it the new text, unless the passage's own text reappears
 * somewhere in the change (it was moved or pasted back); deleting it leaves a
 * point that keeps its text and context.
 */
export function mapRange(range: HeldRange, changes: ChangeSet, before: Text | null = null, after: Text | null = null, local = true): HeldRange {
    const point = range.from === range.to;
    const all: Change[] = [];
    let whole: Change | null = null;
    let atEnd = true;
    changes.iterChanges((fromA, toA, fromB, toB) => {
        const change = { fromA, toA, fromB, toB };
        all.push(change);
        if (!whole && (point ? fromA <= range.from && range.from <= toA : fromA <= range.from && toA >= range.to && toA > fromA)) whole = change;
        if (toA !== range.to || fromA < range.from) atEnd = false;
    });
    const mapped = local;
    if (whole) {
        const cover: Change = whole;
        const length = range.to - range.from;
        const inserted = cover.toB - cover.fromB;
        const insertedText = after && inserted ? after.sliceString(cover.fromB, cover.toB) : '';
        const rawSlice = !point && before ? before.sliceString(range.from, range.to) : '';
        const moving = point ? range.quote || '' : weightedLength(rawSlice) >= MIN_QUOTE_WEIGHT ? rawSlice : '';
        if (moving && after && !(insertedText && !point && insertedText.includes(moving))) {
            const candidates = [cover, ...all.filter((item) => item !== cover)];
            for (const change of candidates) {
                const text = change.toB > change.fromB ? (change === cover ? insertedText : after.sliceString(change.fromB, change.toB)) : '';
                const at = text.indexOf(moving);
                if (at !== -1 && text.indexOf(moving, at + 1) === -1) return { from: change.fromB + at, to: change.fromB + at + moving.length, mapped, grow: false };
            }
            if (range.cutPrefix || range.cutSuffix) {
                const hit = findMovedHit(candidates, null, moving, range, after);
                if (hit) return { from: hit.from, to: hit.to, mapped, grow: false };
            }
        }
        if (cover.toA - cover.fromA <= length + SLACK && inserted <= 4 * length + GROWTH) {
            const ctx = !inserted
                ? point && range.quote
                    ? { quote: range.quote, ...(range.cutPrefix ? { cutPrefix: range.cutPrefix } : {}), ...(range.cutSuffix ? { cutSuffix: range.cutSuffix } : {}) }
                    : cutContext(before, range.from, range.to)
                : {};
            return { from: cover.fromB, to: cover.toB, mapped, grow: inserted > 0 && local, ...ctx };
        }
        const quote = length && before && after ? before.sliceString(range.from, range.to) : '';
        if (quote && insertedText && before && after) {
            const oldBefore = before.sliceString(Math.max(0, range.from - CONTEXT), range.from);
            const oldAfter = before.sliceString(range.to, Math.min(before.length, range.to + CONTEXT));
            const expected = range.from - cover.fromA;
            const hits: number[] = [];
            for (let at = insertedText.indexOf(quote); at !== -1 && hits.length < 50; at = insertedText.indexOf(quote, at + 1)) {
                const absolute = cover.fromB + at;
                const kept =
                    keptBefore(oldBefore, after.sliceString(Math.max(0, absolute - CONTEXT), absolute))
                    + keptAfter(oldAfter, after.sliceString(absolute + quote.length, Math.min(after.length, absolute + quote.length + CONTEXT)));
                if (kept >= MIN_CONTEXT) hits.push(at);
            }
            if (hits.length) {
                const at = hits.reduce((best, hit) => (Math.abs(hit - expected) < Math.abs(best - expected) ? hit : best));
                return { from: cover.fromB + at, to: cover.fromB + at + quote.length, mapped: false, grow: false };
            }
        }
        const size = after ? after.length : Number.POSITIVE_INFINITY;
        const cutExtra = !inserted && local ? cutContext(before, range.from, range.to) : {};
        return { from: Math.min(range.from, size), to: Math.min(range.to, size), mapped: false, loose: true, ...cutExtra };
    }
    if (local && (point || range.loose) && range.quote && after) {
        const pasted = findMovedHit(all, null, range.quote, range, after);
        if (pasted) return { from: pasted.from, to: pasted.to, mapped: true, grow: false };
    }
    const grow = Boolean(range.grow) && atEnd;
    const from = changes.mapPos(range.from, 1);
    const to = changes.mapPos(range.to, grow ? 1 : -1);
    const keepCut =
        range.quote && (Math.max(from, to) === from || range.loose)
            ? { quote: range.quote, ...(range.cutPrefix ? { cutPrefix: range.cutPrefix } : {}), ...(range.cutSuffix ? { cutSuffix: range.cutSuffix } : {}) }
            : {};
    return { from, to: Math.max(from, to), mapped: mapped && !range.loose, grow, loose: Boolean(range.loose), ...keepCut };
}

/** Whether the old decorations can simply be mapped: every passage moved with the text, none touched at its edges. */
export function decorationsFollow(previous: Map<string, HeldRange> | null, next: Map<string, HeldRange> | null, changes: ChangeSet | null): boolean {
    if (!previous || !next || previous.size !== next.size || typeof changes?.iterChanges !== 'function' || typeof changes.mapPos !== 'function') return false;
    const edited: number[] = [];
    changes.iterChanges((fromA, toA) => {
        edited.push(fromA, toA);
    });
    const touched = (pos: number) => {
        for (let index = 0; index < edited.length; index += 2) if (edited[index] <= pos && edited[index + 1] >= pos) return true;
        return false;
    };
    for (const [id, before] of previous) {
        const after = next.get(id);
        if (!after || before.loose || after.loose) return false;
        if (touched(before.from) || (before.to !== before.from && touched(before.to))) return false;
        if (after.from !== changes.mapPos(before.from, 1) || after.to !== changes.mapPos(before.to, -1)) return false;
    }
    return true;
}

/** Whether any of the passages (or the draft) moved to another line (the margin places its notes again). */
export function linesMoved(startDoc: Text | null | undefined, doc: Text | null | undefined, pairs: Array<[number | null | undefined, number | null | undefined]>): boolean {
    if (typeof startDoc?.lineAt !== 'function' || typeof doc?.lineAt !== 'function') return true;
    for (const [before, after] of pairs) {
        if (!Number.isInteger(before) || !Number.isInteger(after)) continue;
        if ((before as number) > startDoc.length || (after as number) > doc.length || startDoc.lineAt(before as number).number !== doc.lineAt(after as number).number) return true;
    }
    return false;
}

/** A deleted passage: a small dot in its authors' colour where it was. */
class PointMarker extends WidgetType {
    constructor(
        readonly topicId: string,
        readonly owners: string[],
        readonly state: string,
    ) {
        super();
    }
    eq(other: PointMarker): boolean {
        return other.topicId === this.topicId && other.state === this.state && other.owners.join(' ') === this.owners.join(' ');
    }
    toDOM(view: EditorView): HTMLElement {
        const el = view.dom.ownerDocument.createElement('span');
        el.className = `alphaino-comment-point${this.state}`;
        el.dataset.alphainoTopics = this.topicId;
        el.setAttribute('aria-hidden', 'true');
        el.title = this.owners.map((owner) => personLabel(owner)).join(', ');
        el.style.setProperty('--alphaino-person-hue', String(personHue(this.owners[0] || '')));
        return el;
    }
    ignoreEvent(): boolean {
        return false;
    }
}

/** What the comments do in the editors: the extension, and ways to reach every editor that shows comments. */
export interface CommentEditors {
    extension: Extension;
    /** Find the passages again (all editors, or those showing `paths`). */
    refresh(paths?: Set<string> | null): void;
    /** Flash a thread's passage and scroll it into view. */
    flash(threadId: string): void;
    /** Drop a passage an editor followed (the thread got a new range). */
    forget(threadId: string): void;
    /** Highlight a thread's passage ('' for none). */
    hover(threadId: string): void;
    /** Show or hide the selection pill for the selections the editors hold now. */
    reselect(): void;
    /** The editors' margins. */
    rails(): MarginRail[];
}

interface EditorContextInfo {
    source: MarkdownView;
    path: string;
    file: TFile;
    /** The note's own editor (not an embed or a composer). */
    main: boolean;
}

export function createCommentsExtension(host: EditorHost): CommentEditors {
    const refresh = StateEffect.define<null>();
    const hover = StateEffect.define<string>();
    const flash = StateEffect.define<string>();
    /** An agent's state changed: the chips after the asks typed in the note are drawn again. */
    const statusChanged = StateEffect.define<null>();
    const instances = new Set<CommentsEditor>();

    class CommentsEditor implements PluginValue, EditorRailSource {
        decorations: DecorationSet = Decoration.none;
        alive = true;
        readonly embedded: boolean;
        anchors = new Map<string, HeldRange>();
        owners = new Map<string, string[]>();
        /** The asks typed in this note (bodyAsks.ts), by thread. */
        asks = new Map<string, HeldAsk>();
        private stopStatus: (() => void) | null = null;
        hovered = '';
        flashed = '';
        draftPos: number | null = null;
        rail: MarginRail | null = null;
        private railSource: MarkdownView | null = null;
        private pendingSelectionKey = '';
        private lastSelectionKey = '';
        private selectionToken: object = {};
        private lastDoc: Text | null = null;
        ctx: EditorContextInfo | null = null;
        private proof: { doc: Text; result: { text: string; shift: number } | null } | null = null;
        private flashTimer: ReturnType<typeof setTimeout> | null = null;

        constructor(readonly view: EditorView) {
            this.embedded = isLiveEditorView(view);
            if (this.embedded) return;
            instances.add(this);
            this.stopStatus = onAgentStatus(() => {
                if (!this.asks.size || this.statusTimer !== null) return;
                // Never from inside another update (a chip's state can be read while the editor draws).
                this.statusTimer = setTimeout(() => {
                    this.statusTimer = null;
                    if (this.alive) this.send(statusChanged.of(null));
                }, 0);
            });
            this.refresh();
        }

        private statusTimer: ReturnType<typeof setTimeout> | null = null;

        /** The asks typed in the note among `topics`. */
        private heldAsks(topics: Array<{ id: string; root: CommentRecord; comments: CommentRecord[]; resolved: boolean }>): Map<string, HeldAsk> {
            const asks = new Map<string, HeldAsk>();
            for (const topic of topics) {
                const login = bodyAskLogin(topic.root);
                if (!login) continue;
                const answered = topic.comments.some((record) => record.id !== topic.root.id && !record.deleted);
                asks.set(topic.id, { login, root: topic.root, resolved: topic.resolved, deleted: topic.root.deleted, answered });
            }
            return asks;
        }

        /**
         * After the user's own edit: an ask whose @ this edit took off its passage is withdrawn (its thread deleted)
         * while nobody has answered; one whose @ this edit put back, while its deletion can still be undone, is
         * restored. Only a change this edit made counts: an @ an agent's edit or a sync took away stays the agent's
         * business, and a thread deleted in the comments stays deleted while the user types elsewhere.
         */
        private checkAsks(doc: Text, before: Text, previous: Map<string, HeldRange>): void {
            for (const [id, ask] of this.asks) {
                const range = this.anchors.get(id);
                const old = previous.get(id);
                if (!range || range.loose || !old || old.loose) continue;
                const present = mentionHeld(doc, range, ask.login);
                if (mentionHeld(before, old, ask.login) === present) continue;
                if (!present && !ask.deleted && !ask.resolved && !ask.answered) {
                    ask.deleted = true;
                    void host.askMarkerGone(id).catch(() => undefined);
                } else if (present && ask.deleted) {
                    ask.deleted = false;
                    void host.askMarkerBack(id).catch(() => undefined);
                }
            }
        }

        send(effect: StateEffect<unknown>): void {
            try {
                this.view.dispatch({ effects: effect });
            } catch {
                // Inside another update, or destroyed.
            }
        }

        /** The note this editor shows, when it takes comments. */
        private context(): EditorContextInfo | null {
            if (isLiveEditorView(this.view) || !host.active) return null;
            let source: MarkdownView | null = null;
            for (const leaf of host.app.workspace.getLeavesOfType('markdown')) {
                const view = leaf.view;
                if (view instanceof MarkdownView && view.contentEl.contains(this.view.dom)) {
                    source = view;
                    break;
                }
            }
            const file = source?.file;
            const path = file?.path;
            if (!source || !file || !path || !host.commentable(path)) return null;
            const cm = (source.editor as unknown as { cm?: EditorView } | undefined)?.cm;
            const main = cm ? cm === this.view : !this.view.dom.closest('.markdown-embed, .hover-popover, .canvas-node');
            return { source, path, file, main };
        }

        private current(): EditorContextInfo | null {
            const context = this.ctx;
            if (context && (context.source.file !== context.file || context.file?.path !== context.path)) this.ctx = this.context();
            return this.ctx;
        }

        /** The text passages are proven in: this editor's own (only the note's main editor shows them). */
        private validated(context: EditorContextInfo): { text: string; shift: number } | null {
            if (!context.main) return null;
            const doc = this.view.state.doc;
            if (this.proof?.doc === doc) return this.proof.result;
            const text = doc.toString();
            const result = { text, shift: text.startsWith('﻿') ? 1 : 0 };
            this.proof = { doc, result };
            return result;
        }

        /**
         * Find every thread's passage again: an exact place wins; a passage
         * this editor followed through the user's own edits stays; otherwise
         * the place the anchor resolves to.
         */
        private prove(context: EditorContextInfo, { text, shift }: { text: string; shift: number }): void {
            const next = new Map<string, HeldRange>();
            const owners = new Map<string, string[]>();
            const topics = host.topics(context.path, text);
            const owned = threadOwners(topics);
            for (const topic of topics) {
                if (topic.whole) continue;
                const id = topic.id;
                const held = this.anchors.get(id);
                owners.set(id, owned.get(id)?.owners ?? []);
                const { status, from, to, exact } = topic.source;
                const service = status === 'attached' && Number.isInteger(from) && Number.isInteger(to) ? { from: (from as number) + shift, to: (to as number) + shift } : null;
                const moved = Boolean(held && held.from === held.to && service && service.to > service.from);
                const keep = Boolean(held?.mapped && !held.loose && !moved && held.from >= shift && !topic.resolved);
                if (service && exact) next.set(id, service);
                else if (keep && held) next.set(id, held);
                else if (service) next.set(id, service);
            }
            this.anchors = next;
            this.owners = owners;
            this.asks = this.heldAsks(topics.filter((topic) => !topic.whole));
        }

        /** Without a text to prove in, only drop threads that are gone and take the authors again. */
        private reown(): void {
            if (!this.anchors.size || !this.ctx) return;
            const topics = host.topics(this.ctx.path, null);
            const threads = threadOwners(topics);
            for (const id of [...this.anchors.keys()]) if (!threads.has(id)) this.anchors.delete(id);
            this.owners = new Map([...this.anchors.keys()].map((id) => [id, threads.get(id)?.owners ?? []]));
            this.asks = this.heldAsks(topics.filter((topic) => this.anchors.has(topic.id)));
        }

        /** Follow an edit; returns the passages as they were. */
        private map(changes: ChangeSet, before: Text | null, after: Text | null, local: boolean): Map<string, HeldRange> | null {
            let previous: Map<string, HeldRange> | null = null;
            if (this.anchors.size) {
                previous = this.anchors;
                const next = new Map<string, HeldRange>();
                for (const [id, range] of this.anchors) next.set(id, mapRange(range, changes, before, after, local));
                this.anchors = next;
            }
            if (this.draftPos !== null) this.draftPos = changes.mapPos(this.draftPos, 1);
            return previous;
        }

        refresh(): void {
            if (this.embedded) return;
            const context = (this.ctx = this.context());
            if (!context) {
                this.anchors = new Map();
                this.owners = new Map();
                this.asks = new Map();
            } else {
                const valid = this.validated(context);
                if (valid) this.prove(context, valid);
                else this.reown();
            }
            this.syncRail(context);
            this.decorate();
            this.selection(true);
        }

        private edited(changes: ChangeSet, previous: Map<string, HeldRange> | null): void {
            const before = this.ctx;
            const context = this.current();
            if (context !== before) {
                this.refresh();
                return;
            }
            if (previous) {
                if (!this.anchors.size || (!this.flashed && decorationsFollow(previous, this.anchors, changes))) this.decorations = this.anchors.size ? this.decorations.map(changes) : Decoration.none;
                else this.decorate();
            }
            this.selection(true);
        }

        private railMoved(update: ViewUpdate, previous: Map<string, HeldRange> | null, draftBefore: number | null): boolean {
            if (!update.docChanged && (update.geometryChanged || update.heightChanged)) return true;
            if (!this.rail?.followsText || !update.docChanged) return false;
            if (update.heightChanged) return true;
            const pairs: Array<[number | null | undefined, number | null | undefined]> = [[draftBefore, this.draftPos]];
            for (const [id, before] of previous ?? []) pairs.push([before.from, this.anchors.get(id)?.from]);
            return linesMoved(update.startState.doc, update.state.doc, pairs);
        }

        private decorate(): void {
            const doc = this.view.state.doc;
            const length = doc.length;
            const ranges: OwnedRange[] = [];
            for (const [topicId, range] of this.anchors) for (const owner of this.owners.get(topicId) ?? []) ranges.push({ id: `${topicId}:${owner}`, topicId, owner, from: range.from, to: range.to });
            const points = [];
            for (const [topicId, range] of this.anchors) {
                const owners = this.owners.get(topicId) ?? [];
                if (range.from !== range.to || range.loose || !owners.length || range.from > length) continue;
                const state = `${this.hovered === topicId ? ' is-hovered' : ''}${this.flashed === topicId ? ' is-flash' : ''}`;
                points.push(Decoration.widget({ widget: new PointMarker(topicId, owners, state), side: 1 }).range(range.from));
            }
            const marks = stackedRanges(ranges, length).flatMap((segment) => {
                const topics = [...new Set(segment.marks.map((mark) => mark.topicId))];
                const state = `${this.hovered && topics.includes(this.hovered) ? ' is-hovered' : ''}${this.flashed && topics.includes(this.flashed) ? ' is-flash' : ''}`;
                const mark = Decoration.mark({
                    class: `alphaino-comment-underline${state}`,
                    attributes: { style: underlineStyle(segment.marks), title: segment.marks.map((mark) => personLabel(mark.owner)).join(', '), 'data-alphaino-topics': topics.join(' ') },
                });
                return underlinedParts(doc, segment.from, segment.to).map((part) => mark.range(part.from, part.to));
            });
            // A thread being shown flashes even when it has no underline (resolved).
            const flashed = this.flashed && !(this.owners.get(this.flashed) ?? []).length ? this.anchors.get(this.flashed) : null;
            if (flashed && flashed.to > flashed.from && flashed.to <= length) {
                marks.push(Decoration.mark({ class: 'alphaino-comment-underline is-flash', attributes: { 'data-alphaino-topics': this.flashed } }).range(flashed.from, flashed.to));
            }
            // At the end of the line of an ask typed in the note: where it stands with its agent (words typed on after
            // it was asked go before the chip, not after it).
            const chips = [];
            for (const [topicId, ask] of this.asks) {
                const range = this.anchors.get(topicId);
                if (ask.deleted || ask.resolved || !range || range.loose || range.to <= range.from || range.to > length) continue;
                const shown = agentChips(ask.root);
                if (shown.length) chips.push(Decoration.widget({ widget: new AskChip(topicId, shown), side: 1 }).range(doc.lineAt(range.from).to));
            }
            this.decorations = Decoration.set([...marks, ...points, ...chips], true);
        }

        flash(topicId: string): void {
            const range = this.anchors.get(topicId);
            if (!range || !this.alive) return;
            if (this.flashTimer !== null) clearTimeout(this.flashTimer);
            try {
                this.view.dispatch({ effects: [flash.of(topicId), EditorView.scrollIntoView(range.from, { y: 'center' })] });
            } catch {
                return;
            }
            this.flashTimer = setTimeout(() => {
                this.flashTimer = null;
                this.send(flash.of(''));
            }, 1700);
        }

        /** One margin in the note's main editor, while margins are on. */
        private syncRail(context: EditorContextInfo | null): void {
            const wanted = Boolean(context?.main && this.view.scrollDOM && host.active && host.settings.margin);
            if (this.rail && (!wanted || this.railSource !== context?.source)) {
                this.hovered = '';
                this.rail.destroy();
                this.rail = null;
                this.railSource = null;
            }
            if (!wanted || !context) return;
            if (!this.rail) {
                this.rail = editorRail(host, this);
                this.railSource = context.source;
            }
            this.rail.requestSync();
        }

        /** A thread just posted from a draft note shows at the draft's place at once. */
        provisional(id: string, anchor: CommentAnchor): void {
            if (anchor?.kind !== 'range' || !this.alive) return;
            const doc = this.view.state.doc;
            const shift = doc.sliceString(0, 1) === '﻿' ? 1 : 0;
            const from = this.draftPos !== null && Number.isInteger(this.draftPos) ? this.draftPos : anchor.from + shift;
            const moved = this.draftPos !== null && Number.isInteger(this.draftPos) && this.draftPos !== anchor.from + shift;
            this.anchors.set(id, { from, to: Math.min(from + anchor.to - anchor.from, doc.length), mapped: moved });
            this.send(refresh.of(null));
        }

        hover(id: string): void {
            if (this.hovered !== id) this.send(hover.of(id));
        }

        /** Threads whose passage holds the caret (or meets the selection), with their passages. */
        threadsAt(from: number, to: number): Array<{ id: string; from: number; to: number; created?: string }> {
            const found: Array<{ id: string; from: number; to: number; created?: string }> = [];
            for (const [id, range] of this.anchors) {
                if (!(this.owners.get(id) ?? []).length) continue;
                if (from === to ? range.from <= from && from <= range.to : range.from < to && from < range.to) found.push({ id, from: range.from, to: range.to, created: this.rail?.cards.get(id)?.created });
            }
            return found;
        }

        private trackCursor(): void {
            if (!this.rail?.foldable) return;
            const { from, to } = this.view.state.selection.main;
            this.rail.cursorAt(pickThread(this.threadsAt(from, to)));
        }

        /**
         * The selection pill, beside one non-empty selection in a note that takes comments. Only the note's own
         * editor shows it: an editor nested in the note (a table cell, an embed) holds other text than the note,
         * and the command takes a cell's selection from the note's editor, where Obsidian mirrors it.
         */
        selection(force = false): void {
            if (this.embedded) return;
            const context = this.current();
            const selection = this.view.state.selection;
            const doc = this.view.dom.ownerDocument;
            const toolbar = host.toolbar(doc);
            if (!context || !context.main || !host.pillWanted(context.path) || selection.ranges.length !== 1 || selection.main.empty || (!this.view.hasFocus && doc.activeElement !== toolbar.control)) {
                this.pendingSelectionKey = '';
                this.lastSelectionKey = '';
                this.selectionToken = {};
                toolbar.hide(this);
                return;
            }
            const { from, to } = selection.main;
            const text = this.view.state.doc;
            const file = context.source.file;
            const path = context.path;
            if (!file) return;
            const key = `${path}|${from}|${to}|${this.view.hasFocus ? 1 : 0}`;
            const alreadyShown = this.lastSelectionKey === key && toolbar.snapshot?.source === this && !toolbar.control.hidden;
            if (!force && this.lastDoc === text && (this.pendingSelectionKey === key || alreadyShown)) return;
            this.pendingSelectionKey = key;
            this.lastDoc = text;
            const token = (this.selectionToken = {});
            const shift = text.sliceString(0, 1) === '﻿' ? 1 : 0;
            if (from < shift) {
                this.pendingSelectionKey = '';
                this.lastSelectionKey = '';
                toolbar.hide(this);
                return;
            }
            let measuredRect: { left: number; right: number; top: number; bottom: number } | null = null;
            let publishingMeasure = false;
            const read = () => {
                if (!this.alive || context.source.file !== file || file.path !== path || this.view.state.doc !== text) return null;
                if (publishingMeasure) return measuredRect;
                const start = this.view.coordsAtPos(from);
                const end = this.view.coordsAtPos(to);
                return start && end ? { left: Math.min(start.left, end.left), right: Math.max(start.right, end.right, start.left + 1), top: start.top, bottom: end.bottom } : null;
            };
            const anchor = Object.assign(() => read(), { ownerDocument: doc });
            this.view.requestMeasure({
                key: this,
                read: () => read(),
                write: (rect) => {
                    if (this.pendingSelectionKey === key) this.pendingSelectionKey = '';
                    if (!this.alive || this.selectionToken !== token) return;
                    if (!rect) {
                        this.lastSelectionKey = '';
                        toolbar.hide(this);
                        return;
                    }
                    this.lastSelectionKey = key;
                    measuredRect = rect;
                    publishingMeasure = true;
                    try {
                        toolbar.show({
                            source: this,
                            path,
                            anchor,
                            activate: () => host.run(() => host.captureOffsets(context.source, text.toString(), from - shift, to - shift, anchor, { file, path })),
                        });
                    } finally {
                        publishingMeasure = false;
                    }
                },
            });
        }

        update(update: ViewUpdate): void {
            if (this.embedded) return;
            let refreshed = false;
            let hovered = false;
            for (const tr of update.transactions) {
                for (const effect of tr.effects) {
                    if (effect.is(refresh)) refreshed = true;
                    else if (effect.is(hover) && this.hovered !== effect.value) {
                        this.hovered = effect.value;
                        hovered = true;
                    } else if (effect.is(flash) && this.flashed !== effect.value) {
                        this.flashed = effect.value;
                        hovered = true;
                    } else if (effect.is(statusChanged)) {
                        hovered = true;
                    }
                }
            }
            const draftBefore = this.draftPos;
            const local = update.docChanged && localEdit(update.transactions);
            const previous = update.docChanged ? this.map(update.changes, update.startState.doc, update.state.doc, local) : null;
            // Asks typed in the note follow only the user's own edits: not when a sync or an agent's edit came in the same update.
            if (previous && this.asks.size && update.transactions.every((tr) => !tr.docChanged || localEdit([tr]))) this.checkAsks(update.state.doc, update.startState.doc, previous);
            if (refreshed) this.refresh();
            else if (update.docChanged) this.edited(update.changes, previous);
            else {
                if (hovered) this.decorate();
                if (update.selectionSet || update.focusChanged || update.geometryChanged || update.viewportChanged) this.selection(Boolean(update.geometryChanged || update.viewportChanged));
            }
            if (!refreshed && this.rail && this.railMoved(update, previous, draftBefore)) this.rail.place();
            if (refreshed || update.selectionSet || update.docChanged) this.trackCursor();
        }

        destroy(): void {
            this.alive = false;
            this.hovered = '';
            if (this.flashTimer !== null) clearTimeout(this.flashTimer);
            if (this.statusTimer !== null) clearTimeout(this.statusTimer);
            this.statusTimer = null;
            this.stopStatus?.();
            this.stopStatus = null;
            instances.delete(this);
            this.rail?.destroy();
            this.rail = null;
            if (!this.embedded) host.toolbars.get(this.view.dom.ownerDocument)?.hide(this);
        }
    }

    const markAt = (event: Event) => (event.target as Element | null)?.closest?.('.alphaino-comment-underline, .alphaino-comment-point, .alphaino-body-ask') ?? null;
    const plugin = ViewPlugin.fromClass(CommentsEditor, {
        decorations: (value) => value.decorations,
        eventHandlers: {
            pointerup() {
                if (!this.embedded) this.selection();
            },
            mouseup() {
                if (!this.embedded) this.selection();
            },
            mouseover(event) {
                if (this.embedded) return false;
                const mark = markAt(event);
                this.rail?.highlight(mark?.getAttribute('data-alphaino-topics')?.split(' ').filter(Boolean) ?? []);
                return false;
            },
            mouseleave() {
                if (!this.embedded) this.rail?.highlight([]);
                return false;
            },
            click(event) {
                if (this.embedded) return false;
                const mark = markAt(event);
                if (!this.view.state.selection.main.empty) return false;
                if (!mark) {
                    this.rail?.textClick();
                    return false;
                }
                const topics = mark.getAttribute('data-alphaino-topics')?.split(' ').filter(Boolean) ?? [];
                const rail = this.rail;
                const topicId = rail?.foldable ? pickThread(topics.map((id) => ({ id, ...this.anchors.get(id), created: rail.cards.get(id)?.created }))) || topics[0] : topics[0];
                if (topicId && !rail?.activate(topicId)) void host.run(() => host.showThread(topicId, { anchor: mark as HTMLElement }));
                return false;
            },
        },
    });

    return {
        // The flash of lost passages rides along, so it leaves every editor with the plugin.
        extension: [plugin, flashField],
        refresh(paths = null) {
            for (const instance of instances) {
                if (isLiveEditorView(instance.view) || (paths && instance.ctx && !paths.has(instance.ctx.path))) continue;
                instance.send(refresh.of(null));
            }
        },
        flash(threadId) {
            for (const instance of instances) instance.flash(threadId);
        },
        forget(threadId) {
            for (const instance of instances) if (instance.anchors.delete(threadId)) instance.send(refresh.of(null));
        },
        hover(threadId) {
            for (const instance of instances) instance.hover(threadId);
        },
        reselect() {
            for (const instance of instances) instance.selection(true);
        },
        rails() {
            return [...instances].map((instance) => instance.rail).filter((rail): rail is MarginRail => Boolean(rail));
        },
    };
}

// ---------------------------------------------------------------------------
// Flashing lines (a thread lost from its passage opens where it was last seen)
// ---------------------------------------------------------------------------

const setFlash = StateEffect.define<DecorationSet>();
const flashField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
        value = value.map(transaction.changes);
        for (const effect of transaction.effects) if (effect.is(setFlash)) value = effect.value;
        return value;
    },
    provide: (field) => EditorView.decorations.from(field),
});
const flashTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();

/**
 * Flash lines `first`–`last` (zero-based) of an editor and scroll them to the centre (Orbit's flashEditor).
 * The flash is part of the comments' editor extension; an editor without it only scrolls.
 */
export function flashLines(view: EditorView, first: number, last = first, flashMs = 1800): void {
    const doc = view.state.doc;
    const from = Math.min(doc.lines, Math.max(1, first + 1));
    const to = Math.min(doc.lines, Math.max(from, last + 1));
    const scroll = EditorView.scrollIntoView(doc.line(from).from, { y: 'center' });
    if (view.state.field(flashField, false) === undefined) {
        view.dispatch({ effects: scroll });
        return;
    }
    const decorations = [];
    for (let number = from; number <= to; number++) decorations.push(Decoration.line({ class: 'alphaino-flash' }).range(doc.line(number).from));
    view.dispatch({ effects: [setFlash.of(Decoration.set(decorations, true)), scroll] });
    const previous = flashTimers.get(view);
    if (previous) clearTimeout(previous);
    flashTimers.set(
        view,
        setTimeout(() => {
            try {
                view.dispatch({ effects: setFlash.of(Decoration.none) });
            } catch {
                // Destroyed.
            }
        }, flashMs),
    );
}
