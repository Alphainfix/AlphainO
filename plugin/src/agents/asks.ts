/**
 * Asks for agents that connect to AlphainO (Settings → Agents, "Connects to AlphainO"): the user's comments that ask
 * an agent, and where each stands. Nothing is sent: the agent connects to AlphainO's MCP server under its name, lists
 * what asks it (`list_requests`) and answers in the thread. Its progress is kept in the vault, in the comment journal
 * (`request` records, journal.ts), so every computer shows it and the agent can run on any of them.
 *
 * Who a comment asks is the push mode's rule (inbox.ts): the agents it names after @, and the agent whose comment it
 * answers. Only the user's comments ask, wherever they were written (the agent pulls from the vault; with push, only
 * what is written on this computer is sent, so the two never both act on one ask).
 */
import { isExcludedPath } from '../search/paths';
import type { CommentRecord, CommentThread, RequestRecord, RequestState } from '../comments/journal';
import type { AgentStatus } from './inbox';

/** The comments of a thread not deleted, in the order written. */
function liveComments(thread: CommentThread): CommentRecord[] {
    return [thread.root, ...thread.replies].filter((record) => !record.deleted);
}

/** Code spans and fenced blocks blanked out, so an @ quoted as code is not an ask. */
function withoutCode(text: string): string {
    return text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

const MENTION = /(^|[^A-Za-z0-9_@＠./\\-])[@＠]([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?![A-Za-z0-9_-])/giu;

/** A text with its @names taken out (code left out too), for a title. */
export function withoutMentions(text: string): string {
    return withoutCode(text).replace(MENTION, '$1');
}

/** The logins a text names after @ (lowercase, once each, code left out). */
export function mentionedLogins(text: string): string[] {
    const logins: string[] = [];
    for (const match of withoutCode(text).matchAll(MENTION)) {
        const login = match[2].toLowerCase();
        if (!logins.includes(login)) logins.push(login);
    }
    return logins;
}

/** Where each @name of a text is: the @'s offset, the end of the name, and the login (lowercase). Code is not left out. */
export function mentionSpans(text: string): Array<{ at: number; end: number; login: string }> {
    const spans: Array<{ at: number; end: number; login: string }> = [];
    for (const match of text.matchAll(MENTION)) {
        const at = (match.index ?? 0) + match[1].length;
        spans.push({ at, end: at + 1 + match[2].length, login: match[2].toLowerCase() });
    }
    return spans;
}

/**
 * The agent a thread asks from the note's text ("@name" typed in a note, src/comments/bodyAsks.ts), or '' for any other
 * thread: its first comment is the user's, on a passage that starts with that @name, and says exactly that passage.
 * Read from the thread alone (the journal has no field for it), so every computer and every agent sees the same.
 */
export function bodyAskLogin(root: CommentRecord): string {
    const anchor = root.anchor;
    if (!anchor || anchor.kind !== 'range' || root.owner !== 'user' || !anchor.quote || root.text !== anchor.quote) return '';
    const first = mentionSpans(anchor.quote)[0];
    return first && first.at === 0 ? first.login : '';
}

/**
 * Who a comment asks among `agents`: the ones it names, and the agent whose comment it answers. An ask typed in a note
 * asks only the agent whose @ starts it: another @ later on its line is that agent's own ask (its own thread).
 */
export function addresseesOf(record: CommentRecord, thread: CommentThread, agents: ReadonlySet<string>): string[] {
    if (record.id === thread.root.id) {
        const typed = bodyAskLogin(record);
        if (typed) return agents.has(typed) ? [typed] : [];
    }
    const logins = mentionedLogins(record.text).filter((login) => agents.has(login));
    if (record.id !== thread.root.id) {
        // A reply to the agent's comment (Reply on its row), or the comment right after its answer.
        const parent = record.parentId && record.parentId !== record.id ? thread.replies.find((one) => one.id === record.parentId) ?? (thread.root.id === record.parentId ? thread.root : undefined) : undefined;
        if (parent && !parent.deleted && agents.has(parent.owner) && !logins.includes(parent.owner)) logins.push(parent.owner);
        const earlier = liveComments(thread).filter((other) => other.id !== record.id && Date.parse(other.createdAt) <= Date.parse(record.createdAt));
        const previous = earlier[earlier.length - 1];
        if (previous && agents.has(previous.owner) && !logins.includes(previous.owner)) logins.push(previous.owner);
    }
    return logins;
}

/** Where an ask stands for its agent, from its request record and the thread. */
export interface AskState {
    state: RequestState;
    note: string;
    /** For `submitted` put off with "Later": not before this time. */
    until: string;
    /** The user wrote in the thread after the agent asked them (`input-required`): it is the agent's turn again. */
    answered: boolean;
    updatedAt: string;
}

export function askState(record: CommentRecord, thread: CommentThread, request: RequestRecord | null, agent = ''): AskState {
    if (!request) {
        // Answered before it kept a state here (sent to its inbox before it connected, or a plain reply): its reply
        // under the ask settles it.
        const reply = agent ? liveComments(thread).find((other) => other.owner === agent && other.parentId === record.id && other.id !== record.id) : undefined;
        if (reply) return { state: 'completed', note: '', until: '', answered: false, updatedAt: reply.createdAt };
        return { state: 'submitted', note: '', until: '', answered: false, updatedAt: record.createdAt };
    }
    const since = Date.parse(request.updatedAt);
    const answered = request.state === 'input-required' && liveComments(thread).some((other) => other.owner === 'user' && Date.parse(other.createdAt) > since);
    return { state: answered ? 'submitted' : request.state, note: request.note, until: request.until, answered, updatedAt: request.updatedAt };
}

/** States an agent still has work in: new, put back by the user, its own unfinished work, or answered. */
const OPEN_STATES = new Set<RequestState>(['submitted', 'working']);

export interface Ask {
    record: CommentRecord;
    thread: CommentThread;
    agent: string;
    state: AskState;
}

export interface AskSource {
    threads(): CommentThread[];
    request(commentId: string, agent: string): RequestRecord | null;
}

/**
 * The asks to an agent, oldest first: the user's comments, not deleted, in threads not resolved, on notes outside the
 * excluded folders. `open` keeps the ones it has work in (a "Later" one only once its time has come).
 */
export function asksFor(source: AskSource, agent: string, options: { open?: boolean; now?: number; excludedFolders?: string[] } = {}): Ask[] {
    const now = options.now ?? Date.now();
    const agents = new Set([agent]);
    const asks: Ask[] = [];
    for (const thread of source.threads()) {
        const anchor = thread.root.anchor;
        if (!anchor || thread.root.resolved || isExcludedPath(anchor.path, options.excludedFolders ?? [])) continue;
        for (const record of [thread.root, ...thread.replies]) {
            if (record.deleted || record.owner !== 'user' || !addresseesOf(record, thread, agents).includes(agent)) continue;
            const state = askState(record, thread, source.request(record.id, agent), agent);
            if (options.open && (!OPEN_STATES.has(state.state) || (state.until && Date.parse(state.until) > now))) continue;
            asks.push({ record, thread, agent, state });
        }
    }
    return asks.sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt) || a.record.id.localeCompare(b.record.id));
}

/** What a comment's row shows for the connected agents it asks (the push agents' come from the outbox). */
export function connectedStatuses(record: CommentRecord, thread: CommentThread | null, source: Pick<AskSource, 'request'>, agents: ReadonlyArray<{ login: string; name: string }>): AgentStatus[] {
    if (!thread || record.deleted || record.owner !== 'user') return [];
    const logins = new Set(agents.map((agent) => agent.login));
    const statuses: AgentStatus[] = [];
    for (const login of addresseesOf(record, thread, logins)) {
        const agent = agents.find((one) => one.login === login);
        const state = askState(record, thread, source.request(record.id, login), login);
        statuses.push({
            agent: login,
            name: agent?.name || login,
            kind: thread.root.resolved && state.state !== 'completed' ? 'canceled' : state.state,
            at: state.until || undefined,
            detail: state.note || undefined,
        });
    }
    return statuses;
}
