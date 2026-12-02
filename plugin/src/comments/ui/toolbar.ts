/**
 * The selection pill: "Comment on selection" appears beside a selection the
 * moment it is made (pointer or Shift+arrows), without right-clicking or
 * taking focus. While a thread of the note is open, a second pill offers
 * Change range; while a range change waits, the main pill reads "Use as the
 * new range". In Reading view a selection that cannot be mapped exactly to the
 * source shows "Use source mode for exact selection" and refuses.
 * (Orbit Comments' comment-selection.js.)
 *
 * Also the few helpers every comment surface shares, from Orbit's core:
 * `nextFrame` (runtime/frame.js), `rectOf` (comment-panel.js), and the busy
 * and pending marks of a control or a sent comment (ui/loading.js).
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import type { Component } from 'obsidian';
import { t } from '../../i18n';
import { icon, kitButton } from './dom';
import type { PanelAnchor } from './types';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const FRAME_FALLBACK_MS = 1000;

/** Runs `run` on the next animation frame (or soon, in a hidden window); returns the cancel. */
export function nextFrame(win: Window | null | undefined, run: () => void): () => void {
    const host = win ?? (typeof window !== 'undefined' ? window : null);
    let live = true;
    let frame: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = () => {
        live = false;
        if (frame !== null) {
            try {
                host?.cancelAnimationFrame?.(frame);
            } catch {
                // Closed window.
            }
            frame = null;
        }
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };
    const fire = () => {
        if (!live) return;
        cancel();
        run();
    };
    let hidden = false;
    try {
        hidden = host?.document?.hidden === true;
    } catch {
        hidden = false;
    }
    if (!host || hidden || typeof host.requestAnimationFrame !== 'function') {
        timer = setTimeout(fire, 0);
        return cancel;
    }
    frame = host.requestAnimationFrame(fire);
    timer = setTimeout(fire, FRAME_FALLBACK_MS);
    return cancel;
}

/** A rectangle with real size, from an element or a function giving one; null when there is none. */
export function rectOf(anchor: PanelAnchor | null | undefined): DOMRect | { left: number; right: number; top: number; bottom: number } | null {
    try {
        const target = typeof anchor === 'function' ? anchor() : anchor;
        if (!target) return null;
        if ((target as HTMLElement).isConnected === false) return null;
        const rect = typeof (target as HTMLElement).getBoundingClientRect === 'function' ? (target as HTMLElement).getBoundingClientRect() : (target as { left: number; right: number; top: number; bottom: number });
        return rect && [rect.left, rect.right, rect.top, rect.bottom].every(Number.isFinite) && rect.right > rect.left && rect.bottom > rect.top ? rect : null;
    } catch {
        return null;
    }
}

/** The document a panel anchor belongs to. */
export function documentOfAnchor(anchor: PanelAnchor | null | undefined): Document | null {
    try {
        if (!anchor) return null;
        if (typeof anchor === 'function') return anchor.ownerDocument ?? null;
        return anchor.ownerDocument ?? null;
    } catch {
        return null;
    }
}

/** How long a write may take before its control says so (Orbit's LOAD_DEADLINE_MS). */
export const LOAD_DEADLINE_MS = 15000;
/** The code of the error a write that took too long fails with. */
export const LOAD_TIMEOUT_CODE = 'ALPHAINO_LOAD_TIMEOUT';
const BUSY_DELAY_MS = 400;

export class LoadTimeoutError extends Error {
    readonly code = LOAD_TIMEOUT_CODE;
    constructor(readonly deadlineMs: number) {
        super(`The load made no progress for ${deadlineMs} ms.`);
        this.name = 'LoadTimeoutError';
    }
}

const busyControls = new WeakMap<HTMLElement, Promise<unknown>>();

function refuseActivation(event: Event): void {
    event.preventDefault();
    event.stopImmediatePropagation();
}

/**
 * Runs an action a control started: the control is pressed (further clicks
 * refused) at once and shows a spinner after 400 ms; the action fails with a
 * timeout after `deadlineMs`. A control already running returns that run.
 */
