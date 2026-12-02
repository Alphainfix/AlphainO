/**
 * Where a long chat was summarized: AlphainZ's compaction marker and its summary card
 * (`react/components/agentRuns/ContextCompressionIndicator.tsx`).
 *
 * Everything above the marker is still shown in full; only the model reads a summary in place of those exchanges.
 * The marker is the trace of an automatic, paid-for request, and the way back: its card shows the summary as written
 * and offers to discard it. A request carries the summary only while automatic compaction is on, so with the setting
 * off the marker says the summary is not in use.
 */
import React from 'react';
import type { ThreadCompaction } from '@beaver/agent-llm/threadCompaction';
import Button from '@beaver/agent-ui/primitives/Button';
import { Icon, PuzzleIcon } from '@beaver/agent-ui/icons';
import { joinSentences, t, tn } from '../i18n';

export const CompactionMarker: React.FC<{ compaction: ThreadCompaction; inUse: boolean; onOpen: () => void }> = ({ compaction, inUse, onOpen }) => (
    <div className="display-flex flex-row items-center px-4 alphaino-compaction-marker" aria-label={t('Earlier exchanges summarized here')}>
        <Button variant="ghost-secondary" onClick={onOpen} className="text-sm min-w-0 alphaino-compaction-marker-button" style={{ padding: '2px 6px', maxHeight: 'none' }}>
            <div className="display-flex flex-row gap-2 items-center min-w-0">
                <Icon icon={PuzzleIcon} className="scale-90 flex-shrink-0" />
                <span className="font-color-tertiary min-w-0">
                    {inUse
                        ? tn(
                              compaction.runCount,
                              '{count} earlier exchange compacted — the model reads a summary of it instead',
                              '{count} earlier exchanges compacted — the model reads a summary of them instead',
                          )
                        : tn(
                              compaction.runCount,
                              '{count} earlier exchange compacted — the summary is not used while automatic compaction is off',
                              '{count} earlier exchanges compacted — the summary is not used while automatic compaction is off',
                          )}
                </span>
            </div>
        </Button>
    </div>
);

/**
 * The summary itself, and what keeping or discarding it does, said in terms of what the reader gets. Without a
 * summary a request carries only the chat's last 10 exchanges (the replay cap in buildRunMessages), which is why
 * the text names that number.
 */
export const CompactionSummaryCard: React.FC<{
    summary: string;
    runCount: number;
    /** Whether requests carry the summary, which they do while automatic compaction is on. */
    inUse: boolean;
    onDismiss: () => void;
    onDiscard: () => Promise<void>;
}> = ({ summary, runCount, inUse, onDismiss, onDiscard }) => {
    const [busy, setBusy] = React.useState(false);
    return (
        <div className="display-flex flex-col gap-2">
            <div className="text-sm font-color-secondary rounded-md bg-quinary p-2 alphaino-compaction-summary" style={{ maxHeight: '180px', overflowY: 'auto', whiteSpace: 'pre-wrap' }}>
                {summary}
            </div>
            {inUse ? (
                <div className="text-sm font-color-tertiary">
                    {joinSentences([
                        tn(
                            runCount,
                            'The model reads this summary instead of that earlier exchange. It stays here in full, and your notes do not change.',
                            'The model reads this summary instead of those {count} earlier exchanges. They stay here in full, and your notes do not change.',
                        ),
                        t('If the summary gets something wrong, discard it. From your next message the model is sent your last 10 exchanges instead of the summary (older ones are left out), which costs more. A new summary is written from the originals later.'),
                    ])}
                </div>
            ) : (
                <div className="text-sm font-color-tertiary">
                    {t('Automatic compaction is off in Settings → AlphainO → Long Conversations, so the model is not sent this summary: it is sent your last 10 exchanges, and older ones are left out. If you turn compaction back on, the summary is used again unless you discard it.')}
                </div>
            )}
            <div className="display-flex flex-row gap-2">
                <div className="flex-1" />
                <Button variant="outline" onClick={onDismiss}>
                    {t('Keep')}
                </Button>
                <Button
                    variant="outline"
                    loading={busy}
                    disabled={busy}
                    onClick={() => {
                        setBusy(true);
                        void onDiscard().finally(() => setBusy(false));
                    }}
                >
                    {t('Discard summary')}
                </Button>
            </div>
        </div>
    );
};
