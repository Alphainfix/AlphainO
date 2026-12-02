import { afterEach, describe, expect, it } from 'vitest';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { ConversationStore, type Conversation, type FileAdapter } from '../src/store/conversations';
import { CLAIM_MS, changeBoard, fromStored, toStored, type BoardHost, type ChangeCheck, type ChangeRequest } from '../src/permissions/gate';
import { changesOf, mergeChanges, textHash, withChanges, type StoredChange } from '../src/permissions/records';
import { REWRITE_CONFLICT, checkChange, editAlreadyIn, snapshotChange, type CheckDeps } from '../src/permissions/checks';

function memoryAdapter(): FileAdapter & { files: Map<string, string> } {
    const files = new Map<string, string>();
    const folders = new Set<string>();
    return {
        files,
        async exists(path) {
            return files.has(path) || folders.has(path);
        },
        async mkdir(path) {
            folders.add(path);
        },
        async read(path) {
            const text = files.get(path);
            if (text === undefined) throw new Error(`missing ${path}`);
            return text;
        },
        async write(path, data) {
            files.set(path, data);
        },
        async remove(path) {
            files.delete(path);
        },
        async list(path) {
            return { files: [...files.keys()].filter((f) => f.startsWith(`${path}/`) && !f.slice(path.length + 1).includes('/')), folders: [] };
        },
    };
}

const THREAD = '7d3e1a52-1b8f-4c4c-9a77-2f5f3c0b9e11';

function run(id: string): AgentRun {
    return {
        id,
        user_id: 'local',
        thread_id: THREAD,
        agent_name: 'alphaino',
        user_prompt: { content: 'Edit the garden log' },
        status: 'completed',
        model_messages: [],
        model_name: 'm',
        provider_name: 'P',
        created_at: '2026-12-01T07:00:00.000Z',
        consent_to_share: false,
    };
}

function record(id: string, status: StoredChange['status'], updated: string, extra: Partial<StoredChange> = {}): StoredChange {
    return {
        id,
        run_id: 'run-1',
        toolcall_id: 'call-1',
        action_type: 'edit_note',
        status,
        proposed_data: { note_id: 'Garden log', operation: 'append', new_string: '- Watered the ferns.' },
        created_at: '2026-12-01T07:00:00.000Z',
        updated_at: updated,
        alphaino: { mode: 'review' },
        ...extra,
    };
}

describe('stored change records', () => {
    it('keep a decision over a pending copy, an applied change over anything, and otherwise the later copy', () => {
        const pending = record('c1', 'pending', '2026-12-01T07:05:00.000Z');
        const rejected = record('c1', 'rejected', '2026-12-01T07:01:00.000Z');
        const applied = record('c1', 'applied', '2026-12-01T07:02:00.000Z');
        const failedLater = record('c1', 'error', '2026-12-01T07:09:00.000Z');
        expect(mergeChanges([pending], [rejected])[0].status).toBe('rejected');
        expect(mergeChanges([rejected], [pending])[0].status).toBe('rejected');
        expect(mergeChanges([applied], [failedLater])[0].status).toBe('applied');
        expect(mergeChanges([rejected], [failedLater])[0].status).toBe('error');
        const claimed = record('c1', 'pending', '2026-12-01T07:06:00.000Z', { alphaino: { mode: 'review', claim: { device: 'mac', at: '2026-12-01T07:06:00.000Z' } } });
        expect(mergeChanges([pending], [claimed])[0].alphaino?.claim?.device).toBe('mac');
        expect(mergeChanges([record('a', 'pending', 'x')], [record('b', 'pending', 'y')]).map((one) => one.id)).toEqual(['a', 'b']);
    });

    it('sit on their run under agent_actions, as AlphainZ stores them', () => {
        const stored = withChanges(run('run-1'), [record('c1', 'pending', 't')]);
        expect((stored as unknown as { agent_actions: unknown[] }).agent_actions).toHaveLength(1);
        expect(changesOf(stored).map((one) => one.id)).toEqual(['c1']);
        expect(Object.keys(withChanges(stored, []))).not.toContain('agent_actions');
        expect(changesOf(run('run-2'))).toEqual([]);
    });

    it('fingerprint a note’s text', () => {
        expect(textHash('Bees.')).toBe(textHash('Bees.'));
        expect(textHash('Bees.')).not.toBe(textHash('Bees!'));
        expect(textHash('')).toMatch(/^[0-9a-f]{16}$/);
    });

    it('turn into cards and back', () => {
        const card = fromStored(THREAD, record('c1', 'error', 't', { error_message: 'old_string is not in the note' }))!;
        expect(card).toMatchObject({ id: 'c1', threadId: THREAD, runId: 'run-1', tool: 'edit_note', category: 'note_edits', mode: 'review', state: 'failed', error: 'old_string is not in the note' });
        expect(toStored(card)).toMatchObject({ id: 'c1', status: 'error', error_message: 'old_string is not in the note', alphaino: { mode: 'review' } });
        expect(fromStored(THREAD, { ...record('c2', 'pending', 't'), action_type: 'create_item' })).toBeNull();
    });

    it('keep a comment on the note that was open when it was proposed', () => {
        // A record stored without a note: it was proposed for the note then open, whatever is open when it is applied.
        const stored = record('c5', 'pending', 't', { action_type: 'add_comment', proposed_data: { text: 'Needs a budget.' }, alphaino: { mode: 'review', base: { path: 'Plans/Proposal.md' } } });
        expect(fromStored(THREAD, stored)?.args).toEqual({ text: 'Needs a budget.', note_id: 'Plans/Proposal.md' });
        // A note the model named stays as it named it.
        const named = { ...stored, proposed_data: { text: 'Needs a budget.', note_id: '[[Proposal]]' } };
        expect(fromStored(THREAD, named)?.args).toEqual({ text: 'Needs a budget.', note_id: '[[Proposal]]' });
    });
});

