/**
 * The comments of the open note, in the right sidebar beside the chat, drawn
 * as Orbit Comments drew its comments page before threads moved to the margin
 * and the Board: a fixed head with Comments and the count of open threads, new
 * comment and sort (In note order / Newest), then Unresolved / Resolved / All.
 * Each thread is a card: the commented passage (a click shows it in the note
 * and flashes it) or "Whole note", what happened to a lost passage, then the
 * thread itself, the same one the margin notes show (reply, edit, delete,
 * resolve, react). The margin's "Show all comments" opens this list.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Component, ItemView, MarkdownView, TFile, type WorkspaceLeaf } from 'obsidian';
import { createRoot, type Root } from 'react-dom/client';
import { withoutTitleTooltips } from '../view/noTitles';
import type AlphainOPlugin from '../main';
import { t } from '../i18n';
import { Icon } from '../view/Icon';
import { noteTitle } from '../agent/quote';
import type { CommentThread } from './journal';
import { CommentRail, type RailThread } from './CommentRail';
import { renderDiscussion } from './ui/discussion';
import { renderDraftComposer } from './ui/draft';
import type { CommentAnchor } from './anchor';
import { personLabel } from './ui/dom';
import type { CommentSettings, ThreadTopic } from './ui/types';

export const VIEW_TYPE_COMMENTS = 'alphaino-comments';

/** A comment about to be written in the list: the passage (or whole note) it will be on. */
export interface CommentDraft {
    anchor: CommentAnchor;
}

export class CommentsView extends ItemView {
    private root: Root | null = null;

    constructor(leaf: WorkspaceLeaf, private readonly plugin: AlphainOPlugin) {
        super(leaf);
    }

    getViewType(): string {
        return VIEW_TYPE_COMMENTS;
    }

    getDisplayText(): string {
        return t('Comments');
    }

    getIcon(): string {
        return 'message-square-text';
    }

    async onOpen(): Promise<void> {
        this.contentEl.empty();
        this.contentEl.addClass('alphaino-view');
        this.contentEl.addClass('alphainz-root');
        this.contentEl.addClass('alphaino-comments-view');
        this.stopTitles?.();
        this.stopTitles = withoutTitleTooltips(this.contentEl);
        this.root = createRoot(this.contentEl);
        this.root.render(<CommentsPanel plugin={this.plugin} />);
    }

    async onClose(): Promise<void> {
        this.root?.unmount();
        this.root = null;
        this.stopTitles?.();
        this.stopTitles = null;
    }

    private stopTitles: (() => void) | null = null;
}

/** An author's name as the interface shows it. */
export function authorName(actor: string): string {
    return personLabel(actor);
}

/** The note's text as the user sees it: the open editor's, else the saved file. */
async function noteText(plugin: AlphainOPlugin, path: string): Promise<string | null> {
    for (const leaf of plugin.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        if (view instanceof MarkdownView && view.file?.path === path) return view.editor.getValue();
    }
    const file = plugin.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return null;
    try {
        return await plugin.app.vault.cachedRead(file);
    } catch {
        return null;
    }
}

/** Orbit's words for a passage that cannot be shown where it was. */
function lostMessage(topic: ThreadTopic): string | null {
    if (topic.whole) return null;
    if (topic.source.status === 'ambiguous') return t('This passage appears more than once in the note.');
    if (topic.source.status === 'detached') return t('The commented text was changed or removed.');
    return topic.source.deleted ? t('The commented text was deleted.') : null;
}

/** A comment being written in the list: a composer or an edit form with its buttons, or the new-comment draft. */
const WRITING = '.alphaino-live-editor, .alphaino-discussion-editor, .alphaino-discussion-edit, .alphaino-comments-draft';

/** When a thread last changed: its newest comment. */
function lastActivity(topic: ThreadTopic): string {
    return topic.comments.reduce((latest, record) => (record.updatedAt > latest ? record.updatedAt : latest), topic.root.updatedAt);
}

