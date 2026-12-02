/**
 * What AlphainO may change in the vault, and how each change is approved (owner, 2026-11-30).
 *
 * Three levels, as the owner chose them: Read only (no tool that writes is offered), Manual (every change waits on a
 * card for the user's Apply) and Full access (changes go in at once, marked for review as before). Under them, as on
 * AlphainZ's Permissions page, each kind of change has its own rule: Always ask, Always apply, or Always review later
 * (nothing is asked while the answer is written; the changes wait on their cards and are applied or rejected after it).
 * Manual and Full access set every rule at once; changing one rule makes the level "By kind".
 *
 * Whatever the level:
 * - nothing outside the vault is written (every tool that writes takes a note or a comment in the vault);
 * - deleting would always ask and only move to the trash (there is no tool that deletes yet);
 * - files outside the vault are read only when the user attached them (`read_attached_file` takes nothing else);
 * - in an answer that has gone online, every change asks first (a page can carry words aimed at the model);
 * - excluded folders stay out of reach (the tools' own `isExcludedPath`);
 * - a whole-note rewrite that drops or replaces much of a longer note asks even under Always apply (AlphainZ's rule,
 *   `noteRewriteRisk.ts`: notes of 600 characters or more, 25 % removed or less than 60 % kept).
 */

export type PermissionLevel = 'read_only' | 'manual' | 'full_access' | 'custom';
export type WriteRule = 'always_ask' | 'always_apply' | 'continue_without_applying';
export type WriteCategory = 'note_creation' | 'note_edits' | 'comments';

export interface PermissionSettings {
    level: PermissionLevel;
    /** Each kind's rule; used while the level is `custom` (Manual and Full access set them all). */
    rules: Record<WriteCategory, WriteRule>;
}

export const WRITE_CATEGORIES: readonly WriteCategory[] = ['note_creation', 'note_edits', 'comments'];
export const WRITE_RULES: readonly WriteRule[] = ['always_ask', 'always_apply', 'continue_without_applying'];
export const PERMISSION_LEVELS: readonly PermissionLevel[] = ['read_only', 'manual', 'full_access', 'custom'];

/** The tools that change the vault, by the kind of change. A tool that writes must be listed here (tests check it). */
export const WRITE_TOOL_CATEGORY: Readonly<Record<string, WriteCategory>> = {
    create_note: 'note_creation',
    edit_note: 'note_edits',
    add_comment: 'comments',
    reply_to_comment: 'comments',
    resolve_comment: 'comments',
};

/**
 * Tools that bring in text from the internet. None is offered yet (AlphainZ's literature search does not reach
 * AlphainO); listed so that an answer that uses one asks before every change once it can.
 */
export const ONLINE_TOOLS: ReadonlySet<string> = new Set([
    'web_search',
    'web_fetch',
    'zotero_search_web_literature',
    'zotero_lookup_paper',
]);

export function allRules(rule: WriteRule): Record<WriteCategory, WriteRule> {
    return { note_creation: rule, note_edits: rule, comments: rule };
}

/** A new install starts at Manual. */
export const DEFAULT_PERMISSIONS: PermissionSettings = { level: 'manual', rules: allRules('always_ask') };

/**
 * Settings read from data.json. An install from before permissions existed (data.json without them) keeps working
 * as it did, which is Full access; a new install (no data.json) starts at Manual.
 */
export function normalizePermissions(raw: unknown, existingInstall: boolean): PermissionSettings {
    if (!raw || typeof raw !== 'object') {
        return existingInstall ? { level: 'full_access', rules: allRules('always_apply') } : { ...DEFAULT_PERMISSIONS, rules: { ...DEFAULT_PERMISSIONS.rules } };
    }
    const data = raw as Partial<PermissionSettings>;
    const level = PERMISSION_LEVELS.includes(data.level as PermissionLevel) ? (data.level as PermissionLevel) : DEFAULT_PERMISSIONS.level;
    const rules = allRules('always_ask');
    for (const category of WRITE_CATEGORIES) {
        const rule = data.rules?.[category];
        if (WRITE_RULES.includes(rule as WriteRule)) rules[category] = rule as WriteRule;
    }
    return { level, rules };
}

