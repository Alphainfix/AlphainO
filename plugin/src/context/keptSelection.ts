/**
 * A selected passage stays selected in the note while you work in AlphainO.
 *
 * Obsidian shows a note's selection with the page's own selection (its editor draws only the extra ranges of a
 * multiple selection itself), and a page has one selection: clicking into the chat moves it into the message box,
 * so the passage no longer looks selected, though the chat still offers it. AlphainZ's passage stays selected in
 * Zotero's reader while you type (the reader draws its own selection). So here the passage on offer is drawn again
 * as a CSS highlight in Obsidian's selection colour (`::highlight(alphaino-kept-selection)`, styles/alphaino.css)
 * whenever the page's selection has gone elsewhere and an AlphainO view is on screen. Selecting or clicking in the
 * note brings back the page's own selection, and the copy goes.
 *
 * In an editor (Live Preview, Source mode) the highlight is the rendered text between the selection's ends, worked
 * out again after the editor redraws (it renders only what is near the screen). In Reading view and a PDF, where
 * the passage is only the page's selection, it is the range as it was selected (`EditorContext.selectionInPage`).
 */
import type { Extension } from '@codemirror/state';
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import { editorInfoField } from 'obsidian';
import type { EditorSelection, SelectionInPage } from './editorContext';

/** The highlight's name in CSS. */
export const KEPT_HIGHLIGHT = 'alphaino-kept-selection';

export interface KeptSelectionHost {
    /** The passage on offer. */
    selection(): EditorSelection | null;
    /** Where a Reading view or PDF selection is in the page. */
    inPage(): SelectionInPage | null;
    /** The CodeMirror view of every open Markdown editor. */
    editors(): EditorView[];
    /** Whether an AlphainO view is on screen: without one, notes show selections as Obsidian does. */
    shown(): boolean;
}

/** The browser's highlight registry and constructor, where it has them (Chromium since 105). */
type HighlightWindow = Window & {
    CSS?: { highlights?: { has(name: string): boolean; set(name: string, highlight: unknown): unknown; delete(name: string): boolean } };
    Highlight?: new (...ranges: AbstractRange[]) => unknown;
};

function sameEnds(a: AbstractRange, b: AbstractRange): boolean {
    return a.startContainer === b.startContainer && a.startOffset === b.startOffset && a.endContainer === b.endContainer && a.endOffset === b.endOffset;
}

/** Whether the page's own selection is in `container`: then it shows there itself, or the user is at work there. */
export function pageSelectionIn(container: Node): boolean {
    const selection = container.ownerDocument?.getSelection();
    const anchor = selection && selection.rangeCount > 0 ? selection.anchorNode : null;
    return !!anchor && container.contains(anchor);
}

/**
 * A range that does not follow later changes to the page: when the note is drawn again, it points at text no
 * longer there and is not drawn, where a live range would shrink or spread to whatever took its place.
 */
export function fixedRange(range: AbstractRange): AbstractRange {
    const doc = range.startContainer.ownerDocument ?? (range.startContainer as Document);
    const Static = doc.defaultView?.StaticRange;
    const ends = { startContainer: range.startContainer, startOffset: range.startOffset, endContainer: range.endContainer, endOffset: range.endOffset };
    if (Static) return new Static(ends);
    const live = doc.createRange();
    live.setStart(ends.startContainer, ends.startOffset);
    live.setEnd(ends.endContainer, ends.endOffset);
    return live;
}

/**
 * The passage on offer as `view` shows it: the rendered text between its ends (the part the editor has drawn), or
 * null when this editor does not hold it.
 */
export function editorRange(view: EditorView, selection: EditorSelection): AbstractRange | null {
    if (selection.mode !== 'source') return null;
    const file = view.state.field(editorInfoField, false)?.file;
    if (!file || file.path !== selection.path) return null;
    const main = view.state.selection.main;
    if (main.empty || main.from !== selection.from || main.to !== selection.to) return null;
    const from = Math.max(main.from, view.viewport.from);
    const to = Math.min(main.to, view.viewport.to);
    if (from >= to) return null;
    const start = view.domAtPos(from);
    const end = view.domAtPos(to);
    const doc = view.contentDOM.ownerDocument;
    const range = doc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return fixedRange(range);
}

export class KeptSelection {
    private frame: number | null = null;
    /** The documents a highlight was set in (a note in a popout window has its own), to take it out again. */
    private readonly painted = new Set<Document>();
    /** The range drawn last: typing in the chat moves the page's selection at every key, the passage stays put. */
    private drawn: AbstractRange | null = null;

    constructor(private readonly host: KeptSelectionHost) {}

    /** Draw again on the next frame, once the editors have redrawn; several asks in a frame draw once. */
    schedule(): void {
        if (this.frame !== null) return;
        this.frame = window.requestAnimationFrame(() => {
            this.frame = null;
            this.refresh();
        });
    }

    /** Draw the passage on offer where the page's own selection does not show it, and nowhere else. */
    refresh(): void {
        const target = this.host.shown() ? this.target() : null;
        for (const doc of [...this.painted]) if (doc !== target?.doc) this.clear(doc);
        if (!target) return;
        const win = target.doc.defaultView as HighlightWindow | null;
        const registry = win?.CSS?.highlights;
        if (!registry || !win?.Highlight) return;
        if (this.drawn && sameEnds(this.drawn, target.range) && registry.has(KEPT_HIGHLIGHT)) return;
        registry.set(KEPT_HIGHLIGHT, new win.Highlight(target.range));
        this.painted.add(target.doc);
        this.drawn = target.range;
    }

    /** Asks for a new drawing when an editor redraws, scrolls, or its text, selection or focus changes. */
    editorExtension(): Extension {
        const schedule = () => this.schedule();
        return ViewPlugin.define(() => ({
            update(update: ViewUpdate) {
                if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged || update.geometryChanged) schedule();
            },
        }));
    }

    dispose(): void {
        if (this.frame !== null) window.cancelAnimationFrame(this.frame);
        this.frame = null;
        for (const doc of [...this.painted]) this.clear(doc);
    }

    private target(): { doc: Document; range: AbstractRange } | null {
        const selection = this.host.selection();
        if (!selection) return null;
        if (selection.mode === 'source') {
            for (const view of this.host.editors()) {
                const range = editorRange(view, selection);
                if (!range) continue;
                return pageSelectionIn(view.contentDOM) ? null : { doc: view.contentDOM.ownerDocument, range };
            }
            return null;
        }
        const inPage = this.host.inPage();
        if (!inPage || !inPage.container.isConnected || pageSelectionIn(inPage.container)) return null;
        return { doc: inPage.container.ownerDocument, range: inPage.range };
    }

    private clear(doc: Document): void {
        (doc.defaultView as HighlightWindow | null)?.CSS?.highlights?.delete(KEPT_HIGHLIGHT);
        this.painted.delete(doc);
        this.drawn = null;
    }
}