function CommentsPanel({ plugin }: { plugin: AlphainOPlugin }) {
    const ui = plugin.commentsUI;
    const [note, setNote] = useState<string | null>(() => plugin.editorContext.current.note);
    const [version, setVersion] = useState(0);
    const [text, setText] = useState<string | null>(null);
    const [settings, setSettings] = useState<CommentSettings>(() => ({ ...ui.settings }));
    const [focused, setFocused] = useState<string | null>(null);
    // A new comment written here (in-note comments are off, or the user asked for the list).
    const [draft, setDraft] = useState<CommentDraft | null>(() => plugin.takeCommentDraft());
    const listRef = useRef<HTMLDivElement>(null);
    // Ticks instead of a scroll bar, as in the chat (the same setting).
    const [railOn, setRailOn] = useState(() => plugin.prefs.get('conversationRail') !== false);
    useEffect(
        () =>
            plugin.onSettingsChange(() => {
                setRailOn(plugin.prefs.get('conversationRail') !== false);
                setSettings({ ...ui.settings });
            }),
        [plugin, ui],
    );

    useEffect(() => plugin.editorContext.subscribe((snapshot) => setNote(snapshot.note)), [plugin]);
    useEffect(() => {
        void plugin.comments.load();
        return plugin.comments.subscribe(() => setVersion((value) => value + 1));
    }, [plugin]);

    // The note's text, read again when it changes, to place each thread on its passage.
    useEffect(() => {
        let alive = true;
        let timer: number | null = null;
        const read = () => {
            if (!note) return setText(null);
            void noteText(plugin, note).then((value) => alive && setText(value));
        };
        read();
        const ref = plugin.app.workspace.on('editor-change', () => {
            if (timer !== null) window.clearTimeout(timer);
            timer = window.setTimeout(read, 500);
        });
        const modified = plugin.app.vault.on('modify', (file) => {
            if (file.path === note) read();
        });
        return () => {
            alive = false;
            if (timer !== null) window.clearTimeout(timer);
            plugin.app.workspace.offref(ref);
            plugin.app.vault.offref(modified);
        };
    }, [plugin, note, version]);

    // A thread asked for (from the chat, a link or the margin) is brought into view.
    useEffect(
        () =>
            plugin.onCommentRequest((request) => {
                if (request.kind === 'draft') {
                    setDraft(plugin.takeCommentDraft());
                    setFocused(null);
                    return;
                }
                const resolved = Boolean(plugin.comments.thread(request.threadId)?.root.resolved);
                if (resolved && ui.settings.listFilter === 'open') ui.updateSettings({ listFilter: 'all' });
                setFocused(request.threadId);
            }),
        [plugin, ui],
    );
    // A thread brought up from the rail is at the top of the list already; scrolling it to the nearest edge would undo that.
    const jumpedRef = useRef<string | null>(null);
    useEffect(() => {
        if (!focused) return;
        if (jumpedRef.current === focused) {
            jumpedRef.current = null;
            return;
        }
        const card = listRef.current?.querySelector<HTMLElement>(`[data-thread="${focused}"]`);
        card?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }, [focused, version]);

    // While the user writes in a card, the cards keep their order: a comment arriving in another thread would
    // otherwise move the card being written in, and moving it ends the focus and the input method's composition.
    // They sort again when the focus leaves what is being written (its text and its buttons).
    const [writing, setWriting] = useState(false);
    const orderRef = useRef<string[]>([]);
    const inWriting = (node: EventTarget | null | undefined) => {
        const list = listRef.current;
        return Boolean(list && node && list.contains(node as Node) && (node as Element).closest?.(WRITING));
    };
    useEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const focusIn = (event: FocusEvent) => setWriting(inWriting(event.target));
        const focusOut = (event: FocusEvent) => setWriting(inWriting(event.relatedTarget));
        list.addEventListener('focusin', focusIn);
        list.addEventListener('focusout', focusOut);
        return () => {
            list.removeEventListener('focusin', focusIn);
            list.removeEventListener('focusout', focusOut);
        };
    }, [note]);
    const holding = writing && inWriting(listRef.current?.ownerDocument.activeElement);

    const topics = useMemo(() => (note ? ui.topics(note, text) : []), [ui, note, text, version]);
    const open = topics.filter((topic) => !topic.resolved).length;
    const shown = useMemo(() => {
        // Unresolved lists the open threads: one resolved here leaves it at once (Resolved and All keep it, with
        // Reopen). Only a thread being written in stays while it is, so a resolve from elsewhere does not take a reply
        // being typed away.
        const filtered = topics.filter((topic) =>
            settings.listFilter === 'all' ? true : settings.listFilter === 'resolved' ? topic.resolved : !topic.resolved || (holding && topic.id === focused),
        );
        const lineOf = (topic: ThreadTopic) => (topic.whole ? -1 : topic.source.status === 'attached' ? topic.source.line ?? 0 : topic.source.lastLine ?? Number.POSITIVE_INFINITY);
        const sorted = [...filtered].sort((a, b) =>
            settings.listSort === 'recent'
                ? lastActivity(b).localeCompare(lastActivity(a))
                : lineOf(a) - lineOf(b) || a.root.createdAt.localeCompare(b.root.createdAt),
        );
        if (!holding) return sorted;
        // The order on screen; threads that came meanwhile go last.
        const place = new Map(orderRef.current.map((id, index) => [id, index]));
        const at = (id: string) => place.get(id) ?? place.size;
        return sorted.sort((a, b) => at(a.id) - at(b.id));
    }, [topics, settings.listFilter, settings.listSort, focused, holding]);
    useEffect(() => {
        orderRef.current = shown.map((topic) => topic.id);
    }, [shown]);
    const railThreads = useMemo<RailThread[]>(
        () =>
            shown.map((topic) => ({
                id: topic.id,
                author: personLabel(topic.root.owner),
                text: topic.root.deleted ? t('This comment was deleted') : topic.root.text,
                quote: topic.whole ? '' : topic.source.quote || topic.anchor.quote,
                replies: topic.comments.filter((record) => record.id !== topic.id && !record.deleted).length,
                resolved: topic.resolved,
            })),
        [shown],
    );
    // A mark on the rail brings its thread to the top of the list and shows its passage in the note (drawn as when
    // its card is pointed at), leaving the focus on the rail.
    const jumpTo = (id: string) => {
        const card = listRef.current?.querySelector<HTMLElement>(`[data-thread="${id}"]`);
        card?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
        if (id !== focused) jumpedRef.current = id;
        setFocused(id);
        ui.highlightThread?.(id);
    };

    if (!note) {
        return (
            <div className="alphaino-comments">
                <div className="alphaino-comments-empty">{t('Open a note to see its comments.')}</div>
            </div>
        );
    }

    const filters: Array<[CommentSettings['listFilter'], string]> = [
        ['open', t('Unresolved')],
        ['resolved', t('Resolved')],
        ['all', t('All')],
    ];
    return (
        <div className="alphaino-comments">
            <div className="alphaino-comments-head">
                <div className="alphaino-comments-head-row">
                    <div className="alphaino-comments-title">
                        {t('Comments')}
                        {open > 0 ? <span className="alphaino-ui-count">{open}</span> : null}
                    </div>
                    <div className="alphaino-spacer" />
                    <button
                        type="button"
                        className="clickable-icon"
                        aria-label={t('Comment on the selection or the whole note')}
                        onClick={() => ui.commentOnSelection()}
                    >
                        <Icon name="message-square-plus" />
                    </button>
                    <button
                        type="button"
                        className="clickable-icon"
                        aria-label={settings.listSort === 'recent' ? t('Sort: Newest') : t('Sort: In note order')}
                        onClick={() => ui.updateSettings({ listSort: settings.listSort === 'recent' ? 'position' : 'recent' })}
                    >
                        <Icon name={settings.listSort === 'recent' ? 'clock' : 'list-ordered'} />
                    </button>
                </div>
                <div className="alphaino-ui-segmented alphaino-comments-filter has-thumb-static" role="radiogroup" aria-label={t('Filter')}>
                    {filters.map(([id, label]) => (
                        <button
                            key={id}
                            type="button"
                            role="radio"
                            aria-checked={settings.listFilter === id}
                            className={settings.listFilter === id ? 'is-active' : ''}
                            onClick={() => ui.updateSettings({ listFilter: id })}
                        >
                            <span className="alphaino-ui-segmented-label">{label}</span>
                        </button>
                    ))}
                </div>
                <div className="alphaino-comments-note-title">{noteTitle(note)}</div>
            </div>
            <div className={`alphaino-comments-body${railOn && railThreads.length > 0 ? ' has-rail' : ''}`}>
                <div className="alphaino-comments-list" ref={listRef}>
                    {draft && draft.anchor.path === note ? (
                        <DraftCard
                            plugin={plugin}
                            draft={draft}
                            onDone={(threadId) => {
                                setDraft(null);
                                if (threadId) setFocused(threadId);
                            }}
                        />
                    ) : null}
                    {shown.length === 0 && !draft ? (
                        <div className="alphaino-comments-empty">
                            {topics.length === 0
                                ? t('No comments on this note yet. Select text and choose “Comment”.')
                                : settings.listFilter === 'resolved'
                                  ? t('No resolved threads here.')
                                  : t('Every comment here is resolved.')}
                        </div>
                    ) : null}
                    {shown.map((topic) => (
                        <ThreadCard key={topic.id} plugin={plugin} topic={topic} focused={topic.id === focused} onFocus={() => setFocused(topic.id)} />
                    ))}
                </div>
                {railOn ? <CommentRail listRef={listRef} threads={railThreads} focusedId={focused} onJump={jumpTo} /> : null}
            </div>
        </div>
    );
}