export function runBusy<T>(control: HTMLElement | null, task: () => T | Promise<T>, { deadlineMs = LOAD_DEADLINE_MS }: { deadlineMs?: number } = {}): Promise<T> {
    const target = control && control.nodeType === 1 ? control : null;
    const running = target ? busyControls.get(target) : undefined;
    if (running) return running as Promise<T>;
    const press = target ? { ariaDisabled: target.getAttribute('aria-disabled'), ariaBusy: target.getAttribute('aria-busy'), spinner: null as HTMLElement | null } : null;
    if (target && press) {
        target.classList.add('is-pressed');
        target.setAttribute('aria-disabled', 'true');
        target.addEventListener('click', refuseActivation, true);
    }
    const busyTimer = target && press
        ? setTimeout(() => {
              target.classList.add('is-busy');
              target.setAttribute('aria-busy', 'true');
              const spinner = target.ownerDocument.createElement('span');
              spinner.className = 'alphaino-ui-spinner';
              spinner.setAttribute('aria-hidden', 'true');
              press.spinner = spinner;
              const lead = target.firstElementChild;
              if (lead && lead.tagName.toLowerCase() === 'svg' && !lead.classList.contains('alphaino-ui-btn-trail')) target.insertBefore(spinner, lead);
              else {
                  target.appendChild(spinner);
                  target.classList.add('is-busy-centred');
              }
          }, BUSY_DELAY_MS)
        : null;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const outcome = new Promise<T>((resolve, reject) => {
        deadline = setTimeout(() => {
            deadline = null;
            reject(new LoadTimeoutError(deadlineMs));
        }, deadlineMs);
        let result: T | Promise<T>;
        try {
            result = task();
        } catch (error) {
            reject(error);
            return;
        }
        Promise.resolve(result).then(resolve, reject);
    });
    const finished = outcome.finally(() => {
        if (busyTimer !== null) clearTimeout(busyTimer);
        if (deadline !== null) clearTimeout(deadline);
        if (!target || !press) return;
        target.removeEventListener('click', refuseActivation, true);
        target.classList.remove('is-pressed', 'is-busy', 'is-busy-centred');
        if (press.ariaDisabled === null) target.removeAttribute('aria-disabled');
        else target.setAttribute('aria-disabled', press.ariaDisabled);
        if (press.ariaBusy === null) target.removeAttribute('aria-busy');
        else target.setAttribute('aria-busy', press.ariaBusy);
        press.spinner?.remove();
        busyControls.delete(target);
    });
    if (target) busyControls.set(target, finished);
    return finished;
}

const PENDING_MARK = 'alphaino-ui-mark-pending';
const FAILED_MARK = 'alphaino-ui-mark-failed';

function removeMarks(node: HTMLElement): void {
    for (const child of [...node.children]) if (child.classList.contains(PENDING_MARK) || child.classList.contains(FAILED_MARK)) child.remove();
}

/** A sent comment shown before its write lands. */
export function markPending(node: HTMLElement): void {
    removeMarks(node);
    node.classList.remove('is-failed');
    node.classList.add('alphaino-ui-optimistic', 'is-pending');
    const mark = node.ownerDocument.createElement('span');
    mark.className = `alphaino-ui-sr ${PENDING_MARK}`;
    mark.textContent = t('Saving…');
    node.appendChild(mark);
}

/** A sent comment whose write did not land: "Not saved." with Retry. */
export function markFailed(node: HTMLElement, { retry, message }: { retry?: () => unknown; message?: string } = {}): void {
    removeMarks(node);
    node.classList.remove('is-pending');
    node.classList.add('alphaino-ui-optimistic', 'is-failed');
    const mark = node.ownerDocument.createElement('div');
    mark.className = FAILED_MARK;
    mark.setAttribute('role', 'alert');
    const text = node.ownerDocument.createElement('span');
    text.className = 'alphaino-ui-mark-failed-text';
    text.textContent = message || t('Not saved.');
    mark.appendChild(text);
    node.appendChild(mark);
    if (typeof retry === 'function') {
        const control = kitButton(mark, { label: t('Retry'), icon: 'rotate-cw', variant: 'quiet', size: 'small' });
        control.dataset.action = 'retry';
        control.addEventListener('click', () => {
            runBusy(control, () => retry()).catch((error: unknown) => {
                if (node.classList.contains('is-failed') || node.classList.contains('is-pending')) {
                    const failure = error instanceof Error && (error as { code?: string }).code !== LOAD_TIMEOUT_CODE && error.message ? t(error.message) : t('Not saved.');
                    markFailed(node, { retry, message: failure });
                }
            });
        });
    }
}

