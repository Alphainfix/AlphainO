/**
 * The changes waiting for the user, as their answers store them (owner 12-01: as AlphainZ keeps them).
 *
 * AlphainZ keeps what a run proposed inside the run, under `agent_actions` (its `AgentAction`: id, run_id,
 * toolcall_id, action_type, status, proposed_data, result_data, error_message, created_at, updated_at), so a proposal
 * nobody has decided yet comes back after a restart. AlphainO stores its changes the same way in the conversation
 * file, with its own fields under `alphaino`. The file syncs with the vault, so two computers can hold different
 * copies of one record; `mergeChanges` decides which one stands.
 */
import type { AgentRun } from '@beaver/agent-core/agents/types';

/** What a note was like when a change was proposed, to check the change against when it is made. */
export interface ChangeBase {
    /** The note's vault path. */
    path?: string;
    /** A fingerprint of the note's text (`textHash`). */
    hash?: string;
    /**
     * For a replacement that keeps its old text (text added around it): how many times its new text was in the note,
     * so that once it is there more often, the change is known to have been made.
     */
    newCount?: number;
}

/** A change as its answer stores it: AlphainZ's agent action, with AlphainO's own fields under `alphaino`. */
export interface StoredChange {
    id: string;
    run_id: string;
    toolcall_id: string;
    /** The tool: create_note, edit_note, add_comment, reply_to_comment, resolve_comment. */
    action_type: string;
    status: 'pending' | 'applied' | 'rejected' | 'error';
    proposed_data: Record<string, unknown>;
    result_data?: Record<string, unknown>;
    error_message?: string;
    created_at: string;
    updated_at: string;
    alphaino?: {
        /** Asked while the answer waited, or kept for review after it. */
        mode?: 'ask' | 'review';
        /** Why it asks although its rule would apply it. */
        reason?: 'risky' | 'online';
        /** For a whole-note rewrite: how much of the note it drops and keeps. */
        rewrite?: { removed: number; kept: number };
        base?: ChangeBase;
        /** The computer that decided it. */
        decided_by?: string;
        /** Applied because the change was found already in the vault (made on another computer). */
        found?: boolean;
        /** A computer making the change now, so another does not make it as well. */
        claim?: { device: string; at: string };
    };
}

export const STORED_CHANGES_FIELD = 'agent_actions';

/** A fingerprint of a note's text (FNV-1a, two lanes): enough to tell whether the note changed. */
export function textHash(text: string): string {
    let a = 0x811c9dc5;
    let b = 0x01000193 ^ text.length;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        a = Math.imul(a ^ code, 0x01000193);
        b = Math.imul(b ^ code, 0x5bd1e995) ^ (b >>> 15);
    }
    return `${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
}

/** Whether a stored record is one AlphainO can show and act on. */
export function isStoredChange(value: unknown): value is StoredChange {
    if (!value || typeof value !== 'object') return false;
    const record = value as Partial<StoredChange>;
    return (
        typeof record.id === 'string'
        && typeof record.run_id === 'string'
        && typeof record.action_type === 'string'
        && (record.status === 'pending' || record.status === 'applied' || record.status === 'rejected' || record.status === 'error')
        && !!record.proposed_data
        && typeof record.proposed_data === 'object'
    );
}

/** The changes stored with a run (none for a run from before 12-01). */
export function changesOf(run: AgentRun | undefined | null): StoredChange[] {
    const raw = (run as unknown as Record<string, unknown> | undefined)?.[STORED_CHANGES_FIELD];
    return Array.isArray(raw) ? raw.filter(isStoredChange) : [];
}

/** The run with these changes stored on it (none: the field left out). */
export function withChanges(run: AgentRun, changes: readonly StoredChange[]): AgentRun {
    const { [STORED_CHANGES_FIELD]: _old, ...rest } = run as unknown as Record<string, unknown>;
    return (changes.length > 0 ? { ...rest, [STORED_CHANGES_FIELD]: [...changes] } : rest) as unknown as AgentRun;
}

/**
 * Which of two copies of a record stands: a decision over a pending record, an applied change over a rejected or
 * failed one (it is in the vault, whatever the other computer then tried), and otherwise the later copy.
 */
function rank(status: StoredChange['status']): number {
    return status === 'pending' ? 0 : status === 'applied' ? 2 : 1;
}

export function newerChange(a: StoredChange, b: StoredChange): StoredChange {
    const byRank = rank(b.status) - rank(a.status);
    if (byRank !== 0) return byRank > 0 ? b : a;
    return (b.updated_at ?? '') >= (a.updated_at ?? '') ? b : a;
}

/** Two lists of records merged by id (`newerChange` for one in both), in the order first seen. */
export function mergeChanges(a: readonly StoredChange[], b: readonly StoredChange[]): StoredChange[] {
    const out = new Map<string, StoredChange>();
    for (const record of a) out.set(record.id, record);
    for (const record of b) {
        const existing = out.get(record.id);
        out.set(record.id, existing ? newerChange(existing, record) : record);
    }
    return [...out.values()];
}
