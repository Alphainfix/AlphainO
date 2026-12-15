/**
 * Comments in Reading view (Orbit Comments' reading-selection.js and the
 * Reading parts of its plugin.js):
 *
 * - Every rendered section gets "Comment on this passage" (shown while the
 *   section is hovered or focused), which comments on its whole source.
 * - Selecting text shows the selection pill. A selection is taken only when
 *   the whole rendered section reads exactly as its source; otherwise the pill
 *   says "Use source mode for exact selection" and refuses (no guessing).
 * - Commented passages are underlined in their authors' colours by an
 *   overlay of thin bars (the rendered text is never changed): exactly where
 *   the section reads as its source, through the formatting otherwise. A bar
 *   runs under each line of the passage, level along the line; a formula or a
 *   diagram is underlined as one box (the text inside a typeset formula is a
 *   hidden copy for screen readers, laid out somewhere else).
 * - One margin per Reading view (see margin.ts), its notes level with the
 *   section (or the exact passage) they belong to.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { MarkdownRenderChild, MarkdownView, TFile, type App, type Component, type MarkdownPostProcessorContext } from 'obsidian';
import { normalized } from './anchor';
import { iconButton } from './ui/dom';
import type { MarginRail } from './ui/margin';
import { attachedRanges, exactSectionMap, formattedSectionMap, lineStarts, stackedRanges, type ExactSectionMap, type LaneMark, type RangeSegment, type SectionMap } from './ui/ranges';
import { nextFrame, type SelectionToolbar } from './ui/toolbar';
import type { CommentsUIHost, PanelAnchor, ReadingSection } from './ui/types';

/** A note's saved text as the plugin last read it. Kept as one object per version, so caches can key on it. */
export type Snapshot = { text: string };

/** A rendered section's lines (getSectionInfo). */
export type SectionInfo = ReadingSection['info'];

/**
 * A registered section; `retire` takes its control away when the plugin unloads, `refresh` follows the settings.
 * Its `path` is its note's path now (it follows a rename) and its `info` its lines now (see liveSectionInfo).
 */
export interface SectionEntry extends ReadingSection {
    file?: TFile | null;
    retire?(): void;
    refresh?(): void;
}

/**
 * A section's lines as Obsidian has them now. When a note changes, Obsidian keeps every section whose
 * rendering did not change (the same element, and no post-processor runs on it again) and only moves its
 * lines, so what getSectionInfo said when the section was rendered goes stale. Each read asks again, once
 * per run of script (sorting and mapping read the lines many times, and they cannot change in between);
 * while Obsidian has no answer (the section was replaced, or the view is being rendered again) the last
 * answer stands.
 */
export function liveSectionInfo(read: () => SectionInfo | null | undefined, first: SectionInfo): SectionInfo {
    let last: SectionInfo = { text: first.text, lineStart: first.lineStart, lineEnd: first.lineEnd };
    let now: SectionInfo | null = null;
    const current = (): SectionInfo => {
        if (now) return now;
        let fresh: SectionInfo | null | undefined = null;
        try {
            fresh = read();
        } catch {
            fresh = null;
        }
        // A view being rendered again answers with no text until it is parsed again.
        if (fresh?.text) last = { text: fresh.text, lineStart: fresh.lineStart, lineEnd: fresh.lineEnd };
        now = last;
        queueMicrotask(() => {
            now = null;
        });
        return now;
    };
    return {
        get text() {
            return current().text;
        },
        get lineStart() {
            return current().lineStart;
        },
        get lineEnd() {
            return current().lineEnd;
        },
    };
}

/** What Reading view needs from the plugin beyond the surfaces' contract. */
export interface ReadingHost extends CommentsUIHost {
    readonly active: boolean;
    /** Changes whenever the comments change (caches of underlines key on it). */
    readonly revision: number;
    /** Changes whenever a section is added or removed. */
    readonly sectionsVersion: number;
    readonly readingMarks: Map<Document, ReadingMarks>;
    toolbar(doc: Document): SelectionToolbar;
    /** Whether the selection pill shows on a note (in-note comments on, or its Change range waiting). */
    pillWanted(path?: string): boolean;
    /** Comment on part of a section, mapped exactly to the saved text. */
    captureReading(path: string, snapshot: Snapshot, from: number, to: number, geometry: PanelAnchor, container: HTMLElement | null): Promise<void>;
    /** Comment on a whole section's source. */
    capturePassage(path: string, info: SectionInfo, geometry: HTMLElement | null, file: TFile | null): Promise<void>;
    addSection(entry: SectionEntry): void;
    removeSection(entry: SectionEntry): void;
}

const NORMALIZED_SOURCES_KEPT = 8;
const normalizedSources = new Map<string, string>();
function normalizedSource(text: string): string {
    const known = normalizedSources.get(text);
    if (known !== undefined) return known;
    const value = normalized(text);
    normalizedSources.set(text, value);
    while (normalizedSources.size > NORMALIZED_SOURCES_KEPT) normalizedSources.delete(normalizedSources.keys().next().value as string);
    return value;
}

function sameNodes(first: Text[], second: Text[]): boolean {
    return first.length === second.length && first.every((node, index) => node === second[index]);
}

