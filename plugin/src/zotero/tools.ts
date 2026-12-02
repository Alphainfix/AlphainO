/**
 * AlphainZ's library tools, as tools of the chat's agent loop.
 *
 * `zoteroTools(client)` turns the tools AlphainZ's MCP server lists into the
 * runner's `ToolSchema`s and gives a dispatcher that runs them. Every name
 * gets the prefix `zotero_`, which keeps them apart from AlphainO's own tools
 * and lets a combined dispatcher tell whose a call is (`owns`).
 *
 * Zotero being closed is not an error here: the schemas are then empty, the
 * chat carries on without a library, and a call made anyway fails with the
 * reason, so its step shows as failed.
 */
import type { ToolDispatcher } from '@beaver/agent-llm/agentLoop';
import { untilAborted } from '@beaver/agent-llm/sse';
import type { ToolSchema } from '@beaver/agent-llm/types';
import { AlphainZError, ZOTERO_UNAVAILABLE_MESSAGE, type AlphainZClient, type McpCallResult, type McpTool } from './client';
import { callErrorMessage, convertCallResult } from './result';

export const ZOTERO_TOOL_PREFIX = 'zotero_';

/** Function names are limited to 64 characters of `[a-zA-Z0-9_-]`. */
const MAX_TOOL_NAME_LENGTH = 64;

/** How long a tool listing is reused before the server is asked again. */
const LISTING_TTL_MS = 60_000;

/**
 * How long a failure to reach AlphainZ is remembered (a listing, or a call that found it gone): until then nobody
 * waits for AlphainZ again (AlphainZ's own rule for AlphainO). A refused connection is instant on macOS but can take a second or two on Windows, and a stuck Zotero
 * takes the full probe time.
 */
const FAILURE_TTL_MS = 30_000;

/** Added to every description: the results carry `zotero://` links the answer can cite. */
const CITATION_LINE =
    'Cite what you use with the `zotero://` links the results contain (`zotero_uri` opens the item, `open_uri` opens the PDF at that page); never make up a link.';

/** The part of the client the tools use, so tests and wiring can stand in for it. */
type ZoteroClient = Pick<AlphainZClient, 'listTools' | 'callTool'>;

export interface ZoteroToolsOptions {
    /** How long a tool listing is reused. Default 60 s. */
    ttlMs?: number;
    /** How long a failure to reach AlphainZ is remembered. Default 30 s. */
    failureTtlMs?: number;
    /** Told each time a listing succeeds, with the number of tools offered. */
    onListed?: (offered: number) => void;
    /**
     * Offer the tools that change the Zotero library (AlphainZ's optional
     * `create_note`). Default false: AlphainO has no review step for them yet.
     * A tool counts as read-only only when the server says so (`readOnlyHint`).
     */
    includeWriteTools?: boolean;
    /** Overrides the size limit for images passed to the model; see `convertCallResult`. */
    maxImageBase64Chars?: number;
    /** The clock, in milliseconds. */
    now?: () => number;
}

export interface ZoteroSchemasOptions {
    /**
     * The longest to wait for a listing in progress. When it is not back in time the answer is "none for now"; the
     * listing goes on, and its outcome is kept for the next question. Default: as long as the client allows.
     */
    waitMs?: number;
}

export interface ZoteroTools {
    /**
     * The tools to offer the model now, `zotero_`-prefixed. Empty when AlphainZ cannot be reached (remembered for a
     * while), when the listing is not back within `waitMs`, or when `signal` stops while it is being fetched. Never
     * rejects. A listing is reused for `ttlMs`.
     */
    schemas(signal?: AbortSignal, options?: ZoteroSchemasOptions): Promise<ToolSchema[]>;
    /**
     * A dispatcher for the `zotero_` tools. `signal` ends the request in flight when the user stops the turn. A call
     * under a name the last good listing did not offer is refused without asking AlphainZ (a tool that changes the
     * library among them), and so is every call while a failure to reach AlphainZ is remembered. A refused or failed
     * call rejects with the reason, so its step shows as failed. A result names AlphainZ's tools as the model knows
     * them.
     */
    dispatcher(signal?: AbortSignal): ToolDispatcher;
    /** Whether `name` is one of this module's tools (carries the prefix). */
    owns(name: string): boolean;
    /** Whether the latest listing reached AlphainZ: true, false, or null when none has finished yet. */
    reachable(): boolean | null;
    /** Why AlphainZ could not be reached, while that is remembered; null otherwise. */
    lastFailure(): string | null;
    /** Forgets a failure and the listing's age, so the next question asks AlphainZ again (after a successful Check). */
    refresh(): void;
}

