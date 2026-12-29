/**
 * Thinking-tier checks that outlive the card that started them.
 *
 * A check takes a minute or so, and the card it was started from may be saved
 * and closed, or closed and opened again, before it ends. Each running check is
 * kept here by provider and model. A card shows its progress and takes its
 * result into the draft; a check whose card was saved meanwhile writes its
 * result to the saved settings itself; a check whose card was left unsaved is
 * stopped.
 */

import { useEffect, useMemo, useReducer, useRef } from 'react';
import { storeTierCheck, type TierCheckResult } from '@beaver/agent-llm/tierCheck';

export interface TierCheckProgress {
    done: number;
    total: number;
}

type Run = (signal: AbortSignal, onProgress: (done: number, total: number) => void) => Promise<TierCheckResult>;
type Taker = (providerId: string, model: string, result: TierCheckResult) => void;

interface Job {
    controller: AbortController;
    progress: TierCheckProgress;
    /** Set when the card was saved while the check ran: the result goes to the saved settings. */
    keep: boolean;
    onStored?: () => void;
}

const jobs = new Map<string, Job>();
const listeners = new Set<() => void>();
const takers = new Set<Taker>();

const keyOf = (providerId: string, model: string) => JSON.stringify([providerId, model]);

function notify(): void {
    for (const listener of [...listeners]) listener();
}

/** Called whenever a check starts, moves on or ends. Returns the unsubscribe. */
export function subscribeTierChecks(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** How far the check running for this model has got, or null when none runs. */
export function tierCheckProgress(providerId: string, model: string): TierCheckProgress | null {
    return jobs.get(keyOf(providerId, model))?.progress ?? null;
}

/** Start checking a model, in place of a check already running for it. */
export function startTierCheck(providerId: string, model: string, run: Run): void {
    const key = keyOf(providerId, model);
    jobs.get(key)?.controller.abort();
    const job: Job = { controller: new AbortController(), progress: { done: 0, total: 1 }, keep: false };
    jobs.set(key, job);
    notify();
    void run(job.controller.signal, (done, total) => {
        if (jobs.get(key) !== job) return;
        job.progress = { done, total };
        notify();
    }).then((result) => {
        // A check stopped or started over has nobody waiting for it.
        if (jobs.get(key) !== job) return;
        jobs.delete(key);
        if (!result.cancelled) {
            for (const take of [...takers]) take(providerId, model, result);
            if (job.keep && storeTierCheck(providerId, model, result)) job.onStored?.();
        }
        notify();
    });
}

/** Stop one model's check, whoever started it. */
export function stopTierCheck(providerId: string, model: string): void {
    const key = keyOf(providerId, model);
    const job = jobs.get(key);
    if (!job) return;
    job.controller.abort();
    jobs.delete(key);
    notify();
}

/**
 * The checks one card started, and the card's part in them: it takes every
 * finished result into its draft (`onResult` decides whether the model is one
 * of its rows), keeps its checks running when it is saved, and stops the ones
 * a save did not keep when it closes unsaved.
 */
export function useTierCheckSession(onResult: Taker) {
    const started = useRef(new Map<string, [string, string]>());
    const onResultRef = useRef(onResult);
    onResultRef.current = onResult;
    const [, rerender] = useReducer((n: number) => n + 1, 0);

    useEffect(() => subscribeTierChecks(rerender), []);
    useEffect(() => {
        const take: Taker = (providerId, model, result) => onResultRef.current(providerId, model, result);
        takers.add(take);
        return () => {
            takers.delete(take);
        };
    }, []);

    return useMemo(() => ({
        start(providerId: string, model: string, run: Run) {
            started.current.set(keyOf(providerId, model), [providerId, model]);
            startTierCheck(providerId, model, run);
        },
        stop(providerId: string, model: string) {
            started.current.delete(keyOf(providerId, model));
            stopTierCheck(providerId, model);
        },
        progress: tierCheckProgress,
        /** The card was saved with these models: their checks finish into the saved settings. */
        keep(saved: Array<[string, string]>, onStored: () => void) {
            const savedKeys = new Set(saved.map(([providerId, model]) => keyOf(providerId, model)));
            for (const [key, job] of jobs) {
                if (!savedKeys.has(key)) continue;
                job.keep = true;
                job.onStored = onStored;
            }
            // A check for a model that was renamed or removed before the save has no row to fill.
            for (const [key, [providerId, model]] of started.current) {
                if (!savedKeys.has(key) && !jobs.get(key)?.keep) stopTierCheck(providerId, model);
            }
            started.current.clear();
        },
        /** The card closed unsaved: its checks stop, unless an earlier save kept them. */
        drop() {
            for (const [key, [providerId, model]] of started.current) {
                if (!jobs.get(key)?.keep) stopTierCheck(providerId, model);
            }
            started.current.clear();
        },
    }), []);
}

/** What a card holds of its checks: see {@link useTierCheckSession}. */
export type TierCheckSession = ReturnType<typeof useTierCheckSession>;
