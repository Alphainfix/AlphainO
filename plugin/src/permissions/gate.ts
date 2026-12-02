/**
 * The tools a question runs with, behind the permission rules (policy.ts), and the cards of the changes that wait for
 * the user.
 *
 * As in AlphainZ, a change that must be approved is a record stored with its answer (records.ts, `agent_actions` in
 * the conversation file): pending until the user applies or rejects it. Under Always ask the answer waits for the
 * decision and the tool resumes with it (react/utils/localApprovals.ts: the tool awaits a promise); under Always review
 * later the tool returns at once and the card waits. Proposals outlive their answers: a stopped answer leaves its card
 * waiting, and only the user's Reject declines one. After a restart, or on another computer the vault syncs to, the
 * stored records come back as cards (`adopt`), and Apply makes the change from there.
 *
 * Before a change is made: its record is read again from the conversation file, so a change another computer has
 * decided is not made again here; a claim (this computer, now) is stored first, so the other computer leaves it alone
 * meanwhile; and the change is checked against the vault (the plugin's `check`): found already there, it is recorded
 * as applied without writing; a whole-note rewrite of a note that changed since is refused with the reason on its card;
 * an edit whose text no longer matches fails with the tool's own reason, as AlphainZ's executor re-matches it.
 *
 * A card stores the arguments Apply makes it with (`cardArgs`): a comment meant for "the open note" names the note
 * open when it was proposed, and a new comment or reply carries the id it will be written with.
 */
import type { ToolDispatcher } from '@beaver/agent-llm/agentLoop';
import type { ToolSet } from '../agent/tools';
import { applyOperation } from '../edits/tool';
import { ONLINE_TOOLS, WRITE_TOOL_CATEGORY, rewriteRisk, ruleFor, type PermissionSettings, type WriteCategory } from './policy';
import { newerChange, type ChangeBase, type StoredChange } from './records';

export type ChangeState = 'pending' | 'applying' | 'applied' | 'rejected' | 'failed';

export interface ChangeRequest {
    id: string;
    threadId: string;
    runId: string;
    toolCallId: string;
    tool: string;
    category: WriteCategory;
    args: Record<string, unknown>;
    /** `ask`: asked while its answer ran. `review`: kept for review after the answer. */
    mode: 'ask' | 'review';
    /** Why it asks although its rule would apply it. */
    reason?: 'risky' | 'online';
    /** For a whole-note rewrite: how much of the note it drops and keeps. */
    rewrite?: { removed: number; kept: number };
    /** The note as it was when the change was proposed. */
    base?: ChangeBase;
    state: ChangeState;
    /** Why making it failed. */
    error?: string;
    /** Applied because it was found already in the vault (made on another computer). */
    found?: boolean;
    /** The computer that decided it. */
    decidedBy?: string;
    /** Shown on a card still waiting: another computer is making this change now. */
    notice?: 'claimed';
    createdAt: string;
    updatedAt: string;
}

/** A change as the gate proposes it. */
export type NewChange = Omit<ChangeRequest, 'state' | 'mode' | 'createdAt' | 'updatedAt'>;

/** What became of a change, for the tool that waited on it. */
export type ChangeOutcome =
    | { state: 'applied'; result: unknown; found?: boolean; elsewhere?: boolean }
    | { state: 'rejected'; elsewhere?: boolean }
    | { state: 'failed'; error: string; result?: unknown }
    /** The answer stopped (or the plugin unloaded) before a decision: the card waits on. */
    | { state: 'pending' };

/** How a change stands against the vault, just before it is made. */
export type ChangeCheck = { kind: 'ok' } | { kind: 'found'; result?: Record<string, unknown> } | { kind: 'conflict'; reason: string };

/** What the board needs from the plugin to keep its cards with their answers and make changes from them. */
export interface BoardHost {
    /** This computer's id. */
    device: string;
    /** Store records with their answer in the conversation file (merged with what the file holds). */
    persist(threadId: string, runId: string, records: StoredChange[]): Promise<void>;
    /** A record as the conversation file holds it now (another computer may have decided it). */
    stored(threadId: string, runId: string, id: string): Promise<StoredChange | null>;
    /** Make a change whose answer is no longer running (after a restart, on another computer). */
    execute(tool: string, args: Record<string, unknown>): Promise<unknown>;
    /** How the change stands against the vault now. */
    check(item: ChangeRequest): Promise<ChangeCheck>;
    /** The note as it is now, for the record of a change proposed on it. */
    snapshot(tool: string, args: Record<string, unknown>): Promise<ChangeBase | undefined>;
    now?(): Date;
}

