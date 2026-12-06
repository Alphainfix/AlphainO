import { describe, expect, it } from 'vitest';
import { MCP_ADDITIVE_TOOLS, MCP_READ_ONLY_TOOLS, MCP_WRITE_TOOLS, isDestructiveTool, isReadOnlyTool } from '../src/mcp/readOnly';
import { commentToolSchemas } from '../src/comments/tools';
import { requestToolSchemas } from '../src/agents/requestTools';
import { EDIT_NOTE_SCHEMA, EDIT_STATUS_SCHEMA } from '../src/edits/tool';
import { CREATE_NOTE_SCHEMA } from '../src/tools/createNote';
import { imageToolSchemas } from '../src/tools/imageTools';
import { noteMetaToolSchemas } from '../src/tools/noteMetaTools';
import { vaultToolSchemas } from '../src/tools/vaultTools';

/** Every tool AlphainO can offer over MCP, with every option on. */
const offered = [
    ...vaultToolSchemas(),
    ...noteMetaToolSchemas(),
    ...imageToolSchemas({ search: true, view: true }),
    ...commentToolSchemas(),
    CREATE_NOTE_SCHEMA,
    EDIT_NOTE_SCHEMA,
    EDIT_STATUS_SCHEMA,
    // An agent that connects under its name (Settings → Agents) also gets these.
    ...requestToolSchemas(),
].map((schema) => schema.name);

describe('which MCP tools only read', () => {
    it('lists every tool AlphainO can offer as reading or as writing, never both', () => {
        const unlisted = offered.filter((name) => !MCP_READ_ONLY_TOOLS.has(name) && !MCP_WRITE_TOOLS.has(name));
        const both = offered.filter((name) => MCP_READ_ONLY_TOOLS.has(name) && MCP_WRITE_TOOLS.has(name));
        expect(unlisted).toEqual([]);
        expect(both).toEqual([]);
        expect(offered.length).toBeGreaterThanOrEqual(20);
    });

    it('marks the tools that change the vault as writing, and a tool on neither list too', () => {
        for (const name of ['add_comment', 'reply_to_comment', 'resolve_comment', 'create_note', 'edit_note']) expect(isReadOnlyTool(name)).toBe(false);
        expect(isReadOnlyTool('delete_note')).toBe(false);
        for (const name of ['read_note', 'search_vault_fulltext', 'get_comments', 'edit_status']) expect(isReadOnlyTool(name)).toBe(true);
    });

    it('lists only tools that exist', () => {
        expect([...MCP_READ_ONLY_TOOLS, ...MCP_WRITE_TOOLS, ...MCP_ADDITIVE_TOOLS].filter((name) => !offered.includes(name))).toEqual([]);
    });

    it('marks edit_note, and a writing tool on no list, as able to replace text; new notes and comments only add', () => {
        expect(isDestructiveTool('edit_note')).toBe(true);
        expect(isDestructiveTool('delete_note')).toBe(true);
        for (const name of ['create_note', 'add_comment', 'reply_to_comment', 'resolve_comment', 'read_note', 'get_comments', 'edit_status']) {
            expect(isDestructiveTool(name)).toBe(false);
        }
        expect([...MCP_ADDITIVE_TOOLS].filter((name) => !MCP_WRITE_TOOLS.has(name))).toEqual([]);
    });
});
