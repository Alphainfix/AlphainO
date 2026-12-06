/**
 * Comments as Orbit keeps them: an append-only journal of small event files,
 * one per change, never rewritten, so two computers writing at once (the
 * vault syncs through iCloud) never conflict.
 *
 * An event is Orbit's journal event, `{schema: 1, id, entity, entityId, actor,
 * at, parents, patch}`: `patch` holds the fields it sets and `parents` the
 * record's head events it follows. Two kinds of record live in it:
 *
 * - `comment`: Orbit's fields `{taskId, text, deleted}` plus, for a note
 *   thread, `documentId`, `anchor` (on the root), `parentId` (on replies) and
 *   `resolved` (on the root).
 * - `reaction`: one per comment and actor, id `<comment id>--<actor>`, fields
 *   `{commentId, value}` with value `like`, `dislike` or `neutral` (withdrawn).
 *   Only that actor writes it.
 *
 * Folding: a record's events are applied in causal order (a parent before its
 * children); events that do not follow each other (written on two computers
 * at once) apply in time order, so the later value of a field wins.
 *
 * "Delete permanently" writes Orbit's deletion receipt instead of an event: a
 * content-free file naming the records it hides (a comment, its replies and
 * their reactions). Their events stay; removing the receipt (Undo) shows them
 * again.
 */
import type { CommentAnchor } from './anchor';

export const COMMENT_EVENT_SCHEMA = 1;
/** Orbit's limit on one event file. */
export const MAX_EVENT_BYTES = 64 * 1024;
/** Orbit's limit on a comment's text. */
export const MAX_COMMENT_CHARS = 10_000;
/** How long a deletion can be undone in place (Orbit's UNDO_MS). */
export const UNDO_MS = 8000;

/**
 * Who wrote a comment: the user, AlphainO's assistant, Claude through the MCP server, or an agent connected over MCP
 * under its own name (a login, Orbit's rule).
 */
export type CommentActor = 'user' | 'alphaino' | 'claude' | (string & {});
export const ACTORS: readonly CommentActor[] = ['user', 'alphaino', 'claude'];

export type JournalEntity = 'comment' | 'reaction' | 'request';

/**
 * How an agent connected over MCP stands with an ask (a comment that asks it): A2A's task states. The agent writes its
 * own progress; the user writes `rejected` ("Ignore") and `submitted` with `until` ("Later") from the board.
 */
export type RequestState = 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'rejected' | 'canceled';
export const REQUEST_STATES: readonly RequestState[] = ['submitted', 'working', 'input-required', 'completed', 'failed', 'rejected', 'canceled'];
/** A request's note (what the agent says about its state): one or two sentences. */
export const MAX_REQUEST_NOTE_CHARS = 500;
export type ReactionValue = 'like' | 'dislike' | 'neutral';
export const REACTION_VALUES: readonly ReactionValue[] = ['like', 'dislike', 'neutral'];

export interface CommentEvent {
    schema: 1;
    id: string;
    entity: JournalEntity;
    entityId: string;
    actor: string;
    at: string;
    parents: string[];
    patch: Partial<CommentFields> & Partial<ReactionFields> & Partial<RequestFields>;
}

export interface CommentFields {
    taskId: string;
    text: string;
    deleted: boolean;
    documentId: string;
    parentId: string;
    anchor: CommentAnchor | null;
    resolved: boolean;
}

export interface ReactionFields {
    commentId: string;
    value: ReactionValue;
}

export interface RequestFields {
    commentId: string;
    state: RequestState;
    /** What the agent says about the state ("Reading the paper", why it failed); '' for none. */
    note: string;
    /** For `submitted`: not before this time (ISO); '' for now. */
    until: string;
    /** The computer the change was made on ('mac', 'windows', …); '' when not said. */
    device: string;
}

export interface CommentRecord extends CommentFields {
    id: string;
    /** The actor of the record's first event. */
    owner: string;
    createdAt: string;
    updatedAt: string;
    /** The events no other event of this record follows. */
    heads: string[];
    /** Every event, in the order they were applied. */
    history: CommentEvent[];
}

/** An agent's request record: its state on one ask. */
export interface RequestRecord extends RequestFields {
    /** `<comment id>--<agent login>`. */
    id: string;
    agent: string;
    /** Who made the latest change: the agent, or the user. */
    by: string;
    updatedAt: string;
    heads: string[];
    history: CommentEvent[];
}

