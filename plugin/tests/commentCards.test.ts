/**
 * Comment changes behind the permission gate, with the real comments store and tools: which note a card's comment
 * goes on, which comment counts as one a card made already, and the threads the tools leave alone.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { FakeNoteVault } from './obsidianStub';
import { CommentStore } from '../src/comments/store';
import { createCommentToolDispatcher } from '../src/comments/tools';
import { captureAnchor } from '../src/comments/anchor';
import { checkChange, snapshotChange, type CheckDeps } from '../src/permissions/checks';
import { changeBoard, gateTools, type BoardHost } from '../src/permissions/gate';
import { allRules, type PermissionSettings } from '../src/permissions/policy';
import { mergeChanges, type StoredChange } from '../src/permissions/records';
import type { FileAdapter } from '../src/store/conversations';

function memoryAdapter(files = new Map<string, string>(), folders = new Set<string>()): FileAdapter & { files: Map<string, string>; folders: Set<string> } {
    return {
        files,
        folders,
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

const PROPOSAL = 'First claim about bees.\nSecond claim about ants.\n';

/** A vault with two notes, one of them open in the editor. */
function vault() {
    const notes = new FakeNoteVault();
    notes.write('Proposal.md', PROPOSAL);
    notes.write('Shopping.md', '- milk\n- eggs\n');
    let open = 'Proposal.md';
    const app = {
        vault: notes,
        workspace: { getActiveFile: () => notes.files.get(open)?.file ?? null },
        metadataCache: { getFirstLinkpathDest: () => null },
    } as any;
    return { app, notes, openNote: (path: string) => void (open = path), activePath: () => open };
}

/** A computer: its comments store (over the synced files), its tools, and the board connected to it. */
function computer(options: { app: any; activePath: () => string; adapter: FileAdapter; records: Map<string, StoredChange>; device: string }) {
    const store = new CommentStore(options.adapter, () => 'data');
    const tools = createCommentToolDispatcher({ app: options.app, store, actor: 'alphaino' });
    const deps: CheckDeps = {
        noteText: async (id) => {
            const path = id.endsWith('.md') ? id : `${id}.md`;
            const entry = options.app.vault.files.get(path);
            return entry ? { path, text: entry.content } : null;
        },
        fileText: async () => null,
        folderExists: () => false,
        activePath: options.activePath,
        comments: async () => {
            await store.load();
            return store;
        },
    };
    const host: BoardHost = {
        device: options.device,
        persist: async (_thread, _run, records) => {
            for (const record of records) options.records.set(record.id, mergeChanges(options.records.has(record.id) ? [options.records.get(record.id)!] : [], [record])[0]);
        },
        stored: async (_thread, _run, id) => options.records.get(id) ?? null,
        execute: (tool, args) => tools(tool, args, { toolCallId: 'card' }),
        check: (item) => checkChange(deps, item),
        snapshot: (tool, args) => snapshotChange(deps, tool, args),
    };
    return { store, tools, host };
}

const place = { threadId: 'chat-1', runId: 'run-1' };
const manual: PermissionSettings = { level: 'manual', rules: allRules('always_ask') };
const later: PermissionSettings = { level: 'custom', rules: { ...allRules('always_ask'), comments: 'continue_without_applying' } };

