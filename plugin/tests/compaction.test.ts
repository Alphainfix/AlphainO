import { describe, expect, it } from 'vitest';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import type { ThreadCompaction } from '@beaver/agent-llm/threadCompaction';
import type { ChatProvider, ChatRequest, StreamEvent } from '@beaver/agent-llm/types';
import { SUMMARY_PROMPT, firstRequestInputTokens, maybeCompactConversation, newestRunWithUsage, type CompactionHost } from '../src/agent/compaction';
import { newRun, runTurn } from '../src/agent/runTurn';
import { installRuntime } from '../src/runtime';
import { PREF_DEFAULTS, PrefStore, normalizeSettings } from '../src/settings';
import { ConversationStore, compactionOf, fromFile, toFile, type Conversation, type FileAdapter } from '../src/store/conversations';

const settings = normalizeSettings({});
installRuntime(new PrefStore(() => settings, () => {}), false);

/** A vault folder in memory; `delay` holds every write back for that many ms, to catch writes landing out of order. */
function memoryAdapter(delay = 0): FileAdapter & { files: Map<string, string> } {
    const files = new Map<string, string>();
    const folders = new Set<string>();
    return {
        files,
        exists: async (path) => files.has(path) || folders.has(path),
        mkdir: async (path) => void folders.add(path),
        read: async (path) => files.get(path) ?? '',
        write: async (path, data) => {
            if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
            files.set(path, data);
        },
        remove: async (path) => void files.delete(path),
        list: async () => ({ files: [...files.keys()], folders: [] }),
    };
}

function run(n: number, extra: Partial<AgentRun> = {}): AgentRun {
    return {
        id: `r${n}`,
        user_id: 'local',
        thread_id: 'c1',
        agent_name: 'alphaino',
        user_prompt: { content: `Question ${n}` } as AgentRun['user_prompt'],
        status: 'completed',
        model_messages: [{ kind: 'response', parts: [{ part_kind: 'text', content: `Answer ${n}.` }] }] as AgentRun['model_messages'],
        model_name: 'fake-1',
        provider_name: 'Fake',
        created_at: '2026-11-27T00:00:00.000Z',
        consent_to_share: false,
        ...extra,
    } as AgentRun;
}

function chat(count: number, extra: Partial<Conversation> = {}): Conversation {
    return {
        id: '11111111-2222-4333-8444-555555555555',
        name: 'Bees',
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
        archivedAt: null,
        compaction: null,
        runs: Array.from({ length: count }, (_, i) => run(i + 1)),
        ...extra,
    };
}

const SUMMARY = 'Topic: bees. Key findings so far: bees eat nectar and pollen; pollen is protein. Open questions: none.';

/** A model that answers every request with `text`, keeping what it was sent. */
function fakeModel(text: string, seen: ChatRequest[] = []): ChatProvider {
    return {
        label: 'Fake',
        model: 'fake-1',
        wireFormat: 'openai',
        async stream(request: ChatRequest, onEvent: (event: StreamEvent) => void) {
            seen.push({ ...request, messages: [...request.messages] });
            onEvent({ type: 'text', text });
            onEvent({ type: 'done', stopReason: 'end_turn', toolCalls: [] });
        },
    } as ChatProvider;
}

/** The summary pass on a store in memory, with AlphainO's defaults unless `prefs` says otherwise. */
function host(store: ConversationStore, provider: ChatProvider | null, prefs: Record<string, unknown> = {}, window?: number) {
    const compacted: Array<{ record: ThreadCompaction; covered: number }> = [];
    const value: CompactionHost = {
        pref: (key) => (key in prefs ? prefs[key] : PREF_DEFAULTS[key]),
        contextWindow: () => window,
        provider: () => provider,
        load: (id) => store.load(id),
        store: (id, record, onlyIfStill) => store.setCompaction(id, record, onlyIfStill),
        compacted: (_id, record, covered) => compacted.push({ record, covered }),
    };
    return { value, compacted };
}

