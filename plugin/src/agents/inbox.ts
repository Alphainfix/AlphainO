/**
 * Asking an agent in a comment.
 *
 * "@name" in a comment the user writes on this computer is delivered at once to
 * that agent's inbox (the protocol wechat-clawbot serves at
 * `/plugins/clawbot/inbox`), which works on it on its own schedule and answers
 * in the thread. Replying to a comment of the agent's asks it again.
 *
 * Only what the user does here is sent: a comment that arrives from another
 * computer through sync is never sent from this one, so a shared vault cannot
 * make this computer hand someone else's comment to an agent. Withdrawing
 * (deleting a comment, resolving its thread) is sent for whatever the agent was
 * given, wherever it was written.
 *
 * The agents, their addresses and the outbox are kept on this computer (local
 * storage); tokens are in Obsidian's secret storage. States follow A2A's task
 * states: submitted, working, input-required, completed, failed, rejected,
 * canceled.
 */
import type { CommentRecord, CommentThread } from '../comments/journal';
import { addresseesOf, bodyAskLogin, mentionedLogins, withoutMentions } from './asks';

export { mentionedLogins };

/** A2A's task states, as the inbox reports them, plus `unknown` for an id it does not have. */
export type InboxState = 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'rejected' | 'canceled' | 'unknown';
const FINAL_STATES = new Set<InboxState>(['completed', 'failed', 'rejected', 'canceled']);
const STATES = new Set<string>(['submitted', 'working', 'input-required', 'completed', 'failed', 'rejected', 'canceled', 'unknown']);

export interface AgentConfig {
    /** Typed after @, and the author name its replies are written under (Orbit's login rule). */
    login: string;
    /** Shown for its replies and in the @ menu; the login when empty. */
    name: string;
    /** Its inbox on this computer (push). */
    url: string;
    enabled: boolean;
    /**
     * `push`: an @ goes at once to its inbox (`url`, a token in secret storage). `connect`: it connects to AlphainO's
     * MCP server under its name and takes what asks it (asks.ts); nothing is sent.
     */
    mode: 'push' | 'connect';
}

export interface InboxItem {
    id: string;
    state: InboxState;
    /** For `submitted`: not before this time ("later" on the agent's board). */
    until?: string;
    /** The agent's next round. */
    next?: string;
    result?: string;
    updatedAt?: string;
}

export interface InboxPost {
    id: string;
    source: 'alphaino';
    agent: string;
    text: string;
    title?: string;
    /**
     * `place: 'body'`: asked from the note's text ("@name" typed in it, src/comments/bodyAsks.ts), on the line `line`
     * (1-based, when the ask was typed); `quote` is that @ and the rest of its line.
     */
    context?: { note?: string; quote?: string; thread?: Array<{ actor: string; text: string; at: string }>; place?: 'body'; line?: number };
    reply?: { kind: 'alphaino-comment'; vault: string; dataFolder: string; thread: string; parent: string };
    group?: string;
    at?: string;
    device?: string;
    cancel?: true;
}

/** Why the last send did not go through. */
export type SendProblem = 'unreachable' | 'token' | 'no-token' | 'off' | 'name' | 'refused';

interface OutboxEntry {
    agent: string;
    /** The comment's id, and the item's id at the agent. */
    id: string;
    thread: string;
    body: InboxPost;
    /** The body has not been taken yet. */
    pending: boolean;
    /** Withdraw at this time (a deletion waits out its Undo first). */
    withdrawAt?: number;
    /** The agent was told (or never had it). */
    withdrawn?: boolean;
    tries: number;
    nextAt: number;
    problem?: SendProblem;
    detail?: string;
    item?: InboxItem;
    /** When the agent last told this computer the item's state. */
    checkedAt?: number;
    /** Whether the body still had to be sent when a withdrawal took its place (an Undo goes back to that). */
    wasPending?: boolean;
    createdAt: number;
    doneAt?: number;
}

