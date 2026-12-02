/**
 * Settings → Long Conversations: AlphainZ's section of that name (its `AdvancedSection.tsx`), the same four rows
 * on the same prefs and defaults. Every message sends the chat so far again; these shorten what is sent.
 */
import React, { useState } from 'react';
import { SectionLabel, SettingsGroup, SettingsRow } from '@beaver/agent-ui/settings/SettingsElements';
import { t } from '../i18n';

export interface LongConversationsPrefs {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
}

export const LongConversationsSection: React.FC<{ prefs: LongConversationsPrefs }> = ({ prefs }) => {
    const [compactionEnabled, setCompactionEnabled] = useState(() => prefs.get('contextCompactionEnabled') === true);
    const [threshold, setThreshold] = useState(() => {
        const stored = Number(prefs.get('contextCompactionThreshold'));
        return Number.isFinite(stored) && stored > 0 ? stored : 80_000;
    });
    const [afterRuns, setAfterRuns] = useState(() => {
        const stored = Number(prefs.get('contextCompactionAfterRuns'));
        return Number.isFinite(stored) && stored >= 4 ? stored : 10;
    });
    const [pruneOldTools, setPruneOldTools] = useState(() => prefs.get('contextPruneOldToolDetail') === true);

    const toggleCompaction = () => {
        const next = !compactionEnabled;
        prefs.set('contextCompactionEnabled', next);
        setCompactionEnabled(next);
    };
    const togglePrune = () => {
        const next = !pruneOldTools;
        prefs.set('contextPruneOldToolDetail', next);
        setPruneOldTools(next);
    };

    return (
        <>
            <SectionLabel>{t('Long Conversations')}</SectionLabel>
            <div className="text-base font-color-secondary mb-2" style={{ paddingLeft: '2px' }}>
                {t('Every message sends the chat so far to the model again, so a long chat costs more and answers more slowly. These options shorten what is sent. Your chats stay complete on screen and in your vault either way.')}
            </div>
            <SettingsGroup>
                <SettingsRow
                    title={t('Compact old exchanges automatically')}
                    description={t('When a chat gets long, its older exchanges are summarized (one extra small request) and the model reads the summary instead of them. A marker in the chat shows where; click it to read or discard the summary')}
                    onClick={toggleCompaction}
                    control={
                        <input
                            type="checkbox"
                            aria-label={t('Compact old exchanges automatically')}
                            checked={compactionEnabled}
                            onChange={toggleCompaction}
                            onClick={(event) => event.stopPropagation()}
                            style={{ cursor: 'pointer', margin: 0 }}
                        />
                    }
                />
                <SettingsRow
                    title={t('Compact after')}
                    description={t('Summarize once a chat has more than this many exchanges. Without a summary the model is sent only the last 10 exchanges and sees nothing older')}
                    control={
                        <select
                            aria-label={t('Compact after this many exchanges')}
                            value={afterRuns}
                            disabled={!compactionEnabled}
                            onChange={(event) => {
                                const value = Number(event.target.value);
                                prefs.set('contextCompactionAfterRuns', value);
                                setAfterRuns(value);
                            }}
                            onClick={(event) => event.stopPropagation()}
                            style={{ cursor: compactionEnabled ? 'pointer' : 'default' }}
                        >
                            <option value={6}>{t('6 exchanges')}</option>
                            <option value={8}>{t('8 exchanges')}</option>
                            <option value={10}>{t('10 exchanges')}</option>
                            <option value={12}>{t('12 exchanges')}</option>
                            <option value={15}>{t('15 exchanges')}</option>
                        </select>
                    }
                />
                <SettingsRow
                    title={t('Compact sooner above')}
                    description={t('Also summarize before that many exchanges once the earlier chat and the attached context sent with each message reach this size (at least 3 exchanges at a time)')}
                    control={
                        <select
                            aria-label={t('Compact sooner above this size')}
                            value={threshold}
                            disabled={!compactionEnabled}
                            onChange={(event) => {
                                const value = Number(event.target.value);
                                prefs.set('contextCompactionThreshold', value);
                                setThreshold(value);
                            }}
                            onClick={(event) => event.stopPropagation()}
                            style={{ cursor: compactionEnabled ? 'pointer' : 'default' }}
                        >
                            <option value={40_000}>{t('40k tokens')}</option>
                            <option value={60_000}>{t('60k tokens')}</option>
                            <option value={80_000}>{t('80k tokens')}</option>
                            <option value={100_000}>{t('100k tokens')}</option>
                            <option value={150_000}>{t('150k tokens')}</option>
                        </select>
                    }
                />
                <SettingsRow
                    title={t('Trim tool detail from old turns')}
                    description={t('In exchanges older than the last two, long tool inputs and results are shortened before they are sent. Your questions and the answers in those exchanges are not shortened')}
                    onClick={togglePrune}
                    control={
                        <input
                            type="checkbox"
                            aria-label={t('Trim tool detail from old turns')}
                            checked={pruneOldTools}
                            onChange={togglePrune}
                            onClick={(event) => event.stopPropagation()}
                            style={{ cursor: 'pointer', margin: 0 }}
                        />
                    }
                />
            </SettingsGroup>
        </>
    );
};