/** The text nodes of a section that belong to the note (not to controls, comments or the marks). */
function textNodes(container: HTMLElement): Text[] {
    const doc = container.ownerDocument;
    const walker = doc.createTreeWalker(container, 4);
    const nodes: Text[] = [];
    let current: Node | null;
    while ((current = walker.nextNode())) {
        if (!current.parentElement?.closest('button, .alphaino-comments-popover, .alphaino-discussion, .alphaino-live-editor, .alphaino-comment-selection, .alphaino-comment-reading-marks, .alphaino-comments-margin')) nodes.push(current as Text);
    }
    return nodes;
}

function offsetOf(nodes: Text[], node: Node, offset: number): number | null {
    let n = 0;
    for (const text of nodes) {
        if (text === node && offset >= 0 && offset <= (text.textContent ?? '').length) return n + offset;
        n += (text.textContent ?? '').length;
    }
    return null;
}

function domRange(doc: Document, nodes: Text[], from: number, to: number): Range | null {
    const range = doc.createRange();
    let n = 0;
    let start = false;
    let end = false;
    for (const node of nodes) {
        const size = (node.textContent ?? '').length;
        if (!start && from >= n && from < n + size) {
            range.setStart(node, from - n);
            start = true;
        }
        if (to > n && to <= n + size) {
            range.setEnd(node, to - n);
            end = true;
            break;
        }
        n += size;
    }
    return start && end ? range : null;
}

interface SectionMapping {
    snapshot: Snapshot;
    text: string;
    source: string;
    nodes: Text[];
    rendered: string;
    /** Exact (the section reads as its source): selections can be taken. */
    mapping: ExactSectionMap | null;
    /** Through the formatting: underlines and the cursor's thread. */
    renderMapping: SectionMap | null;
}

const mappings = new WeakMap<object, SectionMapping>();

/** A rectangle on screen (window coordinates). */
type ClipBox = { left: number; right: number; top: number; bottom: number };

/** What cuts off a section's text: the scrollers around it (Reading view, an embed, the editor) and a pane's content. */
const CLIPS = '.markdown-preview-view, .cm-scroller, .view-content';

/** A section's column (its parent) and every scroller around it: a change in their size can move the section's text. */
function holdersOf(el: HTMLElement, into: Set<Element>): void {
    if (el.parentElement) into.add(el.parentElement);
    for (let at: Element | null = el.closest(CLIPS); at; at = at.parentElement?.closest(CLIPS) ?? null) into.add(at);
}

/** How a rendered section lines up with the saved text (cached until either changes). */
function sectionMap(entry: SectionEntry, snapshot: Snapshot, fresh = false): SectionMapping {
    const cached = mappings.get(entry);
    const same = cached && cached.snapshot === snapshot && cached.text === snapshot.text && cached.source === entry.info.text;
    if (cached && same && !fresh && cached.nodes.every((node) => node.isConnected !== false)) return cached;
    const nodes = textNodes(entry.el);
    const rendered = nodes.map((node) => node.textContent ?? '').join('');
    if (cached && same && cached.rendered === rendered && sameNodes(cached.nodes, nodes)) return cached;
    const info = { ...entry.info, text: normalizedSource(entry.info.text) };
    const mapping = exactSectionMap(snapshot.text, info, rendered);
    const renderMapping = mapping ? null : formattedSectionMap(snapshot.text, info, rendered);
    const result: SectionMapping = { snapshot, text: snapshot.text, source: entry.info.text, nodes, rendered, mapping, renderMapping };
    mappings.set(entry, result);
    return result;
}

/** A segment's place in a section: rendered offsets. */
function renderedRange(ctx: SectionMapping, segment: { from: number; to: number }): { from: number; to: number } | null {
    if (ctx.renderMapping) return ctx.renderMapping.range(segment.from, segment.to);
    if (!ctx.mapping) return null;
    const from = Math.max(0, segment.from - ctx.mapping.from);
    const to = Math.min(ctx.mapping.length, segment.to - ctx.mapping.from);
    return to > from ? { from, to } : null;
}

/**
 * What is underlined as one box: a typeset formula (MathJax, KaTeX, MathML), whose text is a hidden copy for
 * screen readers laid out apart from the glyphs, and a diagram (an SVG's labels are placed all over it).
 */
const BOXED = 'mjx-container, .katex, math, svg';

/** The outermost box (see BOXED) around a text node inside a section, or null for text that is drawn as itself. */
function boxOf(node: Text, section: HTMLElement): Element | null {
    let found: Element | null = null;
    for (let at = node.parentElement?.closest(BOXED) ?? null; at && section.contains(at); at = at.parentElement?.closest(BOXED) ?? null) found = at;
    return found;
}

type Rect = { left: number; right: number; top: number; bottom: number };

/**
 * Where a box is drawn, line by line. A formula in a line of text is level with the text: its container has one
 * rectangle per line it runs over (MathJax breaks a long formula across lines), as high as the text around it,
 * where the typeset part reaches below with its subscripts. A display formula is its typeset part (its container
 * is as wide as the page); anything else, its own box.
 */
function drawnRects(box: Element): Rect[] {
    const display = box.ownerDocument.defaultView?.getComputedStyle(box).display ?? '';
    const lines = display === 'inline' ? Array.from(box.getClientRects()) : [];
    if (lines.length) return lines;
    const inner = Array.from(box.children).find((child) => child.localName === 'mjx-math' || child.classList.contains('katex-html'));
    return [(inner ?? box).getBoundingClientRect()];
}