export function clearMark(node: HTMLElement): void {
    removeMarks(node);
    node.classList.remove('alphaino-ui-optimistic', 'is-pending', 'is-failed');
}

// ---------------------------------------------------------------------------
// The selection pill
// ---------------------------------------------------------------------------

/** What a selection offers: where it is, and what commenting on it does. */
export interface ToolbarSnapshot {
    /** Who showed it (an editor, a Reading view): only they hide it again. */
    source: unknown;
    path: string;
    /** The selection's rectangle now. */
    anchor: PanelAnchor;
    /** A Reading-view selection that cannot be mapped exactly. */
    refused?: boolean;
    activate(): unknown;
}

/** The second pill's action (Change range, while a thread of the note is open). */
export interface ToolbarExtra {
    label: string;
    activate(): void;
}

/** What the pill asks of the plugin: its main label while a range change waits, and the second pill. */
export interface ToolbarOwner {
    selectionLabel?(snapshot: ToolbarSnapshot): string;
    selectionExtra?(snapshot: ToolbarSnapshot): ToolbarExtra | null;
}

export class SelectionToolbar {
    readonly control: HTMLButtonElement;
    private readonly label: HTMLElement;
    private readonly extra: HTMLButtonElement;
    private readonly extraLabel: HTMLElement;
    snapshot: ToolbarSnapshot | null = null;
    private extraAction: ToolbarExtra | null = null;
    private placeFrame: (() => void) | null = null;
    private lastSize: { w: number; h: number; extraWidth: number } | null = null;
    disposed = false;
    private readonly release: () => void;