interface Listing {
    fetchedAt: number;
    schemas: ToolSchema[];
    /** The server's name for each tool offered, by the name the model sees. */
    originals: Map<string, string>;
    /** Names of the tools left out because they change the library. */
    withheld: Set<string>;
    /** AlphainZ's names for the tools offered, in a text, rewritten to the names the model sees. */
    rewrite: (text: string) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The model-facing name for a server tool: prefixed, in the allowed characters, at most 64 long, and unique. */
function modelName(original: string, used: Set<string>): string {
    const base = `${ZOTERO_TOOL_PREFIX}${original.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    let name = base.slice(0, MAX_TOOL_NAME_LENGTH);
    for (let n = 2; used.has(name); n += 1) {
        const suffix = `_${n}`;
        name = base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length) + suffix;
    }
    used.add(name);
    return name;
}

/**
 * A function that rewrites the server's tool names in a text to the names the
 * model sees. AlphainZ's descriptions point at sibling tools ("use
 * `read_attachment`"), and those names no longer exist once prefixed. Only
 * names with an underscore or hyphen are rewritten: a one-word tool name would
 * also match ordinary prose.
 */
function referenceRewriter(names: Map<string, string>): (text: string) => string {
    const rewritable = [...names.keys()].filter((original) => /[_-]/.test(original));
    if (rewritable.length === 0) return (text) => text;
    const alternatives = rewritable
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join('|');
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])(?:${alternatives})(?![A-Za-z0-9_-])`, 'g');
    return (text) => text.replace(pattern, (match) => names.get(match) ?? match);
}

/** A copy of a JSON Schema fragment with the tool names in its `description` strings rewritten. */
function rewriteDescriptions(value: unknown, rewrite: (text: string) => string): unknown {
    if (Array.isArray(value)) return value.map((item) => rewriteDescriptions(item, rewrite));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) {
        out[key] = key === 'description' && typeof field === 'string' ? rewrite(field) : rewriteDescriptions(field, rewrite);
    }
    return out;
}

function toSchema(tool: McpTool, name: string, rewrite: (text: string) => string): ToolSchema {
    const input = isRecord(tool.inputSchema) ? tool.inputSchema : {};
    const properties = isRecord(input.properties) ? (rewriteDescriptions(input.properties, rewrite) as Record<string, unknown>) : {};
    const required = (Array.isArray(input.required) ? input.required : []).filter(
        (key): key is string => typeof key === 'string' && Object.prototype.hasOwnProperty.call(properties, key),
    );
    const description = rewrite(tool.description ?? tool.annotations?.title ?? tool.name).trim();
    return {
        name,
        description: `${description}\n${CITATION_LINE}`,
        parameters: { type: 'object', properties, required },
    };
}

function buildListing(tools: McpTool[], includeWriteTools: boolean, fetchedAt: number): Listing {
    const used = new Set<string>();
    const seen = new Set<string>();
    const originals = new Map<string, string>();
    const withheld = new Set<string>();
    const offered: Array<{ tool: McpTool; name: string }> = [];

    for (const tool of tools) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        const name = modelName(tool.name, used);
        if (tool.annotations?.readOnlyHint !== true && !includeWriteTools) {
            withheld.add(name);
            continue;
        }
        originals.set(name, tool.name);
        offered.push({ tool, name });
    }

    const rewrite = referenceRewriter(new Map(offered.map(({ tool, name }) => [tool.name, name])));
    return {
        fetchedAt,
        schemas: offered.map(({ tool, name }) => toSchema(tool, name, rewrite)),
        originals,
        withheld,
        rewrite,
    };
}

/**
 * A result with the tool names in AlphainZ's own messages rewritten: the
 * `note`, `search_note` and `error` a result carries (AlphainZ reports a tool's
 * failure as a result with an `error`, not as an MCP error), and the `error` of
 * each entry in `items`. They point at sibling tools by AlphainZ's names ("call
 * read_attachment again"), and here those tools carry the prefix. The
 * library's own text (titles, passages, annotations) is left as written.
 */
function rewriteMessages(value: unknown, rewrite: (text: string) => string): unknown {
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = { ...value };
    for (const key of ['note', 'search_note', 'error']) {
        if (typeof out[key] === 'string') out[key] = rewrite(out[key] as string);
    }
    if (Array.isArray(out.items)) {
        // An entry with a `zotero_uri` is an item of the library, and what it holds is the library's.
        out.items = out.items.map((item) =>
            isRecord(item) && typeof item.error === 'string' && item.zotero_uri === undefined ? { ...item, error: rewrite(item.error) } : item,
        );
    }
    return out;
}

/**
 * `rewrite` for one of AlphainZ's own messages, applied outside its double
 * quotes: a quoted part is what was asked for (a title, a tag), which may
 * happen to contain a tool's name.
 */
function outsideQuotes(rewrite: (text: string) => string): (text: string) => string {
    return (text) => text.split(/("[^"]*")/).map((part, index) => (index % 2 === 1 ? part : rewrite(part))).join('');
}

/** The arguments without the empty ones: a model's `null` means "not given". */
function withoutEmpty(args: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(args ?? {}).filter(([, value]) => value !== null && value !== undefined));
}

/** `promise`, or null once `ms` has passed without it settling. */
function within<T>(promise: Promise<T | null>, ms: number | undefined): Promise<T | null> {
    if (ms === undefined || !Number.isFinite(ms)) return promise;
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), Math.max(0, ms));
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            () => {
                clearTimeout(timer);
                resolve(null);
            },
        );
    });
}