export interface ReactionRecord extends ReactionFields {
    /** `<comment id>--<actor>`. */
    id: string;
    owner: string;
    updatedAt: string;
    heads: string[];
    history: CommentEvent[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Orbit's login rule, which AlphainO's actors (user, alphaino, claude) follow. */
const LOGIN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const COMMENT_FIELDS = new Set(['taskId', 'text', 'deleted', 'documentId', 'parentId', 'anchor', 'resolved', 'decisionId']);

const ANCHOR_TEXTS = ['path', 'documentKey', 'documentHash', 'textHash', 'quote', 'prefix', 'suffix'] as const;

/** A place as the anchor code reads it: every field there, of its type, the offsets in order. */
function isAnchor(value: unknown): value is CommentAnchor {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const anchor = value as Record<string, unknown>;
    if (anchor.kind !== 'document' && anchor.kind !== 'range') return false;
    if (!ANCHOR_TEXTS.every((key) => typeof anchor[key] === 'string') || !anchor.path) return false;
    const { from, to } = anchor;
    return Number.isInteger(from) && Number.isInteger(to) && (from as number) >= 0 && (from as number) <= (to as number);
}

/**
 * Whether a comment field's value can be taken. One that cannot (a number for the text, a string for the place, as
 * another program might write) is left out of the fold, so the rest of its event still counts.
 */
function fieldValueFits(key: string, value: unknown): boolean {
    switch (key) {
        case 'deleted':
        case 'resolved':
            return typeof value === 'boolean';
        case 'anchor':
            return value === null || isAnchor(value);
        default:
            return typeof value === 'string';
    }
}

const REACTION_FIELDS = new Set(['commentId', 'value']);
const REQUEST_FIELDS = new Set(['commentId', 'state', 'note', 'until', 'device']);

/** Whether a request field's value can be taken (as for comments: one that cannot is left out of the fold). */
function requestValueFits(key: string, value: unknown): boolean {
    switch (key) {
        case 'state':
            return REQUEST_STATES.includes(value as RequestState);
        case 'note':
            return typeof value === 'string' && value.length <= MAX_REQUEST_NOTE_CHARS;
        case 'until':
            return value === '' || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));
        default:
            return typeof value === 'string';
    }
}

/** A reaction's id, `<comment id>--<actor>`, split; null when it is not one. */
export function reactionIdParts(id: string): { commentId: string; actor: string } | null {
    if (typeof id !== 'string' || id.slice(36, 38) !== '--') return null;
    const commentId = id.slice(0, 36);
    const actor = id.slice(38);
    return UUID.test(commentId) && LOGIN.test(actor) ? { commentId, actor } : null;
}

export function reactionId(commentId: string, actor: string): string {
    return `${commentId}--${actor}`;
}

/** Whether a value is a comment's id (a lowercase UUID, as every comment and event id is). */
export function isCommentId(value: unknown): value is string {
    return typeof value === 'string' && UUID.test(value);
}

/** The event if it is one this journal can apply, else null. */
export function validEvent(value: unknown): CommentEvent | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const event = value as CommentEvent;
    if (event.schema !== COMMENT_EVENT_SCHEMA) return null;
    if (event.entity !== 'comment' && event.entity !== 'reaction' && event.entity !== 'request') return null;
    if (typeof event.id !== 'string' || !UUID.test(event.id)) return null;
    if (typeof event.actor !== 'string' || !event.actor) return null;
    if (typeof event.at !== 'string' || Number.isNaN(Date.parse(event.at))) return null;
    if (!Array.isArray(event.parents) || !event.parents.every((parent) => typeof parent === 'string')) return null;
    if (!event.patch || typeof event.patch !== 'object' || Array.isArray(event.patch)) return null;
    if (event.entity === 'comment') {
        if (typeof event.entityId !== 'string' || !UUID.test(event.entityId)) return null;
        if (!Object.keys(event.patch).every((key) => COMMENT_FIELDS.has(key))) return null;
        return event;
    }
    if (event.entity === 'request') {
        // A request: written by its agent or by the user, and it names the comment its id starts with.
        const parts = reactionIdParts(event.entityId);
        if (!parts || (event.actor !== parts.actor && event.actor !== 'user')) return null;
        if (!Object.keys(event.patch).every((key) => REQUEST_FIELDS.has(key))) return null;
        if ('commentId' in event.patch && event.patch.commentId !== parts.commentId) return null;
        return event;
    }
    // A reaction: only its own actor writes it, and it names the comment its id starts with.
    const parts = reactionIdParts(event.entityId);
    if (!parts || parts.actor !== event.actor) return null;
    if (!Object.keys(event.patch).every((key) => REACTION_FIELDS.has(key))) return null;
    if ('commentId' in event.patch && event.patch.commentId !== parts.commentId) return null;
    if ('value' in event.patch && !REACTION_VALUES.includes(event.patch.value as ReactionValue)) return null;
    return event;
}

