import type { ToolDispatcher } from '@beaver/agent-llm/agentLoop';
import type { ToolSchema } from '@beaver/agent-llm/types';
import { ZOTERO_UNAVAILABLE_MESSAGE } from './client';
import { ZOTERO_TOOL_PREFIX, type ZoteroTools } from './tools';

export {
    AlphainZClient,
    AlphainZError,
    DEFAULT_ZOTERO_PORT,
    ZOTERO_UNAVAILABLE_MESSAGE,
    notAlphainZMessage,
    type AlphainZClientOptions,
    type AlphainZFailure,
    type McpCallResult,
    type McpContentPart,
    type McpTool,
} from './client';
export { MAX_IMAGE_BASE64_CHARS, convertCallResult } from './result';
export { ZOTERO_TOOL_PREFIX, zoteroTools, type ZoteroSchemasOptions, type ZoteroTools, type ZoteroToolsOptions } from './tools';

/**
 * How long a question waits for AlphainZ's tool list on a computer where AlphainZ has never answered (AlphainZ's
 * FIRST_LOOK_WAIT_MS, for AlphainO): plenty for a server on this computer, too short to notice for the many who have
 * no AlphainZ (on Windows a refused connection can take a second or two). The listing goes on in the background, and
 * its outcome is kept for the next question.
 */
export const FIRST_LOOK_WAIT_MS = 300;

/** Why a call cannot run while the library is turned off. */
const TURNED_OFF_REASON = "Using the user's Zotero library is turned off in AlphainO's settings (Zotero library → Use the Zotero library).";

/** Why a call cannot run when AlphainZ answers but lists none of the tools AlphainO uses. */
const NO_USABLE_TOOLS_REASON = 'AlphainZ answers, but lists none of the tools this version of AlphainO can use.';

export interface ZoteroForQuestion {
    /** The `zotero_` tools to offer; empty when there are none. */
    schemas: ToolSchema[];
    /**
     * Runs them. With none offered, a call the model makes anyway (one it saw earlier in the conversation, say) fails
     * with the reason, and AlphainZ is not asked.
     */
    dispatch: ToolDispatcher;
    /** Whether a tool name is one of them: whether it carries the prefix. */
    owns(name: string): boolean;
    /**
     * What the system prompt says about the library (AlphainZ's rule for AlphainO's notes):
     * - `available` when its tools are offered;
     * - `unavailable` when the setting is on and AlphainZ did not answer, but it has before on this computer, so the
     *   user does keep a library there;
     * - `off` otherwise: turned off, AlphainZ answered with nothing to offer, or it has never answered here. Most
     *   people who use AlphainO have no AlphainZ, and a prompt that mentions a Zotero library would have the
     *   assistant bring up one they do not have.
     */
    library: 'available' | 'unavailable' | 'off';
}

const ownsName = (name: string) => name.startsWith(ZOTERO_TOOL_PREFIX);

/** No tools to offer: a call made anyway fails with `reason`. */
function noTools(reason: string, library: ZoteroForQuestion['library']): ZoteroForQuestion {
    return {
        schemas: [],
        dispatch: async () => {
            throw new Error(reason);
        },
        owns: ownsName,
        library,
    };
}

/** The library for one question: its tools, a dispatcher, and what the prompt says. Never rejects. */
export async function zoteroForQuestion(tools: ZoteroTools | null, seen: boolean, signal?: AbortSignal): Promise<ZoteroForQuestion> {
    if (!tools) return noTools(TURNED_OFF_REASON, 'off');
    const schemas = await tools.schemas(signal, seen ? {} : { waitMs: FIRST_LOOK_WAIT_MS });
    if (schemas.length > 0) return { schemas, dispatch: tools.dispatcher(signal), owns: tools.owns, library: 'available' };
    const reachable = tools.reachable();
    const reason = tools.lastFailure() ?? (reachable === true ? NO_USABLE_TOOLS_REASON : `${ZOTERO_UNAVAILABLE_MESSAGE}.`);
    return noTools(reason, reachable !== true && seen ? 'unavailable' : 'off');
}