export function zoteroTools(client: ZoteroClient, options: ZoteroToolsOptions = {}): ZoteroTools {
    const ttlMs = options.ttlMs ?? LISTING_TTL_MS;
    const failureTtlMs = options.failureTtlMs ?? FAILURE_TTL_MS;
    const now = options.now ?? Date.now;
    const includeWriteTools = options.includeWriteTools === true;

    /** The last good listing: kept when a later one fails, since it alone says which names may be forwarded. */
    let listing: Listing | null = null;
    /** When AlphainZ last failed to answer (a listing, or a call that found it gone), and why; null once a listing succeeds. */
    let failedAt: number | null = null;
    let failure = '';
    let loading: Promise<Listing | null> | null = null;

    /** Remembers that AlphainZ could not be reached, so nobody waits for it again for a while. */
    const remember = (message: string) => {
        failedAt = now();
        failure = message || ZOTERO_UNAVAILABLE_MESSAGE;
    };

    /** Fetches the listing once however many callers ask at the same time; null when it fails. */
    const load = (): Promise<Listing | null> => {
        if (!loading) {
            loading = (async () => {
                try {
                    const fresh = buildListing(await client.listTools(), includeWriteTools, now());
                    listing = fresh;
                    failedAt = null;
                    failure = '';
                    try {
                        options.onListed?.(fresh.schemas.length);
                    } catch {
                        // A listener's failure is not the listing's.
                    }
                    return fresh;
                } catch (error) {
                    // Zotero is closed or not answering: offer nothing for a while, and let a call say why.
                    remember(error instanceof Error ? error.message : '');
                    return null;
                }
            })().finally(() => {
                loading = null;
            });
        }
        return loading;
    };

    /** A failure still fresh enough that AlphainZ is not asked again, or null. */
    const freshFailure = (): string | null => (failedAt !== null && now() - failedAt < failureTtlMs ? failure : null);

    /** A call that fails without AlphainZ being asked: the step shows as failed, with the reason. */
    const refuse = (reason: string): never => {
        throw new Error(reason);
    };

    /** A fresh listing, or null when AlphainZ cannot be reached (or did not answer within `waitMs`). Rejects only when `signal` stops. */
    const current = (signal?: AbortSignal, waitMs?: number): Promise<Listing | null> => {
        const time = now();
        if (failedAt !== null && time - failedAt < failureTtlMs) return Promise.resolve(null);
        if (listing && failedAt === null && time - listing.fetchedAt < ttlMs) return Promise.resolve(listing);
        return untilAborted(within(load(), waitMs), signal);
    };

    const owns = (name: string): boolean => name.startsWith(ZOTERO_TOOL_PREFIX);

    return {
        async schemas(signal, schemaOptions = {}) {
            try {
                return [...((await current(signal, schemaOptions.waitMs))?.schemas ?? [])];
            } catch {
                return [];
            }
        },

        dispatcher(signal) {
            return async (name, args) => {
                if (!owns(name)) throw new Error(`"${name}" is not a Zotero tool.`);
                // Refreshes a stale listing; a failed refresh keeps the last good one,
                // which alone says which names may be forwarded once AlphainZ is back.
                await current(signal);
                const offered = listing;
                const original = offered?.originals.get(name);
                if (original === undefined || !offered) {
                    return refuse(
                        offered?.withheld.has(name)
                            ? `The tool "${name}" is turned off in AlphainO because it changes the Zotero library.`
                            : (!offered && freshFailure()) || `"${name}" is not one of the Zotero tools AlphainO can use.`,
                    );
                }
                // AlphainZ failed a moment ago (Zotero closed or stuck, or another program on its port).
                const recent = freshFailure();
                if (recent) return refuse(recent);
                const messages = outsideQuotes(offered.rewrite);
                let result: McpCallResult;
                try {
                    result = await client.callTool(original, withoutEmpty(isRecord(args) ? args : {}), signal);
                } catch (error) {
                    if (!(error instanceof AlphainZError)) throw error;
                    if (error.kind === 'unavailable' || error.kind === 'not-alphainz') {
                        // Nothing on the port, or another program there: an outage, so the next calls get the reason at once.
                        remember(error.message);
                    } else if (error.kind === 'timeout' && listing) {
                        // Slow is not gone (a search can wait on AlphainZ's embedding service while everything else
                        // answers): the next call lists the tools again first, under the short probe.
                        listing = { ...listing, fetchedAt: Number.NEGATIVE_INFINITY };
                    }
                    // A failure of this call alone is AlphainZ's own words (an unknown tool, say), with its names.
                    throw new Error(error.kind === 'failed' ? messages(error.message) : error.message);
                }
                if (result.isError) throw new Error(callErrorMessage(result, messages));
                return rewriteMessages(convertCallResult(result, { maxImageBase64Chars: options.maxImageBase64Chars }), messages);
            };
        },

        owns,

        reachable() {
            if (failedAt !== null) return false;
            return listing ? true : null;
        },

        lastFailure() {
            return failedAt !== null ? failure : null;
        },

        refresh() {
            failedAt = null;
            if (listing) listing = { ...listing, fetchedAt: Number.NEGATIVE_INFINITY };
        },
    };
}
