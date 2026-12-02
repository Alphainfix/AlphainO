/**
 * The cards of changes that wait for the user (src/permissions): under Always ask the answer waits for Apply or
 * Reject; under Always review later the change waits here until the user applies or rejects it, after the answer or
 * during it (AlphainZ: each card has its own Apply and Reject, and the end of the answer lists them). The cards are
 * stored with their answers (records.ts): after a restart, or on another computer, a chat's stored records come back
 * here, and what was decided elsewhere shows as such.
 */
import React, { useEffect, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { Icon, NoteIcon, EditIcon, HandIcon } from '@beaver/agent-ui/icons';
import { t } from '../i18n';
import { changeBoard, type ChangeRequest } from '../permissions/gate';
import type { StoredChange } from '../permissions/records';

/** The cards of one chat, kept up to date. */
function useChanges(threadId: string | null): ChangeRequest[] {
    const [items, setItems] = useState<ChangeRequest[]>(() => (threadId ? changeBoard.list(threadId) : []));
    useEffect(() => {
        if (!threadId) return;
        setItems(changeBoard.list(threadId));
        return changeBoard.subscribe(() => setItems(changeBoard.list(threadId)));
    }, [threadId]);
    return items;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/** A piece as the card shows it: without the blank lines around it, a long one cut. */
function clip(value: string, limit = 700): string {
    const trimmed = value.replace(/^\s*\n/, '').trimEnd();
    return trimmed.length > limit ? `${trimmed.slice(0, limit).trimEnd()}…` : trimmed;
}

/** A note's name as the user knows it, from the id or link a tool was given ("Folder/Note", "[[Note#Heading]]"). */
function noteName(value: unknown): string {
    const id = text(value).trim().replace(/^\[\[|\]\]$/g, '').split('|')[0].split('#')[0];
    return id.split('/').pop()?.replace(/\.md$/i, '') ?? '';
}

function percent(share: number): string {
    return `${Math.round(Math.max(0, Math.min(1, share)) * 100)}%`;
}

/** The card's title, as the user reads it. */
export function changeTitle(item: ChangeRequest): string {
    const note = noteName(item.args.note_id);
    switch (item.tool) {
        case 'create_note':
            return t('Create the note “{title}”', { title: text(item.args.title) || '…' });
        case 'edit_note':
            return text(item.args.operation) === 'rewrite' ? t('Rewrite {note}', { note: note || '…' }) : t('Edit {note}', { note: note || '…' });
        case 'add_comment':
            return note ? t('Comment on {note}', { note }) : t('Comment on the open note');
        case 'reply_to_comment':
            return t('Reply to a comment');
        case 'resolve_comment':
            return item.args.resolved === false ? t('Reopen a comment') : t('Resolve a comment');
        default:
            return item.tool;
    }
}

/** What the change is, piece by piece: removed lines marked "−", added ones "+". */
function Preview({ item }: { item: ChangeRequest }) {
    const args = item.args;
    const pieces: Array<{ kind: 'old' | 'new' | 'plain'; text: string }> = [];
    switch (item.tool) {
        case 'create_note':
            if (text(args.folder)) pieces.push({ kind: 'plain', text: t('In the folder {folder}', { folder: text(args.folder) }) });
            pieces.push({ kind: 'new', text: clip(text(args.content)) });
            break;
        case 'edit_note': {
            const operation = text(args.operation) || 'str_replace';
            if (operation === 'rewrite') {
                if (item.rewrite) {
                    pieces.push({ kind: 'plain', text: t('Replaces the whole note: drops about {removed}, keeps about {kept} of its text.', { removed: percent(item.rewrite.removed), kept: percent(item.rewrite.kept) }) });
                }
                pieces.push({ kind: 'new', text: clip(text(args.new_string)) });
            } else if (operation === 'append') {
                pieces.push({ kind: 'plain', text: t('Adds to the end of the note:') });
                pieces.push({ kind: 'new', text: clip(text(args.new_string)) });
            } else if (operation === 'insert_after' || operation === 'insert_before') {
                pieces.push({ kind: 'plain', text: operation === 'insert_after' ? t('Adds after:') : t('Adds before:') });
                pieces.push({ kind: 'plain', text: clip(text(args.old_string), 300) });
                pieces.push({ kind: 'new', text: clip(text(args.new_string)) });
            } else {
                pieces.push({ kind: 'old', text: clip(text(args.old_string)) });
                pieces.push({ kind: 'new', text: clip(text(args.new_string)) });
            }
            break;
        }
        case 'add_comment':
            if (text(args.quote)) pieces.push({ kind: 'plain', text: `“${clip(text(args.quote), 300)}”` });
            pieces.push({ kind: 'new', text: clip(text(args.text)) });
            break;
        case 'reply_to_comment':
            pieces.push({ kind: 'new', text: clip(text(args.text)) });
            break;
        default:
            break;
    }
    if (pieces.length === 0) return null;
    return (
        <div className="alphaino-change-preview display-flex flex-col gap-1">
            {pieces.map((piece, index) => (
                <div key={index} className={`alphaino-change-piece is-${piece.kind}`}>
                    {piece.text}
                </div>
            ))}
        </div>
    );
}

function StateLine({ item }: { item: ChangeRequest }) {
    const elsewhere = !!item.decidedBy && item.decidedBy !== changeBoard.device();
    switch (item.state) {
        case 'applying':
            return <span className="font-color-secondary text-sm">{t('Applying…')}</span>;
        case 'applied':
            return (
                <span className="font-color-secondary text-sm">
                    {item.found ? t('Applied: the change was already in the vault') : elsewhere ? t('Applied on another computer') : t('Applied')}
                </span>
            );
        case 'rejected':
            return <span className="font-color-secondary text-sm">{elsewhere ? t('Rejected on another computer') : t('Rejected')}</span>;
        case 'failed':
            return <span className="font-color-red text-sm">{t('Could not apply: {reason}', { reason: t(item.error ?? '') })}</span>;
        default:
            return null;
    }
}

function ChangeCard({ item }: { item: ChangeRequest }) {
    const pending = item.state === 'pending';
    const why = item.reason === 'risky'
        ? t('Asks although edits apply directly: it would drop or replace much of the note.')
        : item.reason === 'online'
            ? t('Asks because this answer went online.')
            : item.mode === 'review'
                ? t('Kept for your review: nothing has changed yet.')
                : t('Waiting for your approval.');
    const glyph = item.tool === 'create_note' ? NoteIcon : item.tool === 'edit_note' ? EditIcon : HandIcon;
    return (
        <div className={`alphaino-change-card${pending ? ' is-pending' : ''}`} data-change-state={item.state} data-change-tool={item.tool}>
            <div className="display-flex flex-row items-center gap-2 min-w-0">
                <Icon icon={glyph} className="font-color-secondary" />
                <div className="font-color-primary text-base truncate">{changeTitle(item)}</div>
            </div>
            {pending ? <div className="font-color-tertiary text-sm">{why}</div> : null}
            {pending && item.notice === 'claimed' ? (
                <div className="font-color-secondary text-sm">{t('Another computer is applying this change. If it does not finish, try again in a few minutes.')}</div>
            ) : null}
            <Preview item={item} />
            <div className="display-flex flex-row items-center justify-end gap-2">
                {pending ? (
                    <>
                        <Button variant="outline" onClick={() => void changeBoard.decide(item.id, false)}>
                            {t('Reject')}
                        </Button>
                        <Button variant="solid" onClick={() => void changeBoard.decide(item.id, true)}>
                            {t('Apply')}
                        </Button>
                    </>
                ) : (
                    <StateLine item={item} />
                )}
            </div>
        </div>
    );
}

/** The changes an answer proposed, under it. `stored`: the records its answer was saved with (after a restart). */
export function ChangeCards({ threadId, runId, stored }: { threadId: string | null; runId: string; stored?: readonly StoredChange[] }) {
    useEffect(() => {
        if (threadId && stored && stored.length > 0) changeBoard.adopt(threadId, stored);
    }, [threadId, stored]);
    const items = useChanges(threadId).filter((item) => item.runId === runId);
    if (items.length === 0) return null;
    const waiting = items.filter((item) => item.state === 'pending' && item.mode === 'review');
    return (
        <div className="alphaino-changes display-flex flex-col gap-2" data-testid="alphaino-changes">
            {items.map((item) => (
                <ChangeCard key={item.id} item={item} />
            ))}
            {waiting.length > 1 ? (
                <div className="display-flex flex-row items-center justify-end gap-2">
                    <span className="font-color-secondary text-sm mr-auto">{t('{count} changes to review', { count: waiting.length })}</span>
                    <Button variant="outline" onClick={() => waiting.forEach((item) => void changeBoard.decide(item.id, false))}>
                        {t('Reject all')}
                    </Button>
                    <Button
                        variant="solid"
                        onClick={async () => {
                            // One after another: two edits of one note must not race.
                            for (const item of waiting) await changeBoard.decide(item.id, true);
                        }}
                    >
                        {t('Apply all')}
                    </Button>
                </div>
            ) : null}
        </div>
    );
}