describe('the conversation store keeps them', () => {
    const conversation = (runs: AgentRun[]): Conversation => ({ id: THREAD, name: 'Garden', createdAt: '2026-12-01T07:00:00.000Z', updatedAt: '2026-12-01T07:01:00.000Z', runs });

    it('through whole saves of a copy that does not carry them, and without moving the chat up the history', async () => {
        const store = new ConversationStore(memoryAdapter(), () => 'Agent/.alphaino', '0.0.1', 'mac');
        await store.save(conversation([run('run-1')]));
        await store.setRunChanges(THREAD, 'run-1', [record('c1', 'pending', '2026-12-01T07:02:00.000Z')]);
        // The chat saves its own copy of the answer (no records on it): the stored ones stay.
        await store.save(conversation([run('run-1')]));
        const loaded = await store.load(THREAD);
        expect(changesOf(loaded!.runs[0]).map((one) => [one.id, one.status])).toEqual([['c1', 'pending']]);
        expect(loaded!.updatedAt).toBe('2026-12-01T07:01:00.000Z');
        await store.setRunChanges(THREAD, 'run-1', [record('c1', 'applied', '2026-12-01T07:03:00.000Z')]);
        expect((await store.storedChange(THREAD, 'run-1', 'c1'))?.status).toBe('applied');
    });

    it('for an answer not saved yet, until its first save', async () => {
        const store = new ConversationStore(memoryAdapter(), () => 'Agent/.alphaino', '0.0.1', 'mac');
        await store.save(conversation([]));
        await store.setRunChanges(THREAD, 'run-1', [record('c1', 'pending', '2026-12-01T07:02:00.000Z')]);
        expect((await store.storedChange(THREAD, 'run-1', 'c1'))?.status).toBe('pending');
        await store.save(conversation([run('run-1')]));
        expect(changesOf((await store.load(THREAD))!.runs[0]).map((one) => one.id)).toEqual(['c1']);
    });

    it('and a run taken out of the chat (a retry) takes its records with it', async () => {
        const store = new ConversationStore(memoryAdapter(), () => 'Agent/.alphaino', '0.0.1', 'mac');
        await store.save(conversation([run('run-1')]));
        await store.setRunChanges(THREAD, 'run-1', [record('c1', 'pending', 't')]);
        await store.save(conversation([run('run-2')]));
        const loaded = await store.load(THREAD);
        expect(loaded!.runs.map((one) => one.id)).toEqual(['run-2']);
        expect(changesOf(loaded!.runs[0])).toEqual([]);
    });
});

