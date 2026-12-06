import { describe, expect, it } from 'vitest';
import { captureAnchor } from '../src/comments/anchor';
import { foldRequests, validEvent, type CommentEvent } from '../src/comments/journal';
import { CommentStore } from '../src/comments/store';
import { askState, asksFor, connectedStatuses } from '../src/agents/asks';
import { normalizeAgents, reservedLogin } from '../src/agents/inbox';
import { createRequestToolDispatcher } from '../src/agents/requestTools';
import type { FileAdapter } from '../src/store/conversations';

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
const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const anchor = captureAnchor('Biology/Bees.md', NOTE, { from: NOTE.indexOf('waggle dance'), to: NOTE.indexOf('waggle dance') + 'waggle dance'.length });

function event(partial: Partial<CommentEvent> & Pick<CommentEvent, 'id' | 'entityId' | 'at' | 'patch'>): CommentEvent {
    return { schema: 1, entity: 'request', actor: 'helper', parents: [], ...partial };
}

/** A store with its own clock: each change a minute after the last. */
function storeWithClock(adapter = memoryAdapter()) {
    let counter = 100;
    let minute = 0;
    const clock = { now: Date.parse('2026-12-03T20:00:00.000Z') };
    const store = new CommentStore(adapter, () => 'Agent/.alphaino', () => ids(counter++), () => new Date(clock.now + minute++ * 60_000));
    return { store, adapter, clock };
}

describe('request records in the comment journal', () => {
    const commentId = ids(1);
    const entityId = `${commentId}--helper`;

    it('are written only by their agent or the user, with their own fields', () => {
        const good = event({ id: ids(10), entityId, at: '2026-12-03T20:00:00.000Z', patch: { commentId, state: 'working' } });
        expect(validEvent(good)).not.toBeNull();
        expect(validEvent({ ...good, actor: 'user' })).not.toBeNull();
        expect(validEvent({ ...good, actor: 'other' })).toBeNull();
        expect(validEvent({ ...good, patch: { commentId, text: 'hi' } as never })).toBeNull();
        expect(validEvent({ ...good, patch: { commentId: ids(2), state: 'working' } })).toBeNull();
        expect(validEvent({ ...good, entityId: commentId })).toBeNull();
    });

    it('fold to the latest change, skipping a value of the wrong kind', () => {
        const folded = foldRequests([
            event({ id: ids(10), entityId, at: '2026-12-03T20:00:00.000Z', patch: { commentId, state: 'working', note: 'reading' } }),
            event({ id: ids(11), entityId, actor: 'user', parents: [ids(10)], at: '2026-12-03T20:01:00.000Z', patch: { state: 'rejected' } }),
            event({ id: ids(12), entityId, parents: [ids(11)], at: '2026-12-03T20:02:00.000Z', patch: { state: 'done' as never, note: 7 as never } }),
        ]);
        expect(folded.get(entityId)).toMatchObject({ commentId, agent: 'helper', state: 'rejected', note: 'reading', by: 'helper' });
    });

    it('are kept by the store, read back by another, and refused from anyone else', async () => {
        const { store, adapter } = storeWithClock();
        const thread = await store.addThread({ actor: 'user', anchor, text: '@helper is this right?' });
        await expect(store.setRequest({ actor: 'other', commentId: thread.root.id, agent: 'helper', state: 'working' })).rejects.toThrow();
        await expect(store.setRequest({ actor: 'helper', commentId: thread.root.id, agent: 'helper', state: 'working', note: 'x'.repeat(501) })).rejects.toThrow();
        await expect(store.setRequest({ actor: 'helper', commentId: thread.root.id, agent: 'helper', state: 'working', until: 'soon' })).rejects.toThrow();
        await store.setRequest({ actor: 'helper', commentId: thread.root.id, agent: 'helper', state: 'working', note: 'Reading.', device: 'mac' });
        await store.setRequest({ actor: 'user', commentId: thread.root.id, agent: 'helper', state: 'submitted', until: '2026-12-04T09:00:00.000Z' });
        const again = new CommentStore(adapter, () => 'Agent/.alphaino');
        await again.load();
        expect(again.request(thread.root.id, 'helper')).toMatchObject({ state: 'submitted', note: '', until: '2026-12-04T09:00:00.000Z', by: 'user' });
        // Gone with its comment.
        await store.purge({ actor: 'user', id: thread.root.id });
        expect(store.request(thread.root.id, 'helper')).toBeNull();
    });
});

