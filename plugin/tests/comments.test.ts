import { describe, expect, it } from 'vitest';
import { anchorHash, captureAnchor, digest, normalized, resolveAnchor, validateAnchor } from '../src/comments/anchor';
import { foldEvents, recentDeletion, threadsOf, validEvent, wasEdited, type CommentEvent } from '../src/comments/journal';
import { CommentStore } from '../src/comments/store';
import type { FileAdapter } from '../src/store/conversations';

/** A vault folder tree in memory, behaving like Obsidian's adapter (full paths in listings). */
function memoryAdapter(files = new Map<string, string>(), folders = new Set<string>()): FileAdapter & { files: Map<string, string> } {
    return {
        files,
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

const NOTE = [
    '# Bees',
    '',
    'Honey bees communicate through a waggle dance that tells other workers where flowers are.',
    'The angle of the dance shows the direction relative to the sun.',
    '',
    '## Food',
    '',
    'Bees eat nectar and pollen, and they store honey for the winter.',
].join('\n');

function rangeOf(text: string, passage: string): { from: number; to: number } {
    const from = text.indexOf(passage);
    if (from === -1) throw new Error('passage not in text');
    return { from, to: from + passage.length };
}

describe('comment anchors (Orbit format)', () => {
    const passage = 'waggle dance that tells other workers where flowers are';

    it('keeps exactly what Orbit keeps: the passage, 64 characters around it, offsets and two hashes', () => {
        const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, passage));
        expect(Object.keys(anchor).sort()).toEqual(['documentHash', 'documentKey', 'from', 'kind', 'path', 'prefix', 'quote', 'suffix', 'textHash', 'to']);
        expect(anchor.kind).toBe('range');
        expect(anchor.quote).toBe(passage);
        expect(anchor.prefix.length).toBeLessThanOrEqual(64);
        expect(NOTE.slice(anchor.from - anchor.prefix.length, anchor.from)).toBe(anchor.prefix);
        expect(anchor.textHash).toBe(digest(NOTE));
        expect(anchor.documentKey).toBe('');
    });

    it('a collapsed selection anchors the whole note', () => {
        const anchor = captureAnchor('Biology/Bees.md', NOTE, { from: 5, to: 5 });
        expect(anchor).toMatchObject({ kind: 'document', from: 0, to: 0, quote: '', prefix: '', suffix: '' });
        expect(resolveAnchor(anchor, 'anything at all')).toMatchObject({ status: 'attached', exact: true });
    });

    it('finds the passage at its recorded place while the note is unchanged', () => {
        const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, passage));
        const place = resolveAnchor(anchor, NOTE);
        expect(place).toMatchObject({ status: 'attached', exact: true, quote: passage, line: 2 });
    });

    it('follows the passage when text is added above it', () => {
        const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, passage));
        const edited = `A new opening paragraph, written later.\n\n${NOTE}`;
        const place = resolveAnchor(anchor, edited);
        expect(place.status).toBe('attached');
        if (place.status !== 'attached') return;
        expect(place.exact).toBe(false);
        expect(edited.slice(place.from, place.to)).toBe(passage);
        expect(place.line).toBe(4);
    });

    it('keeps the passage through an edit inside it, and leaves text typed at its edges out', () => {
        const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, passage));
        const edited = NOTE.replace('tells other workers', 'tells the other worker bees').replace(passage.replace('tells other workers', 'tells the other worker bees'), (s) => s);
        const place = resolveAnchor(anchor, edited);
        expect(place.status).toBe('attached');
        if (place.status !== 'attached') return;
        expect(edited.slice(place.from, place.to)).toBe('waggle dance that tells the other worker bees where flowers are');
    });

    it('finds a Chinese passage after the note around it changed', () => {
        const text = '# 蜜蜂\n\n蜜蜂通过摇摆舞告诉同伴花在哪里，舞蹈的角度表示相对太阳的方向。\n\n它们吃花蜜和花粉。';
        const quote = '摇摆舞告诉同伴花在哪里';
        const anchor = captureAnchor('生物/蜜蜂.md', text, rangeOf(text, quote));
        const edited = text.replace('# 蜜蜂\n\n', '# 蜜蜂\n\n这是后来加的一段介绍。\n\n');
        const place = resolveAnchor(anchor, edited);
        expect(place.status).toBe('attached');
        if (place.status === 'attached') expect(edited.slice(place.from, place.to)).toBe(quote);
    });

    it('reports a passage whose text is gone as deleted or detached, never placed on other text', () => {
        const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, passage));
        const edited = NOTE.replace(passage, '');
        const place = resolveAnchor(anchor, edited);
        if (place.status === 'attached') {
            expect(place.deleted).toBe(true);
            expect(place.to).toBe(place.from);
        } else {
            expect(['detached', 'ambiguous']).toContain(place.status);
        }
        expect(resolveAnchor(anchor, 'Nothing of the old note is left.').status).not.toBe('attached');
    });

    it('calls a passage that now appears twice, with nothing to tell the two apart, ambiguous', () => {
        const quote = 'the dance shows the direction';
        const text = `Intro.\n${quote}\nEnd.`;
        const anchor = captureAnchor('A.md', text, rangeOf(text, quote));
        const twice = `A.\n${quote}\nB.\n\nC.\n${quote}\nD.`;
        expect(resolveAnchor(anchor, twice).status).toBe('ambiguous');
    });

    it('never places a short passage whose context is gone', () => {
        const text = 'x\nalpha beta\ny\n';
        const anchor = captureAnchor('A.md', text, rangeOf(text, 'alpha beta'));
        expect(resolveAnchor(anchor, 'q\nalpha beta\nr\n\nq\nalpha beta\nr\n').status).toBe('detached');
    });

    it('counts offsets in the text with LF line endings and no BOM', () => {
        const raw = `﻿${NOTE.replace(/\n/g, '\r\n')}`;
        const anchor = captureAnchor('Biology/Bees.md', raw, rangeOf(normalized(raw), passage));
        expect(anchor.quote).toBe(passage);
        expect(anchor.textHash).toBe(digest(NOTE));
        expect(anchor.documentHash).toBe(digest(raw));
        expect(resolveAnchor(anchor, raw)).toMatchObject({ status: 'attached', exact: true });
    });

    it('refuses malformed anchors as Orbit does', () => {
        const good = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, passage));
        expect(() => validateAnchor({ ...good, extra: 1 })).toThrow();
        expect(() => validateAnchor({ ...good, path: '.hidden/Bees.md' })).toThrow();
        expect(() => validateAnchor({ ...good, quote: 'x'.repeat(4001), to: good.from + 4001 })).toThrow();
        expect(() => validateAnchor({ ...good, to: good.to + 1 })).toThrow();
        expect(() => captureAnchor('Biology/Bees.md', NOTE, { from: 0, to: NOTE.length + 1 })).toThrow();
        expect(anchorHash(good)).toMatch(/^[0-9a-f]{64}$/);
    });
});