/** The longest list of cards kept per chat in memory (the oldest decided ones go first). */
const MAX_PER_THREAD = 60;

/** How long another computer's claim on a change holds (its change is being made there). */
export const CLAIM_MS = 2 * 60 * 1000;

/** What the tools return to the model when writing is off. */
export const READ_ONLY_ERROR =
    'Writing is turned off (Settings → AlphainO → Permissions: Read only). Nothing was changed. Tell the user what you would change instead.';

function errorOf(result: unknown): string | null {
    return result && typeof result === 'object' && typeof (result as { error?: unknown }).error === 'string' ? (result as { error: string }).error : null;
}

function messageOf(thrown: unknown): string {
    return thrown instanceof Error ? thrown.message : String(thrown);
}

/**
 * The arguments a card is applied with. A comment the model put on "the open note" goes on the note open when it was
 * proposed (`base.path`): the card may be applied later, after a restart or on another computer, with another note
 * open. Applying the tool's own default then would put the comment elsewhere, and the check before Apply would look
 * at the wrong note.
 */
export function pinnedArgs(tool: string, args: Record<string, unknown>, base: ChangeBase | undefined): Record<string, unknown> {
    const named = typeof args.note_id === 'string' && args.note_id.trim() !== '';
    return tool === 'add_comment' && !named && base?.path ? { ...args, note_id: base.path } : { ...args };
}

/**
 * A new card's arguments: pinned to its note, and, for a new comment or reply, with the id that comment will have
 * (`new_comment_id`). The card applied here and on another computer then makes one comment, and the check before
 * Apply finds exactly the comment this card made, not another one with the same words.
 */
function cardArgs(tool: string, args: Record<string, unknown>, base: ChangeBase | undefined): Record<string, unknown> {
    const pinned = pinnedArgs(tool, args, base);
    return tool === 'add_comment' || tool === 'reply_to_comment' ? { ...pinned, new_comment_id: crypto.randomUUID() } : pinned;
}

const STATUS: Record<ChangeState, StoredChange['status']> = { pending: 'pending', applying: 'pending', applied: 'applied', rejected: 'rejected', failed: 'error' };

/** A card as its answer stores it. */
export function toStored(item: ChangeRequest, claim?: { device: string; at: string }): StoredChange {
    const result = item.state === 'applied' ? resultsOf.get(item.id) : undefined;
    return {
        id: item.id,
        run_id: item.runId,
        toolcall_id: item.toolCallId,
        action_type: item.tool,
        status: STATUS[item.state],
        proposed_data: { ...item.args },
        ...(result ? { result_data: result } : {}),
        ...(item.state === 'failed' && item.error ? { error_message: item.error } : {}),
        created_at: item.createdAt,
        updated_at: item.updatedAt,
        alphaino: {
            mode: item.mode,
            ...(item.reason ? { reason: item.reason } : {}),
            ...(item.rewrite ? { rewrite: item.rewrite } : {}),
            ...(item.base ? { base: item.base } : {}),
            ...(item.decidedBy ? { decided_by: item.decidedBy } : {}),
            ...(item.found ? { found: true } : {}),
            ...(claim ? { claim } : {}),
        },
    };
}

/** A stored record as a card; null for a record of a tool AlphainO does not make. */
export function fromStored(threadId: string, record: StoredChange): ChangeRequest | null {
    const category = WRITE_TOOL_CATEGORY[record.action_type];
    if (!category) return null;
    const own = record.alphaino ?? {};
    const state: ChangeState = record.status === 'error' ? 'failed' : record.status;
    return {
        id: record.id,
        threadId,
        runId: record.run_id,
        toolCallId: record.toolcall_id ?? '',
        tool: record.action_type,
        category,
        // A record stored before cards named their note gets it now, from the note open when it was proposed.
        args: pinnedArgs(record.action_type, record.proposed_data, own.base),
        mode: own.mode === 'ask' ? 'ask' : 'review',
        ...(own.reason ? { reason: own.reason } : {}),
        ...(own.rewrite ? { rewrite: own.rewrite } : {}),
        ...(own.base ? { base: own.base } : {}),
        state,
        ...(state === 'failed' && record.error_message ? { error: record.error_message } : {}),
        ...(own.found ? { found: true } : {}),
        ...(own.decided_by ? { decidedBy: own.decided_by } : {}),
        createdAt: record.created_at,
        updatedAt: record.updated_at,
    };
}

/** What an applied change's tool answered, kept for its record (by card id). */
const resultsOf = new Map<string, Record<string, unknown>>();

