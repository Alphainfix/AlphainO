/**
 * A waiting change checked against the vault just before it is made (gate.ts, `BoardHost.check`), and the note's
 * state recorded when it is proposed (`snapshot`).
 *
 * A card can be applied long after its answer, after a restart, or on another computer the vault syncs to, where the
 * same card may have been applied already. So before a change is made:
 * - one already in the vault (the note unchanged since the proposal is the plain case and is left alone; otherwise the
 *   new text in place, the note or comment there) is recorded as applied, and nothing is written again. A comment or
 *   reply is looked up by the id its card gave it when proposed (`new_comment_id`), so only the comment this card
 *   made counts; a card stored without one is matched by its words, its passage and its time;
 * - a whole-note rewrite of a note that changed since the proposal is refused: it would drop those changes;
 * - any other edit goes to the tool, which matches its text against the note as it is, as AlphainZ's executor
 *   re-matches an edit against the live note: a passage no longer there fails with the tool's reason.
 */
import { normalizePath } from 'obsidian';
import { isCommentId } from '../comments/journal';
import { safeTitle } from '../tools/createNote';
import type { ChangeCheck, ChangeRequest } from './gate';
import { textHash, type ChangeBase } from './records';

/** The comment threads, as the comments store gives them. */
interface ThreadLike {
    root: {
        id: string;
        owner: string;
        text: string;
        createdAt: string;
        resolved: boolean;
        deleted?: boolean;
        /** The passage: a whole-note comment's kind is `document`. */
        anchor?: { kind: string; quote: string } | null;
    };
    replies: Array<{ id: string; owner: string; text: string; createdAt: string; deleted?: boolean }>;
}

export interface CheckDeps {
    /** A note's vault path and text now (the editor's, when it is open), or null when it cannot be found. */
    noteText(noteId: string): Promise<{ path: string; text: string } | null>;
    /** The text of the file at a vault path, or null. */
    fileText(path: string): Promise<string | null>;
    /** Whether a folder exists in the vault. */
    folderExists(path: string): boolean;
    /** The note open in the editor (a comment without a note goes there). */
    activePath(): string | null;
    /** The comment threads, read again from their files. */
    comments(): Promise<{
        threadsOn(path: string): ThreadLike[];
        thread(id: string): ThreadLike | null;
        /** A comment by its id, deleted or hidden ones too, with the thread it is in. */
        anyRecord(id: string): { id: string; documentId: string } | null;
    }>;
}

/** The author AlphainO's chat writes comments as. */
const CHAT_ACTOR = 'alphaino';

/** A comment made on another computer may carry a clock a little behind this one's. */
const CLOCK_SLACK_MS = 10 * 60 * 1000;

export const REWRITE_CONFLICT = 'The note changed after this was proposed: rewriting it whole now would drop those changes.';

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/** How many times `needle` is in `text`, not overlapping. */
function occurrences(text: string, needle: string): number {
    if (!needle) return 0;
    let count = 0;
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count += 1;
    return count;
}

/** A replacement that leaves its old text in the note (text added around it): its old text says nothing then. */
function keepsOld(args: Record<string, unknown>): boolean {
    const operation = text(args.operation) || 'str_replace';
    const oldString = text(args.old_string);
    const newString = text(args.new_string);
    return (operation === 'str_replace' || operation === 'str_replace_all') && oldString !== '' && newString.includes(oldString);
}

/** The note a change is about, as it is when the change is proposed. */
export async function snapshotChange(deps: CheckDeps, tool: string, args: Record<string, unknown>): Promise<ChangeBase | undefined> {
    if (tool === 'edit_note') {
        const note = await deps.noteText(text(args.note_id));
        if (!note) return undefined;
        // For a replacement that keeps its old text: how often its new text was there before, to tell it has been made.
        return { path: note.path, hash: textHash(note.text), ...(keepsOld(args) ? { newCount: occurrences(note.text, text(args.new_string)) } : {}) };
    }
    if (tool === 'add_comment') {
        const id = text(args.note_id).trim();
        if (id) {
            const note = await deps.noteText(id);
            return note ? { path: note.path } : undefined;
        }
        const active = deps.activePath();
        return active ? { path: active } : undefined;
    }
    return undefined;
}

/**
 * Whether an edit's new text is in the note already, where the edit would put it. A replacement that keeps its old
 * text is in once its new text is there more often than when it was proposed (`base.newCount`); without that count
 * it cannot be told, and the tool makes it.
 */