/** The folder, under the comments folder, an event is filed in: the UTC month of its time (`2026-11`). */
export function monthOf(at: string): string {
    return new Date(at).toISOString().slice(0, 7);
}

const DEFAULTS: CommentFields = {
    taskId: '',
    text: '',
    deleted: false,
    documentId: '',
    parentId: '',
    anchor: null,
    resolved: false,
};

/** Events in an order where each comes after the events it follows; unrelated ones by time, then id. */
function causalOrder(events: CommentEvent[]): CommentEvent[] {
    const byId = new Map(events.map((event) => [event.id, event]));
    const done = new Set<string>();
    const order: CommentEvent[] = [];
    const ready = (event: CommentEvent) => event.parents.every((parent) => done.has(parent) || !byId.has(parent));
    const pending = [...events].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    while (pending.length > 0) {
        const index = pending.findIndex(ready);
        // A cycle cannot be ordered causally; time order is the fallback.
        const next = pending.splice(index === -1 ? 0 : index, 1)[0];
        done.add(next.id);
        order.push(next);
    }
    return order;
}

/** The events of one entity kind, by record, each event once. */
function byRecord(events: Iterable<CommentEvent>, entity: JournalEntity): Map<string, CommentEvent[]> {
    const groups = new Map<string, CommentEvent[]>();
    const seen = new Set<string>();
    for (const event of events) {
        if (seen.has(event.id) || (event.entity ?? 'comment') !== entity) continue;
        seen.add(event.id);
        const list = groups.get(event.entityId) ?? [];
        list.push(event);
        groups.set(event.entityId, list);
    }
    return groups;
}

function headsOf(list: CommentEvent[]): string[] {
    const followed = new Set(list.flatMap((event) => event.parents));
    return list.filter((event) => !followed.has(event.id)).map((event) => event.id).sort();
}

/** Every comment record the events describe. */
export function foldEvents(events: Iterable<CommentEvent>): Map<string, CommentRecord> {
    const records = new Map<string, CommentRecord>();
    for (const [id, list] of byRecord(events, 'comment')) {
        const ordered = causalOrder(list);
        const fields: CommentFields = { ...DEFAULTS };
        for (const event of ordered) {
            for (const [key, value] of Object.entries(event.patch)) {
                if (key in fields && fieldValueFits(key, value)) (fields as unknown as Record<string, unknown>)[key] = value;
            }
        }
        records.set(id, {
            ...fields,
            id,
            owner: ordered[0].actor,
            createdAt: ordered[0].at,
            updatedAt: ordered[ordered.length - 1].at,
            heads: headsOf(list),
            history: ordered,
        });
    }
    return records;
}

/** Whether two places differ only in the note's path: the anchor a rename writes (the store's `noteMoved`). */
function samePlaceElsewhere(a: CommentAnchor, b: CommentAnchor): boolean {
    return (
        a.path !== b.path
        && a.kind === b.kind
        && a.from === b.from
        && a.to === b.to
        && a.quote === b.quote
        && a.prefix === b.prefix
        && a.suffix === b.suffix
        && a.textHash === b.textHash
        && a.documentHash === b.documentHash
        && a.documentKey === b.documentKey
    );
}

/**
 * Threads placed on a note before it was renamed follow the rename, even when they reach this computer afterwards.
 * A rename moves the threads the renaming computer has read: each gets an event that changes only the anchor's path.
 * A thread written on another computer before the rename, and synced after it, still names the old path, where no
 * note is any more. So every thread whose place was set on a path before a move away from that path is shown where
 * the moves lead (a later move after an earlier one: a rename and a rename back end where they started). Threads
 * placed on that path after the move (a new note of the same name) stay. The records are changed in place.
 *
 * The moves are taken in time order, each from the path its thread was shown on just before it: a thread that already
 * followed a move and is then moved again by a later rename left the renamed path, not the one its own events name.
 */
