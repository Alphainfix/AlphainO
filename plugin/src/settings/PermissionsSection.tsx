/**
 * Settings → Permissions (owner, 2026-11-30): Read only / Manual / Full access, and under them AlphainZ's rows, one per
 * kind of change, each Always ask / Always apply / Always review later (src/permissions/policy.ts). Changing a row
 * makes the level "By kind". The rules that hold at every level are listed under the rows.
 */
import React, { useEffect, useState } from 'react';
import { SectionDescription, SectionHeader, SectionLabel, SettingsGroup } from '@beaver/agent-ui/settings/SettingsElements';
import { t } from '../i18n';
import {
    WRITE_CATEGORIES,
    WRITE_RULES,
    effectiveRules,
    withLevel,
    withRule,
    type PermissionLevel,
    type PermissionSettings,
    type WriteCategory,
    type WriteRule,
} from '../permissions/policy';

export interface PermissionsPlugin {
    settings: { permissions: PermissionSettings };
    requestSave(): void;
    onSettingsChange(listener: () => void): () => void;
}

const LEVEL_LABELS: Record<PermissionLevel, string> = {
    read_only: 'Read only',
    manual: 'Manual',
    full_access: 'Full access',
    custom: 'By kind',
};

const LEVEL_DESCRIPTIONS: Record<PermissionLevel, string> = {
    read_only: 'AlphainO reads and searches your vault but is offered no tool that changes it, and says so when asked to.',
    manual: 'Every change waits on a card in the answer until you apply or reject it.',
    full_access: 'Changes go in at once. An edit to a note marks each changed piece for you to accept or reject, with one undo for the whole edit.',
    custom: 'Each kind of change follows its own rule below.',
};

const RULE_LABELS: Record<WriteRule, string> = {
    always_ask: 'Always ask',
    always_apply: 'Always apply',
    continue_without_applying: 'Always review later',
};

const CATEGORY_ROWS: Record<WriteCategory, { label: string; description: string }> = {
    note_creation: { label: 'Note Creation', description: 'Writing new notes, into the Agent folder (when there is one) or an existing folder it names.' },
    note_edits: {
        label: 'Note Edits',
        description: 'Changing the text of a note that already exists. Under Always apply, a rewrite that would drop or replace much of a longer note still asks.',
    },
    comments: { label: 'Comments', description: 'Adding comments to passages, replying in a thread, resolving a thread.' },
};

export const PermissionsSection: React.FC<{ plugin: PermissionsPlugin }> = ({ plugin }) => {
    const [settings, setSettings] = useState<PermissionSettings>(() => plugin.settings.permissions);
    useEffect(() => plugin.onSettingsChange(() => setSettings(plugin.settings.permissions)), [plugin]);
    const save = (next: PermissionSettings) => {
        plugin.settings.permissions = next;
        setSettings(next);
        plugin.requestSave();
    };
    const rules = settings.level === 'read_only' ? settings.rules : effectiveRules(settings);
    // "By kind" is offered once a row was changed, and while Read only, whose rows are kept for later: choosing it
    // there puts them in force (Manual or Full access would set every row anew).
    const levels: PermissionLevel[] =
        settings.level === 'custom' || settings.level === 'read_only' ? ['read_only', 'manual', 'full_access', 'custom'] : ['read_only', 'manual', 'full_access'];
    return (
        <>
            <SectionLabel>{t('Permissions')}</SectionLabel>
            <SectionDescription>{t('What AlphainO may change in your vault. It never writes outside the vault, and reads a file outside it only when you attach it to the chat.')}</SectionDescription>
            <SettingsGroup>
                <div className="display-flex flex-row items-start justify-between gap-4" style={{ padding: '8px 12px' }}>
                    <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                        <div className="font-color-primary text-base">{t('Changes to your vault')}</div>
                        <div className="font-color-secondary text-sm">{t(LEVEL_DESCRIPTIONS[settings.level])}</div>
                    </div>
                    <select
                        className="dropdown"
                        aria-label={t('Changes to your vault')}
                        data-testid="alphaino-permission-level"
                        value={settings.level}
                        onChange={(event) => save(withLevel(settings, event.target.value as PermissionLevel))}
                    >
                        {levels.map((level) => (
                            <option key={level} value={level}>
                                {t(LEVEL_LABELS[level])}
                            </option>
                        ))}
                    </select>
                </div>
            </SettingsGroup>
            <SectionHeader>{t('Each kind of change')}</SectionHeader>
            <SectionDescription>
                {t('Always ask shows the change on a card and waits for your approval. Always apply makes it without asking (the riskiest ones still ask). Always review later asks nothing while the answer is written; the changes wait on their cards to be applied or rejected.')}
            </SectionDescription>
            {settings.level === 'read_only' ? <SectionDescription>{t('Writing is off (Read only), so none of these apply until you choose another level.')}</SectionDescription> : null}
            <div className={settings.level === 'read_only' ? 'opacity-60' : undefined}>
                <SettingsGroup>
                    {WRITE_CATEGORIES.map((category, index) => (
                        <div
                            key={category}
                            className={`display-flex flex-row items-start justify-between gap-4${index > 0 ? ' border-top-quinary' : ''}`}
                            style={{ padding: '8px 12px' }}
                        >
                            <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                                <div className="font-color-primary text-base">{t(CATEGORY_ROWS[category].label)}</div>
                                <div className="font-color-secondary text-sm">{t(CATEGORY_ROWS[category].description)}</div>
                            </div>
                            <select
                                className="dropdown"
                                aria-label={t(CATEGORY_ROWS[category].label)}
                                data-testid={`alphaino-permission-${category}`}
                                value={rules[category]}
                                onChange={(event) => save(withRule(settings, category, event.target.value as WriteRule))}
                            >
                                {WRITE_RULES.map((rule) => (
                                    <option key={rule} value={rule}>
                                        {t(RULE_LABELS[rule])}
                                    </option>
                                ))}
                            </select>
                        </div>
                    ))}
                </SettingsGroup>
            </div>
            <SectionHeader>{t('At every level')}</SectionHeader>
            <SectionDescription>
                {t('Nothing outside the vault is written. Deleting a note would always ask and only move it to the trash. In an answer that has gone online, every change asks first. Excluded folders stay out of reach.')}
            </SectionDescription>
        </>
    );
};
