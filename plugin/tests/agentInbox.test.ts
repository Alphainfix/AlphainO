import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    AgentInbox,
    inboxUrl,
    itemTitle,
    mentionedLogins,
    normalizeAgents,
    WITHDRAW_GRACE_MS,
    type AgentConfig,
    type FetchLike,
    type InboxItem,
    type InboxPost,
} from '../src/agents/inbox';
import { checkAgent, type AgentSettingsHost } from '../src/agents/settingsSection';
import { captureAnchor } from '../src/comments/anchor';
import type { CommentActor, CommentRecord } from '../src/comments/journal';
import { CommentStore } from '../src/comments/store';
import { agentChips, setAgentStatusSource } from '../src/comments/ui/agentStatus';
import { matchingOptions, mentionQueryAt } from '../src/comments/ui/mentions';
import type { FileAdapter } from '../src/store/conversations';
import { setLanguageForTests } from './obsidianStub';
import { ZH } from '../src/zh';

/** A vault folder tree in memory, behaving like Obsidian's adapter (full paths in listings). */
function memoryAdapter(files = new Map<string, string>(), folders = new Set<string>()): FileAdapter {
    return {
        exists: async (path) => files.has(path) || folders.has(path),
        mkdir: async (path) => void folders.add(path),
        read: async (path) => {
            const text = files.get(path);
            if (text === undefined) throw new Error(`no file ${path}`);
            return text;
        },
        write: async (path, data) => void files.set(path, data),
        remove: async (path) => void files.delete(path),
        list: async (path) => ({
            files: [...files.keys()].filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/')),
            folders: [...folders].filter((folder) => folder.startsWith(`${path}/`) && !folder.slice(path.length + 1).includes('/')),
        }),
    };
}

const NOTE = 'Honey bees communicate through a waggle dance that tells other workers where flowers are.';
const ANCHOR = captureAnchor('Biology/Bees.md', NOTE, { from: NOTE.indexOf('waggle dance'), to: NOTE.indexOf('waggle dance') + 'waggle dance'.length });
const INBOX = 'http://127.0.0.1:3080/plugins/clawbot/inbox';
/** An agent writing into the journal, as wechat-clawbot does (the store's own type knows only AlphainO's authors). */
const HELPER = 'helper' as CommentActor;

interface Call {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: InboxPost;
}
interface Reply {
    status?: number;
    body?: unknown;
    throws?: string;
}

interface FakeInbox {
    calls: Call[];
    items: Map<string, InboxItem>;
    answer: ((call: Call) => Reply | undefined | Promise<Reply | undefined>) | null;
    posts(): Call[];
    gets(): Call[];
    fetch: FetchLike;
}

/** An inbox that answers as wechat-clawbot's does; `answer` can take over a request. */
function fakeInbox(): FakeInbox {
    const calls: Call[] = [];
    const items = new Map<string, InboxItem>();
    const server: FakeInbox = {
        calls,
        items,
        answer: null,
        posts: () => calls.filter((call) => call.method === 'POST'),
        gets: () => calls.filter((call) => call.method === 'GET'),
        fetch: async (url, init) => {
            const call: Call = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
            calls.push(call);
            const custom: Reply | undefined = server.answer ? await server.answer(call) : undefined;
            if (custom) {
                if (custom.throws) throw new Error(custom.throws);
                return { status: custom.status ?? 200, json: async () => custom.body ?? null };
            }
            const reply = (body: unknown) => ({ status: 200, json: async () => body });
            if (init.method === 'POST') {
                const post = call.body as InboxPost;
                const current = items.get(post.id);
                if (post.cancel) {
                    if (!current) return reply({ ok: true, item: { id: post.id, state: 'unknown' } });
                    if (['submitted', 'working', 'input-required'].includes(current.state)) current.state = 'canceled';
                    return reply({ ok: true, item: current });
                }
                if (current) return reply({ ok: true, item: current });
                const item: InboxItem = { id: post.id, state: 'submitted', next: '2026-12-03T16:00:00.000Z' };
                items.set(post.id, item);
                return reply({ ok: true, item });
            }
            const ids = (new URL(url).searchParams.get('ids') ?? '').split(',').filter(Boolean);
            return reply({ ok: true, items: ids.map((id) => items.get(id) ?? { id, state: 'unknown' }) });
        },
    };
    return server;
}