/** A piece of a commented passage on screen: a run of its text on one line, or a box (see BOXED); `segment` is its segment's index. */
export interface ReadingPiece {
    segment: number;
    left: number;
    right: number;
    top: number;
    bottom: number;
}

/**
 * The pieces of a section's segments (`spans`: each segment's rendered offsets): the rectangles of the text
 * itself, line by line (a range across elements would add the boxes of the elements, each with its own foot),
 * and those of each formula or diagram (see drawnRects), given to the first segment it starts in.
 */
export function piecesOf(doc: Document, section: HTMLElement, nodes: Text[], spans: Array<{ from: number; to: number } | null>): ReadingPiece[] {
    const pieces: ReadingPiece[] = [];
    const taken = new Set<Element>();
    const range = doc.createRange();
    const add = (segment: number, rect: Rect) => {
        if (rect.right - rect.left > 0.5 && rect.bottom > rect.top) pieces.push({ segment, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    };
    spans.forEach((span, segment) => {
        if (!span || span.to <= span.from) return;
        let start = 0;
        for (const node of nodes) {
            const size = (node.textContent ?? '').length;
            const from = Math.max(span.from, start);
            const to = Math.min(span.to, start + size);
            if (to > from) {
                const box = boxOf(node, section);
                if (box) {
                    if (!taken.has(box)) {
                        taken.add(box);
                        for (const rect of drawnRects(box)) add(segment, rect);
                    }
                } else {
                    range.setStart(node, from - start);
                    range.setEnd(node, to - start);
                    for (const rect of Array.from(range.getClientRects())) add(segment, rect);
                }
            }
            start += size;
            if (start >= span.to) break;
        }
    });
    return pieces;
}

/**
 * A section whose rendering cannot be matched to its source (a display formula, whose source is TeX; a diagram):
 * underlined as a whole for the passages that take in all of its lines, and for no other.
 */
function wholeSection(info: SectionInfo, ctx: SectionMapping, segments: RangeSegment[]): { segments: RangeSegment[]; spans: Array<{ from: number; to: number }> } | null {
    const starts = lineStarts(ctx.text);
    if (!ctx.rendered.length || !Number.isInteger(info.lineStart) || !Number.isInteger(info.lineEnd) || info.lineStart < 0 || info.lineEnd < info.lineStart || info.lineEnd >= starts.length) return null;
    const start = starts[info.lineStart];
    const end = info.lineEnd + 1 < starts.length ? starts[info.lineEnd + 1] - 1 : ctx.text.length;
    // Each passage's extent over the section: a passage is in every segment from its start to its end.
    const reach = new Map<string, { mark: LaneMark; from: number; to: number }>();
    for (const segment of segments) {
        if (segment.to < start || segment.from > end) continue;
        for (const mark of segment.marks) {
            const known = reach.get(mark.id);
            if (known) {
                known.from = Math.min(known.from, segment.from);
                known.to = Math.max(known.to, segment.to);
            } else reach.set(mark.id, { mark, from: segment.from, to: segment.to });
        }
    }
    const marks = [...reach.values()].filter((item) => item.from <= start && item.to >= end).map((item) => item.mark);
    if (!marks.length) return null;
    marks.sort((a, b) => a.lane - b.lane);
    return { segments: [{ from: start, to: end, marks }], spans: [{ from: 0, to: ctx.rendered.length }] };
}

/** An underline bar: a passage's author's line under one line of its text. */
export interface ReadingBar {
    topicId: string;
    hue: number;
    left: number;
    right: number;
    top: number;
}

/**
 * The bars under a section's pieces. Pieces that overlap by at least half the shorter one's height are on one
 * line, and every bar on a line hangs from the line's foot (the lowest bottom among its pieces, below a
 * formula's subscripts as well as the text), so the bars run level across text, code and formulas. Each
 * author's lane is one bar per line, 1 px below the text and the lanes 3 px apart, lane 0 nearest (as in the editor).
 */
export function barsOf(pieces: ReadingPiece[], segments: RangeSegment[]): ReadingBar[] {
    const lines: Array<{ top: number; bottom: number }> = [];
    const lineOf: number[] = [];
    const order = pieces.map((_, index) => index).sort((a, b) => pieces[a].top + pieces[a].bottom - (pieces[b].top + pieces[b].bottom));
    for (const index of order) {
        const piece = pieces[index];
        const height = piece.bottom - piece.top;
        let line = lines.findIndex((at) => Math.min(at.bottom, piece.bottom) - Math.max(at.top, piece.top) >= Math.min(height, at.bottom - at.top) / 2);
        if (line < 0) {
            line = lines.length;
            lines.push({ top: piece.top, bottom: piece.bottom });
        } else {
            lines[line] = { top: Math.min(lines[line].top, piece.top), bottom: Math.max(lines[line].bottom, piece.bottom) };
        }
        lineOf[index] = line;
    }
    const bars = new Map<string, ReadingBar>();
    pieces.forEach((piece, index) => {
        const line = lineOf[index];
        for (const mark of segments[piece.segment]?.marks ?? []) {
            const key = `${line}\n${mark.id}`;
            const bar = bars.get(key);
            if (bar) {
                bar.left = Math.min(bar.left, piece.left);
                bar.right = Math.max(bar.right, piece.right);
            } else bars.set(key, { topicId: mark.topicId, hue: mark.hue, left: piece.left, right: piece.right, top: lines[line].bottom + 1 + mark.lane * 3 });
        }
    });
    return [...bars.values()];
}

/**
 * Per window: the Reading-view sections on screen, their selection pill and
 * the overlay of underline bars.
 */
export class ReadingMarks {
    alive = true;
    private readonly entries = new Set<SectionEntry>();
    private readonly source = {};
    private readonly win: (Window & typeof globalThis) | null;
    private frame: (() => void) | null = null;
    private overlay: HTMLElement | null = null;
    private drawing: { listeners: Array<() => void>; observer: ResizeObserver | null; mutations: MutationObserver | null } | null = null;
    /** What holds the drawn sections (see watchAround), watched by the drawing's ResizeObserver besides the sections. */
    private readonly watched = new Set<Element>();
    private readonly pool: HTMLElement[] = [];
    private readonly segments = new Map<string, { snapshot: Snapshot; revision: number; segments: RangeSegment[] }>();
    private readonly toolbar: SelectionToolbar;
    private readonly listeners: Array<() => void> = [];
    private readonly redraw: () => void;
    readonly refresh: () => void;

    constructor(
        private readonly host: ReadingHost,
        private readonly doc: Document,
    ) {
        this.win = doc.defaultView;
        this.toolbar = host.toolbar(doc);
        const select = () => this.select();
        for (const event of ['selectionchange', 'pointerup', 'mouseup', 'keyup']) this.listen(doc, event, select);
        this.listen(doc, 'click', (event) => this.clicked(event as MouseEvent));
        this.redraw = () => {
            if (this.frame === null && this.alive) {
                this.frame = nextFrame(this.win, () => {
                    this.frame = null;
                    this.draw();
                });
            }
        };
        this.refresh = () => {
            this.select();
            this.redraw();
        };
        host.readingRefresh.add(this.refresh);
    }

    private listen(target: EventTarget | null | undefined, event: string, callback: (event: Event) => void, capture?: boolean): void {
        target?.addEventListener(event, callback, capture);
        this.listeners.push(() => target?.removeEventListener(event, callback, capture));
    }

    add(entry: SectionEntry): void {
        this.entries.add(entry);
        this.drawing?.observer?.observe(entry.el);
        this.redraw();
    }

    remove(entry: SectionEntry): void {
        if (!this.entries.delete(entry)) return;
        try {
            this.drawing?.observer?.unobserve(entry.el);
        } catch {
            this.drawing?.observer?.disconnect();
            this.watched.clear();
        }
        if (!this.entries.size) this.dispose();
        else this.redraw();
    }

    private scrolled(event: Event): void {
        const target = event.target as Element | null;
        if (!target || target.nodeType !== 1 || target.classList?.contains('markdown-preview-view') || target.querySelector?.('.alphaino-comments-section')) this.redraw();
    }

    private entryAt(selection: Selection): SectionEntry | null {
        for (const entry of this.entries) if (entry.el.contains(selection.anchorNode) && entry.el.contains(selection.focusNode)) return entry;
        return null;
    }

    private context(entry: SectionEntry, fresh = false): (SectionMapping & { snapshot: Snapshot }) | null {
        const snapshot = this.host.snapshot(entry.path);
        if (!this.alive || !this.host.active || !entry.el.isConnected || !snapshot || !this.host.commentable(entry.path)) return null;
        return sectionMap(entry, snapshot, fresh);
    }

    /** A selection inside one section shows the pill: exact sections can be commented on, others refuse. */
    private select(): void {
        const doc = this.doc;
        const toolbar = this.toolbar;
        const source = this.source;
        const selection = doc.getSelection();
        const found = selection?.rangeCount && !selection.isCollapsed ? this.entryAt(selection) : null;
        const entry = found && this.host.pillWanted(found.path) ? found : null;
        if (!entry || !selection) {
            if (doc.activeElement !== toolbar.control || toolbar.snapshot?.source !== source) toolbar.hide(source);
            return;
        }
        const range = selection.getRangeAt(0).cloneRange();
        const ctx = this.context(entry, true);
        if (!ctx) {
            toolbar.hide(source);
            return;
        }
        const from = offsetOf(ctx.nodes, range.startContainer, range.startOffset);
        const to = offsetOf(ctx.nodes, range.endContainer, range.endOffset);
        const valid = selection.rangeCount === 1 && Boolean(ctx.mapping) && from !== null && to !== null && to > from;
        const anchor = Object.assign(() => (this.alive && entry.el.isConnected ? range.getBoundingClientRect() : null), { ownerDocument: doc });
        toolbar.show({
            source,
            path: entry.path,
            anchor,
            refused: !valid,
            activate: () =>
                this.host.run(async () => {
                    if (!valid || from === null || to === null) throw new Error('This rendered selection cannot be mapped exactly. Select it in source mode instead.');
                    const current = this.context(entry, true);
                    if (!current || current.snapshot !== ctx.snapshot || !current.mapping || !ctx.mapping) throw new Error('The note changed. Select the passage again.');
                    await this.host.captureReading(entry.path, ctx.snapshot, from + ctx.mapping.from, to + ctx.mapping.from, anchor, entry.el);
                }),
        });
    }

    /**
     * With in-note comments off there is no margin to open: a click on commented text shows its thread in the
     * sidebar list (the innermost passage, then the earliest).
     */
    private clicked(event: MouseEvent): void {
        if (!this.alive || this.host.settings.margin) return;
        const target = event.target as Element | null;
        if (!target || target.closest?.('a, button, input, textarea, select, label')) return;
        const entry = [...this.entries].find((item) => item.el.contains(target));
        const selection = this.doc.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        if (!entry || !range || !range.collapsed || !entry.el.contains(range.startContainer)) return;
        const [hit] = readingThreadsAt(this.host, entry.path, range).sort((a, b) => a.to - a.from - (b.to - b.from) || a.from - b.from);
        if (hit) void this.host.run(() => this.host.showThread(hit.id));
    }

    private setDrawing(on: boolean): void {
        if (Boolean(this.drawing) === on) return;
        if (!on) {
            for (const off of this.drawing?.listeners ?? []) off();
            this.drawing?.observer?.disconnect();
            this.drawing?.mutations?.disconnect();
            this.watched.clear();
            this.overlay?.remove();
            this.overlay = null;
            this.drawing = null;
            this.pool.length = 0;
            return;
        }
        const overlay = (this.overlay = this.doc.createElement('div'));
        overlay.className = 'alphaino-comment-reading-marks';
        overlay.setAttribute('aria-hidden', 'true');
        this.doc.body.appendChild(overlay);
        const listeners: Array<() => void> = [];
        const listen = (target: EventTarget | null | undefined, event: string, callback: (event: Event) => void, capture?: boolean) => {
            target?.addEventListener(event, callback, capture);
            listeners.push(() => target?.removeEventListener(event, callback, capture));
        };
        listen(this.doc, 'scroll', (event) => this.scrolled(event), true);
        listen(this.win, 'resize', this.redraw);
        const Observer = this.win?.ResizeObserver;
        const observer = Observer ? new Observer(this.redraw) : null;
        for (const entry of this.entries) observer?.observe(entry.el);
        const Mutations = this.win?.MutationObserver;
        this.drawing = { listeners, observer, mutations: Mutations ? new Mutations(this.redraw) : null };
    }

    /**
     * Watch what holds the drawn sections, not only the sections: opening or closing a sidebar narrows or widens the pane
     * and moves its text (the readable-width column is centred) while every section keeps its size, and the properties or
     * a picture above can push a section down the same way. Nothing else reports that, and the bars, placed on screen
     * once, would stay where the text was, even over the file list. Their children are watched as well: when a
     * sidebar's animation ends, Obsidian takes the sections out of their column and puts them back a moment later, at
     * the same size, so a draw in between finds none and nothing else would bring the bars back. A holder is kept while
     * it is in the page, though no section of it was in place at the last draw.
     */
    private watchAround(holders: Set<Element>): void {
        const drawing = this.drawing;
        if (!drawing) {
            this.watched.clear();
            return;
        }
        const sections = new Set<Element>([...this.entries].map((entry) => entry.el));
        let changed = false;
        for (const el of this.watched) {
            if (holders.has(el) || el.isConnected) continue;
            this.watched.delete(el);
            changed = true;
            if (sections.has(el)) continue;
            try {
                drawing.observer?.unobserve(el);
            } catch {
                // Gone with its window.
            }
        }
        for (const el of holders) {
            if (this.watched.has(el)) continue;
            this.watched.add(el);
            changed = true;
            drawing.observer?.observe(el);
        }
        if (!changed || !drawing.mutations) return;
        drawing.mutations.disconnect();
        for (const el of this.watched) drawing.mutations.observe(el, { childList: true });
    }

    /**
     * Where a section's text can be seen: inside every scroller around it (its Reading view's, an embed's and the
     * editor's around an embed) and its pane's content, and inside the window. The bars sit in one overlay above
     * every pane, so a bar outside this box would be drawn over the view's header, the tab bar or the pane beside it.
     */
    private clipOf(el: HTMLElement, known: Map<Element, ClipBox>, height: number): ClipBox {
        const inner = el.closest(CLIPS);
        const cached = inner ? known.get(inner) : undefined;
        if (cached) return cached;
        let clip: ClipBox = { left: Number.NEGATIVE_INFINITY, right: Number.POSITIVE_INFINITY, top: 0, bottom: height };
        for (let at: Element | null = inner; at; at = at.parentElement?.closest(CLIPS) ?? null) {
            const box = at.getBoundingClientRect();
            clip = { left: Math.max(clip.left, box.left), right: Math.min(clip.right, box.right), top: Math.max(clip.top, box.top), bottom: Math.min(clip.bottom, box.bottom) };
        }
        if (inner) known.set(inner, clip);
        return clip;
    }

    /** Draw the underline bars of the sections on screen (see barsOf: a bar per line and author's lane, the lanes 3 px apart). */
    private draw(): void {
        if (!this.alive) return;
        const host = this.host;
        if (this.overlay) this.overlay.hidden = Boolean(host.pauseMarks);
        if (host.pauseMarks) return;
        const byPath = new Map<string, RangeSegment[]>();
        const lines: Array<{ topicId: string; left: number; top: number; width: number; hue: number }> = [];
        const height = this.win?.innerHeight || 0;
        const clips = new Map<Element, ClipBox>();
        const holders = new Set<Element>();
        for (const entry of this.entries) {
            if (!byPath.has(entry.path)) byPath.set(entry.path, this.segmentsOf(entry.path));
            const segments = byPath.get(entry.path) as RangeSegment[];
            if (!segments.length || !entry.el.isConnected) continue;
            holdersOf(entry.el, holders);
            const box = entry.el.getBoundingClientRect();
            const clip = this.clipOf(entry.el, clips, height);
            if ((box.width <= 0 && box.height <= 0) || box.bottom < clip.top || box.top > clip.bottom) continue;
            const ctx = this.context(entry);
            if (!ctx) continue;
            const drawn = ctx.mapping || ctx.renderMapping ? { segments, spans: segments.map((segment) => renderedRange(ctx, segment)) } : wholeSection(entry.info, ctx, segments);
            if (!drawn) continue;
            for (const bar of barsOf(piecesOf(this.doc, entry.el, ctx.nodes, drawn.spans), drawn.segments)) {
                const left = Math.max(bar.left, clip.left);
                const right = Math.min(bar.right, clip.right);
                if (right <= left || bar.top < clip.top || bar.top > clip.bottom) continue;
                lines.push({ topicId: bar.topicId, left, top: bar.top, width: right - left, hue: bar.hue });
            }
        }
        this.setDrawing([...byPath.values()].some((segments) => segments.length));
        this.watchAround(holders);
        if (!this.overlay) return;
        const now = Date.now();
        const flashingId = host.flashing && now < host.flashing.until ? host.flashing.id : '';
        for (let i = 0; i < lines.length; i++) {
            const spec = lines[i];
            let line = this.pool[i];
            if (!line) {
                line = this.doc.createElement('span');
                line.className = 'alphaino-comment-reading-line';
                this.pool.push(line);
            }
            if (line.parentNode !== this.overlay) this.overlay.appendChild(line);
            line.dataset.alphainoTopics = spec.topicId;
            line.classList.toggle('is-flash', flashingId === spec.topicId);
            Object.assign(line.style, { left: `${spec.left}px`, top: `${spec.top}px`, width: `${spec.width}px`, backgroundColor: `hsl(${spec.hue} 65% 50%)` });
        }
        for (let i = lines.length; i < this.pool.length; i++) this.pool[i].remove();
        if (this.pool.length > Math.max(lines.length, 128)) this.pool.length = Math.max(lines.length, 128);
    }

    /** The note's underlined segments in its saved text (cached until the note or the comments change). */
    private segmentsOf(path: string): RangeSegment[] {
        const snapshot = this.host.snapshot(path);
        if (!snapshot || !this.host.commentable(path)) return [];
        const revision = this.host.revision;
        const known = this.segments.get(path);
        if (known && known.snapshot === snapshot && known.revision === revision) return known.segments;
        const segments = stackedRanges(attachedRanges(this.host.topics(path, snapshot.text)), snapshot.text.length);
        this.segments.set(path, { snapshot, revision, segments });
        return segments;
    }

    dispose(): void {
        if (!this.alive) return;
        this.alive = false;
        const cancel = this.frame;
        this.frame = null;
        cancel?.();
        this.setDrawing(false);
        this.pool.length = 0;
        this.segments.clear();
        for (const off of this.listeners) off();
        this.host.readingRefresh.delete(this.refresh);
        this.toolbar.hide(this.source);
        if (this.host.readingMarks.get(this.doc) === this) this.host.readingMarks.delete(this.doc);
    }
}

/** Follow a rendered section: its selections and underlines, until `owner` unloads. */
export function trackReadingSelection(entry: SectionEntry, host: ReadingHost, owner: Component): void {
    const doc = entry.el.ownerDocument;
    let marks = host.readingMarks.get(doc);
    if (!marks?.alive) {
        marks = new ReadingMarks(host, doc);
        host.readingMarks.set(doc, marks);
    }
    marks.add(entry);
    owner.register(() => marks?.remove(entry));
}

/** The unresolved threads at a Reading-view caret or selection, with their passages. */
export function readingThreadsAt(host: CommentsUIHost, path: string, range: Range | null): Array<{ id: string; from: number; to: number }> {
    const snapshot = host.snapshot(path);
    const entry = snapshot && range ? host.readingSections(path).find((item) => item.el.contains(range.startContainer)) : null;
    if (!entry || !snapshot || !range) return [];
    const { nodes, mapping, renderMapping } = sectionMap(entry, snapshot);
    const start = mapping || renderMapping ? offsetOf(nodes, range.startContainer, range.startOffset) : null;
    if (start === null) return [];
    const inside = !range.collapsed && entry.el.contains(range.endContainer) ? offsetOf(nodes, range.endContainer, range.endOffset) : null;
    let from: number;
    let to: number;
    if (renderMapping) {
        const end = range.collapsed ? start : inside ?? renderMapping.renderedLength;
        const mapped = renderMapping.sourceRange(start, Math.max(start, end));
        if (!mapped) return [];
        from = mapped.from;
        to = mapped.to;
    } else if (mapping) {
        const end = range.collapsed ? start : inside ?? mapping.length;
        from = mapping.from + start;
        to = mapping.from + Math.max(start, end);
    } else return [];
    return host
        .topics(path, snapshot.text)
        .filter((topic) => {
            const { status, from: at, to: until } = topic.source;
            if (topic.whole || topic.resolved || status !== 'attached' || !Number.isInteger(at) || !Number.isInteger(until)) return false;
            if (!topic.comments.some((record) => !record.deleted)) return false;
            return from === to ? (at as number) <= from && from <= (until as number) : (at as number) < to && from < (until as number);
        })
        .map((topic) => ({ id: topic.id, from: topic.source.from as number, to: topic.source.to as number }));
}

const tops = new WeakMap<HTMLElement, { snapshot: Snapshot; start: number; end: number; nodes: Text[]; exact: boolean; formatted: SectionMap | null; renderedLength: number }>();

/** The top of the rendered text at source offset `from` in a section, or null when it cannot be found exactly. */
export function sectionTop(container: HTMLElement, info: SectionInfo, snapshot: Snapshot, from: number | null): number | null {
    const starts = lineStarts(snapshot.text);
    if (!Number.isInteger(from) || !Number.isInteger(info.lineStart) || !Number.isInteger(info.lineEnd) || info.lineStart < 0 || info.lineEnd < info.lineStart || info.lineEnd >= starts.length) return null;
    const start = starts[info.lineStart];
    const end = info.lineEnd + 1 < starts.length ? starts[info.lineEnd + 1] - 1 : snapshot.text.length;
    const at = from as number;
    if (at < start || at >= end) return null;
    let cached = tops.get(container);
    if (!cached || cached.snapshot !== snapshot || cached.start !== start || cached.end !== end || !cached.nodes.every((node) => node.isConnected !== false)) {
        const nodes = textNodes(container);
        const rendered = nodes.map((node) => node.textContent ?? '').join('');
        const exact = rendered.length === end - start && snapshot.text.slice(start, end) === rendered;
        const formatted = exact ? null : formattedSectionMap(snapshot.text, { lineStart: info.lineStart, lineEnd: info.lineEnd, text: snapshot.text }, rendered);
        cached = { snapshot, start, end, nodes, exact, formatted, renderedLength: rendered.length };
        tops.set(container, cached);
    }
    let pos: number;
    if (cached.exact) pos = at - start;
    else if (cached.formatted && cached.renderedLength > 0) pos = Math.max(0, Math.min(cached.renderedLength - 1, cached.formatted.renderedAt(at - start)));
    else return null;
    const rect = domRange(container.ownerDocument, cached.nodes, pos, pos + 1)?.getClientRects()[0];
    return rect && Number.isFinite(rect.top) ? rect.top : null;
}

/** Of a note's sections, ordered by line, the one holding `line` (on screen), or null. */
export function sectionAt<T extends ReadingSection>(sections: T[], line: number): T | null {
    let low = 0;
    let high = sections.length - 1;
    let found: T | null = null;
    while (low <= high) {
        const middle = (low + high) >> 1;
        const entry = sections[middle];
        if (entry.info.lineStart <= line) {
            found = entry;
            low = middle + 1;
        } else high = middle - 1;
    }
    return found && line <= found.info.lineEnd && found.el.isConnected ? found : null;
}

const rendered = new WeakMap<HTMLElement, { path: string; snapshot: Snapshot; version: number; sections: ReadingSection[] }>();
const sectionMemo = new WeakMap<Snapshot, Map<string, boolean>>();

/** The sections of a note rendered from its saved text, in a scroller, ordered by line. */
export function renderedSections(host: CommentsUIHost & { readonly sectionsVersion?: number }, path: string, scroller: HTMLElement, snapshot: Snapshot): ReadingSection[] {
    const version = host.sectionsVersion ?? -1;
    const known = rendered.get(scroller);
    if (version >= 0 && known && known.path === path && known.snapshot === snapshot && known.version === version) return known.sections;
    let memo = sectionMemo.get(snapshot);
    if (!memo) {
        memo = new Map();
        sectionMemo.set(snapshot, memo);
    }
    const same = (text: string) => {
        if (!memo?.has(text)) memo?.set(text, typeof text === 'string' && normalized(text) === snapshot.text);
        return Boolean(memo?.get(text));
    };
    const sections = host
        .readingSections(path)
        .filter((entry) => entry.el.isConnected && scroller.contains(entry.el) && same(entry.info.text))
        .sort((first, second) => first.info.lineStart - second.info.lineStart);
    if (version >= 0) rendered.set(scroller, { path, snapshot, version, sections });
    return sections;
}

// ---------------------------------------------------------------------------
// "Comment on this passage", one per rendered section
// ---------------------------------------------------------------------------

type PassageChildClass = new (container: HTMLElement, host: ReadingHost, sourcePath: string, info: SectionInfo, file: TFile | null) => MarkdownRenderChild;
let passageChild: PassageChildClass | null = null;

/**
 * The render child of each section element. Obsidian renders a view again in place (when any plugin is
 * turned on or off, or AlphainO revives a view): the same element is processed again while the child it got
 * the first time stays, so a new child takes over from the old one.
 */
const passageChildren = new WeakMap<HTMLElement, MarkdownRenderChild>();

/** The render child that gives a section its control (made once, when Obsidian's classes are there). */
function passageClass(): PassageChildClass {
    if (passageChild) return passageChild;
    passageChild = class PassageBubble extends MarkdownRenderChild {
        private control: HTMLButtonElement | null = null;
        private entry: SectionEntry | null = null;

        constructor(
            container: HTMLElement,
            private readonly host: ReadingHost,
            private readonly sourcePath: string,
            private readonly info: SectionInfo,
            private readonly file: TFile | null,
        ) {
            super(container);
        }

        /** The note's path now: a rename moves the note, while its rendered sections stay as they are. */
        get path(): string {
            return this.file?.path || this.sourcePath;
        }

        onload(): void {
            const container = this.containerEl;
            const previous = passageChildren.get(container);
            passageChildren.set(container, this);
            container.classList.add('alphaino-comments-section');
            const bubble = this;
            this.entry = {
                el: container,
                info: this.info,
                get path() {
                    return bubble.path;
                },
                file: this.file,
                retire: () => this.retire(),
                refresh: () => this.syncControl(),
            };
            this.syncControl();
            this.host.addSection(this.entry);
            if (container.ownerDocument.defaultView) trackReadingSelection(this.entry, this.host, this);
            // The child this element had goes once this one is in place (so the window's marks are kept, not rebuilt).
            if (previous && previous !== this) previous.unload();
        }

        /** "Comment on this passage" belongs to in-note comments: there while they are on. */
        private syncControl(): void {
            const wanted = this.host.active && Boolean(this.host.settings.margin);
            if (wanted === Boolean(this.control)) return;
            if (!wanted) {
                this.control?.remove();
                this.control = null;
                return;
            }
            const container = this.containerEl;
            this.control = iconButton(container, 'message-square-plus', 'Comment on this passage', () => {
                void this.host.run(() => this.host.capturePassage(this.path, this.info, container, this.file));
            });
            this.control.classList.add('alphaino-comments-passage');
            this.control.dataset.action = 'comment-passage';
        }

        retire(): void {
            this.control?.remove();
            this.control = null;
            if (passageChildren.get(this.containerEl) === this) this.containerEl.classList.remove('alphaino-comments-section');
        }

        onunload(): void {
            this.retire();
            if (this.entry) this.host.removeSection(this.entry);
            if (passageChildren.get(this.containerEl) === this) passageChildren.delete(this.containerEl);
        }
    };
    return passageChild;
}

/** What the post-processor adds to a rendered section: its "Comment on this passage" control. */
export function passageControl(container: HTMLElement, host: ReadingHost, path: string, info: SectionInfo, file: TFile | null): MarkdownRenderChild {
    const Child = passageClass();
    return new Child(container, host, path, info, file);
}

/** Rendered Markdown that is not a note's Reading view: comments, composers, the chat. */
export const NOT_A_NOTE = '.alphaino-discussion, .alphaino-live-editor, .alphaino-comment-render, .alphaino-comments-popover, .alphaino-comments-margin, .alphaino-comments-view, .alphainz-root';

/** Comment controls for every rendered section of a commentable note. */
export function readingPostProcessor(host: ReadingHost, app: App): (el: HTMLElement, context: MarkdownPostProcessorContext) => void {
    return (el, context) => {
        if (!host.active || el.closest(NOT_A_NOTE)) return;
        const info = context.getSectionInfo(el);
        if (!info || !host.commentable(context.sourcePath)) return;
        const file = app.vault.getAbstractFileByPath(context.sourcePath);
        context.addChild(passageControl(el, host, context.sourcePath, liveSectionInfo(() => context.getSectionInfo(el), info), file instanceof TFile ? file : null));
    };
}

// ---------------------------------------------------------------------------
// One margin per Reading view
// ---------------------------------------------------------------------------

/** A Reading view's scroller: the `.markdown-preview-view` its margin sits in. */
export function readingScroller(view: MarkdownView): HTMLElement | null {
    const own = view.previewMode?.containerEl;
    if (own?.classList.contains('markdown-preview-view') && view.contentEl.contains(own)) return own;
    for (const reading of Array.from(view.contentEl.querySelectorAll('.markdown-reading-view'))) {
        const scroller = Array.from(reading.children).find((child) => child.classList.contains('markdown-preview-view'));
        if (scroller) return scroller as HTMLElement;
    }
    return null;
}

/** Keeps one margin in every Reading view of a commentable note while margins are on. */
export class ReadingRails {
    private readonly rails = new Map<MarkdownView, MarginRail>();

    constructor(
        private readonly host: ReadingHost,
        private readonly make: (view: MarkdownView, scroller: HTMLElement) => MarginRail,
    ) {}

    /** `allowed`: the notes that take comments; `dirty`: the notes whose rails read their threads again (null: all). */
    sync(allowed: Set<string>, dirty: Set<string> | null = null): void {
        const wanted = new Set<MarkdownView>();
        if (this.host.active && this.host.settings.margin) {
            for (const leaf of this.host.app.workspace.getLeavesOfType('markdown')) {
                const view = leaf.view;
                if (!(view instanceof MarkdownView)) continue;
                const path = view.file?.path;
                if (!path || view.getMode() !== 'preview' || !allowed.has(path)) continue;
                const scroller = readingScroller(view);
                if (!scroller) continue;
                wanted.add(view);
                let rail = this.rails.get(view);
                if (rail && (!rail.alive || rail.adapter.scroller !== scroller)) {
                    rail.destroy();
                    rail = undefined;
                }
                if (!rail) {
                    rail = this.make(view, scroller);
                    this.rails.set(view, rail);
                    rail.requestSync();
                } else if (!dirty || dirty.has(path)) rail.requestSync();
            }
        }
        for (const [view, rail] of this.rails) {
            if (wanted.has(view)) continue;
            rail.destroy();
            this.rails.delete(view);
        }
    }

    railFor(path: string): MarginRail | null {
        for (const [view, rail] of this.rails) if (rail.alive && view.file?.path === path) return rail;
        return null;
    }

    clear(): void {
        for (const rail of this.rails.values()) rail.destroy();
        this.rails.clear();
    }
}

