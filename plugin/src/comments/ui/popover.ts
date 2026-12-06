/**
 * The floating card beside a passage, used where no margin shows a thread
 * (the margin turned off, a narrow pane, Reading view without a margin): a new
 * comment's composer, or one thread with its passage. It is Orbit's floating
 * panel: it stays when you click elsewhere, Escape or its close icon closes
 * it, the focus returns where it was, and it shows the saved quotation while
 * the current passage loads. (Orbit Comments' popover.js and send.js, with the
 * dialog part of orbit-core/ui/floating.js.)
 *
 * A sent comment shows in place at once (pending) and becomes the thread when
 * the write lands; if it fails, the text goes back to the editor with the
 * reason, and a retry after a timeout never posts twice.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { Component, Scope, type App } from 'obsidian';
import { t } from '../../i18n';
import { renderDiscussion, type DiscussionHandle } from './discussion';
import { iconButton, kitButton, node, setButtonLabel, submitShortcut } from './dom';
import { createLiveEditor, type LiveEditor } from './liveEditor';
import { liveMarkdown, type LiveMarkdown } from './render';
import { LOAD_TIMEOUT_CODE, clearMark, documentOfAnchor, markFailed, markPending, nextFrame, runBusy } from './toolbar';
import type { CommentCapture, CommentsUIHost, PanelAnchor, ThreadTopic } from './types';

export const POPOVER_WIDTH_PX = 360;
const POPOVER_SETTLE_MS = 15000;
const POPOVER_FALLBACK_INSET_PX = 8;
const POPOVER_FALLBACK_TOP_PX = 48;
const OVERLAY_OFFSET_PX = 8;
const OVERLAY_VIEWPORT_MARGIN_PX = 8;
/** Failures the composer names as they are; any other says what to check. */
export const POST_ERRORS = [
    'The note changed. Select the passage again.',
    'The note was moved or deleted. Select the passage again.',
    'Enter a comment first.',
    'This note does not take comments.',
    'This comment is too long to keep.',
];

// ---------------------------------------------------------------------------
// Sending a new comment (send.js)
// ---------------------------------------------------------------------------

const messageOf = (error: unknown) => (error instanceof Error ? error.message : '');

export interface SenderOptions<T> {
    text(): string;
    write(text: string): Promise<T>;
    written?(result: T): void;
    /** The text is shown as sent (pending). */
    shown(text: string): void;
    posted(result: T): void;
    failed(message: string): void;
    sentNode(): HTMLElement;
    live(): boolean;
}

export interface Sender {
    send(): Promise<void>;
    readonly busy: boolean;
}

/** One send at a time; a send that timed out stays the same attempt, so Retry never posts twice. */
export function createSender<T>(options: SenderOptions<T>): Sender {
    const { text, write, written = () => {}, shown, posted, failed, sentNode, live } = options;
    let attempt: { text: string; done: Promise<T> } | null = null;
    let sending = false;
    const settleLate = (current: { text: string; done: Promise<T> }) =>
        current.done.then(
            (result) => {
                if (attempt !== current || sending || !live()) return;
                attempt = null;
                posted(result);
            },
            (error: unknown) => {
                if (attempt !== current || sending || !live()) return;
                attempt = null;
                failed(messageOf(error));
            },
        );
    async function send(): Promise<void> {
        if (sending || !live()) return;
        const body = attempt ? attempt.text : text();
        if (!attempt && !String(body || '').trim()) {
            failed('Enter a comment first.');
            return;
        }
        sending = true;
        shown(body);
        const current = (attempt ||= {
            text: body,
            done: Promise.resolve()
                .then(() => write(body))
                .then((result) => {
                    written(result);
                    return result;
                }),
        });
        try {
            const result = await runBusy(null, () => current.done);
            if (attempt === current) attempt = null;
            if (live()) posted(result);
        } catch (error) {
            if (!live()) return;
            if ((error as { code?: string })?.code === LOAD_TIMEOUT_CODE) {
                markFailed(sentNode(), { message: t('Not saved.'), retry: () => send() });
                void settleLate(current);
                return;
            }
            if (attempt === current) attempt = null;
            failed(messageOf(error));
        } finally {
            sending = false;
        }
    }
    return {
        send,
        get busy() {
            return sending || Boolean(attempt);
        },
    };
}

// ---------------------------------------------------------------------------
// The floating panel (orbit-core/ui/floating.js, the parts a dialog uses)
// ---------------------------------------------------------------------------

type Box = { left: number; right: number; top: number; bottom: number; width?: number; height?: number };