function outcomeOf(item: ChangeRequest, device: string | undefined): ChangeOutcome {
    const elsewhere = !!item.decidedBy && item.decidedBy !== device;
    if (item.state === 'applied') return { state: 'applied', result: resultsOf.get(item.id) ?? { ok: true }, ...(item.found ? { found: true } : {}), ...(elsewhere ? { elsewhere } : {}) };
    if (item.state === 'rejected') return { state: 'rejected', ...(elsewhere ? { elsewhere } : {}) };
    if (item.state === 'failed') return { state: 'failed', error: item.error ?? 'It could not be applied.' };
    return { state: 'pending' };
}

class ChangeBoard {
    private items: ChangeRequest[] = [];
    private readonly waiters = new Map<string, (outcome: ChangeOutcome) => void>();
    private readonly executors = new Map<string, () => Promise<unknown>>();
    private readonly listeners = new Set<() => void>();
    private host: BoardHost | null = null;

    /** Give the board its plugin; returns the disconnect. */
    connect(host: BoardHost): () => void {
        this.host = host;
        return () => {
            if (this.host === host) this.host = null;
        };
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private changed(): void {
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch {
                // A view that went away.
            }
        }
    }

    private now(): string {
        return (this.host?.now?.() ?? new Date()).toISOString();
    }

    /** This computer's id, once the plugin has connected. */
    device(): string | undefined {
        return this.host?.device;
    }

    list(threadId: string): ChangeRequest[] {
        return this.items.filter((item) => item.threadId === threadId);
    }

    private find(id: string): ChangeRequest | undefined {
        return this.items.find((item) => item.id === id);
    }

    /** Store a card's record with its answer. */
    private persist(item: ChangeRequest, claim?: { device: string; at: string }): Promise<void> {
        const host = this.host;
        if (!host) return Promise.resolve();
        return host.persist(item.threadId, item.runId, [toStored(item, claim)]).catch(() => undefined);
    }

    private add(item: ChangeRequest): void {
        this.items.push(item);
        const mine = this.items.filter((other) => other.threadId === item.threadId);
        if (mine.length > MAX_PER_THREAD) {
            const drop = mine.find((other) => other.state !== 'pending' && other.state !== 'applying');
            if (drop) this.items = this.items.filter((other) => other !== drop);
        }
        this.changed();
        void this.persist(item);
    }

    private update(id: string, patch: Partial<ChangeRequest>): ChangeRequest | undefined {
        let next: ChangeRequest | undefined;
        this.items = this.items.map((item) => (item.id === id ? (next = { ...item, ...patch }) : item));
        this.changed();
        return next;
    }

    /** The note as it is now, for a change proposed on it. */
    snapshot(tool: string, args: Record<string, unknown>): Promise<ChangeBase | undefined> {
        return this.host ? this.host.snapshot(tool, args).catch(() => undefined) : Promise.resolve(undefined);
    }

    /** Show a change on a card and wait for the user's decision; a stopped answer leaves the card waiting. */
    ask(change: NewChange, execute: () => Promise<unknown>): Promise<ChangeOutcome> {
        const now = this.now();
        return new Promise<ChangeOutcome>((resolve) => {
            this.waiters.set(change.id, resolve);
            this.executors.set(change.id, execute);
            this.add({ ...change, mode: 'ask', state: 'pending', createdAt: now, updatedAt: now });
        });
    }

    /** Keep a change for review after the answer; Apply makes it with `execute`. */
    keep(change: NewChange, execute: () => Promise<unknown>): void {
        const now = this.now();
        this.executors.set(change.id, execute);
        this.add({ ...change, mode: 'review', state: 'pending', createdAt: now, updatedAt: now });
    }

    /** End a card with what became of it: stored, and handed to the tool still waiting on it. */
    private finish(id: string, outcome: Exclude<ChangeOutcome, { state: 'pending' }>, options: { store?: boolean } = {}): void {
        const host = this.host;
        if (outcome.state === 'applied' && outcome.result && typeof outcome.result === 'object') resultsOf.set(id, outcome.result as Record<string, unknown>);
        const next = this.update(id, {
            state: outcome.state,
            error: outcome.state === 'failed' ? outcome.error : undefined,
            found: outcome.state === 'applied' && outcome.found ? true : undefined,
            decidedBy: host?.device,
            notice: undefined,
            updatedAt: this.now(),
        });
        if (next && options.store !== false) void this.persist(next);
        this.executors.delete(id);
        const waiter = this.waiters.get(id);
        this.waiters.delete(id);
        waiter?.(outcome);
    }

