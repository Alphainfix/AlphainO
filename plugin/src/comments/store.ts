/**
 * The comments of the vault, kept as Orbit keeps them (see journal.ts): one
 * event file per change, `<data folder>/comments/<YYYY-MM>/<event id>.json`,
 * never rewritten. The store reads every event once, folds them into
 * records, and appends a new event for each change.
 *
 * "Delete permanently" files a deletion receipt in `<comments>/purged/`
 * instead (Orbit's): the records it names drop out of every view, their
 * events stay, and removing the receipt (Undo) brings them back.
 *
 * Files that arrive from another computer (the vault syncs) are picked up by
 * `load()`, which reads only the event files it has not seen yet (receipts are
 * listed every time: one can also go away); the plugin calls it when the
 * folder changes on disk.
 *
 * The month a folder is named for only files the events: each event file
 * carries its own id. So every folder under `comments/` is read, and every
 * folder whose name starts with `purged` holds receipts. When two computers
 * create the same folder before either has synced, iCloud Drive keeps both
 * and renames one ("2026-12 2", "purged 2"); both are read.
 */
import type { FileAdapter } from '../store/conversations';
import type { LocalCommentChange } from '../agents/inbox';
import { anchorPath, validateAnchor, type CommentAnchor } from './anchor';
import {
    COMMENT_EVENT_SCHEMA,
    MAX_COMMENT_CHARS,
    MAX_EVENT_BYTES,
    followMoves,
    foldEvents,
    foldReactions,
    foldRequests,
    isCommentId,
    MAX_REQUEST_NOTE_CHARS,
    monthOf,
    reactionId,
    reactionSummary,
    recentDeletion,
    threadsOf,
    validEvent,
    validReceipt,
    type CommentActor,
    type CommentEvent,
    type CommentFields,
    type CommentRecord,
    type CommentThread,
    type DeletionReceipt,
    type HiddenBy,
    type JournalEntity,
    type ReactionFields,
    type ReactionRecord,
    type RequestFields,
    type RequestRecord,
    type RequestState,
    type ReactionSummary,
    type ReactionValue,
} from './journal';

const EVENT_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;
const PURGED = 'purged';

/** The last part of a path. */
function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
}

export class CommentError extends Error {}

/** Orbit's login rule, which every author follows. */
const ACTOR_LOGIN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

/** Reads files `limit` at a time; each answer in its file's place, null where a read failed. */
async function readEach(paths: string[], read: (path: string) => Promise<string>, limit = 8): Promise<Array<string | null>> {
    const texts: Array<string | null> = paths.map(() => null);
    let next = 0;
    const worker = async () => {
        while (next < paths.length) {
            const index = next++;
            try {
                texts[index] = await read(paths[index]);
            } catch {
                texts[index] = null;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, paths.length) }, () => worker()));
    return texts;
}