function event(partial: Partial<CommentEvent> & Pick<CommentEvent, 'id' | 'entityId' | 'at' | 'patch'>): CommentEvent {
    return { schema: 1, entity: 'comment', actor: 'user', parents: [], ...partial };
}

const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('the comment journal', () => {
    const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, 'waggle dance'));

    it('folds a thread from its events: root, reply, resolve', () => {
        const root = ids(1);
        const events = [
            event({ id: ids(10), entityId: root, at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'Source?', deleted: false, documentId: root, anchor } }),
            event({ id: ids(11), entityId: ids(2), actor: 'alphaino', at: '2026-11-26T01:01:00.000Z', patch: { taskId: '', text: 'Von Frisch, 1967.', deleted: false, documentId: root, parentId: root } }),
            event({ id: ids(12), entityId: root, at: '2026-11-26T01:02:00.000Z', parents: [ids(10)], patch: { resolved: true } }),
        ];
        const records = foldEvents(events);
        expect(records.get(root)).toMatchObject({ text: 'Source?', resolved: true, owner: 'user', heads: [ids(12)] });
        const [thread] = threadsOf(records);
        expect(thread.root.id).toBe(root);
        expect(thread.replies.map((reply) => [reply.owner, reply.text])).toEqual([['alphaino', 'Von Frisch, 1967.']]);
    });

    it('leaves out field values of the wrong type, as another program might write them, and takes the rest of the event', () => {
        const root = ids(1);
        const events = [
            event({ id: ids(10), entityId: root, at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'Hello', deleted: false, documentId: root, anchor } }),
            event({ id: ids(11), entityId: root, at: '2026-11-26T01:01:00.000Z', parents: [ids(10)], patch: { text: 7, resolved: 'yes', anchor: 'Biology/Bees.md', deleted: 0 } as never }),
            event({ id: ids(12), entityId: root, at: '2026-11-26T01:02:00.000Z', parents: [ids(11)], patch: { anchor: { ...anchor, from: -1 }, resolved: true } as never }),
        ];
        const record = foldEvents(events).get(root);
        expect(record).toMatchObject({ text: 'Hello', deleted: false, resolved: true });
        expect(record?.anchor).toEqual(anchor);
        // A thread whose place was never one the code can read is not placed anywhere.
        const placeless = foldEvents([event({ id: ids(20), entityId: ids(2), at: '2026-11-26T01:00:00.000Z', patch: { text: 'Where?', documentId: ids(2), anchor: { path: 'Biology/Bees.md' } } as never })]);
        expect(placeless.get(ids(2))?.anchor).toBeNull();
    });

    it('lets the later of two edits written at once win, and keeps both as heads', () => {
        const root = ids(1);
        const events = [
            event({ id: ids(10), entityId: root, at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'first', deleted: false, documentId: root, anchor } }),
            event({ id: ids(21), entityId: root, at: '2026-11-26T01:05:00.000Z', parents: [ids(10)], patch: { text: 'from the Mac' } }),
            event({ id: ids(20), entityId: root, at: '2026-11-26T01:03:00.000Z', parents: [ids(10)], patch: { text: 'from Windows' } }),
        ];
        const record = foldEvents(events).get(root);
        expect(record?.text).toBe('from the Mac');
        expect(record?.heads).toEqual([ids(20), ids(21)]);
    });

    it('takes only well-formed events', () => {
        const good = event({ id: ids(10), entityId: ids(1), at: '2026-11-26T01:00:00.000Z', patch: { text: 'x' } });
        expect(validEvent(good)).toBe(good);
        expect(validEvent({ ...good, schema: 2 })).toBeNull();
        expect(validEvent({ ...good, entity: 'task' })).toBeNull();
        expect(validEvent({ ...good, patch: { owner: 'someone' } })).toBeNull();
        expect(validEvent({ ...good, at: 'yesterday' })).toBeNull();
    });
});