    /** A decision another computer made, read from the conversation file: the card follows it, nothing is made. */
    private follow(id: string, record: StoredChange): void {
        const theirs = fromStored(this.find(id)?.threadId ?? '', record);
        if (!theirs || theirs.state === 'pending') return;
        if (record.result_data) resultsOf.set(id, record.result_data);
        this.update(id, { state: theirs.state, error: theirs.error, found: theirs.found, decidedBy: theirs.decidedBy, notice: undefined, updatedAt: theirs.updatedAt });
        this.executors.delete(id);
        const item = this.find(id);
        const waiter = this.waiters.get(id);
        this.waiters.delete(id);
        if (item) waiter?.(outcomeOf(item, this.host?.device));
    }

    /**
     * The records stored with a chat's answers (after a restart, or written on another computer): cards for the ones
     * not on the board, and the decisions made elsewhere for the ones still waiting here.
     */
    adopt(threadId: string, records: readonly StoredChange[]): void {
        let changed = false;
        for (const record of records) {
            const current = this.find(record.id);
            if (!current) {
                const card = fromStored(threadId, record);
                if (card) {
                    if (record.result_data) resultsOf.set(card.id, record.result_data);
                    this.items.push(card);
                    changed = true;
                }
                continue;
            }
            // A decision stored since (on another computer): the card follows it, and an applied change outranks a
            // rejection or a failure here (it is in the vault).
            if (current.state === 'applying' || record.status === 'pending' || record.status === STATUS[current.state]) continue;
            if (newerChange(toStored(current), record) === record) this.follow(record.id, record);
        }
        if (changed) this.changed();
    }

    /** The user's Apply or Reject. */
    async decide(id: string, approved: boolean): Promise<void> {
        const item = this.find(id);
        if (!item || item.state !== 'pending') return;
        const host = this.host;
        this.update(id, { state: 'applying', notice: undefined });
        try {
            // Decided on another computer meanwhile: follow that, make nothing.
            const stored = host ? await host.stored(item.threadId, item.runId, id).catch(() => null) : null;
            if (stored && stored.status !== 'pending') {
                this.follow(id, stored);
                return;
            }
            if (!approved) {
                this.finish(id, { state: 'rejected' });
                return;
            }
            const claim = stored?.alphaino?.claim;
            if (host && claim && claim.device !== host.device && Date.now() - Date.parse(claim.at) < CLAIM_MS) {
                this.update(id, { state: 'pending', notice: 'claimed' });
                return;
            }
            const current = this.find(id) ?? item;
            if (host) await this.persist(current, { device: host.device, at: this.now() });
            const check = host ? await host.check(current).catch((): ChangeCheck => ({ kind: 'ok' })) : ({ kind: 'ok' } as ChangeCheck);
            if (check.kind === 'found') {
                this.finish(id, { state: 'applied', result: check.result ?? { ok: true }, found: true });
                return;
            }
            if (check.kind === 'conflict') {
                this.finish(id, { state: 'failed', error: check.reason });
                return;
            }
            const execute = this.executors.get(id) ?? (host ? () => host.execute(current.tool, current.args) : null);
            if (!execute) {
                this.update(id, { state: 'pending' });
                return;
            }
            const result = await execute();
            const error = errorOf(result);
            this.finish(id, error ? { state: 'failed', error, result } : { state: 'applied', result });
        } catch (thrown) {
            this.finish(id, { state: 'failed', error: messageOf(thrown) });
        }
    }

    /** An answer was stopped: the cards it waits on stay, kept for review; the tool hears that nothing was decided. */
    stopRun(runId: string): void {
        for (const item of this.items) {
            if (item.runId !== runId || item.state !== 'pending' || item.mode !== 'ask') continue;
            const waiter = this.waiters.get(item.id);
            this.waiters.delete(item.id);
            const next = this.update(item.id, { mode: 'review', updatedAt: this.now() });
            if (next) void this.persist(next);
            waiter?.({ state: 'pending' });
        }
    }

    /** The plugin unloads: the tools still waiting hear that nothing was decided; the records stay in the files. */
    clear(): void {
        const waiting = [...this.waiters.values()];
        this.waiters.clear();
        this.executors.clear();
        this.items = [];
        resultsOf.clear();
        for (const waiter of waiting) waiter({ state: 'pending' });
        this.changed();
    }
}

/** The cards of every chat, while Obsidian runs. */
export const changeBoard = new ChangeBoard();

