/**
 * The tools an agent that connects to AlphainO's MCP server under its name gets besides the vault's (main.ts): what
 * asks it, and recording where it stands. Its answer is a reply under its name in the thread (store.reply), and its
 * state a `request` record in the comment journal (asks.ts), so every computer sees both.
 */
import type { ToolDispatcher } from '@beaver/agent-llm/agentLoop';
import type { ToolSchema } from '@beaver/agent-llm/types';
import { linkTarget, wikilink } from '../search/paths';
import { MAX_REQUEST_NOTE_CHARS, type RequestState } from '../comments/journal';
import { normalized, resolveAnchor } from '../comments/anchor';
import type { CommentThread } from '../comments/journal';
import { CommentError, type CommentStore } from '../comments/store';
import { addresseesOf, askState, asksFor, bodyAskLogin, mentionSpans } from './asks';

export const REQUEST_READ_TOOLS = ['list_requests'] as const;
export const REQUEST_WRITE_TOOLS = ['update_request', 'answer_request'] as const;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
/** The comments before an ask that come with it, newest kept. */
const CONVERSATION_CHARS = 6000;
const QUOTE_CHARS = 2000;

export function requestToolSchemas(): ToolSchema[] {
    return [
        {
            name: 'list_requests',
            description:
                'The requests for you: comments in which the user asked you (@ and your name, or a reply to a comment of yours), oldest first, with the note, the commented passage and the conversation before the request. Lists the ones with work left: new, ones you started (state "working"), and ones where the user has answered your question ("answered": true). For each: mark it "working" with update_request, do what it asks (read and search the vault with the other tools), then answer with answer_request. A request with "in_body": true was typed in the note\'s text: @ and your name at `line`, alone or with what the user wants; read the note around it.',
            parameters: {
                type: 'object',
                properties: {
                    limit: { type: 'integer', description: `How many requests to return (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}).` },
                },
                required: [],
            },
        },
        {
            name: 'update_request',
            description:
                'Record where you stand on a request without answering it yet: "working" when you start, "failed" when you cannot do it (say why in `note`), or "completed" when you did what it asked another way (an edit to the note) and need not reply.',
            parameters: {
                type: 'object',
                properties: {
                    request_id: { type: 'string', description: 'The request_id list_requests gave.' },
                    state: { type: 'string', enum: ['working', 'failed', 'completed'] },
                    note: { type: 'string', description: `One or two sentences the user sees with the state (at most ${MAX_REQUEST_NOTE_CHARS} characters).` },
                },
                required: ['request_id', 'state'],
            },
        },
        {
            name: 'answer_request',
            description:
                'Answer a request: your reply goes into its thread, under the request, signed with your name, and the request is marked answered ("completed"). To ask the user something first, put the question in `text` with state "input-required": the request comes back in list_requests once they answer in the thread.',
            parameters: {
                type: 'object',
                properties: {
                    request_id: { type: 'string', description: 'The request_id list_requests gave.' },
                    text: { type: 'string', description: 'Your reply, in the language of the request. Markdown.' },
                    state: { type: 'string', enum: ['completed', 'input-required'], description: 'Default "completed".' },
                    note: { type: 'string', description: `Optional: one sentence shown with the state (at most ${MAX_REQUEST_NOTE_CHARS} characters).` },
                },
                required: ['request_id', 'text'],
            },
        },
    ];
}

export interface RequestToolsOptions {
    store: CommentStore;
    /** The agent connected: its login. */
    agent: string;
    /** This computer ('mac', 'windows', …), kept with each state. */
    device: string;
    getExcludedFolders?: () => readonly string[];
    /** A note's text as it is now (its open editor's, else the saved file), for the requests typed in a note's text. */
    noteText?: (path: string) => Promise<string | null>;
    now?: () => number;
}