describe('the comment store', () => {
    let counter = 100;
    const newId = () => ids(counter++);
    const now = () => new Date('2026-11-26T05:00:00.000Z');
    const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, 'waggle dance'));

    it('writes one Orbit event file per change under comments/<month>/, and another store reads them back', async () => {
        const adapter = memoryAdapter();
        const store = new CommentStore(adapter, () => 'Agent/.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'Is this right?' });
        await store.reply({ actor: 'alphaino', threadId: thread.root.id, text: 'Yes: von Frisch showed it.' });
        await store.setResolved({ actor: 'alphaino', threadId: thread.root.id, resolved: true });

        const paths = [...adapter.files.keys()];
        expect(paths).toHaveLength(3);
        expect(paths.every((path) => /^Agent\/\.alphaino\/comments\/2026-11\/[0-9a-f-]{36}\.json$/.test(path))).toBe(true);
        const first = JSON.parse(adapter.files.get(paths[0]) as string);
        expect(Object.keys(first).sort()).toEqual(['actor', 'at', 'entity', 'entityId', 'id', 'parents', 'patch', 'schema']);
        expect(first.patch).toMatchObject({ taskId: '', text: 'Is this right?', deleted: false, documentId: thread.root.id });

        const again = new CommentStore(adapter, () => 'Agent/.alphaino', newId, now);
        await again.load();
        const [read] = again.threadsOn('Biology/Bees.md');
        expect(read.root.resolved).toBe(true);
        expect(read.replies.map((reply) => reply.text)).toEqual(['Yes: von Frisch showed it.']);
    });

    it('refuses a reply to a resolved thread, and an edit by someone else', async () => {
        const store = new CommentStore(memoryAdapter(), () => '.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'Check this' });
        await expect(store.edit({ actor: 'alphaino', id: thread.root.id, text: 'changed' })).rejects.toThrow(/author/);
        await store.setResolved({ actor: 'user', threadId: thread.root.id, resolved: true });
        await expect(store.reply({ actor: 'alphaino', threadId: thread.root.id, text: 'late' })).rejects.toThrow(/resolved/);
        await expect(store.addThread({ actor: 'user', anchor, text: '   ' })).rejects.toThrow(/text/);
    });

    it('moves a note’s threads with it', async () => {
        const store = new CommentStore(memoryAdapter(), () => '.alphaino', newId, now);
        await store.addThread({ actor: 'user', anchor, text: 'Note' });
        await store.noteMoved('user', 'Biology/Bees.md', 'Insects/Bees.md');
        expect(store.threadsOn('Biology/Bees.md')).toHaveLength(0);
        expect(store.threadsOn('Insects/Bees.md')[0].root.anchor?.path).toBe('Insects/Bees.md');
    });

    it('moves threads in the order the renames came: a rename and a quick rename back leave them on the note', async () => {
        const store = new CommentStore(memoryAdapter(), () => '.alphaino', newId, now);
        await store.addThread({ actor: 'user', anchor, text: 'Note' });
        const there = store.noteMoved('user', 'Biology/Bees.md', 'Biology/Draft.md');
        const back = store.noteMoved('user', 'Biology/Draft.md', 'Biology/Bees.md');
        await Promise.all([there, back]);
        expect(store.threadsOn('Biology/Draft.md')).toHaveLength(0);
        expect(store.threadsOn('Biology/Bees.md')).toHaveLength(1);
    });

    it('reads events in a month folder that sync kept twice ("2026-11 2"), and receipts in a second purged folder', async () => {
        const adapter = memoryAdapter();
        const writer = new CommentStore(adapter, () => 'x', newId, now);
        const kept = await writer.addThread({ actor: 'user', anchor, text: 'Kept' });
        const purged = await writer.addThread({ actor: 'user', anchor, text: 'Purged' });
        const receipt = await writer.purge({ actor: 'user', id: purged.root.id });
        // iCloud renamed this computer's folders: the other computer had made them first.
        const folders = adapter as unknown as { files: Map<string, string> };
        for (const [path, text] of [...folders.files]) {
            folders.files.delete(path);
            folders.files.set(path.replace('/comments/2026-11/', '/comments/2026-11 2/').replace('/comments/purged/', '/comments/purged 2/'), text);
        }
        await adapter.mkdir('x/comments/2026-11 2');
        await adapter.mkdir('x/comments/purged 2');
        const reader = new CommentStore(adapter, () => 'x', newId, now);
        await reader.load();
        expect(reader.threads().map((thread) => thread.root.text)).toEqual(['Kept']);
        expect(reader.hidden(purged.root.id)?.receipt).toBe(receipt);
        // Undo removes the receipt from the folder it is in.
        await reader.undoDeletion({ actor: 'user', id: purged.root.id });
        expect(folders.files.has(`x/comments/purged 2/${receipt}.json`)).toBe(false);
        await reader.load();
        expect(reader.threads().map((thread) => thread.root.text).sort()).toEqual(['Kept', 'Purged']);
        expect(kept.root.id).toBeTruthy();
    });

    it('a read asked for while one runs reads again after it, so a file that arrived meanwhile is not missed', async () => {
        const adapter = memoryAdapter(new Map(), new Set(['x', 'x/comments', 'x/comments/2026-11']));
        let hold: (() => void) | null = null;
        const list = adapter.list;
        adapter.list = async (path) => {
            const listed = await list(path);
            // The first read lists the month folder, then waits.
            if (path === 'x/comments/2026-11' && !hold) await new Promise<void>((resolve) => (hold = resolve));
            return listed;
        };
        const store = new CommentStore(adapter, () => 'x', newId, now);
        const first = store.load();
        while (!hold) await new Promise((resolve) => setTimeout(resolve, 1));
        // A file arrives from the other computer, and the folder watcher asks for a read.
        const id = ids(950);
        adapter.files.set(`x/comments/2026-11/${ids(951)}.json`, JSON.stringify(event({ id: ids(951), entityId: id, at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'From Windows', deleted: false, documentId: id, anchor } })));
        const second = store.load();
        (hold as unknown as () => void)();
        await first;
        await second;
        expect(store.threads().map((thread) => thread.root.text)).toEqual(['From Windows']);
    });

    it('a month folder that cannot be listed this time (a sync tool’s file went meanwhile) leaves the other folders’ threads shown', async () => {
        const adapter = memoryAdapter(new Map(), new Set(['x', 'x/comments', 'x/comments/2026-10', 'x/comments/2026-11']));
        const october = ids(960);
        const november = ids(962);
        adapter.files.set(`x/comments/2026-10/${ids(961)}.json`, JSON.stringify(event({ id: ids(961), entityId: october, at: '2026-10-26T01:00:00.000Z', patch: { taskId: '', text: 'October', deleted: false, documentId: october, anchor } })));
        adapter.files.set(`x/comments/2026-11/${ids(963)}.json`, JSON.stringify(event({ id: ids(963), entityId: november, at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'November', deleted: false, documentId: november, anchor } })));
        const list = adapter.list;
        let failures = 1;
        adapter.list = async (path) => {
            if (path === 'x/comments/2026-11' && failures > 0) {
                failures -= 1;
                throw new Error("ENOENT: no such file or directory, stat 'x/comments/2026-11/.sync.tmp'");
            }
            return list(path);
        };
        const store = new CommentStore(adapter, () => 'x', newId, now);
        await store.load();
        expect(store.threads().map((thread) => thread.root.text)).toEqual(['October']);
        // The file's going is a change the watcher reports: the next read lists the folder again.
        await store.load();
        expect(store.threads().map((thread) => thread.root.text).sort()).toEqual(['November', 'October']);
    });

    it('a receipts folder that cannot be listed keeps the receipts known, and the read still takes new threads', async () => {
        const adapter = memoryAdapter(new Map(), new Set(['x', 'x/comments']));
        const writer = new CommentStore(adapter, () => 'x', newId, now);
        const gone = await writer.addThread({ actor: 'user', anchor, text: 'Private aside' });
        await writer.purge({ actor: 'user', id: gone.root.id });
        const reader = new CommentStore(adapter, () => 'x', newId, now);
        await reader.load();
        expect(reader.threads()).toHaveLength(0);
        await writer.addThread({ actor: 'user', anchor, text: 'From Windows' });
        const list = adapter.list;
        adapter.list = async (path) => {
            if (path.endsWith('/purged')) throw new Error('EBUSY');
            return list(path);
        };
        await reader.load();
        expect(reader.threads().map((thread) => thread.root.text)).toEqual(['From Windows']);
        expect(reader.hidden(gone.root.id)).not.toBeNull();
        // The top folder itself not listable: nothing changes, and the read does not fail.
        adapter.list = async (path) => {
            if (path === 'x/comments') throw new Error('EBUSY');
            return list(path);
        };
        await expect(reader.load()).resolves.toBeUndefined();
        expect(reader.threads().map((thread) => thread.root.text)).toEqual(['From Windows']);
    });

    it('after the data folder changes, a read of the old one that ends later keeps nothing it read', async () => {
        const adapter = memoryAdapter(new Map(), new Set(['old', 'old/comments', 'old/comments/2026-11', 'new', 'new/comments', 'new/comments/2026-11']));
        const before = ids(970);
        const after = ids(972);
        adapter.files.set(`old/comments/2026-11/${ids(971)}.json`, JSON.stringify(event({ id: ids(971), entityId: before, at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'Old folder', deleted: false, documentId: before, anchor } })));
        adapter.files.set(`new/comments/2026-11/${ids(973)}.json`, JSON.stringify(event({ id: ids(973), entityId: after, at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'New folder', deleted: false, documentId: after, anchor } })));
        let folder = 'old';
        let hold: (() => void) | null = null;
        const list = adapter.list;
        adapter.list = async (path) => {
            const listed = await list(path);
            if (path === 'old/comments/2026-11' && !hold) await new Promise<void>((resolve) => (hold = resolve));
            return listed;
        };
        const store = new CommentStore(adapter, () => folder, newId, now);
        const first = store.load();
        while (!hold) await new Promise((resolve) => setTimeout(resolve, 1));
        // What main.ts does when the data folder setting changes.
        folder = 'new';
        store.reset();
        const second = store.load();
        (hold as unknown as () => void)();
        await first;
        await second;
        expect(store.threads().map((thread) => thread.root.text)).toEqual(['New folder']);
    });

    it('a read that listed the receipts before a Delete permanently made here does not bring the thread back', async () => {
        const adapter = memoryAdapter(new Map(), new Set(['x', 'x/comments', 'x/comments/purged']));
        const store = new CommentStore(adapter, () => 'x', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'Private aside' });
        let hold: (() => void) | null = null;
        const list = adapter.list;
        adapter.list = async (path) => {
            const listed = await list(path);
            // The read lists the (still empty) receipt folder, then waits.
            if (path === 'x/comments/purged' && !hold) await new Promise<void>((resolve) => (hold = resolve));
            return listed;
        };
        const reading = store.load();
        while (!hold) await new Promise((resolve) => setTimeout(resolve, 1));
        const purging = store.purge({ actor: 'user', id: thread.root.id });
        for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
        (hold as unknown as () => void)();
        await Promise.all([reading, purging]);
        expect(store.threads()).toHaveLength(0);
        await store.load();
        expect(store.threads()).toHaveLength(0);
    });

    it('a thread written before its note was renamed elsewhere, and synced after, shows on the renamed note', async () => {
        const adapter = memoryAdapter();
        let clock = Date.parse('2026-11-26T05:00:00.000Z');
        const at = () => new Date(clock);
        const mac = new CommentStore(adapter, () => 'x', newId, at);
        const moved = await mac.addThread({ actor: 'user', anchor, text: 'On the Mac' });
        // The Windows PC, offline, comments on the note; its file has not reached the Mac yet.
        const windowsFiles = new Map<string, string>();
        const windows = new CommentStore(memoryAdapter(windowsFiles), () => 'x', newId, at);
        clock += 60_000;
        const late = await windows.addThread({ actor: 'user', anchor, text: 'Written on Windows' });
        // The note is renamed on the Mac.
        clock += 60_000;
        await mac.noteMoved('user', 'Biology/Bees.md', 'Insects/Bees.md');
        // Later a new note takes the old name and gets its own comment.
        clock += 60_000;
        const fresh = await mac.addThread({ actor: 'user', anchor, text: 'On the new note' });
        // A comment pointed at a passage of another note is not a rename.
        const elsewhere = captureAnchor('Other.md', 'Other words here.', { from: 0, to: 5 });
        await mac.reanchor({ actor: 'user', threadId: fresh.root.id, anchor: elsewhere });
        await mac.reanchor({ actor: 'user', threadId: fresh.root.id, anchor });
        // The Windows file syncs.
        for (const [path, text] of windowsFiles) adapter.files.set(path, text);
        await mac.load();
        expect(mac.threadsOn('Insects/Bees.md').map((thread) => thread.root.id).sort()).toEqual([moved.root.id, late.root.id].sort());
        expect(mac.threadsOn('Biology/Bees.md').map((thread) => thread.root.id)).toEqual([fresh.root.id]);
        // Another computer reading the same files agrees.
        const other = new CommentStore(adapter, () => 'x', newId, at);
        await other.load();
        expect(other.threadsOn('Insects/Bees.md')).toHaveLength(2);
        expect(other.threadsOn('Biology/Bees.md')).toHaveLength(1);
    });

    it('a thread that followed a rename and is moved by the next one takes no thread of a new note of the old name along', async () => {
        const adapter = memoryAdapter();
        let clock = Date.parse('2026-11-26T05:00:00.000Z');
        const at = () => new Date(clock);
        const mac = new CommentStore(adapter, () => 'x', newId, at);
        await mac.addThread({ actor: 'user', anchor, text: 'On the Mac' });
        const windowsFiles = new Map<string, string>();
        const windows = new CommentStore(memoryAdapter(windowsFiles), () => 'x', newId, at);
        clock += 60_000;
        await windows.addThread({ actor: 'user', anchor, text: 'Written on Windows' });
        clock += 60_000;
        await mac.noteMoved('user', 'Biology/Bees.md', 'Insects/Bees.md');
        for (const [path, text] of windowsFiles) adapter.files.set(path, text);
        await mac.load();
        expect(mac.threadsOn('Insects/Bees.md')).toHaveLength(2);
        // A new note takes the old name and gets a comment; then the renamed note is renamed again.
        clock += 60_000;
        const fresh = await mac.addThread({ actor: 'user', anchor, text: 'On the new note' });
        clock += 60_000;
        await mac.noteMoved('user', 'Insects/Bees.md', 'Archive/Bees.md');
        expect(mac.threadsOn('Archive/Bees.md').map((thread) => thread.root.text).sort()).toEqual(['On the Mac', 'Written on Windows']);
        expect(mac.threadsOn('Biology/Bees.md').map((thread) => thread.root.id)).toEqual([fresh.root.id]);
        const other = new CommentStore(adapter, () => 'x', newId, at);
        await other.load();
        expect(other.threadsOn('Biology/Bees.md').map((thread) => thread.root.id)).toEqual([fresh.root.id]);
        expect(other.threadsOn('Archive/Bees.md')).toHaveLength(2);
    });

    it('writes a comment under the id a change card gave it, once', async () => {
        const store = new CommentStore(memoryAdapter(), () => '.alphaino', newId, now);
        const id = ids(990);
        const thread = await store.addThread({ actor: 'alphaino', anchor, text: 'From a card', id });
        expect(thread.root.id).toBe(id);
        await expect(store.addThread({ actor: 'alphaino', anchor, text: 'From a card', id })).rejects.toThrow(/made already/);
        await expect(store.addThread({ actor: 'alphaino', anchor, text: 'x', id: 'card-1' })).rejects.toThrow(/not a comment id/);
        const reply = await store.reply({ actor: 'alphaino', threadId: id, text: 'And a reply', id: ids(991) });
        expect(reply.id).toBe(ids(991));
    });

    it('skips a half-written file and picks it up once it is complete', async () => {
        const adapter = memoryAdapter(new Map(), new Set(['x', 'x/comments', 'x/comments/2026-11']));
        const store = new CommentStore(adapter, () => 'x', newId, now);
        const path = `x/comments/2026-11/${ids(900)}.json`;
        adapter.files.set(path, '{"schema":1,"id":');
        await store.load();
        expect(store.threads()).toHaveLength(0);
        adapter.files.set(path, JSON.stringify(event({ id: ids(900), entityId: ids(901), at: '2026-11-26T01:00:00.000Z', patch: { taskId: '', text: 'hi', deleted: false, documentId: ids(901), anchor } })));
        await store.load();
        expect(store.threads()).toHaveLength(1);
    });
});