export interface GateOptions {
    /** The permission settings, read at every call. */
    settings: () => PermissionSettings;
    /** The chat and answer the cards go into; without them a change that must be asked about is refused. */
    place?: { threadId: string; runId: string };
    /** Stops the answer: a card still waiting is then kept for review. */
    signal?: AbortSignal;
    /** A note's text, by the id the tools take, for the check on whole-note rewrites. */
    readNote?: (noteId: string) => Promise<string | null>;
    /** A fresh id for a card. */
    newId?: () => string;
}

/**
 * The tool set with its writing tools behind the rules: left out while Read only, asked about, applied, or kept for
 * review after the answer.
 */
export function gateTools(set: ToolSet, options: GateOptions): ToolSet {
    const level = options.settings().level;
    const schemas = level === 'read_only' ? set.schemas.filter((schema) => !(schema.name in WRITE_TOOL_CATEGORY)) : set.schemas;
    // Whether this answer has brought in text from the internet: from then on every change asks.
    let online = false;
    const place = options.place;
    if (place && options.signal) {
        const stop = () => changeBoard.stopRun(place.runId);
        if (options.signal.aborted) stop();
        else options.signal.addEventListener('abort', stop, { once: true });
    }
    const newId = options.newId ?? (() => crypto.randomUUID());
    const dispatch: ToolDispatcher = async (name, args, context) => {
        if (ONLINE_TOOLS.has(name)) online = true;
        const category = WRITE_TOOL_CATEGORY[name];
        if (!category) return set.dispatch(name, args, context);
        let rule = ruleFor(options.settings(), category);
        if (rule === 'off') return { error: READ_ONLY_ERROR };
        let reason: ChangeRequest['reason'];
        let rewrite: ChangeRequest['rewrite'];
        if (name === 'edit_note' && options.readNote && (rule === 'always_apply' || args.operation === 'rewrite')) {
            // The note as the edit would leave it, whatever the operation: a replacement whose old text is most of the
            // note drops as much as a rewrite does.
            const old = await options.readNote(typeof args.note_id === 'string' ? args.note_id : '').catch(() => null);
            const next = old === null ? null : applyOperation(old, args);
            if (old !== null && next && 'text' in next) {
                const risk = rewriteRisk(old, next.text);
                // The card's own numbers are for a whole-note rewrite, which its wording assumes.
                if (args.operation === 'rewrite') rewrite = { removed: risk.removed, kept: risk.kept };
                if (risk.risky && rule === 'always_apply') {
                    rule = 'always_ask';
                    reason = 'risky';
                }
            }
        }
        if (online && rule === 'always_apply') {
            rule = 'always_ask';
            reason = 'online';
        }
        if (rule === 'always_apply') return set.dispatch(name, args, context);
        if (!place || options.signal?.aborted) {
            return { error: 'This change needs the user’s approval, and there is no chat to ask in. Nothing was changed.' };
        }
        const base = await changeBoard.snapshot(name, args);
        // What the card stores is what Apply makes, here or (from the stored record) after a restart or elsewhere.
        const applied = cardArgs(name, args, base);
        const change: NewChange = {
            id: newId(),
            threadId: place.threadId,
            runId: place.runId,
            toolCallId: context.toolCallId,
            tool: name,
            category,
            args: applied,
            ...(reason ? { reason } : {}),
            ...(rewrite ? { rewrite } : {}),
            ...(base ? { base } : {}),
        };
        const execute = () => set.dispatch(name, applied, context);
        if (rule === 'continue_without_applying') {
            changeBoard.keep(change, execute);
            return {
                ok: true,
                kept_for_review: true,
                message: 'Not made yet: the change waits for the user to review after your answer, where they apply or reject it. Say briefly what you proposed.',
            };
        }
        const outcome = await changeBoard.ask(change, execute);
        switch (outcome.state) {
            case 'applied':
                if (outcome.found) return { ok: true, message: 'This change was already in the vault (made on another computer); nothing was written again.' };
                if (outcome.elsewhere) return { ok: true, message: 'The user applied this change on another computer.' };
                return outcome.result;
            case 'failed':
                return outcome.result ?? { error: outcome.error };
            case 'rejected':
                return outcome.elsewhere
                    ? { ok: false, rejected: true, message: 'The user rejected this change on another computer. Nothing was changed.' }
                    : { ok: false, rejected: true, message: 'The user rejected this change. Nothing was changed; do not try it another way unless they ask.' };
            default:
                return { ok: false, waiting: true, message: 'The answer stopped before the user decided. The change waits on its card; nothing has been changed yet.' };
        }
    };
    return { schemas, dispatch };
}