function setup(options: { agents?: AgentConfig[]; tokens?: Record<string, string>; stored?: unknown; disk?: { files: Map<string, string>; folders: Set<string> }; bodyAskLine?: (threadId: string) => number | undefined } = {}) {
    const clock = { t: Date.parse('2026-12-03T15:00:00.000Z') };
    let counter = 0;
    const newId = () => `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`;
    const disk = options.disk ?? { files: new Map<string, string>(), folders: new Set<string>() };
    const store = new CommentStore(memoryAdapter(disk.files, disk.folders), () => 'Agent/.alphaino', newId, () => new Date(clock.t));
    const server = fakeInbox();
    const agents = options.agents ?? [{ login: 'helper', name: 'Helper Bot', url: '127.0.0.1:3080', enabled: true, mode: 'push' as const }];
    const tokens = options.tokens ?? { helper: 'secret-token' };
    let saved: unknown = options.stored ?? null;
    const inbox = new AgentInbox({
        agents: () => agents,
        token: (login) => tokens[login] ?? '',
        // Local storage keeps JSON: Infinity comes back as null.
        loadOutbox: () => saved,
        saveOutbox: (value) => {
            saved = JSON.parse(JSON.stringify(value));
        },
        fetch: server.fetch,
        comments: store,
        vault: () => 'Vault',
        dataFolder: () => 'Agent/.alphaino',
        device: () => 'mac',
        now: () => clock.t,
        bodyAskLine: options.bodyAskLine,
    });
    store.onLocalWrite((change) => inbox.noteLocalChange(change));
    const tick = (ms = 1000) => {
        clock.t += ms;
    };
    return { clock, tick, store, server, inbox, agents, tokens, disk, saved: () => saved };
}

/** What a comment's row shows, as kinds. */
function kinds(inbox: AgentInbox, id: string): string[] {
    return inbox.statuses(id).map((status) => (status.kind === 'problem' ? `problem:${status.problem}` : status.kind));
}

afterEach(() => {
    vi.useRealTimers();
    setLanguageForTests('en');
    setAgentStatusSource(null);
});

describe('reading @ in a comment', () => {
    it('finds @name after Chinese text or a full-width ＠, but not in an address, a path or code', () => {
        expect(mentionedLogins('请@helper看看，cc ＠Scout-2 和 @helper')).toEqual(['helper', 'scout-2']);
        expect(mentionedLogins('mail a@b.org, see x/@y and ./@z')).toEqual([]);
        expect(mentionedLogins('`@helper` and\n```\n@scout\n```')).toEqual([]);
        expect(mentionedLogins('@helper。@scout!')).toEqual(['helper', 'scout']);
        expect(mentionedLogins('@helper-')).toEqual([]);
    });

    it('makes an address into the inbox URL, adding wechat-clawbot’s path to a bare host', () => {
        expect(inboxUrl('127.0.0.1:3080')).toBe(INBOX);
        expect(inboxUrl('https://mac.example.ts.net:3080/')).toBe('https://mac.example.ts.net:3080/plugins/clawbot/inbox');
        expect(inboxUrl('http://host:1/own/path?x=1#y')).toBe('http://host:1/own/path');
        expect(inboxUrl('http://user:pass@host')).toBeNull();
        expect(inboxUrl('ftp://host')).toBeNull();
        expect(inboxUrl('  ')).toBeNull();
    });

    it('keeps only agents that can be addressed: valid, not AlphainO’s own authors, once each', () => {
        const agents = normalizeAgents([
            { login: 'Helper', name: ' Helper Bot ', url: ' 127.0.0.1:3080 ' },
            { login: 'helper', name: 'again' },
            { login: 'claude', name: 'Claude' },
            { login: 'two--dashes' },
            { login: 'Bad Name' },
            { login: 'scout', enabled: false },
            'junk',
        ]);
        expect(agents).toEqual([
            { login: 'helper', name: 'Helper Bot', url: '127.0.0.1:3080', enabled: true, mode: 'push' as const },
            { login: 'scout', name: '', url: '', enabled: false, mode: 'push' as const },
        ]);
    });

    it('titles an item with the note’s name and the start of the ask', () => {
        expect(itemTitle('Biology/Bees.md', '@helper what does the angle mean?')).toBe('Bees: what does the angle mean?');
        const long = itemTitle('Bees.md', '@helper please check the angle of the waggle dance described here in detail');
        expect(long.startsWith('Bees: please check the angle')).toBe(true);
        expect(long.endsWith('…')).toBe(true);
        expect([...long.slice('Bees: '.length)].length).toBe(41);
    });

    it('finds the @ being typed before the caret and the agents it can mean', () => {
        expect(mentionQueryAt('请@he', 4)).toEqual({ from: 1, query: 'he' });
        expect(mentionQueryAt('see ＠', 5)).toEqual({ from: 4, query: '' });
        expect(mentionQueryAt('mail a@b', 8)).toBeNull();
        expect(mentionQueryAt('@helper done', 12)).toBeNull();
        const options = [
            { login: 'scout', name: 'Field Helper' },
            { login: 'helper', name: 'Helper Bot' },
        ];
        expect(matchingOptions(options, 'help').map((one) => one.login)).toEqual(['helper', 'scout']);
        expect(matchingOptions(options, '').map((one) => one.login)).toEqual(['scout', 'helper']);
        expect(matchingOptions(options, 'xyz')).toEqual([]);
    });
});