/** Where a panel of this size goes beside `box`: below it unless only above fits (or has more room), inside the window. */
export function overlayPosition({
    box,
    width,
    height,
    viewportWidth,
    viewportHeight,
    placement = 'bottom-start',
    offset = OVERLAY_OFFSET_PX,
    margin = OVERLAY_VIEWPORT_MARGIN_PX,
}: {
    box: Box;
    width: number;
    height: number;
    viewportWidth: number;
    viewportHeight: number;
    placement?: string;
    offset?: number;
    margin?: number;
}): { left: number; top: number; side: 'top' | 'bottom' } {
    const [side = 'bottom', align = 'start'] = String(placement).split('-');
    const right = viewportWidth - margin;
    const bottom = viewportHeight - margin;
    const below = box.bottom + offset;
    const above = box.top - offset - height;
    const fitsBelow = below + height <= bottom;
    const fitsAbove = above >= margin;
    const roomierAbove = box.top > viewportHeight - box.bottom;
    const up = side === 'top' ? fitsAbove || (!fitsBelow && roomierAbove) : !fitsBelow && (fitsAbove || roomierAbove);
    const top = Math.max(margin, Math.min(up ? above : below, bottom - height));
    const boxWidth = box.width ?? box.right - box.left;
    const preferred = align === 'end' ? box.right - width : align === 'center' ? box.left + (boxWidth - width) / 2 : box.left;
    const left = Math.max(margin, Math.min(preferred, right - width));
    return { left: Math.round(left), top: Math.round(top), side: up ? 'top' : 'bottom' };
}

let overlaySerial = 0;

interface FloatingPanel {
    el: HTMLElement;
    close(reason?: string): void;
}

/**
 * A dialog panel placed beside `anchor`, in the window's body: it follows the
 * anchor on scroll and resize, stays when you click elsewhere, and closes on
 * Escape (unless an editor or a confirmation inside it takes the Escape).
 */
function floatingPanel(
    app: App,
    anchor: HTMLElement,
    build: (panel: HTMLElement, close: (reason?: string) => void) => void,
    options: { label: string; className: string; width: number; onClose?: (reason: string) => void },
): FloatingPanel {
    const doc = anchor.ownerDocument;
    const view = doc.defaultView;
    const el = doc.createElement('div');
    el.className = ['alphaino-ui-overlay', options.className].filter(Boolean).join(' ');
    el.id = `alphaino-ui-overlay-${++overlaySerial}`;
    el.setAttribute('role', 'dialog');
    el.setAttribute('data-kind', 'dialog');
    if (options.label) el.setAttribute('aria-label', options.label);
    el.tabIndex = -1;
    el.style.width = `${options.width}px`;
    let closed = false;
    let composing = false;
    let scope: Scope | null = null;
    let observer: ResizeObserver | null = null;
    let measured: { width: number; height: number } | null = null;
    let frame: (() => void) | null = null;
    const keymap = (app as unknown as { keymap?: { pushScope?(scope: Scope): void; popScope?(scope: Scope): void } }).keymap;

    const update = () => {
        if (closed) return;
        if (!anchor.isConnected) return;
        const box = anchor.getBoundingClientRect();
        const size = measured || { width: el.offsetWidth, height: el.offsetHeight };
        const position = overlayPosition({ box, width: size.width, height: size.height, viewportWidth: view?.innerWidth ?? 0, viewportHeight: view?.innerHeight ?? 0 });
        el.style.left = `${position.left}px`;
        el.style.top = `${position.top}px`;
        el.setAttribute('data-side', position.side);
    };
    const schedule = () => {
        if (frame !== null || closed) return;
        frame = nextFrame(view, () => {
            frame = null;
            update();
        });
    };
    const onScroll = (event: Event) => {
        if (event.target && el.contains(event.target as Node)) return;
        schedule();
    };
    const onKey = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || composing) return;
        event.preventDefault();
        event.stopPropagation();
        close('escape');
    };
    const onCompositionStart = () => {
        composing = true;
    };
    const onCompositionEnd = () => {
        composing = false;
    };

    function close(reason = 'close'): void {
        if (closed) return;
        closed = true;
        frame?.();
        frame = null;
        el.removeEventListener('keydown', onKey);
        el.removeEventListener('compositionstart', onCompositionStart);
        el.removeEventListener('compositionend', onCompositionEnd);
        doc.removeEventListener('scroll', onScroll, true);
        view?.removeEventListener('resize', schedule);
        observer?.disconnect();
        observer = null;
        if (scope) {
            try {
                keymap?.popScope?.(scope);
            } catch {
                // Already removed.
            }
        }
        scope = null;
        el.remove();
        options.onClose?.(reason);
    }

    build(el, close);
    if (closed) return { el, close };
    (anchor.closest('.modal-container') || doc.body).appendChild(el);
    doc.addEventListener('scroll', onScroll, true);
    view?.addEventListener('resize', schedule);
    el.addEventListener('keydown', onKey);
    el.addEventListener('compositionstart', onCompositionStart);
    el.addEventListener('compositionend', onCompositionEnd);
    // Escape closes the panel wherever the focus is, unless something on top of it (an editor's own scope) takes it.
    // The panel stays open while the user works elsewhere, so every other key goes on to the workspace's scope,
    // which hands it to the active view (the file explorer's arrow keys, say) before the app's hotkeys.
    if (typeof keymap?.pushScope === 'function') {
        try {
            scope = new Scope((app.workspace as unknown as { scope?: Scope }).scope ?? app.scope);
            scope.register([], 'Escape', (event) => {
                if (event?.isComposing || composing) return true;
                close('escape');
                return false;
            });
            keymap.pushScope(scope);
        } catch {
            scope = null;
        }
    }
    const Observer = view?.ResizeObserver;
    if (typeof Observer === 'function') {
        observer = new Observer((records) => {
            for (const record of records) {
                if (record.target !== el) continue;
                const box = Array.isArray(record.borderBoxSize) ? record.borderBoxSize[0] : (record.borderBoxSize as unknown as ResizeObserverSize | undefined);
                if (box && Number.isFinite(box.inlineSize) && Number.isFinite(box.blockSize)) measured = { width: box.inlineSize, height: box.blockSize };
            }
            update();
        });
        observer.observe(el);
    }
    update();
    return { el, close };
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

