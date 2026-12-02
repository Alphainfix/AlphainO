/**
 * Conversations as files in the vault: one JSON file per conversation in
 * `<data folder>/conversations/<id>.json`.
 *
 * The file is AlphainZ's conversation format (`alphainz.conversation`,
 * version 1): the thread, the runs as stored, and a readable transcript. The
 * folder is AlphainO's own, so the two plugins' conversations do not mix, but
 * either can read the other's files. The vault syncs the folder; a file a sync
 * client duplicated on a conflict ("<id> 2.json") is ignored.
 */
import type { AgentRun } from '@beaver/agent-core/agents/types';
import type { ThreadCompaction } from '@beaver/agent-llm/threadCompaction';
import { answerText } from '../agent/runTurn';
import { attachedNotesOf, openNoteOf, quoteOf } from '../agent/quote';
import { changesOf, mergeChanges, withChanges, type StoredChange } from '../permissions/records';

export const CONVERSATION_FORMAT = 'alphainz.conversation';
export const CONVERSATION_VERSION = 1;

export interface ConversationFile {
    format: typeof CONVERSATION_FORMAT;
    version: number;
    generator: { name: string; version: string };
    thread: {
        id: string;
        name: string;
        createdAt: string;
        updatedAt: string;
        archivedAt: string | null;
        compaction: ThreadCompaction | null;
    };
    /** The transcript in chat-completions form: the readable half. */
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    /** The runs as stored, lossless. */
    runs: AgentRun[];
    exportedBy: string;
    exportedAt: string;
}

export interface Conversation {
    id: string;
    name: string;
    createdAt: string;
    updatedAt: string;
    /** When it was moved to the archive (deleted, restorable), or null. */
    archivedAt?: string | null;
    /**
     * The rolling summary the model reads instead of the oldest exchanges (AlphainZ's thread compaction,
     * `src/agent/compaction.ts`), or null. The runs themselves are never changed by it.
     */
    compaction?: ThreadCompaction | null;
    runs: AgentRun[];
}

export interface ConversationSummary {
    id: string;
    name: string;
    updatedAt: string;
    archivedAt: string | null;
    /** The questions and answers, lowercased and capped, for the history's search. */
    searchText: string;
    /**
     * The notes (and PDFs) its questions were about: open in the editor when
     * asked, attached, or holding the selected passage. AlphainZ's "chats about
     * this paper" counts the same things (`itemLinksForRun`).
     */
    notes: string[];
}

/** Every note a conversation's questions carried, each once. */
export function notesOf(conversation: Pick<Conversation, 'runs'>): string[] {
    const notes = new Set<string>();
    for (const run of conversation.runs) {
        const open = openNoteOf(run.user_prompt);
        if (open) notes.add(open);
        for (const path of attachedNotesOf(run.user_prompt)) notes.add(path);
        const quote = quoteOf(run.user_prompt);
        if (quote?.path) notes.add(quote.path);
    }
    return [...notes];
}

/** How much of a conversation's text the history search reads. */
const SEARCH_TEXT_CHARS = 60_000;

function searchTextOf(conversation: Conversation): string {
    return transcript(conversation.runs)
        .map((message) => message.content)
        .join('\n')
        .slice(0, SEARCH_TEXT_CHARS)
        .toLowerCase();
}

/** The slice of Obsidian's DataAdapter the store uses. */
export interface FileAdapter {
    exists(path: string): Promise<boolean>;
    mkdir(path: string): Promise<void>;
    read(path: string): Promise<string>;
    write(path: string, data: string): Promise<void>;
    remove(path: string): Promise<void>;
    list(path: string): Promise<{ files: string[]; folders: string[] }>;
    /** When the file last changed, to reuse what was read from it. */
    stat?(path: string): Promise<{ mtime: number; size: number } | null>;
}

/** A conversation file's name: the conversation id, a UUID. */
const FILE_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;