async function cardCount(count: number): Promise<void> {
    for (let i = 0; i < 100 && changeBoard.list(place.threadId).length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
}

describe('comment cards', () => {
    let disconnect: (() => void) | null = null;
    afterEach(() => {
        changeBoard.clear();
        disconnect?.();
        disconnect = null;
    });

    it('write a second comment with the same words on another passage (Manual asks for each)', async () => {
        const { app, activePath } = vault();
        const mac = computer({ app, activePath, adapter: memoryAdapter(), records: new Map(), device: 'mac' });
        disconnect = changeBoard.connect(mac.host);
        let next = 0;
        const gated = gateTools({ schemas: [], dispatch: mac.tools }, { settings: () => manual, place, newId: () => `card-${(next += 1)}` });
        const first = gated.dispatch('add_comment', { note_id: 'Proposal', text: 'Citation needed.', quote: 'First claim about bees.' }, { toolCallId: 'a' });
        await cardCount(1);
        await changeBoard.decide('card-1', true);
        expect(await first).toMatchObject({ ok: true });
        const second = gated.dispatch('add_comment', { note_id: 'Proposal', text: 'Citation needed.', quote: 'Second claim about ants.' }, { toolCallId: 'b' });
        await cardCount(2);
        await changeBoard.decide('card-2', true);
        expect(await second).toMatchObject({ ok: true, thread_id: expect.any(String) });
        expect(changeBoard.list(place.threadId).map((card) => [card.state, card.found ?? false])).toEqual([
            ['applied', false],
            ['applied', false],
        ]);
        expect(mac.store.threadsOn('Proposal.md').map((thread) => thread.root.anchor?.quote)).toEqual(['First claim about bees.', 'Second claim about ants.']);
    });

    it('found already made on another computer are recorded as applied, and made twice they are one comment', async () => {
        const { app, activePath } = vault();
        const shared = memoryAdapter();
        const macRecords = new Map<string, StoredChange>();
        const mac = computer({ app, activePath, adapter: shared, records: macRecords, device: 'mac' });
        disconnect = changeBoard.connect(mac.host);
        const gated = gateTools({ schemas: [], dispatch: mac.tools }, { settings: () => later, place, newId: () => 'card-1' });
        expect(await gated.dispatch('add_comment', { note_id: 'Proposal', text: 'Citation needed.', quote: 'First claim about bees.' }, { toolCallId: 'a' })).toMatchObject({ kept_for_review: true });
        await cardCount(1);
        // The pending record as the Windows PC holds it: its copy of the chat has not synced since.
        await new Promise((resolve) => setTimeout(resolve, 1));
        const pending = macRecords.get('card-1')!;
        expect(pending.status).toBe('pending');
        expect(pending.proposed_data.new_comment_id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
        await changeBoard.decide('card-1', true);
        expect(mac.store.threadsOn('Proposal.md')).toHaveLength(1);
        const made = mac.store.threadsOn('Proposal.md')[0].root.id;
        expect(made).toBe(pending.proposed_data.new_comment_id);
        changeBoard.clear();
        disconnect();

        // On Windows, with the Mac's comment synced: Apply finds it and writes nothing.
        const windows = computer({ app, activePath, adapter: shared, records: new Map([['card-1', pending]]), device: 'windows' });
        disconnect = changeBoard.connect(windows.host);
        changeBoard.adopt(place.threadId, [pending]);
        await changeBoard.decide('card-1', true);
        expect(changeBoard.list(place.threadId)[0]).toMatchObject({ state: 'applied', found: true });
        await windows.store.load();
        expect(windows.store.threadsOn('Proposal.md')).toHaveLength(1);
        changeBoard.clear();
        disconnect();

        // On a PC the Mac's comment had not reached: the same card writes the same comment, and once the files sync
        // there is one comment, not two.
        const offline = memoryAdapter();
        const late = computer({ app, activePath, adapter: offline, records: new Map([['card-1', pending]]), device: 'laptop' });
        disconnect = changeBoard.connect(late.host);
        changeBoard.adopt(place.threadId, [pending]);
        await changeBoard.decide('card-1', true);
        expect(changeBoard.list(place.threadId)[0]).toMatchObject({ state: 'applied' });
        for (const [path, text] of offline.files) shared.files.set(path, text);
        for (const folder of offline.folders) shared.folders.add(folder);
        const synced = new CommentStore(shared, () => 'data');
        await synced.load();
        expect(synced.threadsOn('Proposal.md').map((thread) => thread.root.id)).toEqual([made]);
    });

    it('go on the note that was open when they were proposed, not the one open at Apply', async () => {
        const { app, openNote, activePath } = vault();
        const records = new Map<string, StoredChange>();
        const mac = computer({ app, activePath, adapter: memoryAdapter(), records, device: 'mac' });
        disconnect = changeBoard.connect(mac.host);
        let next = 0;
        const gated = gateTools({ schemas: [], dispatch: mac.tools }, { settings: () => later, place, newId: () => `card-${(next += 1)}` });
        await gated.dispatch('add_comment', { text: 'The conclusion is missing.' }, { toolCallId: 'a' });
        await gated.dispatch('add_comment', { text: 'Which study?', quote: 'Second claim about ants.' }, { toolCallId: 'b' });
        await cardCount(2);
        expect(changeBoard.list(place.threadId).map((card) => card.args.note_id)).toEqual(['Proposal.md', 'Proposal.md']);
        openNote('Shopping.md');
        await changeBoard.decide('card-1', true);
        await changeBoard.decide('card-2', true);
        expect(changeBoard.list(place.threadId).map((card) => card.state)).toEqual(['applied', 'applied']);
        expect(mac.store.threadsOn('Shopping.md')).toHaveLength(0);
        expect(mac.store.threadsOn('Proposal.md').map((thread) => thread.root.text)).toEqual(['The conclusion is missing.', 'Which study?']);
        // A card stored before cards named their note, applied after a restart with another note open.
        changeBoard.clear();
        const old: StoredChange = {
            id: 'card-old',
            run_id: 'run-1',
            toolcall_id: 'c',
            action_type: 'add_comment',
            status: 'pending',
            proposed_data: { text: 'Add a budget.' },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            alphaino: { mode: 'review', base: { path: 'Proposal.md' } },
        };
        records.set(old.id, old);
        changeBoard.adopt(place.threadId, [old]);
        await changeBoard.decide('card-old', true);
        expect(mac.store.threadsOn('Shopping.md')).toHaveLength(0);
        expect(mac.store.threadsOn('Proposal.md').map((thread) => thread.root.text)).toContain('Add a budget.');
    });
});

describe('the comment tools read what other programs wrote', () => {
    const passage = 'First claim about bees.';
    const anchor = captureAnchor('Proposal.md', PROPOSAL, { from: 0, to: passage.length });
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    /** A thread's first comment as an agent or another program writes it into the synced folder. */
    function written(adapter: FileAdapter & { files: Map<string, string> }, n: number, actor: string, text: string, place: unknown) {
        const event = { schema: 1, id: uuid(n + 1), entity: 'comment', entityId: uuid(n), actor, at: '2026-11-26T01:00:00.000Z', parents: [], patch: { taskId: '', text, deleted: false, documentId: uuid(n), anchor: place } };
        adapter.files.set(`data/comments/2026-11/${event.id}.json`, JSON.stringify(event));
        return uuid(n);
    }

    it('find threads by the name an agent answers under, and call a place the anchor code does not take lost', async () => {
        const { app } = vault();
        const adapter = memoryAdapter(new Map(), new Set(['data', 'data/comments', 'data/comments/2026-11']));
        const store = new CommentStore(adapter, () => 'data');
        const tools = createCommentToolDispatcher({ app, store, actor: 'alphaino' });
        await store.addThread({ actor: 'user', anchor, text: 'Mine' });
        const agents = written(adapter, 900, 'helper', 'Checked the source.', anchor);
        // A hash the anchor code refuses: before, it made find_comments fail for the whole vault.
        const odd = written(adapter, 910, 'helper', 'Odd place.', { ...anchor, documentHash: 'not-a-hash' });
        await store.load();
        const byAgent: any = await tools('find_comments', { author: 'helper' }, { toolCallId: 'x' });
        expect(byAgent.total_count).toBe(2);
        const found = Object.fromEntries(byAgent.threads.map((thread: any) => [thread.thread_id, thread]));
        expect(found[agents]).toMatchObject({ status: 'attached', comments: [{ author: 'helper', text: 'Checked the source.' }] });
        expect(found[odd]).toMatchObject({ status: 'passage_not_found', comments: [{ author: 'helper', text: 'Odd place.' }] });
        const mine: any = await tools('find_comments', { author: 'user' }, { toolCallId: 'x' });
        expect(mine.threads.map((thread: any) => thread.comments[0].text)).toEqual(['Mine']);
        expect(((await tools('get_comments', { note_id: 'Proposal' }, { toolCallId: 'x' })) as any).total).toBe(3);
    });
});

describe('the comment tools leave alone', () => {
    const passage = 'First claim about bees.';
    const anchor = captureAnchor('Proposal.md', PROPOSAL, { from: 0, to: passage.length });

    it('threads whose every comment was deleted: not found, their words not searched, not answered', async () => {
        const { app } = vault();
        const store = new CommentStore(memoryAdapter(), () => 'data');
        const tools = createCommentToolDispatcher({ app, store, actor: 'alphaino' });
        const gone = await store.addThread({ actor: 'user', anchor, text: 'Private aside: ask Anna' });
        await store.setDeleted({ actor: 'user', id: gone.root.id, deleted: true });
        // A thread whose first comment was deleted but whose reply stands is still there; the deleted words are not.
        const half = await store.addThread({ actor: 'user', anchor, text: 'Ask Anna again' });
        await store.reply({ actor: 'alphaino', threadId: half.root.id, text: 'Noted.' });
        await store.setDeleted({ actor: 'user', id: half.root.id, deleted: true });
        expect(((await tools('find_comments', { text_contains: 'anna' }, { toolCallId: 'x' })) as any).total_count).toBe(0);
        const all: any = await tools('find_comments', {}, { toolCallId: 'x' });
        expect(all.threads.map((thread: any) => thread.thread_id)).toEqual([half.root.id]);
        expect(((await tools('find_comments', { text_contains: 'noted' }, { toolCallId: 'x' })) as any).total_count).toBe(1);
        expect(await tools('reply_to_comment', { thread_id: gone.root.id, text: 'Done.' }, { toolCallId: 'x' })).toEqual({ error: 'This thread was deleted.' });
        expect(await tools('resolve_comment', { thread_id: gone.root.id }, { toolCallId: 'x' })).toEqual({ error: 'This thread was deleted.' });
        expect(store.threadsOn('Proposal.md').map((thread) => thread.root.id)).toEqual([half.root.id]);
    });

    it('threads whose note is no longer in the vault', async () => {
        const { app, notes } = vault();
        const store = new CommentStore(memoryAdapter(), () => 'data');
        const tools = createCommentToolDispatcher({ app, store, actor: 'alphaino' });
        const thread = await store.addThread({ actor: 'user', anchor, text: 'Is this sourced?' });
        expect(await tools('reply_to_comment', { thread_id: thread.root.id, text: 'Yes.' }, { toolCallId: 'x' })).toMatchObject({ ok: true });
        notes.remove('Proposal.md');
        const refused = { error: 'This thread is unavailable: its note no longer exists.' };
        expect(await tools('reply_to_comment', { thread_id: thread.root.id, text: 'Also this.' }, { toolCallId: 'x' })).toEqual(refused);
        expect(await tools('resolve_comment', { thread_id: thread.root.id }, { toolCallId: 'x' })).toEqual(refused);
        expect(store.thread(thread.root.id)?.replies).toHaveLength(1);
        expect(store.thread(thread.root.id)?.root.resolved).toBe(false);
    });
});