/** A host for the board: records stored in memory, by run, the way the conversation file merges them. */
function fakeHost(options: { check?: (item: ChangeRequest) => ChangeCheck; device?: string } = {}) {
    const files = new Map<string, StoredChange[]>();
    const executed: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const persisted: StoredChange[] = [];
    const host: BoardHost = {
        device: options.device ?? 'mac',
        async persist(_threadId, runId, records) {
            persisted.push(...records);
            files.set(runId, mergeChanges(files.get(runId) ?? [], records));
        },
        async stored(_threadId, runId, id) {
            return (files.get(runId) ?? []).find((one) => one.id === id) ?? null;
        },
        async execute(tool, args) {
            executed.push({ tool, args });
            return { ok: true, note_id: 'Garden log' };
        },
        async check(item) {
            return options.check?.(item) ?? { kind: 'ok' };
        },
        async snapshot() {
            return { path: 'Garden log.md', hash: 'aaaa' };
        },
    };
    return { host, files, executed, persisted };
}

describe('cards kept with their answers', () => {
    let disconnect: (() => void) | null = null;
    afterEach(() => {
        changeBoard.clear();
        disconnect?.();
        disconnect = null;
    });

    it('come back after a restart and are made from their record on Apply', async () => {
        const { host, files, executed } = fakeHost();
        disconnect = changeBoard.connect(host);
        files.set('run-1', [record('c1', 'pending', '2026-12-01T07:02:00.000Z')]);
        changeBoard.adopt(THREAD, files.get('run-1')!);
        expect(changeBoard.list(THREAD)).toHaveLength(1);
        await changeBoard.decide('c1', true);
        expect(executed).toEqual([{ tool: 'edit_note', args: { note_id: 'Garden log', operation: 'append', new_string: '- Watered the ferns.' } }]);
        const stored = files.get('run-1')![0];
        expect(stored).toMatchObject({ status: 'applied', result_data: { ok: true, note_id: 'Garden log' }, alphaino: { decided_by: 'mac' } });
        expect(changeBoard.list(THREAD)[0].state).toBe('applied');
    });

    it('are stored the moment they are kept, then claimed before the change is made', async () => {
        const { host, persisted } = fakeHost();
        disconnect = changeBoard.connect(host);
        changeBoard.keep({ id: 'c2', threadId: THREAD, runId: 'run-1', toolCallId: 'call-2', tool: 'create_note', category: 'note_creation', args: { title: 'Count' } }, async () => ({ ok: true }));
        await Promise.resolve();
        expect(persisted[0]).toMatchObject({ id: 'c2', status: 'pending', action_type: 'create_note', alphaino: { mode: 'review' } });
        await changeBoard.decide('c2', true);
        expect(persisted.map((one) => [one.status, one.alphaino?.claim?.device ?? null])).toEqual([
            ['pending', null],
            ['pending', 'mac'],
            ['applied', null],
        ]);
    });

    it('follow a decision made on another computer instead of making the change again', async () => {
        const { host, files, executed } = fakeHost();
        disconnect = changeBoard.connect(host);
        changeBoard.adopt(THREAD, [record('c1', 'pending', '2026-12-01T07:02:00.000Z')]);
        // The other computer applied it; its copy of the conversation file has synced since this one was shown.
        files.set('run-1', [record('c1', 'applied', '2026-12-01T07:04:00.000Z', { alphaino: { mode: 'review', decided_by: 'windows' } })]);
        await changeBoard.decide('c1', true);
        expect(executed).toEqual([]);
        expect(changeBoard.list(THREAD)[0]).toMatchObject({ state: 'applied', decidedBy: 'windows' });
        // A reject on a stale card follows it too: the change is in the vault.
        changeBoard.adopt(THREAD, [record('c3', 'pending', 't', { id: 'c3' })]);
        files.set('run-1', [...files.get('run-1')!, record('c3', 'applied', 'u', { id: 'c3', alphaino: { decided_by: 'windows' } })]);
        await changeBoard.decide('c3', false);
        expect(changeBoard.list(THREAD).find((one) => one.id === 'c3')?.state).toBe('applied');
    });

    it('leave a change another computer is making alone for a while', async () => {
        const { host, files, executed } = fakeHost();
        disconnect = changeBoard.connect(host);
        changeBoard.adopt(THREAD, [record('c1', 'pending', 't')]);
        files.set('run-1', [record('c1', 'pending', 'u', { alphaino: { mode: 'review', claim: { device: 'windows', at: new Date().toISOString() } } })]);
        await changeBoard.decide('c1', true);
        expect(executed).toEqual([]);
        expect(changeBoard.list(THREAD)[0]).toMatchObject({ state: 'pending', notice: 'claimed' });
        // A claim long past is let go (that computer stopped before it finished).
        files.set('run-1', [record('c1', 'pending', 'v', { alphaino: { mode: 'review', claim: { device: 'windows', at: new Date(Date.now() - CLAIM_MS - 1000).toISOString() } } })]);
        await changeBoard.decide('c1', true);
        expect(executed).toHaveLength(1);
        expect(changeBoard.list(THREAD)[0].state).toBe('applied');
    });

    it('record a change found already in the vault as applied, and refuse one that no longer fits', async () => {
        const found = fakeHost({ check: () => ({ kind: 'found', result: { ok: true } }) });
        disconnect = changeBoard.connect(found.host);
        changeBoard.adopt(THREAD, [record('c1', 'pending', 't')]);
        await changeBoard.decide('c1', true);
        expect(found.executed).toEqual([]);
        expect(changeBoard.list(THREAD)[0]).toMatchObject({ state: 'applied', found: true });
        expect(found.files.get('run-1')![0]).toMatchObject({ status: 'applied', alphaino: { found: true } });
        disconnect();
        changeBoard.clear();

        const conflict = fakeHost({ check: () => ({ kind: 'conflict', reason: REWRITE_CONFLICT }) });
        disconnect = changeBoard.connect(conflict.host);
        changeBoard.adopt(THREAD, [record('c1', 'pending', 't')]);
        await changeBoard.decide('c1', true);
        expect(conflict.executed).toEqual([]);
        expect(changeBoard.list(THREAD)[0]).toMatchObject({ state: 'failed', error: REWRITE_CONFLICT });
        expect(conflict.files.get('run-1')![0]).toMatchObject({ status: 'error', error_message: REWRITE_CONFLICT });
    });

    it('show what another computer decided when the chat is shown again', async () => {
        const { host } = fakeHost();
        disconnect = changeBoard.connect(host);
        changeBoard.adopt(THREAD, [record('c1', 'pending', 't')]);
        changeBoard.adopt(THREAD, [record('c1', 'rejected', 'u', { alphaino: { decided_by: 'windows' } })]);
        expect(changeBoard.list(THREAD)[0]).toMatchObject({ state: 'rejected', decidedBy: 'windows' });
        changeBoard.adopt(THREAD, [record('c4', 'error', 'u', { id: 'c4', error_message: 'old_string is not in the note' })]);
        changeBoard.adopt(THREAD, [record('c4', 'applied', 'v', { id: 'c4', alphaino: { decided_by: 'windows' } })]);
        expect(changeBoard.list(THREAD).find((one) => one.id === 'c4')?.state).toBe('applied');
    });
});