export function editAlreadyIn(note: string, args: Record<string, unknown>, base?: ChangeBase): boolean {
    const operation = text(args.operation) || 'str_replace';
    const oldString = text(args.old_string);
    const newString = text(args.new_string);
    switch (operation) {
        case 'append':
            return newString.trim() !== '' && note.trimEnd().endsWith(newString.trimEnd());
        case 'rewrite':
            return note.trim() === newString.trim();
        case 'insert_after':
            return oldString !== '' && newString !== '' && note.includes(oldString + newString);
        case 'insert_before':
            return oldString !== '' && newString !== '' && note.includes(newString + oldString);
        case 'str_replace':
        case 'str_replace_all':
            if (oldString === '' || newString === '') return false;
            if (keepsOld(args)) return typeof base?.newCount === 'number' && occurrences(note, newString) > base.newCount;
            return !note.includes(oldString) && note.includes(newString);
        default:
            return false;
    }
}

function madeSince(createdAt: string, since: string): boolean {
    const made = Date.parse(createdAt);
    const proposed = Date.parse(since);
    return Number.isFinite(made) && Number.isFinite(proposed) ? made >= proposed - CLOCK_SLACK_MS : false;
}

/** How a waiting change stands against the vault now. */
export async function checkChange(deps: CheckDeps, item: ChangeRequest): Promise<ChangeCheck> {
    const args = item.args;
    switch (item.tool) {
        case 'edit_note': {
            const note = await deps.noteText(text(args.note_id));
            // A note that is gone: the tool says so.
            if (!note) return { kind: 'ok' };
            if (item.base?.hash && textHash(note.text) === item.base.hash) return { kind: 'ok' };
            if (editAlreadyIn(note.text, args, item.base)) return { kind: 'found', result: { ok: true, note_id: note.path.replace(/\.md$/i, '') } };
            if ((text(args.operation) || 'str_replace') === 'rewrite' && item.base?.hash) return { kind: 'conflict', reason: REWRITE_CONFLICT };
            return { kind: 'ok' };
        }
        case 'create_note': {
            const title = safeTitle(text(args.title));
            if (!title) return { kind: 'ok' };
            const named = text(args.folder).trim() ? normalizePath(text(args.folder).trim()) : '';
            const folder = named || (deps.folderExists('Agent') ? 'Agent' : '');
            const base = folder ? `${folder}/${title}` : title;
            const content = text(args.content);
            // The note the change made, under its title or the numbered one a taken title gets.
            for (let n = 1; n <= 20; n += 1) {
                const path = n === 1 ? `${base}.md` : `${base} ${n}.md`;
                const existing = await deps.fileText(path);
                if (existing === null) break;
                if (existing === content) return { kind: 'found', result: { ok: true, note_id: path.replace(/\.md$/i, '') } };
            }
            return { kind: 'ok' };
        }
        case 'add_comment': {
            const store = await deps.comments();
            if (isCommentId(args.new_comment_id)) {
                // Made already, here or on another computer, only if this card made it (since deleted or not).
                const made = store.anyRecord(args.new_comment_id);
                return made ? { kind: 'found', result: { ok: true, thread_id: made.documentId || made.id } } : { kind: 'ok' };
            }
            const path = item.base?.path;
            if (!path) return { kind: 'ok' };
            // A card stored without its comment's id: the assistant's comment with the same words on the same passage,
            // made since the proposal. (The store keeps a comment's text trimmed.)
            const words = text(args.text).trim();
            const quote = text(args.quote);
            const same = store.threadsOn(path).find((thread) => {
                const root = thread.root;
                if (root.owner !== CHAT_ACTOR || root.deleted || root.text !== words || !madeSince(root.createdAt, item.createdAt)) return false;
                return quote.trim() ? root.anchor?.kind === 'range' && root.anchor.quote === quote : root.anchor?.kind === 'document';
            });
            return same ? { kind: 'found', result: { ok: true, thread_id: same.root.id } } : { kind: 'ok' };
        }
        case 'reply_to_comment': {
            const store = await deps.comments();
            if (isCommentId(args.new_comment_id)) {
                const made = store.anyRecord(args.new_comment_id);
                return made ? { kind: 'found', result: { ok: true, thread_id: made.documentId, comment_id: made.id } } : { kind: 'ok' };
            }
            const words = text(args.text).trim();
            const thread = store.thread(text(args.thread_id).trim());
            const same = thread?.replies.find((reply) => reply.owner === CHAT_ACTOR && !reply.deleted && reply.text === words && madeSince(reply.createdAt, item.createdAt));
            return same ? { kind: 'found', result: { ok: true, thread_id: thread?.root.id, comment_id: same.id } } : { kind: 'ok' };
        }
        case 'resolve_comment': {
            const store = await deps.comments();
            const thread = store.thread(text(args.thread_id));
            return thread && thread.root.resolved === (args.resolved !== false) ? { kind: 'found', result: { ok: true, thread_id: thread.root.id } } : { kind: 'ok' };
        }
        default:
            return { kind: 'ok' };
    }
}