export function followMoves(records: Map<string, CommentRecord>): void {
    // Every move: the place before it (set when), the place after it, and when.
    const steps: Array<{ before: CommentAnchor; since: number; after: CommentAnchor; at: number }> = [];
    // When each thread was last given its place.
    const placed = new Map<string, number>();
    for (const record of records.values()) {
        let before: CommentAnchor | null = null;
        let since = Date.parse(record.createdAt);
        for (const event of record.history) {
            if (!Object.prototype.hasOwnProperty.call(event.patch, 'anchor')) continue;
            const after = event.patch.anchor ?? null;
            const at = Date.parse(event.at);
            if (before && after && samePlaceElsewhere(before, after)) steps.push({ before, since, after, at });
            before = after;
            since = at;
        }
        placed.set(record.id, since);
    }
    if (steps.length === 0) return;
    // The moves, by the path they left, in time order.
    const moves = new Map<string, Array<{ at: number; to: string }>>();
    /** Where a thread placed on `path` at `since` is shown by `until`, following the moves known so far. */
    const follow = (path: string, since: number, until: number): string => {
        let where = path;
        let from = since;
        // Each hop goes to a later move, so this ends; the number of moves bounds it all the same.
        for (let hop = 0; hop < steps.length; hop += 1) {
            const move = moves.get(where)?.find((one) => one.at > from && one.at < until);
            if (!move) break;
            where = move.to;
            from = move.at;
        }
        return where;
    };
    for (const step of steps.sort((a, b) => a.at - b.at)) {
        const from = follow(step.before.path, step.since, step.at);
        if (from !== step.after.path) moves.set(from, [...(moves.get(from) ?? []), { at: step.at, to: step.after.path }]);
    }
    for (const record of records.values()) {
        const anchor = record.anchor;
        if (!anchor || !moves.has(anchor.path)) continue;
        const path = follow(anchor.path, placed.get(record.id) ?? Date.parse(record.createdAt), Infinity);
        if (path !== anchor.path) record.anchor = { ...anchor, path };
    }
}

/** Every reaction record the events describe (Orbit: one per comment and actor, never a counter on the comment). */
export function foldReactions(events: Iterable<CommentEvent>): Map<string, ReactionRecord> {
    const records = new Map<string, ReactionRecord>();
    for (const [id, list] of byRecord(events, 'reaction')) {
        const parts = reactionIdParts(id);
        if (!parts) continue;
        const ordered = causalOrder(list);
        let value: ReactionValue = 'neutral';
        for (const event of ordered) if (event.patch.value) value = event.patch.value;
        records.set(id, {
            id,
            commentId: parts.commentId,
            value,
            owner: parts.actor,
            updatedAt: ordered[ordered.length - 1].at,
            heads: headsOf(list),
            history: ordered,
        });
    }
    return records;
}

/** Every agent's request record the events describe; a value of the wrong type is left out, as for comments. */
export function foldRequests(events: Iterable<CommentEvent>): Map<string, RequestRecord> {
    const records = new Map<string, RequestRecord>();
    for (const [id, list] of byRecord(events, 'request')) {
        const parts = reactionIdParts(id);
        if (!parts) continue;
        const ordered = causalOrder(list);
        const fields: RequestFields = { commentId: parts.commentId, state: 'submitted', note: '', until: '', device: '' };
        for (const event of ordered) {
            for (const [key, value] of Object.entries(event.patch)) {
                if (key !== 'commentId' && key in fields && requestValueFits(key, value)) (fields as unknown as Record<string, unknown>)[key] = value;
            }
        }
        const last = ordered[ordered.length - 1];
        records.set(id, { ...fields, id, agent: parts.actor, by: last.actor, updatedAt: last.at, heads: headsOf(list), history: ordered });
    }
    return records;
}

/** Likes and dislikes of a comment, and the actor's own choice (Orbit's reactionSummary). */
export interface ReactionSummary {
    like: number;
    dislike: number;
    own: ReactionValue;
}

export function reactionSummary(reactions: Iterable<ReactionRecord>, commentId: string, actor: string): ReactionSummary {
    const summary: ReactionSummary = { like: 0, dislike: 0, own: 'neutral' };
    for (const record of reactions) {
        if (record.commentId !== commentId) continue;
        if (record.value === 'like') summary.like += 1;
        else if (record.value === 'dislike') summary.dislike += 1;
        if (record.owner === actor) summary.own = record.value;
    }
    return summary;
}