/** What a comment's row shows for one agent. */
export interface AgentStatus {
    agent: string;
    name: string;
    kind: 'sending' | 'retrying' | 'problem' | 'withdrawing' | InboxState;
    problem?: SendProblem;
    /** When the next try is, for `retrying`; the agent's next round or `until`, for `submitted`. */
    at?: string;
    detail?: string;
}

/** The comments, as the outbox needs them. */
export interface InboxComments {
    record(id: string): CommentRecord | null;
    anyRecord(id: string): CommentRecord | null;
    thread(id: string): CommentThread | null;
}

/** One of the user's own changes to the comments, made on this computer. */
export type LocalCommentChange =
    | { actor: string; kind: 'thread' | 'reply' | 'edit' | 'undo' | 'delete' | 'purge'; id: string }
    | { actor: string; kind: 'resolve'; threadId: string; resolved: boolean };

export interface FetchLike {
    (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<{ status: number; json(): Promise<unknown> }>;
}

export interface AgentInboxDeps {
    agents(): AgentConfig[];
    token(login: string): string;
    loadOutbox(): unknown;
    saveOutbox(value: unknown): void;
    fetch: FetchLike;
    comments: InboxComments;
    vault(): string;
    dataFolder(): string;
    device(): string;
    /** The line an ask typed in a note was on (src/comments/bodyAsks.ts), for one written on this computer a moment ago. */
    bodyAskLine?(threadId: string): number | undefined;
    now?(): number;
    log?(message: string): void;
}

export const AGENTS_KEY = 'alphaino-agents';
export const OUTBOX_KEY = 'alphaino-agent-outbox';
/** `false` in local storage: "@name" typed in a note does not ask (Settings → Agents; on by default). */
export const BODY_ASKS_KEY = 'alphaino-body-asks';
/** The path wechat-clawbot serves its inbox at, added to an address given without one. */
export const CLAWBOT_INBOX_PATH = '/plugins/clawbot/inbox';
/** Orbit's login rule (journal.ts), which an agent's name after @ follows. */
export const AGENT_LOGIN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
/** The authors AlphainO writes as itself; never an agent's name. */
export const RESERVED_LOGINS = new Set(['user', 'alphaino', 'claude']);

/**
 * Whether a name is taken by AlphainO itself for an agent of this kind: 'user' and 'alphaino' always; 'claude' (what an
 * MCP client that gives no name writes as) only for an agent AlphainO sends to, since a Claude that connects under
 * the name `claude` is that same Claude, and replies to its comments ask it.
 */
export function reservedLogin(login: string, mode: AgentConfig['mode']): boolean {
    return RESERVED_LOGINS.has(login) && !(mode === 'connect' && login === 'claude');
}
/** A deleted comment is withdrawn once its Undo has run out (UNDO_MS is 8 s). */
export const WITHDRAW_GRACE_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const RETRY_STEPS_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000];
const OFF_RETRY_MS = 30 * 60_000;
const REFRESH_EVERY_MS = 5 * 60_000;
/** An answer on screen newer than the state shown is looked up after this. */
const ANSWER_LOOKUP_MS = 2_000;
const KEEP_FINISHED_MS = 30 * 24 * 3600_000;
const MAX_ENTRIES = 500;
const MAX_IDS_PER_CHECK = 100;
const CONTEXT_CHARS = 20_000;
const TITLE_CHARS = 40;

/** The secret-storage name of an agent's token. */
export function agentTokenSecret(login: string): string {
    return `alphaino-agent-${login}`;
}

/** An address as typed, made into the inbox's URL; null when it is not an http(s) address. */
export function inboxUrl(address: string): string | null {
    const text = address.trim();
    if (!text) return null;
    let url: URL;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (url.pathname === '' || url.pathname === '/') url.pathname = CLAWBOT_INBOX_PATH;
    url.search = '';
    url.hash = '';
    return url.toString();
}