/** The rule a kind of change follows now, or `off` while the level is Read only. */
export function ruleFor(settings: PermissionSettings, category: WriteCategory): WriteRule | 'off' {
    switch (settings.level) {
        case 'read_only':
            return 'off';
        case 'manual':
            return 'always_ask';
        case 'full_access':
            return 'always_apply';
        default:
            return settings.rules[category] ?? 'always_ask';
    }
}

/** The rules as the page shows them: what each kind follows at this level. */
export function effectiveRules(settings: PermissionSettings): Record<WriteCategory, WriteRule> {
    if (settings.level === 'manual') return allRules('always_ask');
    if (settings.level === 'full_access') return allRules('always_apply');
    return { ...settings.rules };
}

/** The settings after one kind's rule is changed on the page: the level becomes "By kind". */
export function withRule(settings: PermissionSettings, category: WriteCategory, rule: WriteRule): PermissionSettings {
    const base = settings.level === 'read_only' ? settings.rules : effectiveRules(settings);
    const rules = { ...base, [category]: rule };
    // Changing a rule while Read only sets it for later and keeps writing off.
    if (settings.level === 'read_only') return { level: 'read_only', rules };
    return { level: 'custom', rules };
}

/** The settings after a level is chosen. Manual and Full access set every rule; Read only keeps them for later. */
export function withLevel(settings: PermissionSettings, level: PermissionLevel): PermissionSettings {
    if (level === 'manual') return { level, rules: allRules('always_ask') };
    if (level === 'full_access') return { level, rules: allRules('always_apply') };
    return { level, rules: { ...settings.rules } };
}

/** Text compared for a rewrite's risk: whitespace collapsed, lower case. */
function comparable(text: string): string {
    return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function shingles(text: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (let i = 0; i + 3 <= text.length; i += 1) {
        const key = text.slice(i, i + 3);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
}

export interface RewriteRisk {
    /** Share of the note's text the rewrite drops (negative when it grows). */
    removed: number;
    /** Share of the note's three-character pieces that survive. */
    kept: number;
    risky: boolean;
}

/** AlphainZ's rule for a whole-note rewrite (src/utils/noteRewriteRisk.ts), on Markdown. */
export function rewriteRisk(oldText: string, newText: string): RewriteRisk {
    const before = comparable(oldText);
    const after = comparable(newText);
    const removed = before.length > 0 ? (before.length - after.length) / before.length : 0;
    const oldCounts = shingles(before);
    const newCounts = shingles(after);
    let total = 0;
    let overlap = 0;
    for (const [piece, count] of oldCounts) {
        total += count;
        overlap += Math.min(count, newCounts.get(piece) ?? 0);
    }
    const kept = total > 0 ? overlap / total : 1;
    const risky = before.length >= 600 && (removed >= 0.25 || kept < 0.6);
    return { removed, kept, risky };
}

/** What the model is told about writing, for the system prompt (it reads English). */
export function permissionGuidance(settings: PermissionSettings): string {
    if (settings.level === 'read_only') {
        return 'Writing is turned off for this vault (Settings → AlphainO → Permissions: Read only): you can read and search, but no tool that creates or changes a note or a comment is offered. When asked to change something, say what you would change and that the user can allow changes there.';
    }
    const rules = effectiveRules(settings);
    const values = new Set(Object.values(rules));
    const parts = [
        'Changes to the vault follow the user’s permission settings.',
    ];
    if (values.has('always_ask')) parts.push('A change that needs approval waits on a card until the user applies or rejects it; the tool then tells you which. A rejected change was not made: do not try it again in another way unless asked.');
    if (values.has('continue_without_applying')) parts.push('Some changes are kept for the user to review after your answer: the tool says so, and such a change has not been made yet. Say briefly what you proposed.');
    parts.push('Files outside the vault can be read only when the user attached them to this chat.');
    return parts.join(' ');
}
