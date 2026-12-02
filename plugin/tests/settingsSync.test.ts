/**
 * data.json syncs with the vault between the user's computers: what each computer makes of a file written on the
 * other (withSyncedSettings), what it reads at startup from a file an older AlphainO saved without permissions
 * (startupSettings), and the Permissions page's level menu.
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { normalizeSettings, settingsSnapshot, startupSettings, withSyncedSettings, type AlphainOSettings } from '../src/settings';
import { allRules, type PermissionSettings } from '../src/permissions/policy';
import { PermissionsSection } from '../src/settings/PermissionsSection';

const READ_ONLY: PermissionSettings = { level: 'read_only', rules: allRules('always_ask') };
const MANUAL: PermissionSettings = { level: 'manual', rules: allRules('always_ask') };

/** data.json as an AlphainO of this version writes it. */
function file(extra: Partial<AlphainOSettings> = {}): AlphainOSettings {
    return { ...normalizeSettings({ dataFolder: 'Agent/.alphaino', prefs: { llmProvider: 'deepseek' }, permissions: MANUAL }), ...extra };
}

/** data.json as AlphainO 0.0.1 writes it: everything but the permissions. */
function olderFile(settings: AlphainOSettings): Record<string, unknown> {
    const { permissions: _left, ...rest } = settings;
    return JSON.parse(JSON.stringify(rest));
}

describe('a data.json synced from the other computer', () => {
    it('takes its settings while nothing waits to be saved here', () => {
        const here = file();
        const there = file({ permissions: READ_ONLY, prefs: { llmProvider: 'deepseek', commentSettings: { margin: true } } });
        const synced = withSyncedSettings(here, settingsSnapshot(here), JSON.parse(JSON.stringify(there)));
        expect(synced?.settings.permissions).toEqual(READ_ONLY);
        expect(synced?.settings.prefs.commentSettings).toEqual({ margin: true });
        expect(synced?.base.permissions).toEqual(READ_ONLY);
    });

    it('keeps the permissions chosen here when an older AlphainO saved the file without them', () => {
        const here = file({ permissions: READ_ONLY });
        const there = olderFile(file({ prefs: { llmProvider: 'deepseek', reasoningEffort: 'high' } }));
        const synced = withSyncedSettings(here, settingsSnapshot(here), there);
        expect(synced?.settings.permissions).toEqual(READ_ONLY);
        expect(synced?.settings.prefs.reasoningEffort).toBe('high');
        // So does a value that cannot be read.
        expect(withSyncedSettings(here, settingsSnapshot(here), { ...there, permissions: 'full_access' })?.settings.permissions).toEqual(READ_ONLY);
    });

    it('keeps a change made here that waits to be saved, setting by setting', () => {
        const saved = file({ prefs: { llmProvider: 'deepseek', reasoningEffort: 'low', embeddingQuota: '{}' } });
        // Here: the effort changed (its save still waiting). There: the in-note switch and Read only.
        const here = { ...settingsSnapshot(saved), prefs: { ...saved.prefs, reasoningEffort: 'high' } };
        const there = file({ permissions: READ_ONLY, prefs: { ...saved.prefs, commentSettings: { margin: true } } });
        const synced = withSyncedSettings(here, settingsSnapshot(saved), JSON.parse(JSON.stringify(there)));
        expect(synced?.settings.prefs).toEqual({ llmProvider: 'deepseek', reasoningEffort: 'high', embeddingQuota: '{}', commentSettings: { margin: true } });
        expect(synced?.settings.permissions).toEqual(READ_ONLY);
        // Permissions changed here wait for their save too.
        const chosen = { ...settingsSnapshot(saved), permissions: { level: 'full_access', rules: allRules('always_apply') } as PermissionSettings };
        expect(withSyncedSettings(chosen, settingsSnapshot(saved), JSON.parse(JSON.stringify(there)))?.settings.permissions.level).toBe('full_access');
    });

    it('drops a setting cleared on the other computer, and weighs each key’s secret name on its own', () => {
        const saved = file({ prefs: { llmProvider: 'deepseek', explainPrompt: 'Why?' }, keySecrets: { deepseek: 'alphaino-deepseek' } });
        const here = { ...settingsSnapshot(saved), keySecrets: { deepseek: 'alphaino-deepseek', openai: 'alphaino-openai' } };
        const there = file({ prefs: { llmProvider: 'deepseek' }, keySecrets: { deepseek: 'alphaino-deepseek', google: 'alphaino-google' } });
        const synced = withSyncedSettings(here, settingsSnapshot(saved), JSON.parse(JSON.stringify(there)));
        expect(synced?.settings.prefs).toEqual({ llmProvider: 'deepseek' });
        expect(synced?.settings.keySecrets).toEqual({ deepseek: 'alphaino-deepseek', openai: 'alphaino-openai', google: 'alphaino-google' });
    });

    it('changes nothing while the file cannot be read, or when it is as this computer wrote it', () => {
        const here = file();
        expect(withSyncedSettings(here, settingsSnapshot(here), null)).toBeNull();
        expect(withSyncedSettings(here, settingsSnapshot(here), [])).toBeNull();
        expect(withSyncedSettings(here, settingsSnapshot(here), JSON.parse(JSON.stringify(here)))?.changed).toBe(false);
        expect(withSyncedSettings(here, settingsSnapshot(here), { ...JSON.parse(JSON.stringify(here)), zoteroEnabled: false })?.changed).toBe(true);
    });
});

describe('the settings read at startup', () => {
    it('reads a file without permissions as before on a computer that never had them', () => {
        expect(startupSettings({ prefs: {} }, null)).toMatchObject({ settings: { permissions: { level: 'full_access' } }, restored: false });
        expect(startupSettings(null, null)).toMatchObject({ settings: { permissions: { level: 'manual' } }, restored: false });
        expect(startupSettings(file({ permissions: READ_ONLY }), MANUAL)).toMatchObject({ settings: { permissions: READ_ONLY }, restored: false });
    });

    it('keeps this computer’s permissions when an older AlphainO elsewhere saved the file without them', () => {
        expect(startupSettings(olderFile(file()), READ_ONLY)).toEqual({ settings: { ...normalizeSettings(olderFile(file())), permissions: READ_ONLY }, restored: true });
        expect(startupSettings(null, MANUAL)).toMatchObject({ settings: { permissions: MANUAL }, restored: true });
    });
});

describe('the Permissions page', () => {
    const levels = (permissions: PermissionSettings) => {
        const html = renderToStaticMarkup(
            React.createElement(PermissionsSection, { plugin: { settings: { permissions }, requestSave: () => {}, onSettingsChange: () => () => {} } }),
        );
        const menu = html.slice(html.indexOf('data-testid="alphaino-permission-level"'));
        return [...menu.slice(0, menu.indexOf('</select>')).matchAll(/<option value="([a-z_]+)"/g)].map((match) => match[1]);
    };

    it('offers By kind while Read only, so the rows kept for later can be put in force', () => {
        expect(levels({ level: 'read_only', rules: { note_creation: 'always_ask', note_edits: 'continue_without_applying', comments: 'always_apply' } })).toEqual([
            'read_only',
            'manual',
            'full_access',
            'custom',
        ]);
        expect(levels(MANUAL)).toEqual(['read_only', 'manual', 'full_access']);
        expect(levels({ level: 'custom', rules: allRules('always_apply') })).toContain('custom');
    });
});