/** The agents as stored, kept to the ones that can be addressed (a login once, not one of AlphainO's own). */
export function normalizeAgents(value: unknown): AgentConfig[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const agents: AgentConfig[] = [];
    for (const raw of value) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = raw as Partial<AgentConfig>;
        const login = typeof entry.login === 'string' ? entry.login.trim().toLowerCase() : '';
        const mode = entry.mode === 'connect' ? 'connect' : 'push';
        if (!AGENT_LOGIN.test(login) || reservedLogin(login, mode) || seen.has(login)) continue;
        seen.add(login);
        agents.push({
            login,
            name: typeof entry.name === 'string' ? entry.name.trim().slice(0, 60) : '',
            url: typeof entry.url === 'string' ? entry.url.trim() : '',
            enabled: entry.enabled !== false,
            mode,
        });
    }
    return agents;
}

/** A short title for the agent's board: the note's name and the start of the ask. */
export function itemTitle(notePath: string, text: string): string {
    const note = notePath.split('/').pop()?.replace(/\.md$/i, '') ?? '';
    let ask = withoutMentions(text).replace(/\s+/g, ' ').trim();
    if ([...ask].length > TITLE_CHARS) ask = `${[...ask].slice(0, TITLE_CHARS).join('')}…`;
    return note && ask ? `${note}: ${ask}` : note || ask || '…';
}

function isFinal(entry: OutboxEntry): boolean {
    return entry.withdrawn === true || (!!entry.item && FINAL_STATES.has(entry.item.state));
}

function entryKey(agent: string, id: string): string {
    return `${agent}\u0000${id}`;
}

function liveComments(thread: CommentThread): CommentRecord[] {
    return [thread.root, ...thread.replies].filter((record) => !record.deleted).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

function parseItem(value: unknown): InboxItem | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Record<string, unknown>;
    if (typeof raw.id !== 'string' || typeof raw.state !== 'string' || !STATES.has(raw.state)) return null;
    const text = (key: string, limit = 200) => (typeof raw[key] === 'string' ? (raw[key] as string).slice(0, limit) : undefined);
    return { id: raw.id, state: raw.state as InboxState, until: text('until'), next: text('next'), result: text('result', 4000), updatedAt: text('updatedAt') };
}

export class AgentInbox {
    private readonly entries = new Map<string, OutboxEntry>();
    /** Other computers' asks seen in a thread here: the agent's state, looked up, never sent from here. */
    private readonly seen = new Map<string, { agent: string; item?: InboxItem; checkedAt: number }>();
    private readonly listeners = new Set<() => void>();
    private lastRefresh = 0;
    private busy: Promise<void> | null = null;
    /** Something became due while a pass was running: run one more. */
    private again = false;
    private refreshing: Promise<void> | null = null;
    private soon: ReturnType<typeof setTimeout> | null = null;
    private readonly now: () => number;

    constructor(private readonly deps: AgentInboxDeps) {
        this.now = deps.now ?? (() => Date.now());
        this.restore();
    }

    /** Stop the timer a shown answer started (the plugin unloads). */
    dispose(): void {
        if (this.soon) clearTimeout(this.soon);
        this.soon = null;
        this.listeners.clear();
    }

    /** Be told when a state changes; returns the unsubscribe. */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private emit(): void {
        for (const listener of this.listeners) {
            try {
                listener();
            } catch {
                // One view's failure does not stop the others.
            }
        }
    }

    /** The agents an @ is sent to now: on, pushed to, with an address. */
    agents(): AgentConfig[] {
        return normalizeAgents(this.deps.agents()).filter((agent) => agent.enabled && agent.mode === 'push' && inboxUrl(agent.url));
    }

    private agent(login: string): AgentConfig | undefined {
        return this.agents().find((agent) => agent.login === login);
    }

    /** The name an agent's replies show under; null when the login is not an agent here. */
    agentName(login: string): string | null {
        const agent = normalizeAgents(this.deps.agents()).find((one) => one.login === login);
        return agent ? agent.name || agent.login : null;
    }

    // ---- what the user does ----

    /** A change the user made here, as the comment store reports it. */
    noteLocalChange(change: LocalCommentChange): void {
        if (change.actor !== 'user') return;
        if (change.kind === 'resolve') {
            if (change.resolved) this.withdrawWhere((entry) => entry.thread === change.threadId, 0);
        } else if (change.kind === 'delete' || change.kind === 'purge') {
            this.withdrawUnder(change.id);
        } else {
            if (change.kind === 'undo') this.keepUnder(change.id);
            this.consider(change.id);
        }
        this.persist();
        this.emit();
        void this.flush();
    }