export function transcript(runs: AgentRun[]): ConversationFile['messages'] {
    const out: ConversationFile['messages'] = [];
    for (const run of runs) {
        out.push({ role: 'user', content: run.user_prompt?.content ?? '' });
        const answer = answerText(run);
        if (answer) out.push({ role: 'assistant', content: answer });
    }
    return out;
}

export function toFile(conversation: Conversation, generatorVersion: string, deviceId: string, now: Date): ConversationFile {
    return {
        format: CONVERSATION_FORMAT,
        version: CONVERSATION_VERSION,
        generator: { name: 'AlphainO', version: generatorVersion },
        thread: {
            id: conversation.id,
            name: conversation.name,
            createdAt: conversation.createdAt,
            updatedAt: conversation.updatedAt,
            archivedAt: conversation.archivedAt ?? null,
            compaction: conversation.compaction ?? null,
        },
        messages: transcript(conversation.runs),
        runs: conversation.runs,
        exportedBy: deviceId,
        exportedAt: now.toISOString(),
    };
}

/** The longest summary a file may carry: past it, the rest is cut (AlphainZ's database reads a record the same way). */
const MAX_STORED_SUMMARY_CHARS = 4000;

/**
 * A stored summary record, as AlphainZ's database reads one. The file may come from another computer or from
 * AlphainZ, so an oversized summary is cut and a count that is not one reads as 1; anything unusable reads as no
 * summary, and a request then replays the plain window instead of failing over a summary.
 */
export function compactionOf(raw: unknown): ThreadCompaction | null {
    if (!raw || typeof raw !== 'object') return null;
    const record = raw as Record<string, unknown>;
    if (typeof record.summary !== 'string' || !record.summary.trim() || typeof record.throughRunId !== 'string') return null;
    const count = record.runCount;
    return {
        summary: record.summary.length > MAX_STORED_SUMMARY_CHARS ? `${record.summary.slice(0, MAX_STORED_SUMMARY_CHARS)}…` : record.summary,
        throughRunId: record.throughRunId,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
        runCount: typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 1,
    };
}

