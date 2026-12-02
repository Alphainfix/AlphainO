/**
 * A new comment being written: the passage it is on (as it renders in the
 * note, or "Whole note"), the composer, the Mod+Enter hint, Cancel and Send.
 * Orbit Comments' draft note (margin.js DraftCard), for the places that are
 * not the margin: the sidebar list, which takes new comments while in-note
 * comments are off (the default).
 *
 * The text is kept per note while Obsidian runs: Cancel or Escape closes the
 * draft and the next one on that note starts from it.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { Component } from 'obsidian';
import { t } from '../../i18n';
import { createLiveEditor } from './liveEditor';
import { liveMarkdown } from './render';
import { kitButton, named, node, submitShortcut } from './dom';
import type { CommentCapture, CommentsUIHost } from './types';

/** Refusals worth showing as they are; anything else becomes the general "not saved" line. */
const KNOWN_ERRORS = ['Enter a comment first.', 'This passage is too long to keep as a comment range.', 'The note was moved or deleted. Select the passage again.'];

export interface DraftComposer {
    el: HTMLElement;
    focus(): void;
    destroy(): void;
}

export function renderDraftComposer(
    parent: HTMLElement,
    options: { host: CommentsUIHost; owner: Component; capture: CommentCapture; onPosted: (threadId: string) => void; onCancel: () => void; className?: string },
): DraftComposer {
    const { host, capture } = options;
    const path = capture.anchor.path;
    const kept = host.composeDrafts;
    const whole = capture.anchor.kind === 'document';
    const owner = new Component();
    options.owner.addChild(owner);
    // The margin's draft note is placed by the rail (absolute); elsewhere the same insides sit in their own box.
    const el = node(parent, 'article', options.className ?? 'alphaino-comments-note is-draft is-expanded');
    el.setAttribute('aria-label', t('New comment'));
    const quote = node(el, 'div', `alphaino-comments-note-quote${whole ? ' is-document' : ''}`);
    if (whole) node(quote, 'span', '').textContent = t('Whole note');
    else void liveMarkdown(host.app, owner, node(quote, 'div', 'alphaino-comments-quote-render'), path).update(host.passageMarkdown(capture.anchor));
    let busy = false;
    let alive = true;
    const editor = createLiveEditor(host.app, el, {
        owner,
        value: kept.get(path) ?? '',
        placeholder: t('Comment… (Markdown and math supported)'),
        sourcePath: path,
        className: 'alphaino-discussion-live',
        onChange: (text) => kept.set(path, text),
        onSubmit: () => void post(),
        onEscape: () => options.onCancel(),
    });
    const actions = node(el, 'div', 'alphaino-discussion-submit alphaino-comments-note-actions');
    node(actions, 'span', 'alphaino-discussion-hint').textContent = submitShortcut();
    kitButton(actions, { label: t('Cancel'), variant: 'quiet', size: 'small', onClick: () => options.onCancel() });
    const send = kitButton(actions, { label: t('Send'), variant: 'primary', size: 'small', onClick: () => void post() });
    named(send, t('Send ({shortcut})', { shortcut: submitShortcut() }));
    const error = node(el, 'p', 'alphaino-discussion-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    // An Escape that only dismisses the input method's candidates (Chinese, Japanese…) leaves the draft open.
    el.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            options.onCancel();
        }
    });

    async function post(): Promise<void> {
        if (busy || !alive) return;
        const text = editor.getValue();
        if (!text.trim()) {
            error.textContent = t('Enter a comment first.');
            error.hidden = false;
            return;
        }
        busy = true;
        send.disabled = true;
        error.hidden = true;
        try {
            const result = await host.postCapture(capture, text);
            if (!alive) return;
            kept.delete(path);
            options.onPosted(result.id);
        } catch (failure) {
            if (!alive) return;
            const message = failure instanceof Error ? failure.message : '';
            error.textContent = KNOWN_ERRORS.includes(message) ? t(message) : t('Not saved. Your draft is kept.');
            error.hidden = false;
        } finally {
            busy = false;
            if (alive) send.disabled = false;
        }
    }

    return {
        el,
        focus: () => editor.focus(),
        destroy: () => {
            if (!alive) return;
            alive = false;
            options.owner.removeChild(owner);
            el.remove();
        },
    };
}