    /** Who a comment asks among the agents pushed to: the ones it names, and the agent whose comment it answers. */
    private addressees(record: CommentRecord, thread: CommentThread): string[] {
        return addresseesOf(record, thread, new Set(this.agents().map((agent) => agent.login)));
    }

    private consider(id: string): void {
        const record = this.deps.comments.record(id);
        const thread = this.deps.comments.thread(id);
        if (!record || record.deleted || !thread || record.owner !== 'user') return;
        const wanted = thread.root.resolved ? [] : this.addressees(record, thread);
        for (const login of wanted) {
            const key = entryKey(login, id);
            const entry = this.entries.get(key);
            if (entry && (isFinal(entry) || entry.withdrawAt !== undefined)) continue;
            const body = this.bodyFor(login, record, thread);
            if (!body) continue;
            if (entry && !entry.pending && JSON.stringify(entry.body) === JSON.stringify(body)) continue;
            this.entries.set(key, {
                agent: login,
                id,
                thread: thread.root.id,
                body,
                pending: true,
                tries: 0,
                nextAt: this.now(),
                item: entry?.item,
                createdAt: entry?.createdAt ?? this.now(),
            });
        }
        // An @ taken out of the text withdraws that agent's item.
        for (const entry of this.entries.values()) {
            if (entry.id === id && !wanted.includes(entry.agent) && !isFinal(entry)) this.withdraw(entry, 0);
        }
    }

    private bodyFor(login: string, record: CommentRecord, thread: CommentThread): InboxPost | null {
        const note = thread.root.anchor?.path ?? '';
        const quote = thread.root.anchor?.kind === 'range' ? thread.root.anchor.quote : '';
        const before: Array<{ actor: string; text: string; at: string }> = [];
        let room = CONTEXT_CHARS;
        for (const other of liveComments(thread).filter((one) => one.id !== record.id && Date.parse(one.createdAt) <= Date.parse(record.createdAt)).reverse()) {
            if (room <= 0) break;
            const text = other.text.length > room ? `${other.text.slice(0, room)}…` : other.text;
            room -= text.length;
            before.unshift({ actor: other.owner, text, at: other.createdAt });
        }
        // Asked from the note's text: the agent reads the note around the @ (and may edit it).
        const fromBody = record.id === thread.root.id && bodyAskLogin(thread.root) === login;
        const line = fromBody ? this.deps.bodyAskLine?.(record.id) : undefined;
        return {
            id: record.id,
            source: 'alphaino',
            agent: login,
            text: record.text,
            title: itemTitle(note, record.text),
            context: { note, ...(quote ? { quote } : {}), thread: before, ...(fromBody ? { place: 'body' as const, ...(line ? { line } : {}) } : {}) },
            reply: { kind: 'alphaino-comment', vault: this.deps.vault(), dataFolder: this.deps.dataFolder(), thread: thread.root.id, parent: record.id },
            group: thread.root.id,
            // When it was written: a delete and its Undo move updatedAt, and must not send it again.
            at: record.createdAt,
            device: this.deps.device(),
        };
    }

    /** Ids a deletion of `id` hides: the comment and the replies under it (all of a thread for its first comment). */
    private hiddenBy(id: string): (entry: OutboxEntry) => boolean {
        return (entry) => {
            if (entry.id === id || entry.thread === id) return true;
            let at = this.deps.comments.anyRecord(entry.id);
            for (let depth = 0; at && depth < 50; depth += 1) {
                if (at.parentId === id) return true;
                if (!at.parentId || at.parentId === at.id) break;
                at = this.deps.comments.anyRecord(at.parentId);
            }
            return false;
        };
    }

    private withdrawUnder(id: string): void {
        this.withdrawWhere(this.hiddenBy(id), WITHDRAW_GRACE_MS);
    }