/** A thread on a note: its root comment, and the replies under it in time order. */
export interface CommentThread {
    root: CommentRecord;
    replies: CommentRecord[];
}

/** The note threads among the records: roots that carry an anchor, with their replies. */
export function threadsOf(records: Map<string, CommentRecord>): CommentThread[] {
    const threads = new Map<string, CommentThread>();
    for (const record of records.values()) {
        if (record.documentId === record.id && record.anchor && !record.parentId) threads.set(record.id, { root: record, replies: [] });
    }
    for (const record of records.values()) {
        if (record.id === record.documentId) continue;
        const thread = threads.get(record.documentId);
        if (thread && record.parentId && records.get(record.parentId)?.documentId === record.documentId) thread.replies.push(record);
    }
    for (const thread of threads.values()) thread.replies.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return [...threads.values()].sort((a, b) => a.root.createdAt.localeCompare(b.root.createdAt));
}

/**
 * A deletion receipt (Orbit's): `{schema, id, actor, at, entities}`, filed as
 * `<comments folder>/purged/<id>.json`. `entities` lists `[kind, id]` pairs and
 * never their content.
 */
export interface DeletionReceipt {
    schema: 1;
    id: string;
    actor: string;
    at: string;
    entities: Array<[JournalEntity, string]>;
}

/** The receipt if it is a well-formed one (and, given a file name, filed under its id), else null. */
export function validReceipt(value: unknown, fileName = ''): DeletionReceipt | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const receipt = value as DeletionReceipt;
    if (Object.keys(receipt).sort().join(',') !== 'actor,at,entities,id,schema') return null;
    if (receipt.schema !== COMMENT_EVENT_SCHEMA || typeof receipt.id !== 'string' || !UUID.test(receipt.id)) return null;
    if (typeof receipt.actor !== 'string' || !receipt.actor || typeof receipt.at !== 'string' || Number.isNaN(Date.parse(receipt.at))) return null;
    if (!Array.isArray(receipt.entities) || receipt.entities.length === 0 || receipt.entities.length > 10_000) return null;
    for (const item of receipt.entities) {
        if (!Array.isArray(item) || item.length !== 2) return null;
        const [kind, id] = item;
        if (kind === 'comment' ? !(typeof id === 'string' && UUID.test(id)) : kind === 'reaction' ? !reactionIdParts(id) : true) return null;
    }
    if (fileName && fileName !== `${receipt.id}.json`) return null;
    return receipt;
}

/** Who hid a record and when: the receipt that hides it. */
export interface HiddenBy {
    receipt: string;
    actor: string;
    at: string;
}

/**
 * An own deletion still undoable in place (Orbit's recentDeletion): a soft
 * delete the actor wrote less than UNDO_MS ago, or a receipt the actor wrote
 * that long ago. AlphainO's one user may also delete the assistant's and
 * Claude's comments, so a soft delete counts by who deleted it, not who wrote
 * the comment.
 */
export function recentDeletion(
    record: CommentRecord | null,
    hidden: HiddenBy | null,
    actor: string,
    now = Date.now(),
): { mode: 'soft' | 'receipt'; until: number; receipt?: string } | null {
    if (!actor) return null;
    if (record) {
        if (!record.deleted) return null;
        const event = [...record.history].reverse().find((item) => Object.prototype.hasOwnProperty.call(item.patch, 'deleted'));
        const at = Date.parse(event?.at ?? '');
        return event?.patch.deleted === true && event.actor === actor && at + UNDO_MS > now && at <= now + UNDO_MS ? { mode: 'soft', until: at + UNDO_MS } : null;
    }
    const at = Date.parse(hidden?.at ?? '');
    return hidden?.receipt && hidden.actor === actor && at + UNDO_MS > now && at <= now + UNDO_MS ? { mode: 'receipt', until: at + UNDO_MS, receipt: hidden.receipt } : null;
}

/** Whether a comment's text was changed after it was written (Orbit's "Edited" mark). */
export function wasEdited(record: CommentRecord): boolean {
    return record.history.slice(1).some((event) => Object.prototype.hasOwnProperty.call(event.patch, 'text'));
}
