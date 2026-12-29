/**
 * Asking an endpoint which thinking tiers a model takes, and whether it reads
 * images at each, instead of keeping a table per vendor.
 *
 * One small request per tier, sent the way a question is: the provider a run
 * builds, on the same wire and with the same headers, offering one tool —
 * some models refuse a tier only once tools are offered — and carrying the
 * probe picture of a three-digit number. A 2xx means the tier is taken; the
 * number in the answer means the picture was read at that tier. A tier refused
 * with the picture is asked again without it, so a model that refuses images
 * is not mistaken for one that refuses the tier.
 *
 * Before the tiers, one request names a tier that does not exist. An endpoint
 * that takes even that does not look at the setting (a relay that drops it, a
 * server that ignores it), and every tier would read as taken there.
 *
 * Requests go one at a time, so a per-minute limit is not mistaken for a
 * refusal; a refused request costs nothing. A rate limit, a busy server or a
 * timeout leaves the tier unknown rather than refused. A refused key, a
 * missing model or a spent account stops the check, since every tier would
 * fail the same way.
 */

import { PROVIDER_PRESETS, presetSupportsVision, providerFromPreset, type FetchLike, type ProviderPresetId } from './openAICompatible';
import {
    customModelCapabilities,
    customProviderFromEndpoint,
    isCustomProviderId,
    updateCustomModel,
    type CustomEndpointModel,
} from './customEndpoints';
import { catalogueFor, readProviderOverrides, writeProviderOverrides, type ProviderOverride } from './providerOverrides';
import { modelThinkingTiers, presetDefaultTiers } from './modelTuning';
import { PROBE_CODE, PROBE_IMAGE_DATA_URL, PROBE_QUESTION, judgeVisionAnswer } from './visionProbe';
import { explainVerifyFailure } from './verifyKey';
import { childAbortController, isModelRequestError, isQuotaErrorCode, isTransientStatus, untilAborted, type StopReason } from './sse';
import { THINKING_TIERS, THINKING_TIER_NAMES, type ModelTuning, type ThinkingTier } from './thinkingTiers';
import type { AuthStyle, ChatMessage, ChatProvider, StreamEvent, ToolSchema, WireFormat } from './types';
import { joinSentences, t } from './i18n';

/** A tier name no endpoint takes: asked first, as the control. */
export const MADE_UP_TIER = 'no-such-level';

/** Requests in a full check: the made-up tier, then each tier. */
export const TIER_CHECK_STEPS = THINKING_TIERS.length + 1;

/** Room for a model that thinks before it answers, even at a low tier. */
const CHECK_MAX_TOKENS = 2048;

/** Longest one request may take before its tier is left unknown. */
const CHECK_TIMEOUT_MS = 90_000;

/** Longest wait a rate limit may ask for before the request is sent once more. */
const MAX_RETRY_WAIT_MS = 20_000;

/** One tool, offered as a run offers its own; the question never needs it. */
const CHECK_TOOL: ToolSchema = {
    name: 'look_up_weather',
    description: 'Looks up the weather for a city.',
    parameters: {
        type: 'object',
        properties: { city: { type: 'string', description: 'The city.' } },
        required: ['city'],
    },
};

const WITH_PICTURE: ChatMessage[] = [{
    role: 'user',
    content: [
        { type: 'text', text: PROBE_QUESTION },
        { type: 'image', mimeType: 'image/png', base64: PROBE_IMAGE_DATA_URL.slice(PROBE_IMAGE_DATA_URL.indexOf(',') + 1) },
    ],
}];

const WITHOUT_PICTURE: ChatMessage[] = [{ role: 'user', content: 'Reply with exactly: OK' }];

/** Where the check is sent: a built-in provider, or a hand-added endpoint. */
export interface TierCheckTarget {
    /** A built-in provider: the requests go out the way its runs do. */
    presetId?: ProviderPresetId;
    /** The address in force; a built-in card's own override when it has one. */
    baseUrl: string;
    apiKey: string;
    authStyle?: AuthStyle;
    /** A hand-added endpoint's wire. */
    wireFormat?: WireFormat;
    /** A hand-added endpoint's name, for messages. */
    label?: string;
    model: string;
}