    /** Undo: what a deletion was about to withdraw stays. */
    private keepUnder(id: string): void {
        const hidden = this.hiddenBy(id);
        for (const entry of this.entries.values()) {
            if (entry.withdrawAt === undefined || entry.withdrawn || !hidden(entry)) continue;
            entry.withdrawAt = undefined;
            if (entry.body.cancel) {
                // Back to where it was: the agent still has the ask (no withdrawal was sent within the Undo),
                // so only a body it had not been given yet goes out.
                const { cancel: _cancel, ...body } = entry.body;
                entry.body = body;
                entry.pending = entry.wasPending ?? true;
                entry.wasPending = undefined;
                entry.tries = 0;
                entry.problem = undefined;
                entry.detail = undefined;
                entry.nextAt = this.now();
            }
        }
    }

    /**
     * Withdraw what matches. Asks the agent got from another computer are
     * withdrawn too: the user resolving or deleting them here means it.
     */
    private withdrawWhere(matches: (entry: OutboxEntry) => boolean, delay: number): void {
        for (const entry of this.entries.values()) if (!isFinal(entry) && matches(entry)) this.withdraw(entry, delay);
        for (const [id, seen] of this.seen) {
            if (this.entries.has(entryKey(seen.agent, id))) continue;
            if (seen.item && FINAL_STATES.has(seen.item.state)) continue;
            const record = this.deps.comments.anyRecord(id);
            if (!record) continue;
            const thread = record.documentId || id;
            if (!matches({ agent: seen.agent, id, thread } as OutboxEntry)) continue;
            const entry: OutboxEntry = {
                agent: seen.agent,
                id,
                thread,
                body: { id, source: 'alphaino', agent: seen.agent, text: record.text },
                pending: false,
                // Taken (as far as this computer knows), so withdrawing tells the agent.
                item: seen.item ?? { id, state: 'submitted' },
                tries: 0,
                nextAt: this.now(),
                createdAt: this.now(),
            };
            this.entries.set(entryKey(seen.agent, id), entry);
            this.withdraw(entry, delay);
        }
    }

    private withdraw(entry: OutboxEntry, delay: number): void {
        if (entry.withdrawn) return;
        // Never taken: there is nothing to take back.
        if (!entry.item && entry.pending && !entry.body.cancel) {
            if (delay > 0) {
                entry.withdrawAt = this.now() + delay;
                return;
            }
            entry.withdrawn = true;
            entry.pending = false;
            entry.doneAt = this.now();
            return;
        }
        entry.withdrawAt = this.now() + delay;
        if (!entry.body.cancel) entry.wasPending = entry.pending;
        entry.body = { ...entry.body, cancel: true };
        entry.pending = true;
        entry.tries = 0;
        entry.nextAt = entry.withdrawAt;
        entry.problem = undefined;
        entry.detail = undefined;
    }

    // ---- sending ----

    /** Send what is due; one pass at a time. */
    flush(): Promise<void> {
        if (this.busy) {
            this.again = true;
            return this.busy;
        }
        this.busy = (async () => {
            try {
                do {
                    this.again = false;
                    await this.sendDue();
                } while (this.again);
            } finally {
                this.busy = null;
            }
        })();
        return this.busy;
    }

    private async sendDue(): Promise<void> {
        const now = this.now();
        for (const entry of [...this.entries.values()]) {
            if (entry.withdrawn) continue;
            if (entry.withdrawAt !== undefined && entry.withdrawAt <= now && !entry.body.cancel && !entry.item && entry.pending) {
                // A deletion whose Undo ran out, of an item never taken.
                entry.withdrawn = true;
                entry.pending = false;
                entry.doneAt = now;
                continue;
            }
            if (!entry.pending || entry.nextAt > now) continue;
            if (entry.withdrawAt !== undefined && entry.withdrawAt > now) continue;
            await this.send(entry);
        }
        this.prune();
        this.persist();
        this.emit();
    }