describe('checking a change against the vault', () => {
    const note = '# Garden log\n\n- Sowed the beans.\n';
    function deps(overrides: Partial<CheckDeps> = {}): CheckDeps {
        return {
            noteText: async () => ({ path: 'Garden log.md', text: note }),
            fileText: async () => null,
            folderExists: () => true,
            activePath: () => 'Garden log.md',
            comments: async () => ({ threadsOn: () => [], thread: () => null, anyRecord: () => null }),
            ...overrides,
        };
    }
    const card = (tool: string, args: Record<string, unknown>, base?: { path?: string; hash?: string }): ChangeRequest => ({
        id: 'c1', threadId: THREAD, runId: 'run-1', toolCallId: 'call-1', tool, category: 'note_edits', args, mode: 'review', state: 'pending',
        ...(base ? { base } : {}), createdAt: '2026-12-01T07:00:00.000Z', updatedAt: '2026-12-01T07:00:00.000Z',
    });

    it('knows an edit’s new text where it would go', () => {
        expect(editAlreadyIn('a\n- Watered.\n', { operation: 'append', new_string: '\n- Watered.' })).toBe(true);
        expect(editAlreadyIn('a\n', { operation: 'append', new_string: '- Watered.' })).toBe(false);
        expect(editAlreadyIn('Bees eat honey.', { operation: 'str_replace', old_string: 'pollen', new_string: 'honey' })).toBe(true);
        expect(editAlreadyIn('Bees eat pollen.', { operation: 'str_replace', old_string: 'pollen', new_string: 'honey' })).toBe(false);
        expect(editAlreadyIn('Bees. Wasps.', { operation: 'insert_after', old_string: 'Bees.', new_string: ' Wasps.' })).toBe(true);
        expect(editAlreadyIn('Wasps. Bees.', { operation: 'insert_before', old_string: 'Bees.', new_string: 'Wasps. ' })).toBe(true);
        expect(editAlreadyIn(' New text \n', { operation: 'rewrite', new_string: 'New text' })).toBe(true);
    });

    it('records the note as it is when an edit is proposed', async () => {
        expect(await snapshotChange(deps(), 'edit_note', { note_id: 'Garden log' })).toEqual({ path: 'Garden log.md', hash: textHash(note) });
        expect(await snapshotChange(deps(), 'add_comment', { text: 'Nice.' })).toEqual({ path: 'Garden log.md' });
        expect(await snapshotChange(deps(), 'create_note', { title: 'X' })).toBeUndefined();
    });

    it('lets an edit of an unchanged note through, finds one already made, and refuses a rewrite of a changed note', async () => {
        const unchanged = { path: 'Garden log.md', hash: textHash(note) };
        const changed = { path: 'Garden log.md', hash: textHash('something else') };
        expect(await checkChange(deps(), card('edit_note', { note_id: 'Garden log', operation: 'append', new_string: '- Sowed the beans.' }, unchanged))).toEqual({ kind: 'ok' });
        expect((await checkChange(deps(), card('edit_note', { note_id: 'Garden log', operation: 'append', new_string: '- Sowed the beans.' }, changed))).kind).toBe('found');
        expect(await checkChange(deps(), card('edit_note', { note_id: 'Garden log', operation: 'rewrite', new_string: '# Other' }, changed))).toEqual({ kind: 'conflict', reason: REWRITE_CONFLICT });
        // A changed note and a text no longer there: the edit tool re-matches and says why.
        expect(await checkChange(deps(), card('edit_note', { note_id: 'Garden log', operation: 'str_replace', old_string: 'gone', new_string: 'new' }, changed))).toEqual({ kind: 'ok' });
    });

    it('finds a note, a comment or a resolution made already', async () => {
        const files = new Map([['Agent/Count.md', 'other'], ['Agent/Count 2.md', 'Bees: 9']]);
        const withNotes = deps({ fileText: async (path) => files.get(path) ?? null });
        expect(await checkChange(withNotes, card('create_note', { title: 'Count', content: 'Bees: 9' }))).toEqual({ kind: 'found', result: { ok: true, note_id: 'Agent/Count 2' } });
        expect(await checkChange(withNotes, card('create_note', { title: 'Count', content: 'Wasps: 2' }))).toEqual({ kind: 'ok' });

        const thread = {
            root: { id: 't1', owner: 'alphaino', text: 'Nice.', createdAt: '2026-12-01T07:01:00.000Z', resolved: true, anchor: { kind: 'document', quote: '' } },
            replies: [{ id: 'r1', owner: 'alphaino', text: 'Done.', createdAt: '2026-12-01T07:02:00.000Z' }],
        };
        const withComments = deps({ comments: async () => ({ threadsOn: () => [thread], thread: () => thread, anyRecord: () => null }) });
        expect((await checkChange(withComments, card('add_comment', { text: 'Nice.' }, { path: 'Garden log.md' }))).kind).toBe('found');
        expect((await checkChange(withComments, card('add_comment', { text: 'Other.' }, { path: 'Garden log.md' }))).kind).toBe('ok');
        expect((await checkChange(withComments, card('reply_to_comment', { thread_id: 't1', text: 'Done.' }))).kind).toBe('found');
        expect((await checkChange(withComments, card('resolve_comment', { thread_id: 't1' }))).kind).toBe('found');
        expect((await checkChange(withComments, card('resolve_comment', { thread_id: 't1', resolved: false }))).kind).toBe('ok');
        // A comment from long before the proposal is not this one.
        const old = { ...thread, root: { ...thread.root, createdAt: '2026-11-20T07:00:00.000Z' } };
        const withOld = deps({ comments: async () => ({ threadsOn: () => [old], thread: () => old, anyRecord: () => null }) });
        expect((await checkChange(withOld, card('add_comment', { text: 'Nice.' }, { path: 'Garden log.md' }))).kind).toBe('ok');
    });

    it('finds a stored card’s comment only on the same passage, with the words as the store keeps them', async () => {
        const onBees = {
            root: { id: 't1', owner: 'alphaino', text: 'Citation needed.', createdAt: '2026-12-01T07:01:00.000Z', resolved: false, anchor: { kind: 'range', quote: 'Bees dance.' } },
            replies: [{ id: 'r1', owner: 'alphaino', text: 'Done.', createdAt: '2026-12-01T07:02:00.000Z' }],
        };
        const comments = deps({ comments: async () => ({ threadsOn: () => [onBees], thread: () => onBees, anyRecord: () => null }) });
        const at = { path: 'Garden log.md' };
        expect((await checkChange(comments, card('add_comment', { text: 'Citation needed.', quote: 'Bees dance.' }, at))).kind).toBe('found');
        // The same words on another passage, or on the whole note, are another comment.
        expect((await checkChange(comments, card('add_comment', { text: 'Citation needed.', quote: 'Ants march.' }, at))).kind).toBe('ok');
        expect((await checkChange(comments, card('add_comment', { text: 'Citation needed.' }, at))).kind).toBe('ok');
        // The store keeps a comment's text trimmed: a card whose text ends in a line break is still that comment.
        expect((await checkChange(comments, card('add_comment', { text: 'Citation needed.\n', quote: 'Bees dance.' }, at))).kind).toBe('found');
        expect(await checkChange(comments, card('reply_to_comment', { thread_id: 't1', text: ' Done.\n' }))).toEqual({ kind: 'found', result: { ok: true, thread_id: 't1', comment_id: 'r1' } });
    });

    it('finds a comment by the id its card gave it, and no other', async () => {
        const id = '8a4f6c0e-2b1d-4e3a-9c7b-5d6e7f8a9b0c';
        const same = {
            root: { id: 't1', owner: 'alphaino', text: 'Citation needed.', createdAt: '2026-12-01T07:01:00.000Z', resolved: false, anchor: { kind: 'document', quote: '' } },
            replies: [],
        };
        const made = (wanted: string) => (wanted === id ? { id, documentId: id } : null);
        const found = deps({ comments: async () => ({ threadsOn: () => [same], thread: () => same, anyRecord: made }) });
        expect(await checkChange(found, card('add_comment', { text: 'Citation needed.', new_comment_id: id }, { path: 'Garden log.md' }))).toEqual({
            kind: 'found',
            result: { ok: true, thread_id: id },
        });
        // Another comment with the same words, made since, is not this card's.
        const other = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
        expect((await checkChange(found, card('add_comment', { text: 'Citation needed.', new_comment_id: other }, { path: 'Garden log.md' }))).kind).toBe('ok');
        const reply = (wanted: string) => (wanted === id ? { id, documentId: 't1' } : null);
        const replies = deps({ comments: async () => ({ threadsOn: () => [], thread: () => null, anyRecord: reply }) });
        expect(await checkChange(replies, card('reply_to_comment', { thread_id: 't1', text: 'Done.', new_comment_id: id }))).toEqual({
            kind: 'found',
            result: { ok: true, thread_id: 't1', comment_id: id },
        });
    });

    it('knows a replacement that keeps its old text is in once its new text is there more often than before', async () => {
        const before = '# Garden\n\n## Notes\n\n- Sowed the beans.\n';
        const args = { note_id: 'Garden log', operation: 'str_replace', old_string: '## Notes\n', new_string: '## Notes\n\n- Watered the ferns.\n' };
        const proposed = await snapshotChange(deps({ noteText: async () => ({ path: 'Garden log.md', text: before }) }), 'edit_note', args);
        expect(proposed).toEqual({ path: 'Garden log.md', hash: textHash(before), newCount: 0 });
        const after = before.replace('## Notes\n', args.new_string);
        expect(editAlreadyIn(after, args, proposed)).toBe(true);
        // Without the count it cannot be told (old_string is still there), and the tool makes it.
        expect(editAlreadyIn(after, args)).toBe(false);
        expect(editAlreadyIn(before, args, proposed)).toBe(false);
        const applied = deps({ noteText: async () => ({ path: 'Garden log.md', text: after }) });
        expect((await checkChange(applied, card('edit_note', args, proposed!))).kind).toBe('found');
        // Changed otherwise, without the new text: the tool makes it.
        const edited = deps({ noteText: async () => ({ path: 'Garden log.md', text: `${before}\nMore.` }) });
        expect(await checkChange(edited, card('edit_note', args, proposed!))).toEqual({ kind: 'ok' });
        // A plain replacement records no count.
        expect(await snapshotChange(deps(), 'edit_note', { note_id: 'Garden log', old_string: 'beans', new_string: 'peas' })).toEqual({ path: 'Garden log.md', hash: textHash(note) });
    });
});