describe('sending an ask', () => {
    it('sends a comment written here with @ at once, with what the agent needs to answer in the thread', async () => {
        const { store, server, inbox } = setup();
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper what does the angle mean?' });
        await inbox.flush();

        expect(server.posts()).toHaveLength(1);
        const [call] = server.posts();
        expect(call.url).toBe(INBOX);
        expect(call.headers.authorization).toBe('Bearer secret-token');
        expect(call.headers['content-type']).toBe('application/json');
        expect(call.body).toEqual({
            id: thread.root.id,
            source: 'alphaino',
            agent: 'helper',
            text: '@helper what does the angle mean?',
            title: 'Bees: what does the angle mean?',
            context: { note: 'Biology/Bees.md', quote: 'waggle dance', thread: [] },
            reply: { kind: 'alphaino-comment', vault: 'Vault', dataFolder: 'Agent/.alphaino', thread: thread.root.id, parent: thread.root.id },
            group: thread.root.id,
            at: thread.root.createdAt,
            device: 'mac',
        });
        expect(inbox.statuses(thread.root.id)).toEqual([{ agent: 'helper', name: 'Helper Bot', kind: 'submitted', at: '2026-12-03T16:00:00.000Z', detail: undefined }]);
    });

    it('says when it was typed in the note’s text, and on which line, so the agent reads the note around it', async () => {
        const lines = new Map<string, number>();
        const { store, server, inbox } = setup({ bodyAskLine: (id) => lines.get(id) });
        const text = 'Bees\n\n@helper tidy this paragraph';
        const from = text.indexOf('@helper');
        const anchor = captureAnchor('Biology/Bees.md', text, { from, to: text.length });
        const id = '00000000-0000-4000-8000-0000000000aa';
        lines.set(id, 3);
        await store.addThread({ actor: 'user', anchor, text: anchor.quote, id });
        await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper what does the angle mean?' });
        await inbox.flush();
        expect(server.posts().map((call) => call.body?.context)).toEqual([
            { note: 'Biology/Bees.md', quote: '@helper tidy this paragraph', thread: [], place: 'body', line: 3 },
            { note: 'Biology/Bees.md', quote: 'waggle dance', thread: [] },
        ]);
    });

    it('sends nothing for a comment without an agent, for an unknown name, for code, or for a comment AlphainO wrote', async () => {
        const { store, server, inbox } = setup();
        await store.addThread({ actor: 'user', anchor: ANCHOR, text: 'Just a note' });
        await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@nobody look' });
        await store.addThread({ actor: 'user', anchor: ANCHOR, text: 'type `@helper` to ask' });
        await store.addThread({ actor: 'alphaino', anchor: ANCHOR, text: '@helper from the chat' });
        await inbox.flush();
        expect(server.calls).toEqual([]);
    });

    it('asks every agent the comment names, each once', async () => {
        const { store, server, inbox } = setup({
            agents: [
                { login: 'helper', name: 'Helper Bot', url: '127.0.0.1:3080', enabled: true, mode: 'push' as const },
                { login: 'scout', name: '', url: 'http://other:9/inbox', enabled: true, mode: 'push' as const },
            ],
            tokens: { helper: 'a', scout: 'b' },
        });
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper and @scout, and @helper again' });
        await inbox.flush();
        expect(server.posts().map((call) => [call.url, call.body?.agent, call.headers.authorization])).toEqual([
            [INBOX, 'helper', 'Bearer a'],
            ['http://other:9/inbox', 'scout', 'Bearer b'],
        ]);
        expect(inbox.statuses(thread.root.id).map((status) => status.name)).toEqual(['Helper Bot', 'scout']);
    });

    it('asks the agent again when the user replies to its comment, with the thread so far', async () => {
        const { store, server, inbox, tick } = setup();
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper what does the angle mean?' });
        await inbox.flush();
        tick();
        const answer = await store.reply({ actor: HELPER, threadId: thread.root.id, text: 'The direction to the flowers. Which hive?' });
        tick();
        const reply = await store.reply({ actor: 'user', threadId: thread.root.id, text: 'The one on the roof.' });
        await inbox.flush();

        expect(server.posts()).toHaveLength(2);
        const second = server.posts()[1].body as InboxPost;
        expect(second).toMatchObject({ id: reply.id, agent: 'helper', group: thread.root.id, reply: { thread: thread.root.id, parent: reply.id } });
        expect(second.context?.thread).toEqual([
            { actor: 'user', text: '@helper what does the angle mean?', at: thread.root.createdAt },
            { actor: 'helper', text: 'The direction to the flowers. Which hive?', at: answer.createdAt },
        ]);
        // The comment after the user's own does not ask anyone.
        tick();
        await store.reply({ actor: 'user', threadId: thread.root.id, text: 'Also, thanks.' });
        await inbox.flush();
        expect(server.posts()).toHaveLength(2);
        // Reply on the agent's row does, wherever it lands.
        tick();
        const onRow = await store.reply({ actor: 'user', threadId: thread.root.id, parentId: answer.id, text: 'About the hive: the old one.' });
        await inbox.flush();
        expect(server.posts().map((call) => call.body?.id)).toEqual([thread.root.id, reply.id, onRow.id]);
    });

    it('sends an edit of a queued ask again, and withdraws it when the @ is taken out', async () => {
        const { store, server, inbox, tick } = setup();
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper first words' });
        await inbox.flush();
        tick();
        await store.edit({ actor: 'user', id: thread.root.id, text: '@helper better words' });
        await inbox.flush();
        expect(server.posts().map((call) => call.body?.text)).toEqual(['@helper first words', '@helper better words']);
        // An edit that changes nothing is not sent.
        await store.edit({ actor: 'user', id: thread.root.id, text: '@helper better words' });
        await inbox.flush();
        expect(server.posts()).toHaveLength(2);

        tick();
        await store.edit({ actor: 'user', id: thread.root.id, text: 'never mind' });
        await inbox.flush();
        expect(server.posts()[2].body).toMatchObject({ id: thread.root.id, cancel: true });
        expect(kinds(inbox, thread.root.id)).toEqual(['canceled']);
    });

    it('runs a pass again for an ask written while a send was on its way', async () => {
        const { store, server, inbox } = setup();
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        server.answer = async (call) => {
            if (call.body?.text === '@helper one') await held;
            return undefined;
        };
        await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper one' });
        const pass = inbox.flush();
        await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper two' });
        release();
        await pass;
        expect(server.posts().map((call) => call.body?.text)).toEqual(['@helper one', '@helper two']);
    });
});