    private async send(entry: OutboxEntry): Promise<void> {
        const agent = normalizeAgents(this.deps.agents()).find((one) => one.login === entry.agent);
        const url = agent && agent.enabled ? inboxUrl(agent.url) : null;
        if (!agent || !url) {
            // Turned off or removed here: it waits for the settings.
            entry.nextAt = Number.POSITIVE_INFINITY;
            entry.problem = 'off';
            entry.detail = 'here';
            return;
        }
        const token = this.deps.token(agent.login);
        if (!token) {
            entry.nextAt = Number.POSITIVE_INFINITY;
            entry.problem = 'no-token';
            return;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        let status = 0;
        let reply: unknown = null;
        try {
            const response = await this.deps.fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
                body: JSON.stringify(entry.body),
                signal: controller.signal,
            });
            status = response.status;
            reply = await response.json().catch(() => null);
        } catch (error) {
            this.retry(entry, 'unreachable', String((error as Error)?.message ?? error));
            return;
        } finally {
            clearTimeout(timer);
        }
        if (status === 200) {
            const item = parseItem((reply as { item?: unknown } | null)?.item);
            entry.pending = false;
            entry.tries = 0;
            entry.problem = undefined;
            entry.detail = undefined;
            // Taken; an answer without a readable item counts as queued.
            entry.item = item ?? entry.item ?? { id: entry.id, state: 'submitted' };
            entry.checkedAt = this.now();
            // Edited while this send was on its way: the newer entry must know the agent has the ask (to withdraw it).
            const current = this.entries.get(entryKey(entry.agent, entry.id));
            if (current && current !== entry && !current.item) current.item = entry.item;
            if (entry.body.cancel) {
                entry.withdrawn = true;
                entry.wasPending = undefined;
                entry.doneAt = this.now();
            } else if (item && FINAL_STATES.has(item.state)) {
                entry.doneAt = this.now();
            } else if (entry.withdrawAt !== undefined) {
                // Deleted while this send was on its way: withdraw it once the Undo runs out.
                const delay = Math.max(0, entry.withdrawAt - this.now());
                entry.withdrawAt = undefined;
                this.withdraw(entry, delay);
            }
            this.deps.log?.(`agents: ${entry.body.cancel ? 'withdrew' : 'sent'} ${entry.id} to @${entry.agent} (${item?.state ?? 'no state'})`);
            return;
        }
        const said = typeof (reply as { error?: unknown } | null)?.error === 'string' ? ((reply as { error: string }).error).slice(0, 300) : '';
        if (status === 401) this.stop(entry, 'token', said);
        else if (status === 404) this.stop(entry, 'name', said);
        else if (status === 400 || status === 413) this.stop(entry, 'refused', said || `HTTP ${status}`);
        else if (status === 403) {
            entry.problem = 'off';
            entry.detail = said;
            entry.nextAt = this.now() + OFF_RETRY_MS;
        } else this.retry(entry, 'unreachable', said || `HTTP ${status}`);
        this.deps.log?.(`agents: @${entry.agent} did not take ${entry.id} (HTTP ${status})`);
    }

    private retry(entry: OutboxEntry, problem: SendProblem, detail: string): void {
        entry.problem = problem;
        entry.detail = detail;
        entry.nextAt = this.now() + RETRY_STEPS_MS[Math.min(entry.tries, RETRY_STEPS_MS.length - 1)];
        entry.tries += 1;
    }

    private stop(entry: OutboxEntry, problem: SendProblem, detail: string): void {
        entry.problem = problem;
        entry.detail = detail;
        entry.nextAt = Number.POSITIVE_INFINITY;
    }

    /** The settings changed: what waited on them is tried again now. */
    settingsChanged(): void {
        for (const entry of this.entries.values()) {
            // What waited on the settings, or failed with the old ones (a wrong address), goes now.
            if (entry.pending && !entry.withdrawn && (entry.nextAt === Number.POSITIVE_INFINITY || entry.problem)) {
                entry.nextAt = Math.max(this.now(), entry.withdrawAt ?? 0);
                entry.tries = 0;
                entry.problem = undefined;
                entry.detail = undefined;
            }
        }
        // Re-ask the agents about other computers' items too.
        for (const seen of this.seen.values()) seen.checkedAt = 0;
        this.lastRefresh = 0;
        this.persist();
        this.emit();
        void this.flush().then(() => this.refresh());
    }

    // ---- states ----

    /** Look up the agents' states of what they were given (and of other computers' asks shown here). */
    refresh(force = false): Promise<void> {
        if (this.refreshing) return this.refreshing;
        const now = this.now();
        if (!force && now - this.lastRefresh < REFRESH_EVERY_MS) return Promise.resolve();
        this.lastRefresh = now;
        this.refreshing = this.lookUpAll(now).finally(() => {
            this.refreshing = null;
        });
        return this.refreshing;
    }

    private async lookUpAll(now: number): Promise<void> {
        const byAgent = new Map<string, Set<string>>();
        const want = (agent: string, id: string) => {
            if (!byAgent.has(agent)) byAgent.set(agent, new Set());
            byAgent.get(agent)?.add(id);
        };
        for (const entry of this.entries.values()) if (!entry.pending && !isFinal(entry) && entry.item) want(entry.agent, entry.id);
        for (const [id, seen] of this.seen) if (!(seen.item && FINAL_STATES.has(seen.item.state)) && now - seen.checkedAt >= REFRESH_EVERY_MS) want(seen.agent, id);
        let changed = false;
        for (const [login, ids] of byAgent) {
            const agent = this.agent(login);
            const url = agent ? inboxUrl(agent.url) : null;
            const token = agent ? this.deps.token(login) : '';
            if (!url || !token) continue;
            const list = [...ids];
            for (let start = 0; start < list.length; start += MAX_IDS_PER_CHECK) {
                const chunk = list.slice(start, start + MAX_IDS_PER_CHECK);
                const items = await this.lookUp(url, token, chunk);
                if (!items) break;
                for (const id of chunk) {
                    const item = items.get(id);
                    const seen = this.seen.get(id);
                    if (seen && seen.agent === login) {
                        seen.checkedAt = now;
                        if (item && item.state !== 'unknown') {
                            seen.item = item;
                            changed = true;
                        }
                    }
                    const entry = this.entries.get(entryKey(login, id));
                    if (!entry || !item) continue;
                    if (item.state === 'unknown') {
                        // The agent lost it: give it again, unless it is being withdrawn.
                        if (!entry.body.cancel) {
                            entry.pending = true;
                            entry.nextAt = now;
                        } else {
                            entry.withdrawn = true;
                            entry.doneAt = now;
                        }
                    } else {
                        entry.item = item;
                        entry.checkedAt = now;
                        if (FINAL_STATES.has(item.state)) entry.doneAt = entry.doneAt ?? now;
                    }
                    changed = true;
                }
            }
        }
        if (changed) {
            this.persist();
            this.emit();
            void this.flush();
        }
    }

    private async lookUp(url: string, token: string, ids: string[]): Promise<Map<string, InboxItem> | null> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const query = `${url}?source=alphaino&ids=${ids.map(encodeURIComponent).join(',')}`;
            const response = await this.deps.fetch(query, { method: 'GET', headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
            if (response.status !== 200) return null;
            const reply = (await response.json().catch(() => null)) as { items?: unknown } | null;
            const items = new Map<string, InboxItem>();
            for (const raw of Array.isArray(reply?.items) ? reply.items : []) {
                const item = parseItem(raw);
                if (item) items.set(item.id, item);
            }
            return items;
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * A row shows this comment: when it asks an agent but was not sent from here
     * (it came from another computer), the agent's state is looked up to show.
     */
    watch(record: CommentRecord, thread: CommentThread): void {
        if (record.deleted || record.owner !== 'user') return;
        for (const login of this.addressees(record, thread)) {
            if (this.entries.has(entryKey(login, record.id)) || this.seen.has(record.id)) continue;
            this.seen.set(record.id, { agent: login, checkedAt: 0 });
            this.lastRefresh = 0;
        }
        // The agent's answer is on screen but the state shown is older: look it up now rather than in five minutes.
        const asked = Date.parse(record.createdAt);
        for (const entry of this.entries.values()) {
            if (entry.id !== record.id || entry.pending || isFinal(entry) || !entry.item) continue;
            const answered = liveComments(thread).some((other) => other.owner === entry.agent && Date.parse(other.createdAt) > Math.max(asked, entry.checkedAt ?? 0));
            if (answered) this.lookUpSoon();
        }
    }

    private lookUpSoon(): void {
        if (this.soon) return;
        this.soon = setTimeout(() => {
            this.soon = null;
            void this.refresh(true);
        }, ANSWER_LOOKUP_MS);
    }

    /** What a comment's row shows for the agents it asked. */
    statuses(id: string): AgentStatus[] {
        const statuses: AgentStatus[] = [];
        for (const entry of this.entries.values()) {
            if (entry.id !== id) continue;
            const name = this.agentName(entry.agent) ?? entry.agent;
            const base = { agent: entry.agent, name };
            if (entry.withdrawn) {
                if (entry.item) statuses.push({ ...base, kind: 'canceled' });
                continue;
            }
            if (entry.body.cancel && entry.pending) {
                statuses.push({ ...base, kind: 'withdrawing' });
                continue;
            }
            if (entry.pending && entry.withdrawAt !== undefined && !entry.item) continue;
            if (entry.pending && entry.problem && entry.problem !== 'unreachable') {
                statuses.push({ ...base, kind: 'problem', problem: entry.problem, detail: entry.detail, at: entry.problem === 'off' && Number.isFinite(entry.nextAt) ? new Date(entry.nextAt).toISOString() : undefined });
                continue;
            }
            if (entry.pending) {
                statuses.push(entry.tries > 0 ? { ...base, kind: 'retrying', at: new Date(entry.nextAt).toISOString(), detail: entry.detail } : { ...base, kind: 'sending' });
                continue;
            }
            const item = entry.item;
            if (item) statuses.push({ ...base, kind: item.state, at: item.until ?? item.next, detail: item.result });
        }
        const seen = this.seen.get(id);
        if (seen?.item && !statuses.some((status) => status.agent === seen.agent)) {
            statuses.push({ agent: seen.agent, name: this.agentName(seen.agent) ?? seen.agent, kind: seen.item.state, at: seen.item.until ?? seen.item.next, detail: seen.item.result });
        }
        return statuses;
    }

    // ---- storage ----

    private restore(): void {
        const stored = this.deps.loadOutbox() as { v?: number; entries?: unknown } | null;
        if (!stored || stored.v !== 1 || !Array.isArray(stored.entries)) return;
        for (const raw of stored.entries) {
            if (!raw || typeof raw !== 'object') continue;
            const entry = raw as OutboxEntry;
            if (typeof entry.agent !== 'string' || typeof entry.id !== 'string' || !entry.body || typeof entry.body !== 'object') continue;
            // JSON has no Infinity: a stored null is "waits for the settings".
            entry.nextAt = typeof entry.nextAt === 'number' ? entry.nextAt : Number.POSITIVE_INFINITY;
            if (entry.item) entry.item = parseItem(entry.item) ?? undefined;
            this.entries.set(entryKey(entry.agent, entry.id), entry);
        }
    }

    private persist(): void {
        try {
            this.deps.saveOutbox({ v: 1, entries: [...this.entries.values()] });
        } catch {
            // Local storage full or gone: the outbox lives on in memory.
        }
    }

    private prune(): void {
        const now = this.now();
        for (const [key, entry] of this.entries) {
            if (isFinal(entry) && entry.doneAt !== undefined && now - entry.doneAt > KEEP_FINISHED_MS) this.entries.delete(key);
        }
        if (this.entries.size <= MAX_ENTRIES) return;
        const finished = [...this.entries].filter(([, entry]) => isFinal(entry)).sort((a, b) => (a[1].doneAt ?? 0) - (b[1].doneAt ?? 0));
        for (const [key] of finished.slice(0, this.entries.size - MAX_ENTRIES)) this.entries.delete(key);
    }
}