/** The messages a question sends after `priorRuns`, with `extra` (a summary, how much tool detail to keep). */
async function sendWith(priorRuns: AgentRun[], extra: Record<string, unknown>) {
    const seen: ChatRequest[] = [];
    await runTurn({
        run: newRun({ id: 'now', threadId: 'c1', question: 'And now?', model: 'fake-1', providerLabel: 'Fake', now: new Date() }),
        priorRuns,
        provider: fakeModel('Fine.', seen),
        systemPrompt: 'You are a test.',
        signal: new AbortController().signal,
        onUpdate: () => {},
        ...extra,
    });
    return seen[0].messages;
}

describe('conversation files keep the summary', () => {
    it('writes and reads it back, as AlphainZ stores it on the thread', () => {
        const record: ThreadCompaction = { summary: SUMMARY, throughRunId: 'r9', createdAt: '2026-11-27T01:00:00.000Z', runCount: 9 };
        const file = toFile(chat(13, { compaction: record }), '0.0.1', 'device', new Date());
        expect(file.thread.compaction).toEqual(record);
        expect(fromFile(JSON.stringify(file))?.compaction).toEqual(record);
        // A file without one (every file before this version wrote null) has none.
        expect(fromFile(JSON.stringify(toFile(chat(2), '0.0.1', 'device', new Date())))?.compaction).toBeNull();
    });

    it('reads a record from elsewhere as AlphainZ’s database does: cut when oversized, a bad count is 1, junk is none', () => {
        expect(compactionOf({ summary: 'x'.repeat(5000), throughRunId: 'r1', createdAt: 'c', runCount: 3 })?.summary.length).toBe(4001);
        expect(compactionOf({ summary: SUMMARY, throughRunId: 'r1', runCount: 'many' })).toEqual({ summary: SUMMARY, throughRunId: 'r1', createdAt: '', runCount: 1 });
        expect(compactionOf({ summary: '  ', throughRunId: 'r1' })).toBeNull();
        expect(compactionOf({ summary: SUMMARY })).toBeNull();
        expect(compactionOf('a summary')).toBeNull();
    });

    it('stores a summary after the writes asked for before it, and drops it when the summary changed meanwhile', async () => {
        const adapter = memoryAdapter(15);
        const store = new ConversationStore(adapter, () => 'Agent/.alphaino', '0.0.1', 'device');
        const conversation = chat(12);
        await store.save(conversation);
        // An answer's save still under way, then a summary: the summary is written onto the saved answer, not under it.
        const saving = store.save({ ...conversation, runs: [...conversation.runs, run(13)] });
        const record: ThreadCompaction = { summary: SUMMARY, throughRunId: 'r9', createdAt: '2026-11-27T01:00:00.000Z', runCount: 9 };
        const stored = await store.setCompaction(conversation.id, record, null);
        await saving;
        const now = await store.load(conversation.id);
        expect(stored).toBe(true);
        expect(now?.runs).toHaveLength(13);
        expect(now?.compaction).toEqual(record);
        // A pass that started before this summary (it expected none) must not write over it.
        expect(await store.setCompaction(conversation.id, { ...record, summary: `${SUMMARY} Older pass.`, createdAt: 'later' }, null)).toBe(false);
        expect((await store.load(conversation.id))?.compaction?.summary).toBe(SUMMARY);
        // Discarding needs no check.
        expect(await store.setCompaction(conversation.id, null)).toBe(true);
        expect((await store.load(conversation.id))?.compaction).toBeNull();
    });
});

