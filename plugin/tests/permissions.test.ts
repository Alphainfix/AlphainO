import { afterEach, describe, expect, it } from 'vitest';
import type { ToolSet } from '../src/agent/tools';
import { READ_ONLY_ERROR, changeBoard, gateTools, type ChangeRequest } from '../src/permissions/gate';
import {
    DEFAULT_PERMISSIONS,
    WRITE_TOOL_CATEGORY,
    allRules,
    effectiveRules,
    normalizePermissions,
    permissionGuidance,
    rewriteRisk,
    ruleFor,
    withLevel,
    withRule,
    type PermissionSettings,
} from '../src/permissions/policy';
import { normalizeSettings } from '../src/settings';

describe('permission settings', () => {
    it('starts a new install at Manual and keeps an older install at Full access', () => {
        expect(normalizePermissions(undefined, false)).toEqual({ level: 'manual', rules: allRules('always_ask') });
        expect(normalizePermissions(undefined, true)).toEqual({ level: 'full_access', rules: allRules('always_apply') });
        // Through the plugin's own settings: no data.json is a new install, a data.json from before 11-30 an older one.
        expect(normalizeSettings(null).permissions.level).toBe('manual');
        expect(normalizeSettings({ dataFolder: 'Agent/.alphaino' }).permissions.level).toBe('full_access');
        expect(normalizeSettings({ permissions: { level: 'read_only', rules: allRules('always_ask') } }).permissions.level).toBe('read_only');
    });

    it('does not share the default object between installs', () => {
        const one = normalizePermissions(undefined, false);
        one.rules.comments = 'always_apply';
        expect(DEFAULT_PERMISSIONS.rules.comments).toBe('always_ask');
        expect(normalizePermissions(undefined, false).rules.comments).toBe('always_ask');
    });

    it('repairs what it cannot read, rule by rule', () => {
        expect(normalizePermissions({ level: 'custom', rules: { note_creation: 'always_apply', note_edits: 'sometimes' } }, true)).toEqual({
            level: 'custom',
            rules: { note_creation: 'always_apply', note_edits: 'always_ask', comments: 'always_ask' },
        });
        expect(normalizePermissions({ level: 'everything' }, true)).toEqual({ level: 'manual', rules: allRules('always_ask') });
    });

    it('gives each level its rules', () => {
        const custom: PermissionSettings = { level: 'custom', rules: { note_creation: 'always_apply', note_edits: 'continue_without_applying', comments: 'always_ask' } };
        expect(ruleFor({ ...custom, level: 'read_only' }, 'note_edits')).toBe('off');
        expect(ruleFor({ ...custom, level: 'manual' }, 'note_creation')).toBe('always_ask');
        expect(ruleFor({ ...custom, level: 'full_access' }, 'comments')).toBe('always_apply');
        expect(ruleFor(custom, 'note_edits')).toBe('continue_without_applying');
        expect(effectiveRules({ ...custom, level: 'manual' })).toEqual(allRules('always_ask'));
        expect(effectiveRules(custom)).toEqual(custom.rules);
    });

    it('turns a changed row into By kind, starting from what the level meant', () => {
        expect(withRule({ level: 'full_access', rules: allRules('always_apply') }, 'note_edits', 'always_ask')).toEqual({
            level: 'custom',
            rules: { note_creation: 'always_apply', note_edits: 'always_ask', comments: 'always_apply' },
        });
        // Manual's stored rules may be anything: the page showed "always ask" for every row.
        expect(withRule({ level: 'manual', rules: allRules('always_apply') }, 'comments', 'continue_without_applying')).toEqual({
            level: 'custom',
            rules: { note_creation: 'always_ask', note_edits: 'always_ask', comments: 'continue_without_applying' },
        });
        // While Read only, a row is set for later and writing stays off.
        expect(withRule({ level: 'read_only', rules: allRules('always_ask') }, 'note_creation', 'always_apply')).toEqual({
            level: 'read_only',
            rules: { note_creation: 'always_apply', note_edits: 'always_ask', comments: 'always_ask' },
        });
    });

    it('sets every row with Manual and Full access, and keeps them through Read only', () => {
        const custom: PermissionSettings = { level: 'custom', rules: { note_creation: 'always_apply', note_edits: 'always_ask', comments: 'continue_without_applying' } };
        expect(withLevel(custom, 'manual')).toEqual({ level: 'manual', rules: allRules('always_ask') });
        expect(withLevel(custom, 'full_access')).toEqual({ level: 'full_access', rules: allRules('always_apply') });
        expect(withLevel(custom, 'read_only')).toEqual({ level: 'read_only', rules: custom.rules });
        expect(withLevel(withLevel(custom, 'read_only'), 'custom')).toEqual(custom);
    });

    it('tells the model what writing does at its level', () => {
        expect(permissionGuidance({ level: 'read_only', rules: allRules('always_ask') })).toMatch(/Writing is turned off/);
        const manual = permissionGuidance({ level: 'manual', rules: allRules('always_apply') });
        expect(manual).toMatch(/waits on a card/);
        expect(manual).not.toMatch(/review after your answer/);
        const later = permissionGuidance({ level: 'custom', rules: { note_creation: 'always_apply', note_edits: 'continue_without_applying', comments: 'always_apply' } });
        expect(later).toMatch(/review after your answer/);
        expect(later).not.toMatch(/waits on a card/);
        expect(permissionGuidance({ level: 'full_access', rules: allRules('always_apply') })).toMatch(/only when the user attached them/);
    });
});