describe('when a send does not go through', () => {
    it('tries again later, waiting longer each time, and says when', async () => {
        const { store, server, inbox, tick, clock } = setup();
        server.answer = () => ({ throws: 'connect ECONNREFUSED' });
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        await inbox.flush();
        expect(inbox.statuses(thread.root.id)).toEqual([
            { agent: 'helper', name: 'Helper Bot', kind: 'retrying', at: new Date(clock.t + 30_000).toISOString(), detail: 'connect ECONNREFUSED' },
        ]);
        tick(10_000);
        await inbox.flush();
        expect(server.posts()).toHaveLength(1);
        tick(20_000);
        await inbox.flush();
        expect(server.posts()).toHaveLength(2);
        expect(inbox.statuses(thread.root.id)[0].at).toBe(new Date(clock.t + 60_000).toISOString());

        server.answer = null;
        tick(60_000);
        await inbox.flush();
        expect(kinds(inbox, thread.root.id)).toEqual(['submitted']);
    });

    it('stops on a refused token, a wrong name or a refused ask, and tries again after the settings change', async () => {
        const { store, server, inbox, tokens } = setup();
        server.answer = (call) => (call.body?.text.includes('token') ? { status: 401, body: { ok: false, error: 'bad token' } } : call.body?.text.includes('name') ? { status: 404, body: { ok: false } } : { status: 400, body: { ok: false, error: 'id too long' } });
        const a = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper token' });
        const b = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper name' });
        const c = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper other' });
        await inbox.flush();
        expect([kinds(inbox, a.root.id), kinds(inbox, b.root.id), kinds(inbox, c.root.id)]).toEqual([['problem:token'], ['problem:name'], ['problem:refused']]);
        expect(inbox.statuses(c.root.id)[0].detail).toBe('id too long');
        await inbox.flush();
        expect(server.posts()).toHaveLength(3);

        server.answer = null;
        tokens.helper = 'right-token';
        inbox.settingsChanged();
        await inbox.flush();
        expect(server.posts().slice(3).map((call) => call.headers.authorization)).toEqual(['Bearer right-token', 'Bearer right-token', 'Bearer right-token']);
        expect(kinds(inbox, a.root.id)).toEqual(['submitted']);
    });

    it('waits half an hour when the agent is not taking requests', async () => {
        const { store, server, inbox, tick, clock } = setup();
        server.answer = () => ({ status: 403, body: { ok: false, error: 'inbox is off' } });
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        await inbox.flush();
        expect(inbox.statuses(thread.root.id)).toEqual([
            { agent: 'helper', name: 'Helper Bot', kind: 'problem', problem: 'off', detail: 'inbox is off', at: new Date(clock.t + 30 * 60_000).toISOString() },
        ]);
        server.answer = null;
        tick(29 * 60_000);
        await inbox.flush();
        expect(server.posts()).toHaveLength(1);
        tick(60_000);
        await inbox.flush();
        expect(kinds(inbox, thread.root.id)).toEqual(['submitted']);
    });

    it('sends nothing without a token, or to an agent turned off here, until the settings change', async () => {
        const { store, server, inbox, tokens, agents } = setup({ tokens: {} });
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        await inbox.flush();
        expect(server.calls).toEqual([]);
        expect(kinds(inbox, thread.root.id)).toEqual(['problem:no-token']);

        agents[0].enabled = false;
        tokens.helper = 'secret-token';
        inbox.settingsChanged();
        await inbox.flush();
        expect(server.calls).toEqual([]);
        expect(inbox.statuses(thread.root.id)[0]).toMatchObject({ kind: 'problem', problem: 'off', detail: 'here' });

        agents[0].enabled = true;
        inbox.settingsChanged();
        await inbox.flush();
        expect(kinds(inbox, thread.root.id)).toEqual(['submitted']);
    });

    it('counts an answer without a readable item as taken', async () => {
        const { store, server, inbox } = setup();
        server.answer = () => ({ status: 200, body: { ok: true } });
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        await inbox.flush();
        expect(kinds(inbox, thread.root.id)).toEqual(['submitted']);
    });
});