describe('Orbit’s edits, reactions and deletions', () => {
    let counter = 300;
    const newId = () => ids(counter++);
    let clock = Date.parse('2026-11-30T10:00:00.000Z');
    const now = () => new Date(clock);
    const anchor = captureAnchor('Biology/Bees.md', NOTE, rangeOf(NOTE, 'waggle dance'));

    it('an edit by the author writes {text, deleted:false}; an unchanged save writes nothing; the record knows it was edited', async () => {
        const adapter = memoryAdapter();
        const store = new CommentStore(adapter, () => '.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'First words' });
        expect(wasEdited(thread.root)).toBe(false);
        await store.edit({ actor: 'user', id: thread.root.id, text: '  First words  ' });
        expect(adapter.files.size).toBe(1);
        const edited = await store.edit({ actor: 'user', id: thread.root.id, text: 'Better words' });
        expect(edited.text).toBe('Better words');
        expect(wasEdited(edited)).toBe(true);
        const last = JSON.parse([...adapter.files.values()].pop() as string);
        expect(last.patch).toEqual({ text: 'Better words', deleted: false });
        expect(last.parents).toEqual(thread.root.heads);
    });

    it('a reaction is one record per comment and actor (Orbit’s <comment>--<actor>), and choosing it again withdraws it', async () => {
        const adapter = memoryAdapter();
        const store = new CommentStore(adapter, () => '.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'alphaino', anchor, text: 'A suggestion' });
        expect(await store.react({ actor: 'user', commentId: thread.root.id, value: 'like' })).toEqual({ like: 1, dislike: 0, own: 'like' });
        expect(await store.react({ actor: 'user', commentId: thread.root.id, value: 'dislike' })).toEqual({ like: 0, dislike: 1, own: 'dislike' });
        expect(await store.react({ actor: 'user', commentId: thread.root.id, value: 'neutral' })).toEqual({ like: 0, dislike: 0, own: 'neutral' });
        const reactionEvents = [...adapter.files.values()].map((text) => JSON.parse(text)).filter((event) => event.entity === 'reaction');
        expect(reactionEvents).toHaveLength(3);
        expect(reactionEvents[0]).toMatchObject({ entityId: `${thread.root.id}--user`, actor: 'user', patch: { commentId: thread.root.id, value: 'like' } });
        expect(reactionEvents[1].patch).toEqual({ value: 'dislike' });
        // Another store (the other computer) reads the same counts.
        const again = new CommentStore(adapter, () => '.alphaino', newId, now);
        await again.load();
        expect(again.reactions(thread.root.id, 'user')).toEqual({ like: 0, dislike: 0, own: 'neutral' });
    });

    it('refuses a reaction written under someone else’s name, and one to a deleted comment', async () => {
        expect(validEvent({ schema: 1, id: ids(1), entity: 'reaction', entityId: `${ids(2)}--claude`, actor: 'user', at: '2026-11-30T00:00:00.000Z', parents: [], patch: { commentId: ids(2), value: 'like' } })).toBeNull();
        expect(validEvent({ schema: 1, id: ids(1), entity: 'reaction', entityId: `${ids(2)}--user`, actor: 'user', at: '2026-11-30T00:00:00.000Z', parents: [], patch: { commentId: ids(3), value: 'like' } })).toBeNull();
        expect(validEvent({ schema: 1, id: ids(1), entity: 'reaction', entityId: `${ids(2)}--user`, actor: 'user', at: '2026-11-30T00:00:00.000Z', parents: [], patch: { value: 'love' } })).toBeNull();
        const store = new CommentStore(memoryAdapter(), () => '.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'x' });
        await store.setDeleted({ actor: 'user', id: thread.root.id, deleted: true });
        await expect(store.react({ actor: 'user', commentId: thread.root.id, value: 'like' })).rejects.toThrow(/deleted/);
    });

    it('a soft delete can be undone in place for 8 seconds; after that it is a placeholder while replies remain', async () => {
        const store = new CommentStore(memoryAdapter(), () => '.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'Root' });
        const reply = await store.reply({ actor: 'alphaino', threadId: thread.root.id, text: 'Answer' });
        await store.setDeleted({ actor: 'user', id: thread.root.id, deleted: true });
        const deleted = store.record(thread.root.id) as NonNullable<ReturnType<typeof store.record>>;
        expect(recentDeletion(deleted, null, 'user', clock + 7000)).toMatchObject({ mode: 'soft' });
        expect(recentDeletion(deleted, null, 'user', clock + 8000)).toBeNull();
        expect(store.pendingUndo([thread.root.id, reply.id], 'user', clock + 1000)).toMatchObject({ id: thread.root.id, mode: 'soft' });
        // The thread lives on through its reply.
        expect(store.threadsOn('Biology/Bees.md')).toHaveLength(1);
        await store.undoDeletion({ actor: 'user', id: thread.root.id });
        expect(store.record(thread.root.id)?.deleted).toBe(false);
    });

    it('Delete permanently files a content-free receipt that hides the thread with its reactions, and Undo removes it', async () => {
        const adapter = memoryAdapter();
        const store = new CommentStore(adapter, () => '.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'Root' });
        const reply = await store.reply({ actor: 'claude', threadId: thread.root.id, text: 'Reply' });
        await store.react({ actor: 'user', commentId: reply.id, value: 'like' });
        const receiptId = await store.purge({ actor: 'user', id: thread.root.id });
        const receiptPath = `.alphaino/comments/purged/${receiptId}.json`;
        const receipt = JSON.parse(adapter.files.get(receiptPath) as string);
        expect(Object.keys(receipt).sort()).toEqual(['actor', 'at', 'entities', 'id', 'schema']);
        expect(receipt.entities).toEqual(expect.arrayContaining([['comment', thread.root.id], ['comment', reply.id], ['reaction', `${reply.id}--user`]]));
        expect(JSON.stringify(receipt)).not.toContain('Root');
        expect(store.threads()).toHaveLength(0);
        expect(store.hidden(thread.root.id)).toMatchObject({ receipt: receiptId, actor: 'user' });
        expect(store.anyRecord(reply.id)?.text).toBe('Reply');
        expect(store.pendingUndo([thread.root.id], 'user', clock + 500)).toMatchObject({ id: thread.root.id, mode: 'receipt' });
        // Another computer sees it hidden too, and sees it come back once the receipt is gone.
        const other = new CommentStore(adapter, () => '.alphaino', newId, now);
        await other.load();
        expect(other.threads()).toHaveLength(0);
        await store.undoDeletion({ actor: 'user', id: thread.root.id });
        expect(adapter.files.has(receiptPath)).toBe(false);
        expect(store.threads()).toHaveLength(1);
        expect(store.reactions(reply.id, 'user').like).toBe(1);
        await other.load();
        expect(other.threads()).toHaveLength(1);
    });

    it('deleting a reply permanently takes its own replies along, not its siblings', async () => {
        const store = new CommentStore(memoryAdapter(), () => '.alphaino', newId, now);
        const thread = await store.addThread({ actor: 'user', anchor, text: 'Root' });
        const a = await store.reply({ actor: 'user', threadId: thread.root.id, text: 'A' });
        const a1 = await store.reply({ actor: 'claude', threadId: thread.root.id, parentId: a.id, text: 'A1' });
        const b = await store.reply({ actor: 'alphaino', threadId: thread.root.id, text: 'B' });
        await store.purge({ actor: 'user', id: a.id });
        const left = store.threadRecords(thread.root.id).map((record) => record.text);
        expect(left).toEqual(['Root', 'B']);
        expect(store.hidden(a1.id)).not.toBeNull();
        expect(store.hidden(b.id)).toBeNull();
    });
});