describe('whole-note rewrites', () => {
    const paragraph = 'Bees visit flowers for nectar and pollen, and carry pollen from one flower to the next. ';
    const long = paragraph.repeat(10);

    it('lets a short note be rewritten freely', () => {
        expect(rewriteRisk('A short note.', 'Something else entirely.').risky).toBe(false);
    });

    it('lets a rewrite that keeps the text and adds to it through', () => {
        const risk = rewriteRisk(long, `${long}\n\nA new closing paragraph.`);
        expect(risk.risky).toBe(false);
        expect(risk.kept).toBe(1);
        expect(risk.removed).toBeLessThan(0);
    });

    it('ignores spacing and case', () => {
        expect(rewriteRisk(long, long.toUpperCase().replace(/ /g, '   ')).risky).toBe(false);
    });

    it('catches one that drops a quarter or replaces most of it', () => {
        const shorter = rewriteRisk(long, paragraph.repeat(7));
        expect(shorter.removed).toBeGreaterThanOrEqual(0.25);
        expect(shorter.risky).toBe(true);
        const replaced = rewriteRisk(long, 'Wasps hunt other insects and build paper nests out of chewed wood fibres. '.repeat(12));
        expect(replaced.kept).toBeLessThan(0.6);
        expect(replaced.risky).toBe(true);
    });
});

/** A tool set that records what it was asked to do. */
function recorder(result: (name: string) => unknown = () => ({ ok: true })) {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const set: ToolSet = {
        schemas: ['read_note', 'web_search', ...Object.keys(WRITE_TOOL_CATEGORY)].map((name) => ({
            name,
            description: name,
            parameters: { type: 'object', properties: {} },
        })),
        dispatch: async (name, args) => {
            calls.push({ name, args });
            return result(name);
        },
    };
    return { set, calls };
}

const place = { threadId: 'thread-1', runId: 'run-1' };
const call = { toolCallId: 'call-1' };
const edit = { note_id: 'Bees', operation: 'str_replace', old_string: 'pollen', new_string: 'honey' };

function settings(level: PermissionSettings['level'], rules = allRules('always_ask')): () => PermissionSettings {
    return () => ({ level, rules });
}