export class CommentStore {
    private readonly events = new Map<string, CommentEvent>();
    private readonly seenFiles = new Set<string>();
    /** Every comment record, hidden ones included (an undo row labels a hidden comment). */
    private allRecords = new Map<string, CommentRecord>();
    private records = new Map<string, CommentRecord>();
    private reactionRecords = new Map<string, ReactionRecord>();
    /** Agents' request records on comments that are shown (a hidden comment's are left out). */
    private requestRecords = new Map<string, RequestRecord>();
    private threadList: CommentThread[] = [];
    /** Every thread, hidden ones included. */
    private allThreadList: CommentThread[] = [];
    private receipts = new Map<string, DeletionReceipt>();
    /** Where each receipt was found (Undo removes it from there). */
    private receiptPaths = new Map<string, string[]>();
    /** `<kind>/<id>` → the earliest receipt hiding it. */
    private hiddenBy = new Map<string, string>();
    private readonly listeners = new Set<() => void>();
    private readonly writeListeners = new Set<(change: LocalCommentChange) => void>();
    private loading: Promise<void> | null = null;
    /** Bumped by `reset`: a read that began before it (of the old data folder) keeps nothing it read. */
    private generation = 0;
    /** One more read, asked for while a read was running. */
    private reloading: Promise<void> | null = null;
    private writes: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly adapter: FileAdapter,
        private readonly dataFolder: () => string,
        private readonly newId: () => string = () => crypto.randomUUID(),
        private readonly now: () => Date = () => new Date(),
    ) {}

    folder(): string {
        return `${this.dataFolder()}/comments`;
    }

    private purgedFolder(): string {
        return `${this.folder()}/${PURGED}`;
    }

    /**
     * Be told of each change made here through this store (not of what is read
     * in from other computers); returns the unsubscribe. Asking an agent in a
     * comment uses it: only what was done on this computer is sent.
     */
    onLocalWrite(listener: (change: LocalCommentChange) => void): () => void {
        this.writeListeners.add(listener);
        return () => this.writeListeners.delete(listener);
    }

    private wrote(change: LocalCommentChange): void {
        for (const listener of this.writeListeners) {
            try {
                listener(change);
            } catch {
                // A listener's failure never fails the write.
            }
        }
    }

    /** Be told when the comments change; returns the unsubscribe. */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** Tell every listener again (an undo window ran out: rows settle to their placeholder or go). */
    notify(): void {
        for (const listener of this.listeners) listener();
    }

    /**
     * Read the event files not read yet, and the receipts as they are now. Safe to call often. A call made while a
     * read runs gets one more read after it (calls made meanwhile share it): the running read may have listed a folder
     * before the file this call is about arrived.
     */
    load(): Promise<void> {
        if (!this.loading) {
            this.loading = this.readNewFiles().finally(() => {
                this.loading = null;
            });
            return this.loading;
        }
        if (!this.reloading) {
            this.reloading = this.loading
                .catch(() => undefined)
                .then(() => {
                    this.reloading = null;
                    return this.load();
                });
        }
        return this.reloading;
    }

    /** Forget everything read, e.g. after the data folder moved. */
    reset(): void {
        this.generation += 1;
        this.events.clear();
        this.seenFiles.clear();
        this.receipts.clear();
        this.receiptPaths.clear();
        this.refold();
    }

    threads(): CommentThread[] {
        return this.threadList;
    }

    /** The threads on a note: anchored to its path, leaving out threads whose every comment was deleted. */
    threadsOn(path: string): CommentThread[] {
        return this.threadList.filter((thread) => thread.root.anchor?.path === path && isLive(thread));
    }

    thread(id: string): CommentThread | null {
        const record = this.records.get(id);
        if (!record) return null;
        return this.threadList.find((thread) => thread.root.id === (record.documentId || record.id)) ?? null;
    }

    record(id: string): CommentRecord | null {
        return this.records.get(id) ?? null;
    }

    /** A comment whether or not a receipt hides it (for the row that offers Undo). */
    anyRecord(id: string): CommentRecord | null {
        return this.allRecords.get(id) ?? null;
    }

    /** The comments of a thread, root first, deleted ones included, hidden ones not. */
    threadRecords(threadId: string): CommentRecord[] {
        const thread = this.thread(threadId);
        return thread ? [thread.root, ...thread.replies] : [];
    }

    /** Threads a deletion receipt hides (their first comment's), for the views that offer Undo for a moment. */
    hiddenThreads(): CommentThread[] {
        return this.allThreadList.filter((thread) => this.hiddenBy.has(`comment/${thread.root.id}`));
    }

    /** The receipt that hides a comment (who, when), or null. */
    hidden(id: string, kind: JournalEntity = 'comment'): HiddenBy | null {
        const receipt = this.receipts.get(this.hiddenBy.get(`${kind}/${id}`) ?? '');
        return receipt ? { receipt: receipt.id, actor: receipt.actor, at: receipt.at } : null;
    }

    /** An agent's request record on a comment, or null (no state written yet: a new ask). */
    request(commentId: string, agent: string): RequestRecord | null {
        return this.requestRecords.get(reactionId(commentId, agent)) ?? null;
    }

    /**
     * Record an agent's state on an ask: the agent's own progress, or the user's "Ignore"/"Later" from the board.
     * Only the agent or the user writes it; the comment must be shown (not hidden by a receipt).
     */
    async setRequest(options: { actor: CommentActor; commentId: string; agent: string; state: RequestState; note?: string; until?: string; device?: string }): Promise<RequestRecord> {
        if (options.actor !== options.agent && options.actor !== 'user') throw new CommentError('Only the agent or the user records its state.');
        const comment = this.records.get(options.commentId);
        if (!comment) throw new CommentError('This comment is unavailable.');
        const note = (options.note ?? '').trim();
        if (note.length > MAX_REQUEST_NOTE_CHARS) throw new CommentError(`The note is longer than ${MAX_REQUEST_NOTE_CHARS} characters.`);
        const until = options.until ?? '';
        if (until && Number.isNaN(Date.parse(until))) throw new CommentError('`until` is not a time.');
        const id = reactionId(comment.id, options.agent);
        const current = this.requestRecords.get(id);
        const patch: Partial<RequestFields> = { state: options.state, note, until, device: options.device ?? '' };
        if (!current) patch.commentId = comment.id;
        await this.append('request', id, options.actor, current?.heads ?? [], patch);
        return this.requestRecords.get(id) as RequestRecord;
    }

    /** Likes, dislikes and the actor's own choice on a comment. */
    reactions(commentId: string, actor: string): ReactionSummary {
        return reactionSummary(this.reactionRecords.values(), commentId, actor);
    }

    /**
     * The newest of the actor's deletions among `ids` still undoable in place
     * (Orbit's pendingUndo), or null. Views keep a vanished thread on screen
     * while it returns one.
     */
    pendingUndo(ids: Iterable<string>, actor: string, now = this.now().getTime()): { id: string; mode: 'soft' | 'receipt'; until: number; receipt?: string } | null {
        let best: { id: string; mode: 'soft' | 'receipt'; until: number; receipt?: string } | null = null;
        for (const id of ids) {
            const record = this.records.get(id) ?? null;
            const found = recentDeletion(record, record ? null : this.hidden(id), actor, now);
            if (found && (!best || found.until > best.until)) best = { id, ...found };
        }
        return best;
    }

    /**
     * The id a new comment is written with: a new one, or the one given (a change card names its comment's id when it
     * is proposed, so the card applied here and on another computer makes one comment).
     */
    private idFor(given: string | undefined): string {
        if (given === undefined) return this.newId();
        // An event under any other id would be dropped when the journal is read again.
        if (!isCommentId(given)) throw new CommentError('That is not a comment id.');
        if (this.allRecords.has(given)) throw new CommentError('This comment was made already.');
        return given;
    }

    /** Start a thread: a comment on a passage of a note, or on the whole note. */
    async addThread(options: { actor: CommentActor; anchor: CommentAnchor; text: string; id?: string }): Promise<CommentThread> {
        validateAnchor(options.anchor);
        const text = checkedText(options.text);
        const id = this.idFor(options.id);
        await this.append('comment', id, options.actor, [], { taskId: '', text, deleted: false, documentId: id, anchor: options.anchor });
        const thread = this.thread(id);
        if (!thread) throw new CommentError('The comment was written but could not be read back.');
        this.wrote({ actor: options.actor, kind: 'thread', id });
        return thread;
    }

    /** Answer in a thread. Replies go under the root unless another comment of the thread is named. */
    async reply(options: { actor: CommentActor; threadId: string; text: string; parentId?: string; id?: string }): Promise<CommentRecord> {
        const thread = this.thread(options.threadId);
        if (!thread) throw new CommentError('There is no such comment thread.');
        if (thread.root.resolved) throw new CommentError('This thread is resolved. Reopen it before replying.');
        const parent = options.parentId ? this.records.get(options.parentId) : null;
        if (parent && parent.documentId === thread.root.id && parent.deleted) throw new CommentError('The reply target is unavailable. Your draft is kept.');
        const parentId = parent && parent.documentId === thread.root.id ? parent.id : thread.root.id;
        const text = checkedText(options.text);
        const id = this.idFor(options.id);
        await this.append('comment', id, options.actor, [], { taskId: '', text, deleted: false, documentId: thread.root.id, parentId });
        this.wrote({ actor: options.actor, kind: 'reply', id });
        return this.records.get(id) as CommentRecord;
    }

    /** Change a comment's text. Only its author may. */
    async edit(options: { actor: CommentActor; id: string; text: string }): Promise<CommentRecord> {
        const record = this.records.get(options.id);
        if (!record) throw new CommentError('There is no such comment.');
        if (record.owner !== options.actor) throw new CommentError('Only the author of a comment can change its text.');
        const text = checkedText(options.text);
        if (text === record.text && !record.deleted) return record;
        await this.append('comment', record.id, options.actor, record.heads, { text, deleted: false });
        this.wrote({ actor: options.actor, kind: 'edit', id: record.id });
        return this.records.get(record.id) as CommentRecord;
    }

    /** Mark a thread resolved, or open it again. */
    async setResolved(options: { actor: CommentActor; threadId: string; resolved: boolean }): Promise<CommentThread> {
        const thread = this.thread(options.threadId);
        if (!thread) throw new CommentError('There is no such comment thread.');
        if (thread.root.resolved !== options.resolved) {
            await this.append('comment', thread.root.id, options.actor, thread.root.heads, { resolved: options.resolved });
            this.wrote({ actor: options.actor, kind: 'resolve', threadId: thread.root.id, resolved: options.resolved });
        }
        return this.thread(thread.root.id) as CommentThread;
    }

    /**
     * Delete a comment (it stays in the journal and can be restored). Its author
     * may, and so may the user, whose vault it is (the assistant's and Claude's
     * comments too).
     */
    async setDeleted(options: { actor: CommentActor; id: string; deleted: boolean }): Promise<CommentRecord> {
        const record = this.records.get(options.id);
        if (!record) throw new CommentError('There is no such comment.');
        if (record.owner !== options.actor && options.actor !== 'user') throw new CommentError('Only the author of a comment can delete it.');
        if (record.deleted !== options.deleted) {
            await this.append('comment', record.id, options.actor, record.heads, { deleted: options.deleted });
            this.wrote({ actor: options.actor, kind: options.deleted ? 'delete' : 'undo', id: record.id });
        }
        return this.records.get(record.id) as CommentRecord;
    }

    /** Like, dislike or withdraw (neutral): one reaction per comment and actor, written by that actor only. */
    async react(options: { actor: CommentActor; commentId: string; value: ReactionValue }): Promise<ReactionSummary> {
        const comment = this.records.get(options.commentId);
        if (!comment || comment.deleted) throw new CommentError('Cannot react to a deleted comment.');
        const id = reactionId(comment.id, options.actor);
        const current = this.reactionRecords.get(id);
        if ((current?.value ?? 'neutral') !== options.value) {
            const patch: Partial<ReactionFields> = current ? { value: options.value } : { commentId: comment.id, value: options.value };
            await this.append('reaction', id, options.actor, current?.heads ?? [], patch);
        }
        return this.reactions(comment.id, options.actor);
    }

    /**
     * Delete permanently: a receipt hides the comment with its replies (a
     * thread's first comment takes the whole thread) and their reactions.
     * Returns the receipt's id; `undoDeletion` removes it again.
     */
    async purge(options: { actor: CommentActor; id: string }): Promise<string> {
        const record = this.records.get(options.id);
        if (!record) throw new CommentError('This item no longer exists. Refresh to see the current list.');
        if (record.owner !== options.actor && options.actor !== 'user') throw new CommentError('Only the comment owner can delete it.');
        const entities = this.purgeTargets(record);
        const receipt: DeletionReceipt = { schema: COMMENT_EVENT_SCHEMA, id: this.newId(), actor: options.actor, at: this.now().toISOString(), entities };
        await this.queued(async () => {
            const path = `${this.purgedFolder()}/${receipt.id}.json`;
            await this.ensureFolder(this.purgedFolder());
            await this.adapter.write(path, `${JSON.stringify(receipt)}\n`);
            this.receipts.set(receipt.id, receipt);
            this.receiptPaths.set(receipt.id, [path]);
            this.refold();
        });
        this.wrote({ actor: options.actor, kind: 'purge', id: record.id });
        return receipt.id;
    }

    /**
     * Undo the actor's own deletion of a comment: clear its soft delete, or
     * remove the receipt that hides it.
     */
    async undoDeletion(options: { actor: CommentActor; id: string }): Promise<void> {
        const record = this.records.get(options.id);
        if (record) {
            if (record.deleted) await this.setDeleted({ actor: options.actor, id: record.id, deleted: false });
            return;
        }
        const hidden = this.hidden(options.id);
        if (!hidden) throw new CommentError('This item no longer exists. Refresh to see the current list.');
        if (hidden.actor !== options.actor) throw new CommentError('Only the member who deleted these items can restore them.');
        await this.queued(async () => {
            // From every receipt folder it was found in ("purged", or a copy sync made of it).
            for (const path of this.receiptPaths.get(hidden.receipt) ?? [`${this.purgedFolder()}/${hidden.receipt}.json`]) {
                if (await this.adapter.exists(path)) await this.adapter.remove(path);
            }
            this.receipts.delete(hidden.receipt);
            this.receiptPaths.delete(hidden.receipt);
            this.refold();
        });
        this.wrote({ actor: options.actor, kind: 'undo', id: options.id });
    }

    /** Point a thread at another place: a new passage, or the same passage after its note moved. */
    async reanchor(options: { actor: CommentActor; threadId: string; anchor: CommentAnchor }): Promise<CommentThread> {
        validateAnchor(options.anchor);
        const thread = this.thread(options.threadId);
        if (!thread) throw new CommentError('There is no such comment thread.');
        await this.append('comment', thread.root.id, options.actor, thread.root.heads, { anchor: options.anchor });
        return this.thread(thread.root.id) as CommentThread;
    }

    /**
     * A note was renamed or moved: its threads follow it. The move waits its turn in the write queue and only then
     * takes the threads on the old path, so moves made one after another apply in order (a rename and a quick rename
     * back leave the threads on the note).
     */
    async noteMoved(actor: CommentActor, oldPath: string, newPath: string): Promise<void> {
        if (!anchorPath(newPath)) return;
        await this.queued(async () => {
            for (const thread of this.threadsOn(oldPath)) {
                const anchor = thread.root.anchor as CommentAnchor;
                await this.write('comment', thread.root.id, actor, thread.root.heads, { anchor: { ...anchor, path: newPath } });
            }
        });
    }

    /** What a receipt for this comment hides: Orbit's purgeTargets. */
    private purgeTargets(record: CommentRecord): Array<[JournalEntity, string]> {
        const ids = new Set<string>([record.id]);
        // A thread's first comment takes the whole thread.
        if (record.documentId === record.id) {
            for (const other of this.records.values()) if (other.documentId === record.id) ids.add(other.id);
        }
        // Any other comment takes its replies, and theirs (cycle-safe).
        const visited = new Set<string>([record.id]);
        const queue = [record.id];
        while (queue.length > 0) {
            const current = queue.shift() as string;
            for (const child of this.records.values()) {
                if (child.parentId !== current || visited.has(child.id)) continue;
                visited.add(child.id);
                ids.add(child.id);
                queue.push(child.id);
            }
        }
        const entities: Array<[JournalEntity, string]> = [...ids].map((id) => ['comment', id] as [JournalEntity, string]);
        for (const reaction of this.reactionRecords.values()) if (ids.has(reaction.commentId)) entities.push(['reaction', reaction.id]);
        return entities;
    }

    private async readNewFiles(): Promise<void> {
        const folder = this.folder();
        const generation = this.generation;
        let changed = false;
        if (await this.adapter.exists(folder)) {
            // Events: in every folder but the receipts' (and hidden ones).
            for (const sub of await this.listFolders(folder)) {
                const name = baseName(sub);
                if (name.startsWith('.') || name.startsWith(PURGED)) continue;
                const files = await this.listFiles(sub);
                // Gone or not listable this time (see listFiles): the other folders' events are still taken.
                if (!files) continue;
                const fresh = files.filter((file) => !this.seenFiles.has(file) && EVENT_FILE.test(baseName(file)));
                // A first load is every event file there is: read a few at a time (one by one is slow on Windows),
                // then take them in the order they were listed.
                const texts = await readEach(fresh, (file) => this.adapter.read(file));
                // The data folder changed meanwhile: what was read belongs to the old one.
                if (generation !== this.generation) return;
                fresh.forEach((file, index) => {
                    const text = texts[index];
                    // Unreadable for now; tried again on the next load.
                    if (text === null) return;
                    try {
                        const event = validEvent(JSON.parse(text));
                        // A file still being written (or half-synced) is read again next time.
                        if (!event) return;
                        this.seenFiles.add(file);
                        if (!this.events.has(event.id)) {
                            this.events.set(event.id, event);
                            changed = true;
                        }
                    } catch {
                        // Not JSON yet (half-written or half-synced); tried again on the next load.
                    }
                });
            }
        }
        // Receipts: listed every time, since Undo (here or on another computer) removes one. They are read in the
        // write queue, so a listing taken before a Delete permanently or an Undo made here cannot undo it.
        await this.queued(async () => {
            if (generation !== this.generation) return;
            if ((await this.readReceipts()) || changed) this.refold();
        });
    }

    /**
     * A folder's subfolders; none when it cannot be listed. Listing a folder looks at each entry after reading the
     * folder, so it fails when a file goes in between: a sync tool's temporary file renamed into place, say. That
     * file's going is a change the watcher reports, so the folder is listed again on the next load.
     */
    private async listFolders(folder: string): Promise<string[]> {
        try {
            return (await this.adapter.list(folder)).folders;
        } catch {
            return [];
        }
    }

    /** A folder's files; null when it cannot be listed (see listFolders). */
    private async listFiles(folder: string): Promise<string[] | null> {
        try {
            return (await this.adapter.list(folder)).files;
        } catch {
            return null;
        }
    }

    /** The receipts as their folders hold them now; whether that differs from what was known. */
    private async readReceipts(): Promise<boolean> {
        const receipts = new Map<string, DeletionReceipt>();
        const paths = new Map<string, string[]>();
        const folder = this.folder();
        let subfolders: string[] = [];
        try {
            if (await this.adapter.exists(folder)) subfolders = (await this.adapter.list(folder)).folders;
        } catch {
            // Not listable this time (see listFolders): the receipts known stay, until the next load lists them.
            return false;
        }
        for (const sub of subfolders.filter((path) => baseName(path).startsWith(PURGED))) {
            const files = await this.listFiles(sub);
            // A receipt missed here would show its comments again, so the receipts known stay until a full listing.
            if (!files) return false;
            for (const file of files) {
                const name = baseName(file);
                if (!EVENT_FILE.test(name)) continue;
                let receipt = receipts.get(name.slice(0, -5)) ?? this.receipts.get(name.slice(0, -5)) ?? null;
                if (!receipt) {
                    try {
                        receipt = validReceipt(JSON.parse(await this.adapter.read(file)), name);
                    } catch {
                        // Half-synced; read again next time.
                    }
                }
                if (!receipt) continue;
                receipts.set(receipt.id, receipt);
                paths.set(receipt.id, [...(paths.get(receipt.id) ?? []), file]);
            }
        }
        this.receiptPaths = paths;
        if (receipts.size === this.receipts.size && [...receipts.keys()].every((id) => this.receipts.has(id))) return false;
        this.receipts = receipts;
        return true;
    }

    private refold(): void {
        const hiddenBy = new Map<string, string>();
        for (const receipt of [...this.receipts.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))) {
            for (const [kind, id] of receipt.entities) {
                const key = `${kind}/${id}`;
                if (!hiddenBy.has(key)) hiddenBy.set(key, receipt.id);
            }
        }
        this.hiddenBy = hiddenBy;
        this.allRecords = foldEvents(this.events.values());
        // A thread written before its note was renamed, and synced after, goes where the note went.
        followMoves(this.allRecords);
        this.records = new Map([...this.allRecords].filter(([id]) => !hiddenBy.has(`comment/${id}`)));
        this.reactionRecords = new Map([...foldReactions(this.events.values())].filter(([id, record]) => !hiddenBy.has(`reaction/${id}`) && this.records.has(record.commentId)));
        // Requests are never in a receipt (readers that know only comments and reactions take receipts too): a hidden
        // comment's requests go with it.
        this.requestRecords = new Map([...foldRequests(this.events.values())].filter(([, record]) => this.records.has(record.commentId)));
        this.threadList = threadsOf(this.records);
        this.allThreadList = threadsOf(this.allRecords);
        this.notify();
    }

    /** Once every write queued so far has been made (or failed): what a listener leaving at unload waits for. */
    settled(): Promise<void> {
        return this.writes.then(() => undefined);
    }

    /**
     * Writes go one at a time, in order. Every `load()` ends in this queue too (it reads the receipts here), so work
     * in it must never wait for `load()`.
     */
    private queued<T>(work: () => Promise<T>): Promise<T> {
        const write = this.writes.then(work);
        this.writes = write.catch(() => {});
        return write;
    }

    /** Write one event and take it in, in its turn. */
    private append(entity: JournalEntity, entityId: string, actor: CommentActor, parents: string[], patch: Partial<CommentFields> & Partial<ReactionFields> & Partial<RequestFields>): Promise<void> {
        return this.queued(() => this.write(entity, entityId, actor, parents, patch));
    }

    /** Write one event and take it in; called from work already in the write queue. */
    private async write(entity: JournalEntity, entityId: string, actor: CommentActor, parents: string[], patch: Partial<CommentFields> & Partial<ReactionFields> & Partial<RequestFields>): Promise<void> {
        // Every author is a login (Orbit's rule): AlphainO's own three, or an agent's name.
        if (!ACTOR_LOGIN.test(actor)) throw new CommentError('Not a name a comment can be written under.');
        const at = this.now().toISOString();
        const event: CommentEvent = { schema: COMMENT_EVENT_SCHEMA, id: this.newId(), entity, entityId, actor, at, parents: [...parents], patch };
        const json = `${JSON.stringify(event)}\n`;
        if (new TextEncoder().encode(json).length > MAX_EVENT_BYTES) throw new CommentError('This comment is too long to keep.');
        const month = `${this.folder()}/${monthOf(at)}`;
        await this.ensureFolder(month);
        const path = `${month}/${event.id}.json`;
        await this.adapter.write(path, json);
        this.seenFiles.add(path);
        this.events.set(event.id, event);
        this.refold();
    }

    private async ensureFolder(folder: string): Promise<void> {
        const parts = folder.split('/');
        for (let i = 1; i <= parts.length; i += 1) {
            const path = parts.slice(0, i).join('/');
            if (!(await this.adapter.exists(path))) await this.adapter.mkdir(path);
        }
    }
}

/** A thread with at least one comment not deleted. */
export function isLive(thread: CommentThread): boolean {
    return !thread.root.deleted || thread.replies.some((reply) => !reply.deleted);
}

function checkedText(text: string): string {
    const trimmed = text.trim();
    if (!trimmed) throw new CommentError('A comment needs some text.');
    if (trimmed.length > MAX_COMMENT_CHARS) throw new CommentError(`A comment can be at most ${MAX_COMMENT_CHARS} characters long.`);
    return trimmed;
}