/** What the card needs beyond the surfaces' contract. */
export interface PopoverHost extends CommentsUIHost {
    /** The thread with its passage as its note reads now, or null when it is gone. */
    topicOf(threadId: string): ThreadTopic | null;
    /** Display Markdown of a thread's passage as it reads now ('' when it cannot be found). */
    displayQuote(threadId: string): string | Promise<string>;
}

interface Shown {
    owner: Component;
    probe: HTMLElement;
    content: HTMLElement;
    returnFocus: Element | null;
    overlay: FloatingPanel | null;
    topicId?: string;
    capture?: CommentCapture;
    editor?: LiveEditor;
    sender?: Sender;
    sentText?: string;
    discussion?: DiscussionHandle;
    rangeRow?: HTMLElement;
    rangeText?: HTMLElement;
    rangeButton?: HTMLButtonElement;
}

function rectOfAnchor(anchor: PanelAnchor | null | undefined): Box | null {
    try {
        const target = typeof anchor === 'function' ? anchor() : anchor;
        if (!target) return null;
        if ((target as HTMLElement).isConnected === false) return null;
        const rect = typeof (target as HTMLElement).getBoundingClientRect === 'function' ? (target as HTMLElement).getBoundingClientRect() : (target as Box);
        return rect && [rect.left, rect.right, rect.top, rect.bottom].every(Number.isFinite) && rect.right > rect.left && rect.bottom >= rect.top ? rect : null;
    } catch {
        return null;
    }
}

function fallbackRect(doc: Document): Box {
    const width = doc.defaultView?.innerWidth || POPOVER_WIDTH_PX + 2 * POPOVER_FALLBACK_INSET_PX;
    const right = width - POPOVER_FALLBACK_INSET_PX;
    return { left: right - POPOVER_WIDTH_PX, right, top: POPOVER_FALLBACK_TOP_PX, bottom: POPOVER_FALLBACK_TOP_PX, width: POPOVER_WIDTH_PX, height: 0 };
}

export class CommentPopover {
    current: Shown | null = null;

    constructor(
        private readonly host: PopoverHost,
        /** Owns each shown card's resources (the plugin). */
        private readonly owner: Component,
    ) {}

    /** The thread shown, or ''. */
    get topicId(): string {
        return this.current?.topicId || '';
    }