/** The cards of the test chat, once one is there. */
async function cards(count = 1): Promise<ChangeRequest[]> {
    for (let i = 0; i < 50 && changeBoard.list(place.threadId).length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    return changeBoard.list(place.threadId);
}

describe('the permission gate', () => {
    afterEach(() => changeBoard.clear());

    it('offers no writing tool while Read only, and refuses one called anyway', async () => {
        const { set, calls } = recorder();
        const gated = gateTools(set, { settings: settings('read_only'), place });
        expect(gated.schemas.map((schema) => schema.name)).toEqual(['read_note', 'web_search']);
        expect(await gated.dispatch('edit_note', edit, call)).toEqual({ error: READ_ONLY_ERROR });
        expect(await gated.dispatch('read_note', { note_id: 'Bees' }, call)).toEqual({ ok: true });
        expect(calls.map((one) => one.name)).toEqual(['read_note']);
    });

    it('applies at once under Full access', async () => {
        const { set, calls } = recorder();
        const gated = gateTools(set, { settings: settings('full_access'), place });
        expect(gated.schemas).toHaveLength(set.schemas.length);
        expect(await gated.dispatch('add_comment', { text: 'Nice.' }, call)).toEqual({ ok: true });
        expect(calls.map((one) => one.name)).toEqual(['add_comment']);
        expect(changeBoard.list(place.threadId)).toEqual([]);
    });

    it('waits on a card under Manual, and applies on Apply', async () => {
        const { set, calls } = recorder();
        const gated = gateTools(set, { settings: settings('manual'), place, newId: () => 'card-1' });
        const answer = gated.dispatch('edit_note', edit, call);
        const [card] = await cards();
        expect(card).toMatchObject({ id: 'card-1', mode: 'ask', state: 'pending', tool: 'edit_note', category: 'note_edits', runId: 'run-1', toolCallId: 'call-1' });
        expect(calls).toEqual([]);
        await changeBoard.decide('card-1', true);
        expect(await answer).toEqual({ ok: true });
        expect(calls.map((one) => one.name)).toEqual(['edit_note']);
        expect(changeBoard.list(place.threadId)[0].state).toBe('applied');
    });

    it('tells the model a rejected change was not made', async () => {
        const { set, calls } = recorder();
        const gated = gateTools(set, { settings: settings('manual'), place, newId: () => 'card-1' });
        const answer = gated.dispatch('create_note', { title: 'Bees', content: '…' }, call);
        await cards();
        await changeBoard.decide('card-1', false);
        expect(await answer).toMatchObject({ ok: false, rejected: true });
        expect(calls).toEqual([]);
        expect(changeBoard.list(place.threadId)[0].state).toBe('rejected');
    });

    it('leaves a card waiting when the answer is stopped (as AlphainZ), and Apply still makes it', async () => {
        const { set, calls } = recorder();
        const controller = new AbortController();
        const gated = gateTools(set, { settings: settings('manual'), place, signal: controller.signal, newId: () => 'card-1' });
        const answer = gated.dispatch('edit_note', edit, call);
        await cards();
        controller.abort();
        expect(await answer).toMatchObject({ ok: false, waiting: true });
        expect(calls).toEqual([]);
        expect(changeBoard.list(place.threadId)[0]).toMatchObject({ state: 'pending', mode: 'review' });
        // Only the user's decision ends it: a later Apply makes the change.
        await changeBoard.decide('card-1', true);
        expect(calls.map((one) => one.name)).toEqual(['edit_note']);
        expect(changeBoard.list(place.threadId)[0].state).toBe('applied');
    });

    it('shows a failed apply on the card', async () => {
        const { set } = recorder(() => ({ error: 'The note changed.' }));
        const gated = gateTools(set, { settings: settings('manual'), place, newId: () => 'card-1' });
        const answer = gated.dispatch('edit_note', edit, call);
        await cards();
        await changeBoard.decide('card-1', true);
        expect(await answer).toEqual({ error: 'The note changed.' });
        expect(changeBoard.list(place.threadId)[0]).toMatchObject({ state: 'failed', error: 'The note changed.' });
    });

    it('keeps a change for review after the answer, and makes it on Apply', async () => {
        const { set, calls } = recorder();
        let next = 0;
        const gated = gateTools(set, {
            settings: settings('custom', { note_creation: 'always_apply', note_edits: 'continue_without_applying', comments: 'continue_without_applying' }),
            place,
            newId: () => `card-${(next += 1)}`,
        });
        expect(await gated.dispatch('edit_note', edit, call)).toMatchObject({ ok: true, kept_for_review: true });
        expect(await gated.dispatch('add_comment', { text: 'Nice.' }, call)).toMatchObject({ kept_for_review: true });
        expect(await gated.dispatch('create_note', { title: 'Bees', content: '…' }, call)).toEqual({ ok: true });
        expect(calls.map((one) => one.name)).toEqual(['create_note']);
        const kept = changeBoard.list(place.threadId);
        expect(kept.map((card) => [card.id, card.mode, card.state])).toEqual([
            ['card-1', 'review', 'pending'],
            ['card-2', 'review', 'pending'],
        ]);
        await changeBoard.decide('card-1', true);
        await changeBoard.decide('card-2', false);
        expect(calls.map((one) => one.name)).toEqual(['create_note', 'edit_note']);
        expect(changeBoard.list(place.threadId).map((card) => card.state)).toEqual(['applied', 'rejected']);
    });

    it('keeps cards waiting for review when the answer ends', async () => {
        const { set, calls } = recorder();
        const controller = new AbortController();
        const gated = gateTools(set, {
            settings: settings('custom', { ...allRules('continue_without_applying') }),
            place,
            signal: controller.signal,
            newId: () => 'card-1',
        });
        await gated.dispatch('edit_note', edit, call);
        controller.abort();
        expect(changeBoard.list(place.threadId)[0].state).toBe('pending');
        await changeBoard.decide('card-1', true);
        expect(calls.map((one) => one.name)).toEqual(['edit_note']);
    });

    it('asks before every change once the answer has gone online', async () => {
        const { set, calls } = recorder();
        const gated = gateTools(set, { settings: settings('full_access'), place, newId: () => 'card-1' });
        expect(await gated.dispatch('add_comment', { text: 'Before.' }, call)).toEqual({ ok: true });
        await gated.dispatch('web_search', { query: 'bees' }, call);
        const answer = gated.dispatch('add_comment', { text: 'After.' }, call);
        const [card] = await cards();
        expect(card).toMatchObject({ mode: 'ask', reason: 'online' });
        await changeBoard.decide('card-1', true);
        await answer;
        expect(calls.map((one) => one.name)).toEqual(['add_comment', 'web_search', 'add_comment']);
    });

    it('asks before a rewrite that would drop most of a long note, even under Full access', async () => {
        const { set, calls } = recorder();
        const old = 'Bees visit flowers for nectar and pollen, and carry pollen from one flower to the next. '.repeat(10);
        const gated = gateTools(set, { settings: settings('full_access'), place, readNote: async () => old, newId: () => 'card-1' });
        // Keeping the note and adding to it goes in at once.
        expect(await gated.dispatch('edit_note', { note_id: 'Bees', operation: 'rewrite', new_string: `${old}\nMore.` }, call)).toEqual({ ok: true });
        const answer = gated.dispatch('edit_note', { note_id: 'Bees', operation: 'rewrite', new_string: 'Bees are insects.' }, call);
        const [card] = await cards();
        expect(card.reason).toBe('risky');
        expect(card.rewrite?.removed).toBeGreaterThan(0.9);
        await changeBoard.decide('card-1', false);
        expect(await answer).toMatchObject({ rejected: true });
        expect(calls).toHaveLength(1);
    });

    it('asks before any edit that would drop most of a long note, whatever its operation', async () => {
        const { set, calls } = recorder();
        const old = 'Bees visit flowers for nectar and pollen, and carry pollen from one flower to the next. '.repeat(10);
        let next = 0;
        const gated = gateTools(set, { settings: settings('full_access'), place, readNote: async () => old, newId: () => `card-${(next += 1)}` });
        // A small replacement goes in at once.
        expect(await gated.dispatch('edit_note', { note_id: 'Bees', operation: 'str_replace_all', old_string: 'flowers', new_string: 'blossoms' }, call)).toEqual({ ok: true });
        // The whole note replaced through str_replace drops as much as a rewrite.
        const whole = gated.dispatch('edit_note', { note_id: 'Bees', operation: 'str_replace', old_string: old.trim(), new_string: 'Bees.' }, call);
        const [card] = await cards();
        expect(card).toMatchObject({ id: 'card-1', mode: 'ask', reason: 'risky' });
        // Its card is not worded as a whole-note rewrite.
        expect(card.rewrite).toBeUndefined();
        await changeBoard.decide('card-1', false);
        expect(await whole).toMatchObject({ rejected: true });
        // So does clearing a long note's every line with str_replace_all.
        const cleared = gated.dispatch('edit_note', { note_id: 'Bees', operation: 'str_replace_all', old_string: 'Bees visit flowers for nectar and pollen, and carry pollen from one flower to the next. ', new_string: '' }, call);
        const asked = await cards(2);
        expect(asked[1]).toMatchObject({ id: 'card-2', reason: 'risky' });
        await changeBoard.decide('card-2', false);
        await cleared;
        expect(calls).toHaveLength(1);
    });

    it('refuses a change that must be asked about when there is no chat to ask in', async () => {
        const { set, calls } = recorder();
        const gated = gateTools(set, { settings: settings('manual') });
        expect(await gated.dispatch('edit_note', edit, call)).toMatchObject({ error: expect.stringMatching(/no chat to ask in/) });
        expect(calls).toEqual([]);
    });

    it('lets the tools still waiting go when the plugin unloads, writing nothing', async () => {
        const { set, calls } = recorder();
        const gated = gateTools(set, { settings: settings('manual'), place });
        const answer = gated.dispatch('edit_note', edit, call);
        await cards();
        changeBoard.clear();
        expect(await answer).toMatchObject({ ok: false, waiting: true });
        expect(calls).toEqual([]);
        expect(changeBoard.list(place.threadId)).toEqual([]);
    });
});