/** A new comment: Orbit's draft note (the passage, the composer, Cancel and Send), at the top of the list. */
function DraftCard({ plugin, draft, onDone }: { plugin: AlphainOPlugin; draft: CommentDraft; onDone: (threadId: string | null) => void }) {
    const ui = plugin.commentsUI;
    const slotRef = useRef<HTMLDivElement>(null);
    const done = useRef(onDone);
    done.current = onDone;
    useEffect(() => {
        const slot = slotRef.current;
        if (!slot) return;
        const owner = new Component();
        owner.load();
        const composer = renderDraftComposer(slot, {
            host: ui,
            owner,
            capture: { anchor: draft.anchor },
            className: 'alphaino-comments-draft',
            onPosted: (threadId) => done.current(threadId),
            onCancel: () => done.current(null),
        });
        composer.el.scrollIntoView?.({ block: 'nearest' });
        window.setTimeout(() => composer.focus(), 0);
        return () => {
            composer.destroy();
            owner.unload();
        };
    }, [ui, draft]);
    return <div className="alphaino-comments-card is-draft is-focused" ref={slotRef} />;
}

/** One thread: its passage, then the thread itself (Orbit's discussion, folded to its latest two comments). */
function ThreadCard({ plugin, topic, focused, onFocus }: { plugin: AlphainOPlugin; topic: ThreadTopic; focused: boolean; onFocus: () => void }) {
    const ui = plugin.commentsUI;
    const slotRef = useRef<HTMLDivElement>(null);
    // The thread renders itself (vanilla DOM, as in the margin) and follows the store on its own.
    useEffect(() => {
        const slot = slotRef.current;
        if (!slot) return;
        const owner = new Component();
        owner.load();
        const handle = renderDiscussion(slot, { host: ui, owner, threadId: topic.id, initiallyOpen: true, collapsed: true, peek: 3, foldStyle: 'link' });
        return () => {
            handle();
            owner.unload();
        };
    }, [ui, topic.id]);
    const lost = lostMessage(topic);
    const waiting = ui.reattaching?.id === topic.id;
    const able = !topic.whole && ui.canChangeRange(topic.id);
    const passage = topic.whole ? '' : topic.source.status === 'attached' && !topic.source.deleted && topic.source.quote ? topic.source.quote : topic.anchor.quote;
    return (
        <div
            className={`alphaino-comments-card${focused ? ' is-focused' : ''}${topic.resolved ? ' is-resolved' : ''}${lost ? ' is-lost' : ''}`}
            data-thread={topic.id}
            onClick={onFocus}
            onMouseEnter={() => ui.highlightThread?.(topic.id)}
            onMouseLeave={() => ui.highlightThread?.(null)}
        >
            {topic.whole ? (
                <span className="alphaino-ui-chip alphaino-comments-card-whole" data-tone="accent">
                    {t('Whole note')}
                </span>
            ) : (
                <button
                    type="button"
                    className="alphaino-comments-card-quote"
                    aria-label={t('Show in the note')}
                    onClick={(event) => {
                        event.stopPropagation();
                        void ui.reveal(topic.id);
                    }}
                >
                    {passage.length > 400 ? `${passage.slice(0, 400)}…` : passage}
                </button>
            )}
            {lost || waiting ? (
                <div className="alphaino-comments-card-passage">
                    <span>{waiting ? t('Select the new passage in the note, then click “Use as the new range”.') : lost}</span>
                    {able || waiting ? (
                        <button
                            type="button"
                            className="alphaino-ui-btn mod-small"
                            onClick={(event) => {
                                event.stopPropagation();
                                void ui.run(() => ui.startRangeChange(topic.id, topic.anchor.path));
                            }}
                        >
                            <span className="alphaino-ui-btn-label">{waiting ? t('Cancel') : t('Change range')}</span>
                        </button>
                    ) : null}
                </div>
            ) : null}
            <div className="alphaino-comments-card-thread" ref={slotRef} />
        </div>
    );
}

/** Kept for callers that still list a note's threads. */
export function liveThreads(threads: CommentThread[]): CommentThread[] {
    return threads.filter((thread) => !thread.root.deleted || thread.replies.some((reply) => !reply.deleted));
}
