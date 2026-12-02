/**
 * A long chat's rolling summary: AlphainZ's thread compaction (its `react/atoms/threadCompaction.ts`), on
 * AlphainO's conversation files.
 *
 * After an answer is saved, `maybeCompactConversation` checks whether enough old exchanges have piled up (or the
 * newest answer's first request got heavy), summarizes them on the chat's own model, and stores the summary in the
 * conversation file. The next request sends the summary in place of those exchanges. The stored runs and the chat
 * on screen never change, only what is sent; and every failure leaves the chat as it was (the plain window of the
 * last 10 exchanges), never a broken request.
 */
import type { AgentRun } from '@beaver/agent-core/agents/types';
import {
    KEEP_RECENT_RUNS,
    buildCompactionInput,
    compactionThreshold,
    generateThreadSummary,
    planCompaction,
    summaryPrompt,
    type CompactableRun,
    type ThreadCompaction,
} from '@beaver/agent-llm/threadCompaction';
import type { ChatProvider } from '@beaver/agent-llm/types';
import type { Conversation } from '../store/conversations';

/**
 * What the summary is asked to keep word for word: the names answers link notes by, so later answers can still
 * link them, and the papers and citation ids that AlphainZ's tools return.
 */
export const SUMMARY_PROMPT = summaryPrompt(
    'working inside their Obsidian vault',
    'note names, headings and [[Note#Heading]] links, and paper titles and citation ids',
);

/** What the summary pass needs from the plugin and the chat. */
export interface CompactionHost {
    /** A preference, as stored (`contextCompactionEnabled`, `contextCompactionThreshold`, `contextCompactionAfterRuns`). */
    pref(key: string): unknown;
    /** The chosen model's context window in tokens, when known: the size threshold stays under a share of it. */
    contextWindow(): number | undefined;
    /** The chat's model (the one chosen now, as AlphainZ uses), or null when none is set up. */
    provider(): ChatProvider | null;
    /** The conversation as its file holds it. */
    load(id: string): Promise<Conversation | null>;
    /** Store `record` only while the conversation's summary is still `onlyIfStill`; resolves to whether it was stored. */
    store(id: string, record: ThreadCompaction, onlyIfStill: ThreadCompaction | null): Promise<boolean>;
    /** A summary was stored, covering `covered` more exchanges. */
    compacted?(id: string, record: ThreadCompaction, covered: number): void;
    log?(message: string): void;
}

/** What the request's first model call carried (AlphainZ's getFirstRequestInputTokens), or null. */
export function firstRequestInputTokens(usage: unknown): number | null {
    const totals = usage as { model_requests?: Array<{ input_tokens?: unknown }>; requests?: number; input_tokens?: unknown } | null | undefined;
    if (!totals) return null;
    if (totals.model_requests && totals.model_requests.length > 0) {
        const first = totals.model_requests[0]?.input_tokens;
        if (typeof first === 'number') return first;
    }
    return totals.requests === 1 && typeof totals.input_tokens === 'number' ? totals.input_tokens : null;
}

/**
 * The newest run that reports its token usage. The newest run is not always it: a stopped answer is kept and
 * has none to read, and taking it would skip the size rule for that pass.
 */
export function newestRunWithUsage(runs: readonly AgentRun[]): AgentRun | null {
    for (let i = runs.length - 1; i >= 0; i -= 1) {
        if (runs[i]?.total_usage) return runs[i];
    }
    return null;
}

/** Whether requests carry a chat's summary: while automatic compaction is on (AlphainZ's rule). */
export function compactionInUse(pref: (key: string) => unknown): boolean {
    return pref('contextCompactionEnabled') === true;
}

/** One summary at a time per chat: a second pass over the same exchanges would race the first. */
const inFlight = new Set<string>();

/**
 * Summarize the chat's older exchanges when it has earned it. Fire-and-forget after an answer is saved; every
 * failure leaves the chat untouched. `force` (for tests) skips the thresholds, never the four newest exchanges.
 */
export async function maybeCompactConversation(
    host: CompactionHost,
    id: string,
    options: { force?: boolean } = {},
): Promise<'compacted' | 'skipped' | 'failed'> {
    if (!options.force && !compactionInUse((key) => host.pref(key))) return 'skipped';
    if (inFlight.has(id)) return 'skipped';
    inFlight.add(id);
    try {
        const conversation = await host.load(id);
        if (!conversation || conversation.archivedAt) return 'skipped';
        const existing = conversation.compaction ?? null;
        // Every stored exchange, stopped and failed ones included: a request replays them all (a stopped answer as far
        // as it got, a failed one with its question), so the summary covers the same list, or an exchange older than
        // its cutoff would reach the model neither in full nor summarized.
        const runs = conversation.runs as unknown as CompactableRun[];

        // The FIRST request of the newest answer is instructions + summary + history + context: the weight a
        // summary removes. The last request would also count what tools returned during that answer.
        const last = newestRunWithUsage(conversation.runs);
        const firstTokens = last ? firstRequestInputTokens(last.total_usage) : null;

        const storedThreshold = Number(host.pref('contextCompactionThreshold'));
        const threshold = compactionThreshold(Number.isFinite(storedThreshold) && storedThreshold > 0 ? storedThreshold : undefined, host.contextWindow());
        const storedAfter = Number(host.pref('contextCompactionAfterRuns'));
        const afterRuns = Number.isFinite(storedAfter) && storedAfter >= 4 ? storedAfter : undefined;
        let plan = planCompaction(runs, existing, firstTokens, threshold, afterRuns);
        if (!plan && options.force) {
            const cutIndex = existing ? runs.findIndex((run) => run.id === existing.throughRunId) : -1;
            const uncompacted = runs.slice(cutIndex + 1);
            const cover = uncompacted.slice(0, Math.max(0, uncompacted.length - KEEP_RECENT_RUNS));
            if (cover.length > 0) plan = { cover, throughRunId: cover[cover.length - 1].id, runCount: (existing?.runCount ?? 0) + cover.length };
        }
        if (!plan) return 'skipped';

        const provider = host.provider();
        if (!provider) return 'skipped';
        const summary = await generateThreadSummary(provider, buildCompactionInput(plan.cover, existing?.summary ?? null), { prompt: SUMMARY_PROMPT });
        if (!summary) return 'failed';

        const record: ThreadCompaction = {
            summary,
            throughRunId: plan.throughRunId,
            createdAt: new Date().toISOString(),
            runCount: plan.runCount,
        };
        // The summary took seconds: a summary discarded meanwhile stays discarded.
        if (!(await host.store(id, record, existing))) {
            host.log?.('compaction: the summary changed while a new one was written; this one is dropped');
            return 'skipped';
        }
        host.compacted?.(id, record, plan.cover.length);
        return 'compacted';
    } catch (error) {
        host.log?.(`compaction: ${String((error as Error)?.message ?? error)}`);
        return 'failed';
    } finally {
        inFlight.delete(id);
    }
}