    private frame(anchor: PanelAnchor | null, label: string, extra: Partial<Shown>, { titled = false }: { titled?: boolean } = {}): Shown {
        this.close();
        const doc = documentOfAnchor(anchor) || this.host.app.workspace.containerEl?.ownerDocument || document;
        const owner = new Component();
        this.owner.addChild(owner);
        // The panel follows an invisible probe whose rectangle is the anchor's now (or where it last was).
        const probe = doc.createElement('span');
        probe.className = 'alphaino-comments-popover-anchor';
        probe.setAttribute('aria-hidden', 'true');
        let lastRect: Box | null = null;
        probe.getBoundingClientRect = () => {
            lastRect = rectOfAnchor(anchor) || lastRect || fallbackRect(doc);
            const box = lastRect;
            return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
        };
        doc.body.appendChild(probe);
        const current: Shown = { owner, probe, content: probe, returnFocus: doc.activeElement, overlay: null, ...extra };
        this.current = current;
        current.overlay = floatingPanel(
            this.host.app,
            probe,
            (panel, close) => {
                current.content = panel;
                const head = node(panel, 'div', 'alphaino-comments-popover-head');
                if (titled) node(head, 'p', 'alphaino-comments-popover-title', label);
                const dismiss = iconButton(head, 'x', 'Close', () => close('close'));
                dismiss.dataset.action = 'close';
            },
            {
                label: t(label),
                className: 'alphaino-comments-popover',
                width: POPOVER_WIDTH_PX,
                onClose: () => {
                    if (this.current === current) this.close();
                },
            },
        );
        return current;
    }

    /** The passage being discussed: rendered Markdown, or "Whole note", or the lost passage's state. */
    private quote(parent: HTMLElement, current: Shown, markdown: string, path: string, whole = false): HTMLElement {
        const box = node(parent, 'div', `alphaino-comments-popover-quote${whole ? ' is-document' : ''}`);
        if (whole || !markdown) {
            box.textContent = t(whole ? 'Whole note' : 'The commented text was changed or removed.');
            return box;
        }
        void liveMarkdown(this.host.app, current.owner, box, path).update(markdown);
        return box;
    }

    /** A new comment on a captured passage: the composer, then the new thread once it is written. */
    compose(capture: CommentCapture, anchor: PanelAnchor | null): Shown {
        const host = this.host;
        const path = capture.anchor.path;
        const kept = host.composeDrafts;
        const whole = capture.anchor.kind === 'document';
        const key = path;
        const current = this.frame(anchor, 'New comment', { capture }, { titled: true });
        const { content, owner } = current;
        this.quote(content, current, host.passageMarkdown(capture.anchor), path, whole);
        const editor = createLiveEditor(host.app, content, {
            owner,
            value: kept.get(key) || '',
            placeholder: t('Comment… (Markdown and math supported)'),
            sourcePath: path,
            className: 'alphaino-discussion-live',
            onChange: (text) => kept.set(key, text),
            onSubmit: () => void post(),
            onEscape: () => this.close(),
        });
        current.editor = editor;
        const sent = node(content, 'div', 'alphaino-comments-sent markdown-rendered');
        sent.hidden = true;
        const actions = node(content, 'div', 'alphaino-discussion-submit alphaino-comments-popover-actions');
        node(actions, 'span', 'alphaino-discussion-hint').textContent = submitShortcut();
        const cancel = kitButton(actions, { label: t('Cancel'), variant: 'quiet', size: 'small', onClick: () => this.close() });
        cancel.dataset.action = 'cancel';
        const send = kitButton(actions, { label: t('Send'), variant: 'primary', size: 'small', onClick: () => void post() });
        send.setAttribute('aria-label', t('Send ({shortcut})', { shortcut: submitShortcut() }));
        send.dataset.action = 'send';
        const error = node(content, 'p', 'alphaino-discussion-error');
        error.setAttribute('role', 'alert');
        error.hidden = true;
        let preview: LiveMarkdown | null = null;
        const showSent = (text: string) => {
            error.hidden = true;
            editor.el.hidden = true;
            actions.hidden = true;
            sent.hidden = false;
            if (current.sentText !== text) {
                current.sentText = text;
                sent.replaceChildren();
                preview ||= liveMarkdown(host.app, owner, sent, path);
                void preview.update(text);
            }
            markPending(sent);
        };
        const showEditor = (message: string) => {
            clearMark(sent);
            sent.hidden = true;
            editor.el.hidden = false;
            actions.hidden = false;
            error.textContent = t(POST_ERRORS.includes(message) ? message : 'Not saved. Your draft is kept. Try again.');
            error.hidden = false;
            editor.focus();
        };
        const posted = (result: { id: string }) => {
            kept.delete(key);
            if (this.current !== current) return;
            if (this.showPosted(result?.id, anchor)) return;
            clearMark(sent);
            // The new thread is not readable yet: show it once the comments change, or close.
            const retry = () => {
                if (this.current === current) this.showPosted(result?.id, anchor);
            };
            owner.register(host.store.subscribe(retry));
            const timer = window.setTimeout(() => {
                if (this.current === current) this.close();
            }, POPOVER_SETTLE_MS);
            owner.register(() => window.clearTimeout(timer));
        };
        const sender = createSender<{ id: string }>({
            text: () => editor.getValue(),
            write: (text) => host.postCapture(capture, text),
            written: () => kept.delete(key),
            sentNode: () => sent,
            live: () => this.current === current,
            shown: showSent,
            posted,
            failed: showEditor,
        });
        current.sender = sender;
        const post = () => sender.send();
        editor.refreshPreview();
        editor.layout();
        editor.focus();
        return current;
    }