describe('a whole save keeps the summary the file holds', () => {
    it('so a copy made before a summary was stored, or discarded, cannot write the old one back', async () => {
        const store = new ConversationStore(memoryAdapter(), () => 'Agent/.alphaino', '0.0.1', 'device');
        const stale = chat(12);
        await store.save(stale);
        const record: ThreadCompaction = { summary: SUMMARY, throughRunId: 'r8', createdAt: '2026-11-27T02:00:00.000Z', runCount: 8 };
        expect(await store.setCompaction(stale.id, record, null)).toBe(true);
        // The view that started the pass was closed meanwhile: its copy, one answer longer, has no summary.
        await store.save({ ...stale, runs: [...stale.runs, run(13)] });
        expect((await store.load(stale.id))?.compaction).toEqual(record);
        expect((await store.load(stale.id))?.runs).toHaveLength(13);
        // Discarded, then an answer's save from a copy that still had it: it stays discarded.
        expect(await store.setCompaction(stale.id, null)).toBe(true);
        await store.save({ ...stale, compaction: record, runs: [...stale.runs, run(13), run(14)] });
        expect((await store.load(stale.id))?.compaction).toBeNull();
        expect((await store.load(stale.id))?.runs).toHaveLength(14);
    });

    it('writes a new chat as given', async () => {
        const store = new ConversationStore(memoryAdapter(), () => 'Agent/.alphaino', '0.0.1', 'device');
        await store.save(chat(2));
        expect((await store.load(chat(2).id))?.compaction).toBeNull();
    });
});