describe('what asks an agent that connects', () => {
    it('is the user’s comment naming it, or answering it; resolving a thread withdraws its asks', async () => {
        const { store } = storeWithClock();
        const thread = await store.addThread({ actor: 'user', anchor, text: '@helper is this right?' });
        await store.reply({ actor: 'user', threadId: thread.root.id, text: 'And @other?' });
        const source = { threads: () => store.threads(), request: (id: string, login: string) => store.request(id, login) };
        expect(asksFor(source, 'helper').map((ask) => ask.record.text)).toEqual(['@helper is this right?']);
        const answer = await store.reply({ actor: 'helper', threadId: thread.root.id, text: 'Which part?', parentId: thread.root.id });
        await store.setRequest({ actor: 'helper', commentId: thread.root.id, agent: 'helper', state: 'input-required' });
        expect(asksFor(source, 'helper', { open: true })).toEqual([]);
        // The user answers: the ask is the agent's again, and the answer asks it too (it follows the agent's comment).
        await store.reply({ actor: 'user', threadId: thread.root.id, text: 'The dance.', parentId: answer.id });
        const open = asksFor(source, 'helper', { open: true });
        expect(open.map((ask) => [ask.record.text, ask.state.answered])).toEqual([
            ['@helper is this right?', true],
            ['The dance.', false],
        ]);
        expect(askState(open[0].record, open[0].thread, store.request(open[0].record.id, 'helper')).state).toBe('submitted');
        // Not in an excluded folder.
        expect(asksFor(source, 'helper', { excludedFolders: ['Biology'] })).toEqual([]);
        // "Later" keeps it off the list until then.
        await store.setRequest({ actor: 'user', commentId: open[1].record.id, agent: 'helper', state: 'submitted', until: '2026-12-04T09:00:00.000Z' });
        expect(asksFor(source, 'helper', { open: true, now: Date.parse('2026-12-04T08:00:00.000Z') }).length).toBe(1);
        expect(asksFor(source, 'helper', { open: true, now: Date.parse('2026-12-04T10:00:00.000Z') }).length).toBe(2);
        await store.setResolved({ actor: 'user', threadId: thread.root.id, resolved: true });
        expect(asksFor(source, 'helper')).toEqual([]);
        const resolved = store.thread(thread.root.id)!;
        expect(connectedStatuses(resolved.root, resolved, source, [{ login: 'helper', name: 'Helper Bot' }])).toMatchObject([{ agent: 'helper', name: 'Helper Bot', kind: 'canceled' }]);
    });

    it('counts an ask its reply already answers as answered, as when it took it in its inbox before it connected', async () => {
        const { store } = storeWithClock();
        const first = await store.addThread({ actor: 'user', anchor, text: '@helper is this right?' });
        await store.reply({ actor: 'helper', threadId: first.root.id, text: 'Yes.', parentId: first.root.id });
        const second = await store.reply({ actor: 'user', threadId: first.root.id, text: '@helper and this?', parentId: first.root.id });
        const source = { threads: () => store.threads(), request: (id: string, login: string) => store.request(id, login) };
        expect(asksFor(source, 'helper').map((ask) => [ask.record.id, ask.state.state])).toEqual([
            [first.root.id, 'completed'],
            [second.id, 'submitted'],
        ]);
        expect(asksFor(source, 'helper', { open: true }).map((ask) => ask.record.id)).toEqual([second.id]);
    });

    it('its tools refuse what is not its to answer, and answer in the thread', async () => {
        const { store } = storeWithClock();
        const asked = await store.addThread({ actor: 'user', anchor, text: '@helper is this right?' });
        const other = await store.addThread({ actor: 'user', anchor, text: '@someone else' });
        const tools = createRequestToolDispatcher({ store, agent: 'helper', device: 'mac' });
        const call = (name: string, args: Record<string, unknown>) => tools(name, args, { toolCallId: 't' }) as Promise<Record<string, unknown>>;
        expect(await call('update_request', { request_id: other.root.id, state: 'working' })).toMatchObject({ error: expect.stringContaining('does not ask you') });
        expect(await call('update_request', { request_id: asked.root.id, state: 'input-required' })).toMatchObject({ error: expect.any(String) });
        expect(await call('answer_request', { request_id: asked.root.id, text: '  ' })).toMatchObject({ error: expect.any(String) });
        const answered = await call('answer_request', { request_id: asked.root.id, text: 'Yes.', state: 'input-required', note: 'Asked which part.' });
        expect(answered).toMatchObject({ ok: true, state: 'input-required' });
        expect(store.record(answered.comment_id as string)).toMatchObject({ owner: 'helper', parentId: asked.root.id });
        expect(store.request(asked.root.id, 'helper')).toMatchObject({ state: 'input-required', note: 'Asked which part.', device: 'mac' });
        await store.setResolved({ actor: 'user', threadId: asked.root.id, resolved: true });
        expect(await call('answer_request', { request_id: asked.root.id, text: 'More.' })).toMatchObject({ error: expect.stringContaining('resolved') });
    });
});