    private showPosted(id: string | undefined, anchor: PanelAnchor | null): boolean {
        if (!id) {
            this.close();
            return true;
        }
        try {
            this.thread(id, { anchor });
            return true;
        } catch {
            return false;
        }
    }

    /** One thread beside its passage: the passage, Change range, then the thread, with `commentId` flashed. */
    thread(topicId: string, { anchor = null, commentId = '' }: { anchor?: PanelAnchor | null; commentId?: string } = {}): Shown {
        const host = this.host;
        const thread = host.store.thread(topicId);
        const rootAnchor = thread?.root.anchor;
        if (!thread || thread.root.id !== topicId || !rootAnchor) throw new Error('This thread is unavailable.');
        const topic = host.topicOf(topicId);
        const path = rootAnchor.path;
        const whole = rootAnchor.kind === 'document';
        const current = this.frame(anchor, 'Discussion', { topicId });
        const { content, owner } = current;
        // The quotation as it was saved first; the passage as it reads now replaces it.
        const quote = this.quote(content, current, whole ? '' : host.passageMarkdown(rootAnchor), path, whole);
        if (!whole) {
            if (topic?.source.status === 'attached' && topic.source.deleted) quote.textContent = t('The commented text was deleted.');
            else {
                void Promise.resolve()
                    .then(() => host.displayQuote(topicId))
                    .then(
                        (markdown) => {
                            if (this.current !== current || !markdown) return;
                            quote.replaceChildren();
                            void liveMarkdown(host.app, owner, quote, path).update(markdown);
                        },
                        () => {},
                    );
            }
            const row = (current.rangeRow = node(content, 'div', 'alphaino-comments-popover-range'));
            current.rangeText = node(row, 'span', '');
            current.rangeButton = kitButton(row, {
                label: t('Change range'),
                variant: 'quiet',
                size: 'small',
                onClick: () => void host.run(() => host.startRangeChange(topicId, path)),
            });
            current.rangeButton.dataset.action = 'change-range';
            this.refreshRange();
        }
        const slot = node(content, 'div', 'alphaino-comments-popover-thread');
        current.discussion = renderDiscussion(slot, { host, owner, threadId: topicId, initiallyOpen: true, collapsed: true, peek: 3, foldStyle: 'link' });
        current.discussion.open({ focus: false, scroll: false });
        current.content.focus({ preventScroll: true });
        if (commentId) {
            const discussion = current.discussion;
            window.setTimeout(() => {
                if (this.current === current) discussion.focus(commentId);
            }, 0);
        }
        return current;
    }

    /** Change range on the card: offered when the thread's passage can be chosen again; Cancel while it waits. */
    refreshRange(): void {
        const current = this.current;
        if (!current?.rangeRow || !current.rangeText || !current.rangeButton) return;
        const waiting = this.host.reattaching?.id === current.topicId;
        let able = false;
        try {
            able = Boolean(current.topicId) && this.host.canChangeRange(current.topicId as string);
        } catch {
            able = false;
        }
        current.rangeRow.hidden = !able && !waiting;
        current.rangeText.textContent = waiting ? t('Select the new passage in the note, then click “Use as the new range”.') : '';
        current.rangeText.hidden = !waiting;
        setButtonLabel(current.rangeButton, t(waiting ? 'Cancel' : 'Change range'));
    }

    /** Whether the card holds unsent text or a send in progress. */
    get holdsWork(): boolean {
        const current = this.current;
        return Boolean(current && (current.sender?.busy || (current.editor && current.editor.getValue().trim())));
    }

    close(): void {
        const current = this.current;
        if (!current) return;
        this.current = null;
        const doc = current.probe.ownerDocument;
        const active = doc.activeElement;
        const focusInside = !active || active === doc.body || current.content.contains(active);
        try {
            current.discussion?.();
        } catch {
            current.discussion = undefined;
        }
        current.editor?.destroy();
        current.overlay?.close('close');
        current.probe.remove();
        this.owner.removeChild(current.owner);
        const back = current.returnFocus as HTMLElement | null;
        // Duck-typed: an element of a popout window is not an instance of this window's HTMLElement.
        if (focusInside && back?.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
    }
}