describe('maybeCompactConversation (AlphainZ’s maybeCompactThread)', () => {
    async function setUp(conversation: Conversation) {
        const store = new ConversationStore(memoryAdapter(), () => 'Agent/.alphaino', '0.0.1', 'device');
        await store.save(conversation);
        return store;
    }

    it('summarizes all but the newest four once a chat has more than 10 exchanges', async () => {
        const store = await setUp(chat(11));
        const seen: ChatRequest[] = [];
        const { value, compacted } = host(store, fakeModel(SUMMARY, seen));
        expect(await maybeCompactConversation(value, chat(11).id)).toBe('compacted');
        const record = (await store.load(chat(11).id))?.compaction;
        expect(record).toMatchObject({ summary: SUMMARY, throughRunId: 'r7', runCount: 7 });
        expect(compacted).toEqual([{ record, covered: 7 }]);
        // Asked with AlphainO's prompt and no tools, over the exchanges covered only.
        expect(seen).toHaveLength(1);
        expect(seen[0].messages[0]).toEqual({ role: 'system', content: SUMMARY_PROMPT });
        expect(SUMMARY_PROMPT).toContain('Obsidian vault');
        expect(SUMMARY_PROMPT).toContain('[[Note#Heading]] links');
        expect(seen[0].tools).toEqual([]);
        expect(String(seen[0].messages[1].content)).toContain('Question 7');
        expect(String(seen[0].messages[1].content)).not.toContain('Question 8');
        // The runs themselves are untouched.
        expect((await store.load(chat(11).id))?.runs).toEqual(chat(11).runs);
    });

    it('does nothing at 10 exchanges, while it is off, or without a model', async () => {
        const store = await setUp(chat(10));
        const seen: ChatRequest[] = [];
        expect(await maybeCompactConversation(host(store, fakeModel(SUMMARY, seen)).value, chat(10).id)).toBe('skipped');
        const longer = await setUp(chat(14));
        expect(await maybeCompactConversation(host(longer, fakeModel(SUMMARY, seen), { contextCompactionEnabled: false }).value, chat(14).id)).toBe('skipped');
        expect(await maybeCompactConversation(host(longer, null).value, chat(14).id)).toBe('skipped');
        expect(seen).toHaveLength(0);
        expect((await longer.load(chat(14).id))?.compaction).toBeNull();
    });

    it('follows "Compact after": 6 exchanges summarizes the 7th chat’s first three', async () => {
        const store = await setUp(chat(7));
        expect(await maybeCompactConversation(host(store, fakeModel(SUMMARY), { contextCompactionAfterRuns: 6 }).value, chat(7).id)).toBe('compacted');
        expect((await store.load(chat(7).id))?.compaction).toMatchObject({ throughRunId: 'r3', runCount: 3 });
    });

    it('compacts sooner when the newest answer’s first request passed the size, with real text to remove', async () => {
        const long = 'Pollen is protein. '.repeat(120);
        const heavy = (n: number) => run(n, { model_messages: [{ kind: 'response', parts: [{ part_kind: 'text', content: long }] }] as AgentRun['model_messages'] });
        const runs = [heavy(1), heavy(2), heavy(3), heavy(4), run(5), run(6), run(7), run(8, { total_usage: { model_requests: [{ input_tokens: 90_000 }, { input_tokens: 95_000 }] } as AgentRun['total_usage'] })];
        const store = await setUp(chat(0, { runs }));
        expect(await maybeCompactConversation(host(store, fakeModel(SUMMARY)).value, chat(0).id)).toBe('compacted');
        expect((await store.load(chat(0).id))?.compaction).toMatchObject({ throughRunId: 'r4', runCount: 4 });
        // Under the size it waits for the count; a smaller model's window lowers the size (70% of it).
        const lighter = runs.map((r) => (r.id === 'r8' ? { ...r, total_usage: { model_requests: [{ input_tokens: 60_000 }] } } : r)) as AgentRun[];
        const waiting = await setUp(chat(0, { runs: lighter }));
        expect(await maybeCompactConversation(host(waiting, fakeModel(SUMMARY)).value, chat(0).id)).toBe('skipped');
        expect(await maybeCompactConversation(host(waiting, fakeModel(SUMMARY), {}, 64_000).value, chat(0).id)).toBe('compacted');
    });

    it('rolls an earlier summary forward and counts on from it', async () => {
        const earlier: ThreadCompaction = { summary: 'Earlier: bees dance to show where flowers are.', throughRunId: 'r7', createdAt: '2026-11-27T01:00:00.000Z', runCount: 7 };
        const store = await setUp(chat(18, { compaction: earlier }));
        const seen: ChatRequest[] = [];
        expect(await maybeCompactConversation(host(store, fakeModel(SUMMARY, seen)).value, chat(18).id)).toBe('compacted');
        expect(String(seen[0].messages[1].content)).toContain('[Existing summary of even earlier exchanges');
        expect(String(seen[0].messages[1].content)).toContain('bees dance');
        expect(String(seen[0].messages[1].content)).not.toContain('Question 7');
        expect((await store.load(chat(18).id))?.compaction).toMatchObject({ throughRunId: 'r14', runCount: 14 });
    });

    it('leaves the chat as it was when the summary is unusable or the model fails', async () => {
        const store = await setUp(chat(12));
        expect(await maybeCompactConversation(host(store, fakeModel('Too short.')).value, chat(12).id)).toBe('failed');
        const broken = { label: 'Fake', model: 'fake-1', wireFormat: 'openai', stream: async () => { throw new Error('offline'); } } as unknown as ChatProvider;
        expect(await maybeCompactConversation(host(store, broken).value, chat(12).id)).toBe('failed');
        expect((await store.load(chat(12).id))?.compaction).toBeNull();
    });

    it('counts stopped and failed answers as exchanges, as a request replays them, and keeps a summary discarded while it was written discarded', async () => {
        const runs = chat(13).runs.map((r, i) =>
            i === 2 ? { ...r, status: 'canceled', model_messages: [] } : i === 6 ? { ...r, status: 'error' } : r,
        ) as AgentRun[];
        const store = await setUp(chat(0, { runs }));
        const seen: ChatRequest[] = [];
        // Thirteen exchanges, the stopped third and the failed seventh among them: all but the newest four are summarized.
        expect(await maybeCompactConversation(host(store, fakeModel(SUMMARY, seen)).value, chat(0).id)).toBe('compacted');
        const record = (await store.load(chat(0).id))?.compaction;
        expect(record).toMatchObject({ throughRunId: 'r9', runCount: 9 });
        const input = String(seen[0].messages[1].content);
        expect(input).toContain('User: Question 3\nAssistant: (no text)');
        expect(input).toContain('Question 7');
        // The next question replays what follows the cutoff: every exchange reaches the model, in full or summarized.
        const replayed = JSON.stringify(await sendWith(runs, { historySummary: { text: SUMMARY, throughRunId: record?.throughRunId, runCount: record?.runCount } }));
        for (let n = 1; n <= 13; n += 1) expect(n <= 9 ? input.includes(`Question ${n}\n`) : replayed.includes(`Question ${n}"`)).toBe(true);
        const full = await setUp(chat(12));
        const { value, compacted } = host(full, {
            label: 'Fake', model: 'fake-1', wireFormat: 'openai',
            async stream(_request: ChatRequest, onEvent: (event: StreamEvent) => void) {
                // The user discards a summary written meanwhile (here: another pass's) before this one is stored.
                await full.setCompaction(chat(12).id, { summary: 'Someone else’s summary of the earlier exchanges.', throughRunId: 'r2', createdAt: 'other', runCount: 2 });
                onEvent({ type: 'text', text: SUMMARY });
                onEvent({ type: 'done', stopReason: 'end_turn', toolCalls: [] });
            },
        } as ChatProvider);
        expect(await maybeCompactConversation(value, chat(12).id)).toBe('skipped');
        expect(compacted).toHaveLength(0);
        expect((await full.load(chat(12).id))?.compaction?.createdAt).toBe('other');
    });

    it('reads the size from the first request, from the newest answer that has usage', () => {
        expect(firstRequestInputTokens({ model_requests: [{ input_tokens: 5 }, { input_tokens: 9 }] })).toBe(5);
        expect(firstRequestInputTokens({ requests: 1, input_tokens: 7 })).toBe(7);
        expect(firstRequestInputTokens({ requests: 2, input_tokens: 7 })).toBeNull();
        expect(firstRequestInputTokens(undefined)).toBeNull();
        const runs = [run(1, { total_usage: { requests: 1, input_tokens: 3 } as AgentRun['total_usage'] }), run(2)];
        expect(newestRunWithUsage(runs)?.id).toBe('r1');
    });
});

