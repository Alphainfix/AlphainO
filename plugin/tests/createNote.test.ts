/**
 * `create_note`: a new note, never an existing one changed, and never in a folder left out of AlphainO
 * (Settings → Excluded folders), whether the model names that folder or it is the agent folder.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    TFile: class TFile {},
    TFolder: class TFolder {},
}));

import { TFile, TFolder, type App } from 'obsidian';
import { createNoteDispatcher } from '../src/tools/createNote';

/** A vault with these folders and notes, which creates what it is asked to. */
function vaultWith(folders: string[], notes: string[] = []) {
    const files = new Set(notes);
    const app = {
        vault: {
            getAbstractFileByPath: (path: string) => {
                if (folders.includes(path)) return Object.assign(new TFolder(), { path });
                return files.has(path) ? Object.assign(new TFile(), { path }) : null;
            },
            create: async (path: string) => {
                files.add(path);
                return Object.assign(new TFile(), { path });
            },
        },
    } as unknown as App;
    return { app, files };
}

const call = (dispatch: ReturnType<typeof createNoteDispatcher>, args: Record<string, unknown>) => dispatch('create_note', args, { toolCallId: 'c' });

describe('create_note', () => {
    it('writes into the agent folder, or a folder named, with a number for a title in use', async () => {
        const { app, files } = vaultWith(['Agent', 'Projects'], ['Agent/Plan.md']);
        const create = createNoteDispatcher(app, { getExcludedFolders: () => ['Private'] });
        expect(await call(create, { title: 'Plan', content: 'x' })).toMatchObject({ ok: true, note_id: 'Agent/Plan 2' });
        expect(await call(create, { title: 'Ideas', content: 'x', folder: 'Projects' })).toMatchObject({ ok: true, note_id: 'Projects/Ideas' });
        expect([...files]).toEqual(['Agent/Plan.md', 'Agent/Plan 2.md', 'Projects/Ideas.md']);
    });

    it('stays out of excluded folders, without telling what is there', async () => {
        const { app, files } = vaultWith(['Agent', 'Private', 'Private/Diary'], ['Private/Plan.md']);
        const create = createNoteDispatcher(app, { getExcludedFolders: () => ['Private'] });
        for (const folder of ['Private', 'private/diary', 'Private/Nowhere']) {
            expect(await call(create, { title: 'Plan', content: 'x', folder })).toEqual({
                error: 'That folder is left out of AlphainO (Settings → Excluded folders), so no note can be created in it. Name another folder.',
            });
        }
        // The agent folder itself left out: the model is asked to name another.
        const agentOut = createNoteDispatcher(app, { getExcludedFolders: () => ['Agent'] });
        expect(await call(agentOut, { title: 'Plan', content: 'x' })).toMatchObject({ error: expect.stringMatching(/agent folder "Agent" is left out/) });
        expect([...files]).toEqual(['Private/Plan.md']);
        // The user's own saves (an answer saved as a note) are not the model's: they pass no exclusions.
        expect(await call(createNoteDispatcher(app), { title: 'Plan', content: 'x', folder: 'Private' })).toMatchObject({ ok: true });
    });
});