describe('an ask typed in a note’s text, for an agent that connects', () => {
    it('says so, with its line now and whether its @ is still there', async () => {
        const { store } = storeWithClock();
        const text = 'Bees\n\n@helper tidy this paragraph\nMore.';
        const from = text.indexOf('@helper');
        const passage = captureAnchor('Biology/Bees.md', text, { from, to: from + '@helper tidy this paragraph'.length });
        const typed = await store.addThread({ actor: 'user', anchor: passage, text: passage.quote });
        const plain = await store.addThread({ actor: 'user', anchor, text: '@helper is this right?' });
        let note: string | null = `Intro\n${text}`;
        const tools = createRequestToolDispatcher({ store, agent: 'helper', device: 'mac', noteText: async () => note });
        const list = async () => ((await tools('list_requests', {}, { toolCallId: 't' })) as { requests: Array<Record<string, unknown>> }).requests;
        const byId = async (id: string) => (await list()).find((request) => request.request_id === id)!;
        expect(await byId(typed.root.id)).toMatchObject({ in_body: true, line: 4, marker_present: true, quote: '@helper tidy this paragraph' });
        expect(await byId(plain.root.id)).not.toHaveProperty('in_body');
        // The @ taken out (the agent's own edit, say): the place is still found, the @ is not.
        note = `Intro\n${text.replace('@helper tidy', 'Tidy')}`;
        expect(await byId(typed.root.id)).toMatchObject({ in_body: true, marker_present: false });
        // The note cannot be read.
        note = null;
        const unread = await byId(typed.root.id);
        expect(unread).toMatchObject({ in_body: true, marker_present: false });
        expect(unread).not.toHaveProperty('line');
    });
});

describe('agent names', () => {
    it('keep claude for an agent that connects only', () => {
        expect(reservedLogin('claude', 'push')).toBe(true);
        expect(reservedLogin('claude', 'connect')).toBe(false);
        expect(reservedLogin('user', 'connect')).toBe(true);
        expect(normalizeAgents([
            { login: 'claude', name: 'Claude', url: '', enabled: true, mode: 'connect' },
            { login: 'claude', name: 'Claude', url: '', enabled: true, mode: 'push' },
        ]).map((agent) => agent.mode)).toEqual(['connect']);
        expect(normalizeAgents([{ login: 'claude', url: 'http://127.0.0.1:1' }])).toEqual([]);
    });
});