export type TierAnswer = 'taken' | 'refused' | 'unknown';

export interface TierCheckEntry {
    tier: ThinkingTier;
    answer: TierAnswer;
    /** Whether the picture was read at this tier; absent when the answer could not tell. */
    sees?: boolean;
}

export interface TierCheckResult {
    checkedAt: number;
    /** Each tier asked, in scale order. */
    tiers: TierCheckEntry[];
    /** The endpoint took a tier that does not exist: it does not look at the setting. */
    ignoresSetting?: boolean;
    /**
     * A request with no thinking setting, asked when the setting is ignored
     * or every tier was refused.
     */
    plain?: { answer: TierAnswer; sees?: boolean };
    /** Why the check stopped early: a refused key, a missing model, a spent account. */
    stopped?: string;
    cancelled?: boolean;
}

export interface TierCheckOptions {
    signal?: AbortSignal;
    /** Called as each step is answered: how many of `total` are done. */
    onProgress?: (done: number, total: number) => void;
}

/** The provider a run would build for this model, sending `effort` and taking the picture. */
function providerFor(target: TierCheckTarget, fetchImpl: FetchLike, effort: string | undefined): ChatProvider {
    const extraBody = effort === undefined ? {} : { reasoning_effort: effort };
    if (target.presetId && target.presetId in PROVIDER_PRESETS) {
        return providerFromPreset(target.presetId, target.apiKey, fetchImpl, {
            model: target.model,
            ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}),
            maxTokens: CHECK_MAX_TOKENS,
            extraBody,
            supportsReasoningEffort: effort !== undefined,
            ...(effort !== undefined ? { leastReasoningEffort: effort } : {}),
            supportsVision: true,
        });
    }
    return customProviderFromEndpoint(
        {
            id: 'tier-check',
            name: target.label ?? '',
            baseUrl: target.baseUrl,
            apiKey: target.apiKey,
            authStyle: target.authStyle ?? 'bearer',
            ...(target.wireFormat === 'openai-responses' ? { wireFormat: 'openai-responses' as const } : {}),
            models: [{
                id: target.model,
                supportsVision: true,
                reasoningEffort: effort !== undefined,
                // The made-up tier too: sending it is the point.
                efforts: effort === undefined ? [] : [effort as ThinkingTier],
            }],
        },
        target.model,
        fetchImpl,
        { maxTokens: CHECK_MAX_TOKENS, extraBody },
    );
}

interface Answer {
    text: string;
    stopReason?: StopReason;
    error?: unknown;
    timedOut?: boolean;
    cancelled?: boolean;
}

/** One request, under its own deadline and the caller's signal. */
async function ask(provider: ChatProvider, messages: ChatMessage[], signal: AbortSignal | undefined): Promise<Answer> {
    const { controller, release } = childAbortController(signal);
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, CHECK_TIMEOUT_MS);
    // Filled in by the stream's events.
    const heard: { text: string; stopReason?: StopReason; failure?: unknown } = { text: '' };
    try {
        await untilAborted(
            provider.stream({ messages, tools: [CHECK_TOOL], signal: controller.signal }, (event: StreamEvent) => {
                if (event.type === 'text') heard.text += event.text;
                else if (event.type === 'done') heard.stopReason = event.stopReason;
                else if (event.type === 'error') heard.failure = event.error;
            }),
            controller.signal,
        );
    } catch (error) {
        heard.failure = heard.failure ?? error;
    } finally {
        clearTimeout(timer);
        release();
    }
    const { text, stopReason, failure } = heard;
    if (signal?.aborted) return { text, cancelled: true };
    if (timedOut) return { text, timedOut: true };
    if (failure !== undefined) return { text, error: failure };
    return stopReason ? { text, stopReason } : { text };
}

type Verdict = TierAnswer | 'stop';

/**
 * What an answer says about the setting it carried. A refusal of the key, the
 * model or the account stops the check; a 4xx otherwise is the endpoint
 * refusing what was sent; anything transient says nothing.
 */