    constructor(
        private readonly doc: Document,
        private readonly owner: ToolbarOwner,
        lifetime: Component,
    ) {
        this.control = doc.createElement('button');
        this.control.type = 'button';
        this.control.className = 'alphaino-ui-btn mod-primary alphaino-comment-selection';
        this.control.hidden = true;
        const glyph = doc.createElement('span');
        glyph.className = 'alphaino-comment-selection-icon';
        this.control.appendChild(glyph);
        icon(glyph, 'message-square-plus');
        this.label = doc.createElement('span');
        this.label.className = 'alphaino-ui-btn-label';
        this.label.textContent = t('Comment on selection');
        this.control.appendChild(this.label);
        this.control.setAttribute('aria-label', t('Comment on selected text'));
        doc.body.appendChild(this.control);

        this.extra = doc.createElement('button');
        this.extra.type = 'button';
        this.extra.className = 'alphaino-ui-btn alphaino-comment-selection is-extra';
        this.extra.hidden = true;
        const extraGlyph = doc.createElement('span');
        extraGlyph.className = 'alphaino-comment-selection-icon';
        this.extra.appendChild(extraGlyph);
        icon(extraGlyph, 'text-cursor-input');
        this.extraLabel = doc.createElement('span');
        this.extraLabel.className = 'alphaino-ui-btn-label';
        this.extra.appendChild(this.extraLabel);
        doc.body.appendChild(this.extra);

        // The pills never take the focus (the selection stays where it is).
        for (const type of ['pointerdown', 'mousedown']) {
            this.extra.addEventListener(type, (event) => event.preventDefault());
            this.control.addEventListener(type, (event) => event.preventDefault());
        }
        this.extra.addEventListener('click', () => {
            const action = this.extraAction;
            if (!action || !this.snapshot || this.disposed) return;
            action.activate();
            this.activate();
        });
        this.control.addEventListener('click', () => this.activate());
        this.control.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') this.hide();
        });
        const win = doc.defaultView;
        const reposition = () => this.schedulePlace();
        // A context menu takes over the selection's actions.
        const menu = () => {
            this.cancelPlace();
            this.snapshot = null;
            this.control.hidden = true;
            this.extra.hidden = true;
        };
        doc.addEventListener('scroll', reposition, true);
        win?.addEventListener('resize', reposition);
        doc.addEventListener('contextmenu', menu, true);
        this.release = () => {
            this.cancelPlace();
            this.control.remove();
            this.extra.remove();
            doc.removeEventListener('scroll', reposition, true);
            win?.removeEventListener('resize', reposition);
            doc.removeEventListener('contextmenu', menu, true);
            this.snapshot = null;
        };
        lifetime.register(() => this.dispose());
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.release();
    }

    private cancelPlace(): void {
        if (this.placeFrame !== null) {
            this.placeFrame();
            this.placeFrame = null;
        }
    }

    private schedulePlace(): void {
        if (!this.snapshot || this.disposed || this.placeFrame !== null) return;
        this.placeFrame = nextFrame(this.doc.defaultView, () => {
            this.placeFrame = null;
            this.place();
        });
    }

    show(snapshot: ToolbarSnapshot): void {
        if (this.disposed) return;
        this.snapshot = snapshot;
        this.control.hidden = false;
        let label = '';
        try {
            label = snapshot.refused ? 'Use source mode for exact selection' : this.owner.selectionLabel?.(snapshot) || 'Comment on selection';
        } catch {
            label = 'Comment on selection';
        }
        this.label.textContent = t(label);
        this.control.classList.toggle('is-refused', Boolean(snapshot.refused));
        this.control.classList.toggle('mod-primary', !snapshot.refused);
        let extra: ToolbarExtra | null = null;
        try {
            extra = snapshot.refused ? null : this.owner.selectionExtra?.(snapshot) || null;
        } catch {
            extra = null;
        }
        this.extraAction = extra;
        this.extraLabel.textContent = extra ? t(extra.label) : '';
        this.extra.hidden = !extra;
        if (extra) this.extra.setAttribute('aria-label', t(extra.label));
        this.schedulePlace();
    }

    /** Beside the selection's end, above it; the second pill beside the first, or under it when there is no room. */
    private place(): void {
        if (!this.snapshot || this.disposed) return;
        const controlVisible = !this.control.hidden;
        const extraVisible = !this.extra.hidden;
        const rect = rectOf(this.snapshot.anchor);
        const win = this.doc.defaultView;
        const vp = win?.visualViewport;
        const left = vp?.offsetLeft || 0;
        const top = vp?.offsetTop || 0;
        const width = vp?.width || win?.innerWidth || 1024;
        const height = vp?.height || win?.innerHeight || 768;
        const offscreen = !rect || rect.bottom < top || rect.top > top + height;
        let w = this.lastSize?.w ?? 240;
        let h = this.lastSize?.h ?? 32;
        let extraWidth = this.lastSize?.extraWidth ?? 120;
        if (!offscreen) {
            if (controlVisible) {
                w = this.control.offsetWidth || w;
                h = this.control.offsetHeight || h;
            }
            if (this.extraAction && extraVisible) extraWidth = this.extra.offsetWidth || extraWidth;
            this.lastSize = { w, h, extraWidth };
        }
        w = Math.min(w, Math.max(1, width - 16));
        if (offscreen || !rect) {
            this.control.hidden = true;
            this.extra.hidden = true;
            return;
        }
        const wantExtraHidden = !this.extraAction;
        if (this.control.hidden) this.control.hidden = false;
        if (this.extra.hidden !== wantExtraHidden) this.extra.hidden = wantExtraHidden;
        const x = Math.max(left + 8, Math.min(rect.right + 6, left + width - w - 8));
        const y = Math.max(top + 8, Math.min(rect.top - h - 6, top + height - h - 8));
        Object.assign(this.control.style, { position: 'fixed', zIndex: 'var(--layer-popover, 30)', maxWidth: `${width - 16}px`, left: `${x}px`, top: `${y}px` });
        if (this.extraAction) {
            const fits = x + w + 6 + extraWidth <= left + width - 8;
            Object.assign(this.extra.style, { position: 'fixed', zIndex: 'var(--layer-popover, 30)', maxWidth: `${width - 16}px`, left: `${fits ? x + w + 6 : x}px`, top: `${fits ? y : y + h + 4}px` });
        }
        // A pill shown just now has no size yet: place it again once it has.
        if (!controlVisible || (this.extraAction && !extraVisible)) this.schedulePlace();
    }

    activate(): void {
        const snapshot = this.snapshot;
        if (!snapshot || this.disposed) return;
        void runBusy(this.control, () => snapshot.activate()).catch(() => {});
    }

    /** Hide it; with `source`, only when that source showed it. */
    hide(source?: unknown): void {
        if (source && this.snapshot?.source !== source) return;
        this.cancelPlace();
        this.snapshot = null;
        this.extraAction = null;
        this.control.hidden = true;
        this.extra.hidden = true;
    }
}