describe('withdrawing an ask', () => {
    it('withdraws a deleted ask once its Undo has run out, and keeps it when undone', async () => {
        const { store, server, inbox, tick } = setup();
        const kept = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper keep me' });
        const gone = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper drop me' });
        await inbox.flush();
        await store.setDeleted({ actor: 'user', id: kept.root.id, deleted: true });
        await store.setDeleted({ actor: 'user', id: gone.root.id, deleted: true });
        await inbox.flush();
        expect(server.posts()).toHaveLength(2);
        tick(3000);
        await store.undoDeletion({ actor: 'user', id: kept.root.id });
        tick(WITHDRAW_GRACE_MS);
        await inbox.flush();
        expect(server.posts().slice(2).map((call) => call.body)).toEqual([expect.objectContaining({ id: gone.root.id, cancel: true })]);
        expect(kinds(inbox, gone.root.id)).toEqual(['canceled']);
        expect(kinds(inbox, kept.root.id)).toEqual(['submitted']);
    });

    it('drops an ask deleted before the agent took it, without telling the agent', async () => {
        const { store, server, inbox, tick } = setup();
        server.answer = () => ({ throws: 'offline' });
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        await inbox.flush();
        await store.setDeleted({ actor: 'user', id: thread.root.id, deleted: true });
        server.answer = null;
        tick(WITHDRAW_GRACE_MS + 60_000);
        await inbox.flush();
        expect(server.posts()).toHaveLength(1);
        expect(inbox.statuses(thread.root.id)).toEqual([]);
    });

    it('withdraws an ask deleted while it was being sent', async () => {
        const { store, server, inbox, tick } = setup();
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        server.answer = async (call) => {
            if (!call.body?.cancel) await held;
            return undefined;
        };
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        const pass = inbox.flush();
        await store.setDeleted({ actor: 'user', id: thread.root.id, deleted: true });
        release();
        await pass;
        tick(WITHDRAW_GRACE_MS);
        await inbox.flush();
        expect(server.posts().map((call) => Boolean(call.body?.cancel))).toEqual([false, true]);
        expect(kinds(inbox, thread.root.id)).toEqual(['canceled']);
    });

    it('withdraws an ask edited while it was being sent, even when the edit could not be sent', async () => {
        const { store, server, inbox, tick } = setup();
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        server.answer = async (call) => {
            if (call.body?.text === '@helper first') {
                await held;
                return undefined;
            }
            return call.body?.cancel ? undefined : { throws: 'offline' };
        };
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper first' });
        const pass = inbox.flush();
        await store.edit({ actor: 'user', id: thread.root.id, text: '@helper second' });
        release();
        await pass;
        await store.setDeleted({ actor: 'user', id: thread.root.id, deleted: true });
        tick(WITHDRAW_GRACE_MS);
        await inbox.flush();
        expect(server.posts().map((call) => [call.body?.text, Boolean(call.body?.cancel)])).toEqual([
            ['@helper first', false],
            ['@helper second', false],
            ['@helper second', true],
        ]);
    });

    it('withdraws everything a thread asked when it is resolved, at once', async () => {
        const { store, server, inbox, tick } = setup();
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper first' });
        tick();
        const reply = await store.reply({ actor: 'user', threadId: thread.root.id, text: '@helper second' });
        await inbox.flush();
        await store.setResolved({ actor: 'user', threadId: thread.root.id, resolved: true });
        await inbox.flush();
        expect(server.posts().slice(2).map((call) => [call.body?.id, call.body?.cancel])).toEqual([
            [thread.root.id, true],
            [reply.id, true],
        ]);
    });

    it('withdraws the replies under a permanently deleted comment, after the Undo', async () => {
        const { store, server, inbox, tick } = setup();
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: 'A question' });
        tick();
        const ask = await store.reply({ actor: 'user', threadId: thread.root.id, text: '@helper look at this' });
        await inbox.flush();
        await store.purge({ actor: 'user', id: thread.root.id });
        await inbox.flush();
        expect(server.posts()).toHaveLength(1);
        tick(WITHDRAW_GRACE_MS);
        await inbox.flush();
        expect(server.posts()[1].body).toMatchObject({ id: ask.id, cancel: true });
    });
});