function verdictOf(answer: Answer): Verdict {
    if (answer.timedOut || answer.cancelled) return 'unknown';
    if (answer.error === undefined) return 'taken';
    const error = answer.error;
    if (!isModelRequestError(error) || (error.kind !== 'http' && error.kind !== 'provider')) return 'unknown';
    const status = error.status;
    if (isQuotaErrorCode(error.code) || error.code === 'model_not_found') return 'stop';
    if (status === 401 || status === 402 || status === 403 || status === 404) return 'stop';
    if (status === undefined || isTransientStatus(status)) return 'unknown';
    return status >= 400 && status < 500 ? 'refused' : 'unknown';
}

/** How long to wait before sending a request once more, or null when it is not worth it. */
function retryWait(answer: Answer): number | null {
    const error = answer.error;
    if (!isModelRequestError(error) || error.kind !== 'http' || error.status === undefined || !isTransientStatus(error.status)) {
        return null;
    }
    const wait = error.retryAfterMs ?? 3_000;
    return wait <= MAX_RETRY_WAIT_MS ? wait : null;
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Whether the answer shows the picture was read; undefined when it cannot tell
 * (cut off while thinking, or a tool call instead of words). The tool's schema
 * is billed with the prompt, so the prompt-size witness the vision Check uses
 * would not tell a dropped picture here: the number decides.
 */
function readsPicture(answer: Answer): boolean | undefined {
    const text = answer.text.trim();
    if (!text) return undefined;
    if (answer.stopReason === 'length' && !text.includes(PROBE_CODE)) return undefined;
    return judgeVisionAnswer(200, text);
}

/**
 * Ask everything a check asks.
 *
 * Never throws: a failure the check cannot get past comes back as `stopped`,
 * and a stop from the caller as `cancelled`.
 */
export async function checkThinkingTiers(
    target: TierCheckTarget,
    fetchImpl: FetchLike,
    options: TierCheckOptions = {},
): Promise<TierCheckResult> {
    const { signal } = options;
    const label = target.presetId && target.presetId in PROVIDER_PRESETS
        ? PROVIDER_PRESETS[target.presetId].label
        : target.label || target.baseUrl;
    const result: TierCheckResult = { checkedAt: Date.now(), tiers: [] };
    let done = 0;
    const step = () => options.onProgress?.(++done, TIER_CHECK_STEPS);

    /** One request, sent once more after a short rate limit or a busy server. */
    const send = async (effort: string | undefined, messages: ChatMessage[]): Promise<Answer> => {
        const provider = providerFor(target, fetchImpl, effort);
        const first = await ask(provider, messages, signal);
        const wait = first.cancelled ? null : retryWait(first);
        if (wait === null) return first;
        if (!(await pause(wait, signal))) return { text: '', cancelled: true };
        return ask(provider, messages, signal);
    };

    type Step = { entry: Omit<TierCheckEntry, 'tier'> } | { stop: unknown } | { cancelled: true };

    /** One setting: with the picture, and again without it when that was refused. */
    const askSetting = async (effort: string | undefined): Promise<Step> => {
        const withPicture = await send(effort, WITH_PICTURE);
        if (withPicture.cancelled) return { cancelled: true };
        const first = verdictOf(withPicture);
        if (first === 'stop') return { stop: withPicture.error };
        if (first === 'taken') {
            const sees = readsPicture(withPicture);
            return { entry: { answer: 'taken', ...(sees !== undefined ? { sees } : {}) } };
        }
        if (first === 'unknown') return { entry: { answer: 'unknown' } };
        const withoutPicture = await send(effort, WITHOUT_PICTURE);
        if (withoutPicture.cancelled) return { cancelled: true };
        const second = verdictOf(withoutPicture);
        if (second === 'stop') return { stop: withoutPicture.error };
        // Taken without the picture: what was refused was the picture.
        return { entry: second === 'taken' ? { answer: 'taken', sees: false } : { answer: second } };
    };

    const stopped = (error: unknown): TierCheckResult => ({ ...result, stopped: explainVerifyFailure(error, label) });

    const control = await send(MADE_UP_TIER, WITHOUT_PICTURE);
    if (control.cancelled) return { ...result, cancelled: true };
    const controlVerdict = verdictOf(control);
    if (controlVerdict === 'stop') return stopped(control.error);
    step();

    if (controlVerdict === 'taken') {
        const plain = await askSetting(undefined);
        if ('cancelled' in plain) return { ...result, cancelled: true };
        if ('stop' in plain) return stopped(plain.stop);
        options.onProgress?.(TIER_CHECK_STEPS, TIER_CHECK_STEPS);
        return { ...result, ignoresSetting: true, plain: plain.entry };
    }

    for (const tier of THINKING_TIERS) {
        const asked = await askSetting(tier);
        if ('cancelled' in asked) return { ...result, cancelled: true };
        if ('stop' in asked) return stopped(asked.stop);
        result.tiers.push({ tier, ...asked.entry });
        step();
    }

    if (result.tiers.every((entry) => entry.answer === 'refused')) {
        const plain = await askSetting(undefined);
        if ('cancelled' in plain) return { ...result, cancelled: true };
        if ('stop' in plain) return stopped(plain.stop);
        result.plain = plain.entry;
    }
    return result;
}

/** What a finished check changes about a model. Absent fields are left as they are. */
export interface TierCheckOutcome {
    /** The tiers to tick. */
    efforts?: ThinkingTier[];
    /** Tiers taken but blind to the picture while others read it; left unticked. */
    blindTiers?: ThinkingTier[];
    supportsVision?: boolean;
}

/**
 * Turn a check into ticks. A taken tier is ticked unless the picture went
 * unread there while another tier read it; a refused one is not; one left
 * unknown keeps the tick it has in `current`.
 */
export function outcomeOfTierCheck(result: TierCheckResult, current: readonly ThinkingTier[]): TierCheckOutcome {
    if (result.cancelled || result.stopped) return {};
    const plainVision = result.plain?.sees !== undefined ? { supportsVision: result.plain.sees } : {};
    if (result.ignoresSetting) return plainVision;
    if (result.plain) {
        // Every tier refused: the model takes no thinking setting at all, if it took the plain request.
        return result.plain.answer === 'taken' ? { efforts: [], blindTiers: [], ...plainVision } : {};
    }
    const taken = result.tiers.filter((entry) => entry.answer === 'taken');
    const unknown = new Set(result.tiers.filter((entry) => entry.answer === 'unknown').map((entry) => entry.tier));
    const seen = taken.filter((entry) => entry.sees === true);
    const blind = seen.length > 0 ? taken.filter((entry) => entry.sees === false).map((entry) => entry.tier) : [];
    const efforts = THINKING_TIERS.filter((tier) =>
        taken.some((entry) => entry.tier === tier) ? !blind.includes(tier) : unknown.has(tier) && current.includes(tier));
    if (taken.length === 0) {
        // Nothing was taken: only the refusals are news.
        return result.tiers.some((entry) => entry.answer === 'refused') ? { efforts } : {};
    }
    const supportsVision = seen.length > 0 ? true : taken.some((entry) => entry.sees === false) ? false : undefined;
    return { efforts, blindTiers: blind, ...(supportsVision !== undefined ? { supportsVision } : {}) };
}

const tierList = (tiers: readonly ThinkingTier[]) => tiers.map((tier) => t(THINKING_TIER_NAMES[tier])).join(' · ');

/** What a check found, in a few sentences for the model's row. */
export function describeTierCheck(result: TierCheckResult): string {
    if (result.cancelled) return t('Check stopped.');
    if (result.stopped) return t('Check stopped: {reason}', { reason: result.stopped });
    const sentences: string[] = [];
    if (result.ignoresSetting) {
        sentences.push(t('This endpoint takes even a thinking setting that does not exist, so which ones work cannot be told. The ticks are unchanged.'));
    } else if (result.plain) {
        sentences.push(result.plain.answer === 'taken'
            ? t('Every thinking setting was refused, so none is sent.')
            : t('Every thinking setting was refused, and so was a request without one. The ticks are unchanged.'));
    } else {
        const of = (answer: TierAnswer) => result.tiers.filter((entry) => entry.answer === answer).map((entry) => entry.tier);
        if (of('taken').length > 0) sentences.push(t('Takes {tiers}.', { tiers: tierList(of('taken')) }));
        if (of('refused').length > 0) sentences.push(t('Refuses {tiers}.', { tiers: tierList(of('refused')) }));
        if (of('unknown').length > 0) {
            sentences.push(t('No answer for {tiers} (busy, rate limited or too slow), so those ticks are unchanged. Check again later.', {
                tiers: tierList(of('unknown')),
            }));
        }
    }
    const entries = result.plain ? [] : result.tiers.filter((entry) => entry.answer === 'taken');
    const seen = entries.filter((entry) => entry.sees === true).map((entry) => entry.tier);
    const blind = entries.filter((entry) => entry.sees === false).map((entry) => entry.tier);
    if (seen.length > 0 && blind.length > 0) {
        sentences.push(t('Reads figures, except at {tiers} (left unticked).', { tiers: tierList(blind) }));
    } else if (seen.length > 0 || result.plain?.sees === true) {
        sentences.push(t('Reads figures.'));
    } else if (blind.length > 0 || result.plain?.sees === false) {
        sentences.push(t('Does not read figures.'));
    } else if (entries.length > 0 || result.plain?.answer === 'taken') {
        sentences.push(t('Whether it reads figures could not be told.'));
    }
    return joinSentences(sentences);
}

const sameTiers = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((tier, i) => tier === b[i]);

/**
 * Put a finished check into the saved settings: for a check still running
 * when its card was saved. False when the model is no longer listed there.
 */
export function storeTierCheck(providerId: string, model: string, result: TierCheckResult): boolean {
    if (isCustomProviderId(providerId)) {
        const caps = customModelCapabilities(providerId, model);
        if (!caps) return false;
        const outcome = outcomeOfTierCheck(result, caps.efforts);
        const patch: Partial<CustomEndpointModel> = {};
        if (outcome.efforts) {
            patch.efforts = outcome.efforts;
            patch.reasoningEffort = outcome.efforts.length > 0;
        }
        if (outcome.blindTiers) patch.blindTiers = outcome.blindTiers.length > 0 ? outcome.blindTiers : undefined;
        if (outcome.supportsVision !== undefined) patch.supportsVision = outcome.supportsVision;
        return Object.keys(patch).length === 0 || updateCustomModel(providerId, model, patch);
    }
    if (!(providerId in PROVIDER_PRESETS)) return false;
    const id = providerId as ProviderPresetId;
    const overrides = readProviderOverrides();
    if (!catalogueFor(id, overrides).some((row) => row.id === model)) return false;
    const outcome = outcomeOfTierCheck(result, modelThinkingTiers(id, model, overrides));
    const next: ProviderOverride = { ...(overrides[id] ?? {}) };
    const own: ModelTuning = { ...(next.tuning?.[model] ?? {}) };
    if (outcome.efforts) {
        // Tiers the preset already gives are left to it, as the card leaves them.
        if (sameTiers(outcome.efforts, presetDefaultTiers(id, model))) delete own.efforts;
        else own.efforts = outcome.efforts;
    }
    if (outcome.blindTiers) {
        if (outcome.blindTiers.length > 0) own.blindTiers = outcome.blindTiers;
        else delete own.blindTiers;
    }
    const tuning = { ...(next.tuning ?? {}) };
    if (Object.keys(own).length > 0) tuning[model] = own;
    else delete tuning[model];
    if (Object.keys(tuning).length > 0) next.tuning = tuning;
    else delete next.tuning;
    // The figures flag lives in the model list. A verdict already in effect is
    // left alone, as the card leaves it, so the preset's list stays the preset's.
    const vision = outcome.supportsVision;
    if (vision !== undefined) {
        const list = catalogueFor(id, overrides);
        const inEffect = list.find((row) => row.id === model)?.supportsVision ?? presetSupportsVision(id, model) === true;
        if (vision !== inEffect) next.models = list.map((row) => (row.id === model ? { ...row, supportsVision: vision } : row));
    }
    overrides[id] = next;
    writeProviderOverrides(overrides);
    return true;
}