describe('what a question sends with a summary', () => {
    const toolRun = (n: number): AgentRun =>
        run(n, {
            model_messages: [
                { kind: 'response', parts: [{ part_kind: 'tool-call', tool_name: 'read_note', tool_call_id: `c${n}`, args: '{"path":"Bees.md"}' }] },
                { kind: 'request', parts: [{ part_kind: 'tool-return', tool_name: 'read_note', tool_call_id: `c${n}`, content: 'Bee facts. '.repeat(60) }] },
                { kind: 'response', parts: [{ part_kind: 'text', content: `Answer ${n}.` }] },
            ] as AgentRun['model_messages'],
        });

    const send = sendWith;

    it('sends the summary right after the instructions, in place of the exchanges it covers', async () => {
        const messages = await send(chat(13).runs, { historySummary: { text: SUMMARY, throughRunId: 'r9', runCount: 9 } });
        expect(messages[1]).toEqual({ role: 'user', content: `[Summary of 9 earlier exchanges in this conversation — the originals are not repeated below]\n${SUMMARY}` });
        const sent = JSON.stringify(messages);
        expect(sent).not.toContain('Question 9');
        expect(sent).toContain('Question 10');
        expect(sent).toContain('Question 13');
    });

    it('without one sends the last 10 exchanges, and the summary still goes when its last exchange is gone', async () => {
        const plain = JSON.stringify(await send(chat(13).runs, {}));
        expect(plain).not.toContain('Question 3"');
        expect(plain).toContain('Question 4');
        const edited = await send(chat(5).runs, { historySummary: { text: SUMMARY, throughRunId: 'r9', runCount: 9 } });
        expect(String(edited[1].content)).toContain(SUMMARY);
        expect(JSON.stringify(edited)).toContain('Question 1');
    });

    it('shortens old tool detail unless that setting is off', async () => {
        const runs = [toolRun(1), toolRun(2), toolRun(3)];
        const trimmed = JSON.stringify(await send(runs, { keepToolDetailRuns: 2 }));
        expect(trimmed.match(/…\[trimmed\]/g)?.length).toBe(1);
        const full = JSON.stringify(await send(runs, { keepToolDetailRuns: Number.POSITIVE_INFINITY }));
        expect(full).not.toContain('[trimmed]');
    });
});