describe('the agent’s states', () => {
    it('looks the states up and asks again for an ask the agent lost', async () => {
        const { store, server, inbox } = setup();
        const answered = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper one' });
        const lost = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper two' });
        await inbox.flush();
        (server.items.get(answered.root.id) as InboxItem).state = 'completed';
        server.items.delete(lost.root.id);
        await inbox.refresh(true);
        await inbox.flush();
        const get = server.gets()[0];
        expect(get.url).toBe(`${INBOX}?source=alphaino&ids=${answered.root.id},${lost.root.id}`);
        expect(get.headers.authorization).toBe('Bearer secret-token');
        expect(kinds(inbox, answered.root.id)).toEqual(['completed']);
        expect(server.posts().map((call) => call.body?.id)).toEqual([answered.root.id, lost.root.id, lost.root.id]);
        expect(kinds(inbox, lost.root.id)).toEqual(['submitted']);
        // A finished ask is not looked up again.
        await inbox.refresh(true);
        expect(server.gets()[1].url).toBe(`${INBOX}?source=alphaino&ids=${lost.root.id}`);
    });

    it('looks up the state soon when the agent’s answer is on screen, once', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { store, server, inbox, tick } = setup();
        const thread = await store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        await inbox.flush();
        inbox.watch(thread.root, store.thread(thread.root.id)!);
        await vi.advanceTimersByTimeAsync(5000);
        expect(server.gets()).toHaveLength(0);

        tick();
        await store.reply({ actor: HELPER, threadId: thread.root.id, text: 'Done.' });
        (server.items.get(thread.root.id) as InboxItem).state = 'input-required';
        const shown = () => inbox.watch(store.record(thread.root.id)!, store.thread(thread.root.id)!);
        shown();
        shown();
        await vi.advanceTimersByTimeAsync(2000);
        expect(server.gets()).toHaveLength(1);
        expect(kinds(inbox, thread.root.id)).toEqual(['input-required']);
        tick();
        shown();
        await vi.advanceTimersByTimeAsync(5000);
        expect(server.gets()).toHaveLength(1);
        inbox.dispose();
    });

    it('shows the state of an ask written on another computer, never sends it, and withdraws it when resolved here', async () => {
        const elsewhere = setup();
        const thread = await elsewhere.store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper from the other computer' });

        const here = setup({ disk: elsewhere.disk });
        await here.store.load();
        here.server.items.set(thread.root.id, { id: thread.root.id, state: 'working' });
        const record = here.store.record(thread.root.id) as CommentRecord;
        here.inbox.watch(record, here.store.thread(thread.root.id)!);
        await here.inbox.flush();
        expect(here.server.posts()).toEqual([]);
        await here.inbox.refresh();
        expect(kinds(here.inbox, thread.root.id)).toEqual(['working']);

        await here.store.setResolved({ actor: 'user', threadId: thread.root.id, resolved: true });
        await here.inbox.flush();
        expect(here.server.posts().map((call) => [call.body?.id, call.body?.cancel])).toEqual([[thread.root.id, true]]);
        expect(kinds(here.inbox, thread.root.id)).toEqual(['canceled']);
    });

    it('keeps the outbox across restarts, still waiting on the settings', async () => {
        const first = setup({ tokens: {} });
        const thread = await first.store.addThread({ actor: 'user', anchor: ANCHOR, text: '@helper hi' });
        await first.inbox.flush();
        expect(kinds(first.inbox, thread.root.id)).toEqual(['problem:no-token']);

        const second = setup({ stored: first.saved(), disk: first.disk, tokens: { helper: 'secret-token' } });
        await second.store.load();
        await second.inbox.flush();
        expect(second.server.posts()).toEqual([]);
        expect(kinds(second.inbox, thread.root.id)).toEqual(['problem:no-token']);
        second.inbox.settingsChanged();
        await second.inbox.flush();
        expect(second.server.posts().map((call) => call.body?.id)).toEqual([thread.root.id]);
    });
});