/** Where an ask typed in a note is now: its line (1-based) and whether its @ is still there. */
async function bodyPlace(options: RequestToolsOptions, thread: CommentThread, login: string): Promise<{ line?: number; present: boolean } | null> {
    const anchor = thread.root.anchor;
    if (!anchor || !options.noteText) return null;
    const raw = await options.noteText(anchor.path).catch(() => null);
    if (raw === null) return { present: false };
    const place = resolveAnchor(anchor, raw);
    if (place.status !== 'attached' || place.deleted) return { present: false };
    const text = normalized(raw);
    const start = text.lastIndexOf('\n', place.from - 1) + 1;
    const end = text.indexOf('\n', place.from);
    const lineText = text.slice(start, end === -1 ? text.length : end);
    const present = mentionSpans(lineText).some((span) => start + span.at === place.from && span.login === login);
    return { line: place.line + 1, present };
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function clip(value: string, max: number): string {
    return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function createRequestToolDispatcher(options: RequestToolsOptions): ToolDispatcher {
    const { store, agent } = options;
    const now = options.now ?? (() => Date.now());
    const excluded = () => [...(options.getExcludedFolders?.() ?? [])];

    /** The request as this agent's, still open to work on (the comment there, its thread not resolved). */
    const requestFor = (id: string) => {
        const record = store.record(id);
        const thread = record ? store.thread(record.id) : null;
        if (!record || !thread || record.deleted || record.owner !== 'user') return { error: 'No such request: list_requests gives the ids.' } as const;
        if (!addresseesOf(record, thread, new Set([agent])).includes(agent)) return { error: 'This comment does not ask you.' } as const;
        if (thread.root.resolved) return { error: 'The user resolved this thread: the request is closed.' } as const;
        if (!asksFor({ threads: () => [thread], request: (commentId, login) => store.request(commentId, login) }, agent, { excludedFolders: excluded() }).length) {
            return { error: 'This request is in a folder AlphainO leaves out.' } as const;
        }
        return { record, thread } as const;
    };

    return async (name, args) => {
        try {
            await store.load();
            switch (name) {
                case 'list_requests': {
                    const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isInteger(args.limit) && (args.limit as number) > 0 ? (args.limit as number) : DEFAULT_LIMIT));
                    const asks = asksFor({ threads: () => store.threads(), request: (commentId, login) => store.request(commentId, login) }, agent, { open: true, now: now(), excludedFolders: excluded() });
                    const shown = asks.slice(0, limit);
                    // Typed in the note's text: where its @ is now.
                    const places = await Promise.all(shown.map(({ record, thread }) => (record.id === thread.root.id && bodyAskLogin(thread.root) === agent ? bodyPlace(options, thread, agent) : Promise.resolve(undefined))));
                    return {
                        total: asks.length,
                        requests: shown.map(({ record, thread, state }, index) => {
                            const anchor = thread.root.anchor;
                            const before = [thread.root, ...thread.replies].filter((other) => !other.deleted && other.id !== record.id && other.createdAt.localeCompare(record.createdAt) <= 0);
                            const conversation: Array<{ author: string; text: string; at: string }> = [];
                            let room = CONVERSATION_CHARS;
                            for (const other of before.reverse()) {
                                if (room <= 0) break;
                                const said = clip(other.text, room);
                                room -= said.length;
                                conversation.unshift({ author: other.owner, text: said, at: other.createdAt });
                            }
                            // The user's words since your question, for an answered one.
                            const since = state.answered ? [thread.root, ...thread.replies].filter((other) => !other.deleted && other.owner === 'user' && other.createdAt > state.updatedAt).map((other) => ({ text: other.text, at: other.createdAt })) : [];
                            const place = places[index];
                            return {
                                request_id: record.id,
                                thread_id: thread.root.id,
                                note_id: anchor ? linkTarget(anchor.path) : '',
                                link: anchor ? wikilink(anchor.path) : '',
                                ...(anchor?.kind === 'range' ? { quote: clip(anchor.quote, QUOTE_CHARS) } : { whole_note: true }),
                                ...(place !== undefined ? { in_body: true, ...(place?.line ? { line: place.line } : {}), ...(place ? { marker_present: place.present } : {}) } : {}),
                                request: record.text,
                                asked_at: record.createdAt,
                                state: state.state,
                                ...(state.answered ? { answered: true, user_answer: since } : {}),
                                ...(state.note ? { your_note: state.note } : {}),
                                conversation,
                            };
                        }),
                    };
                }
                case 'update_request': {
                    const state = text(args.state) as RequestState;
                    if (!['working', 'failed', 'completed'].includes(state)) return { error: 'state must be "working", "failed" or "completed".' };
                    const found = requestFor(text(args.request_id));
                    if ('error' in found) return found;
                    const saved = await store.setRequest({ actor: agent, commentId: found.record.id, agent, state, note: text(args.note), device: options.device });
                    return { ok: true, request_id: found.record.id, state: saved.state };
                }
                case 'answer_request': {
                    const state = (text(args.state) || 'completed') as RequestState;
                    if (state !== 'completed' && state !== 'input-required') return { error: 'state must be "completed" or "input-required".' };
                    const said = text(args.text);
                    if (!said) return { error: 'answer_request needs `text`.' };
                    const found = requestFor(text(args.request_id));
                    if ('error' in found) return found;
                    const reply = await store.reply({ actor: agent, threadId: found.thread.root.id, text: said, parentId: found.record.id });
                    await store.setRequest({ actor: agent, commentId: found.record.id, agent, state, note: text(args.note), device: options.device });
                    return { ok: true, request_id: found.record.id, comment_id: reply.id, thread_id: found.thread.root.id, state, now: askState(found.record, store.thread(found.thread.root.id) ?? found.thread, store.request(found.record.id, agent), agent).state };
                }
                default:
                    return { error: `No tool named ${name}.` };
            }
        } catch (error) {
            if (error instanceof CommentError || error instanceof Error) return { error: error.message };
            return { error: String(error) };
        }
    };
}
