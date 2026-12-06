/**
 * Which of the tools AlphainO offers over MCP only read (MCP's `readOnlyHint`).
 *
 * A tool on neither list counts as one that writes: a tool added later is marked as writing until it is put on the
 * read list, so Claude asks before using it and AlphainZ, which connects only tools it knows as reading, leaves it
 * out. (Until 11-27 the list was of the tools that write, and a tool left off it counted as reading.)
 * `tests/mcpReadOnly.test.ts` fails when a tool AlphainO can offer is on neither list.
 */
import { COMMENT_WRITE_TOOLS } from '../comments/tools';
import { REQUEST_READ_TOOLS, REQUEST_WRITE_TOOLS } from '../agents/requestTools';

export const MCP_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    'search_vault_fulltext',
    'note_search_by_topic',
    'note_search_by_metadata',
    'read_note',
    'search_in_note',
    'get_note_metadata',
    'list_notes',
    'list_folders',
    'list_tags',
    'get_note_links',
    'get_active_note',
    'search_vault_images',
    'view_vault_image',
    'get_comments',
    'find_comments',
    'edit_status',
    // An agent that connects under its name (Settings → Agents) also gets its requests.
    ...REQUEST_READ_TOOLS,
]);

/** The tools that change the vault: marked as writing, so Claude asks before each one. */
export const MCP_WRITE_TOOLS: ReadonlySet<string> = new Set([...COMMENT_WRITE_TOOLS, ...REQUEST_WRITE_TOOLS, 'create_note', 'edit_note']);

/**
 * The writing tools that only add (MCP's `destructiveHint: false`): a new note, and comments, which are kept as new
 * event files and never overwrite one. Every other writing tool can replace or remove text (`edit_note`), and so does
 * a tool on neither list, as MCP assumes for a tool that does not say.
 */
export const MCP_ADDITIVE_TOOLS: ReadonlySet<string> = new Set([...COMMENT_WRITE_TOOLS, ...REQUEST_WRITE_TOOLS, 'create_note']);

/** Whether a tool only reads: only when it is on the read list. */
export function isReadOnlyTool(name: string): boolean {
    return MCP_READ_ONLY_TOOLS.has(name);
}

/** Whether a tool may replace or remove what is in the vault: any writing tool that is not known to only add. */
export function isDestructiveTool(name: string): boolean {
    return !isReadOnlyTool(name) && !MCP_ADDITIVE_TOOLS.has(name);
}