describe('what a comment’s row shows', () => {
    it('names the agent and the state, with the full sentence as the tooltip, in Chinese too', () => {
        const record = { id: 'c1' } as CommentRecord;
        const statuses = [
            { agent: 'helper', name: 'Helper Bot', kind: 'submitted' as const, at: undefined },
            { agent: 'scout', name: 'scout', kind: 'completed' as const },
            { agent: 'other', name: 'Other', kind: 'problem' as const, problem: 'token' as const },
            { agent: 'late', name: 'Late', kind: 'retrying' as const, at: new Date(2026, 11, 3, 9, 5).toISOString(), detail: 'offline' },
        ];
        setAgentStatusSource({ statuses: () => statuses, subscribe: () => () => undefined });
        expect(agentChips(record).map((chip) => [chip.label, chip.tone])).toEqual([
            ['Helper Bot: Queued', 'gray'],
            ['scout: Answered', 'green'],
            ['Other: Token rejected', 'red'],
            ['Late: Not sent yet', 'orange'],
        ]);
        expect(agentChips(record)[2].tooltip).toBe('Other did not accept the token. Check it in Settings → Agents.');
        setLanguageForTests('zh-CN');
        expect(agentChips(record).map((chip) => chip.label)).toEqual(['Helper Bot：排队中', 'scout：已回复', 'Other：令牌不对', 'Late：待发送']);
    });

    it('has Chinese for every sentence the agent feature shows', () => {
        const files = ['src/agents/inbox.ts', 'src/agents/settingsSection.ts', 'src/comments/ui/agentStatus.ts', 'src/comments/ui/mentions.ts'];
        const missing: string[] = [];
        for (const file of files) {
            const source = readFileSync(file, 'utf8');
            for (const match of source.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) if (!(match[1] in ZH)) missing.push(match[1]);
            // States are passed through t() by name.
            for (const match of source.matchAll(/\blabel\('((?:[^'\\]|\\.)*)'\)/g)) if (!(match[1] in ZH)) missing.push(match[1]);
        }
        expect(missing).toEqual([]);
    });
});