/** A conversation read back from a file, or null when the file is not one this version can read. */
export function fromFile(text: string): Conversation | null {
    let parsed: any;
    try {
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    if (parsed?.format !== CONVERSATION_FORMAT) return null;
    if (typeof parsed.version !== 'number' || parsed.version > CONVERSATION_VERSION) return null;
    const thread = parsed.thread;
    if (!thread || typeof thread.id !== 'string' || !Array.isArray(parsed.runs)) return null;
    return {
        id: thread.id,
        name: typeof thread.name === 'string' ? thread.name : '',
        createdAt: String(thread.createdAt ?? ''),
        updatedAt: String(thread.updatedAt ?? thread.createdAt ?? ''),
        archivedAt: typeof thread.archivedAt === 'string' && thread.archivedAt ? thread.archivedAt : null,
        compaction: compactionOf(thread.compaction),
        runs: parsed.runs as AgentRun[],
    };
}

function waitingKey(id: string, runId: string): string {
    return `${id}\u0000${runId}`;
}

export class ConversationStore {
    constructor(
        private readonly adapter: FileAdapter,
        private readonly dataFolder: () => string,
        private readonly generatorVersion: string,
        private readonly deviceId: string,
    ) {}

    folder(): string {
        return `${this.dataFolder()}/conversations`;
    }

    private path(id: string): string {
        return `${this.folder()}/${id}.json`;
    }

    private async ensureFolder(): Promise<void> {
        const parts = this.folder().split('/');
        for (let i = 1; i <= parts.length; i += 1) {
            const path = parts.slice(0, i).join('/');
            if (!(await this.adapter.exists(path))) await this.adapter.mkdir(path);
        }
    }

    /** Every readable conversation, most recently updated first. */
    /** What was read from each file, while it has not changed since. */
    private readonly summaries = new Map<string, { mtime: number; size: number; summary: ConversationSummary }>();

    /** Every readable conversation (archived ones too, marked), most recently updated first. */
    async list(): Promise<ConversationSummary[]> {
        if (!(await this.adapter.exists(this.folder()))) return [];
        const { files } = await this.adapter.list(this.folder());
        const out: ConversationSummary[] = [];
        for (const file of files) {
            const name = file.split('/').pop() ?? '';
            if (!FILE_NAME.test(name)) continue;
            try {
                const stat = (await this.adapter.stat?.(file)) ?? null;
                const cached = this.summaries.get(file);
                if (stat && cached && cached.mtime === stat.mtime && cached.size === stat.size) {
                    out.push(cached.summary);
                    continue;
                }
                const conversation = fromFile(await this.adapter.read(file));
                if (!conversation) continue;
                const summary = {
                    id: conversation.id,
                    name: conversation.name,
                    updatedAt: conversation.updatedAt,
                    archivedAt: conversation.archivedAt ?? null,
                    searchText: searchTextOf(conversation),
                    notes: notesOf(conversation),
                };
                if (stat) this.summaries.set(file, { mtime: stat.mtime, size: stat.size, summary });
                out.push(summary);
            } catch {
                // Unreadable for now (a sync client still downloading it): skip.
            }
        }
        return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

    /**
     * Writes to each conversation's file, one after another: an answer's saves while it streams, a rename, a
     * summary stored after the answer. A change made from what the file holds (`update`) then reads it after every
     * write asked for before it, never in the middle of one.
     */
    private readonly queues = new Map<string, Promise<unknown>>();

    private queued<T>(id: string, task: () => Promise<T>): Promise<T> {
        const done = (this.queues.get(id) ?? Promise.resolve()).then(task, task);
        const tail = done.catch(() => {});
        this.queues.set(id, tail);
        void tail.then(() => {
            if (this.queues.get(id) === tail) this.queues.delete(id);
        });
        return done;
    }

    /**
     * Change a conversation as its file holds it, after the writes already asked for. `change` returns the
     * conversation to write, or null to leave the file as it is. Resolves to what was written, or null.
     */
    update(id: string, change: (current: Conversation) => Conversation | null, now = new Date()): Promise<Conversation | null> {
        return this.queued(id, async () => {
            const current = await this.load(id);
            const next = current ? change(current) : null;
            if (next) await this.write(next, now);
            return next;
        });
    }

    /** Move a conversation to the archive (AlphainZ's delete): it stays restorable. */
    async archive(id: string, now = new Date()): Promise<void> {
        await this.update(id, (conversation) => ({ ...conversation, archivedAt: now.toISOString() }), now);
    }

    /** Bring a conversation back from the archive. */
    async restore(id: string, now = new Date()): Promise<void> {
        await this.update(id, (conversation) => ({ ...conversation, archivedAt: null }), now);
    }

    async rename(id: string, name: string, now = new Date()): Promise<void> {
        await this.update(id, (conversation) => ({ ...conversation, name: name.trim() }), now);
    }

    /**
     * Store a conversation's summary, or none. With `onlyIfStill`, only while the summary the file has is still
     * that one (compared by when it was written): a summary discarded while a new one was being written stays
     * discarded, as AlphainZ re-reads before storing. Resolves to whether it was stored.
     */
    async setCompaction(id: string, record: ThreadCompaction | null, onlyIfStill?: ThreadCompaction | null): Promise<boolean> {
        const written = await this.update(id, (conversation) =>
            onlyIfStill !== undefined && (conversation.compaction?.createdAt ?? null) !== (onlyIfStill?.createdAt ?? null)
                ? null
                : { ...conversation, compaction: record },
        );
        return written !== null;
    }

    async load(id: string): Promise<Conversation | null> {
        const path = this.path(id);
        if (!(await this.adapter.exists(path))) return null;
        return fromFile(await this.adapter.read(path));
    }

    /** A conversation as its file holds it once the writes already asked for are done (never in the middle of one). */
    current(id: string): Promise<Conversation | null> {
        return this.queued(id, () => this.load(id));
    }

    /**
     * Write a whole conversation: its name, runs and archive state as given. Its summary stays what the file holds,
     * read in turn with the other writes: only `setCompaction` changes it, so a copy of the chat made before a summary
     * was stored or discarded (an answer's saves, a view that was closed meanwhile) cannot write the old one back.
     * Likewise each run keeps the changes stored with it (`agent_actions`, src/permissions/records.ts), merged with any
     * the copy carries: only `setRunChanges` changes them.
     */
    save(conversation: Conversation, now = new Date()): Promise<void> {
        return this.queued(conversation.id, async () => {
            const stored = await this.load(conversation.id).catch(() => null);
            const runs = conversation.runs.map((run) => {
                const held = stored?.runs.find((other) => other.id === run.id);
                let changes = mergeChanges(changesOf(held), changesOf(run));
                const key = waitingKey(conversation.id, run.id);
                const waiting = this.waitingChanges.get(key);
                if (waiting) {
                    changes = mergeChanges(changes, waiting);
                    this.waitingChanges.delete(key);
                }
                return changes.length > 0 || changesOf(run).length > 0 ? withChanges(run, changes) : run;
            });
            await this.write(stored ? { ...conversation, runs, compaction: stored.compaction ?? null } : { ...conversation, runs }, now);
        });
    }

    /** Records stored for a run its file does not hold yet (an answer not saved yet): written with its first save. */
    private readonly waitingChanges = new Map<string, StoredChange[]>();

    /**
     * Store a run's changes (the cards of src/permissions) in the conversation file, merged with the ones it holds
     * (`mergeChanges`: a decision over a pending record, an applied change over anything else, else the later copy).
     * The conversation's own times are left as they are: a decision on a card does not move the chat up the history.
     */
    setRunChanges(id: string, runId: string, changes: readonly StoredChange[]): Promise<void> {
        return this.queued(id, async () => {
            const current = await this.load(id).catch(() => null);
            if (!current || !current.runs.some((run) => run.id === runId)) {
                const key = waitingKey(id, runId);
                this.waitingChanges.set(key, mergeChanges(this.waitingChanges.get(key) ?? [], changes));
                return;
            }
            const runs = current.runs.map((run) => (run.id === runId ? withChanges(run, mergeChanges(changesOf(run), changes)) : run));
            await this.write({ ...current, runs }, new Date());
        });
    }

    /** One stored change as the conversation file holds it now, after the writes already asked for. */
    storedChange(id: string, runId: string, changeId: string): Promise<StoredChange | null> {
        return this.queued(id, async () => {
            const current = await this.load(id).catch(() => null);
            const run = current?.runs.find((other) => other.id === runId);
            const fromFile = changesOf(run).find((change) => change.id === changeId) ?? null;
            const waiting = (this.waitingChanges.get(waitingKey(id, runId)) ?? []).find((change) => change.id === changeId) ?? null;
            return fromFile && waiting ? mergeChanges([fromFile], [waiting])[0] : fromFile ?? waiting;
        });
    }

    private async write(conversation: Conversation, now: Date): Promise<void> {
        await this.ensureFolder();
        const file = toFile(conversation, this.generatorVersion, this.deviceId, now);
        await this.adapter.write(this.path(conversation.id), `${JSON.stringify(file, null, 2)}\n`);
    }

    /** Delete a conversation for good (its file, which the vault's sync then removes everywhere), after its pending writes. */
    remove(id: string): Promise<void> {
        return this.queued(id, async () => {
            const path = this.path(id);
            this.summaries.delete(path);
            if (await this.adapter.exists(path)) await this.adapter.remove(path);
        });
    }
}