describe('checking an agent in Settings', () => {
    function host(answer: (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number }>, token = 'secret-token'): AgentSettingsHost {
        return {
            agents: () => [],
            saveAgents: () => undefined,
            mcpAddress: () => null,
            bodyAsks: () => true,
            setBodyAsks: () => undefined,
            agentToken: () => token,
            setAgentToken: () => undefined,
            fetch: async (url, init) => ({ ...(await answer(url, init)), json: async () => null }),
        };
    }
    const agent = { login: 'helper', name: '', url: '127.0.0.1:3080', enabled: true, mode: 'push' as const };

    it('looks up an id the agent cannot have, and says what the answer means', async () => {
        const seen: string[] = [];
        const ok = host(async (url, init) => {
            seen.push(`${url} ${init.headers.authorization}`);
            return { status: 200 };
        });
        expect(await checkAgent(ok, agent)).toBe('Connected: the inbox takes this token.');
        expect(seen).toEqual([`${INBOX}?source=alphaino&ids=alphaino-check Bearer secret-token`]);
        expect(await checkAgent(host(async () => ({ status: 401 })), agent)).toBe('The inbox did not accept the token.');
        expect(await checkAgent(host(async () => ({ status: 403 })), agent)).toBe('The inbox is turned off on the agent’s side.');
        expect(await checkAgent(host(async () => ({ status: 404 })), agent)).toBe('Nothing answers at this address as an inbox. Check the address.');
        expect(await checkAgent(host(async () => ({ status: 500 })), agent)).toBe('The inbox answered with HTTP 500.');
        expect(await checkAgent(host(async () => Promise.reject(new Error('connect ECONNREFUSED'))), agent)).toBe('Not reachable: connect ECONNREFUSED');
        expect(await checkAgent(host(async () => ({ status: 200 }), ''), agent)).toBe('Enter the token first.');
        expect(await checkAgent(ok, { ...agent, url: '' })).toBe('Enter the inbox address first.');
    });
});
