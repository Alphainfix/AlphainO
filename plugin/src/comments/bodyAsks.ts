/**
 * Asking an agent from a note's text (owner, 12-04: no pop-up card needed, only an @agent in the text, and the agent
 * comes and looks for itself).
 * "@name" of an agent set up here (Settings → Agents), typed in a note on this computer, stays in the text; once its
 * line is done it becomes an ask: a comment thread AlphainO writes for the user on the passage from the @ to the end of
 * the line, saying that passage (`bodyAskLogin` in src/agents/asks.ts knows it from that alone; the journal has no
 * field for it). From there it is an @ in a comment: the push outbox sends it from this computer only, a connecting
 * agent lists it, the comment rows and the chip after the passage show its state, deleting or resolving withdraws it.
 * The agent reads the note around the @ and either edits the note or answers in the thread.
 *
 * What counts: typed (never pasted, nor brought back by undo or redo, nor text that arrives by sync or a file write),
 * outside code, frontmatter, math, comments and links, in the note's own editor, on a note comments can be on. The line
 * is done when the caret leaves it, the editor loses focus or closes, or nothing on it changed for IDLE_MS.
 */
import { syntaxTree } from '@codemirror/language';
import { StateEffect, type ChangeDesc, type EditorState, type Extension, type Text, type Transaction } from '@codemirror/state';
import { ViewPlugin, type EditorView, type PluginValue, type ViewUpdate } from '@codemirror/view';
import * as obsidian from 'obsidian';
import type { App, Editor, EditorPosition, EditorSuggest, EditorSuggestContext, EditorSuggestTriggerInfo, TFile } from 'obsidian';
import { mentionSpans } from '../agents/asks';
import { matchingOptions, mentionOptions, mentionQueryAt, type MentionOption } from './ui/mentions';

/** A line still being written is asked about once nothing on it changed for this long. */
export const IDLE_MS = 20_000;
/** The passage an ask is on: the @ and the rest of its line, at most this long. */
export const MAX_ASK_CHARS = 2000;

/** Syntax nodes (Obsidian's Markdown parser) an @ inside of is not an ask: code, frontmatter, math, comments, links, addresses. */
const NOT_TEXT = /frontmatter|code|math|comment|link|url/i;

/** Whether the syntax nodes around a place (innermost first) make it something other than the note's own words. */
export function outsideWords(names: readonly string[]): boolean {
    return names.some((name) => NOT_TEXT.test(name));
}

/** The syntax nodes at a place, innermost first ([] when the parser has no tree there). */
function nodeNamesAt(state: EditorState, pos: number): string[] {
    const names: string[] = [];
    try {
        for (let node: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent as typeof node) names.push(node.name);
    } catch {
        // No language here (a plain editor).
    }
    return names;
}

/** Whether an @ at `pos` sits in code, frontmatter, math, a comment or a link. */
export function excludedAt(state: EditorState, pos: number): boolean {
    return outsideWords(nodeNamesAt(state, pos));
}

/** An @name of an agent, by where its @ is. */
export interface BodyMention {
    at: number;
    login: string;
}

/**
 * The @names of `agents` in `state`'s text that typed changes wrote: a changed range holds its @ or a letter of its
 * name (typing before or after a name already there does not count). Positions are in `state`'s text.
 */
export function typedMentions(state: EditorState, changes: ChangeDesc, agents: ReadonlySet<string>, excluded: (state: EditorState, pos: number) => boolean = excludedAt): BodyMention[] {
    const found: BodyMention[] = [];
    if (!agents.size) return found;
    const doc = state.doc;
    const seen = new Set<number>();
    changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
        const first = doc.lineAt(Math.min(fromB, doc.length)).number;
        const last = doc.lineAt(Math.min(toB, doc.length)).number;
        for (let number = first; number <= last; number++) {
            const line = doc.line(number);
            for (const span of mentionSpans(line.text)) {
                const at = line.from + span.at;
                const end = line.from + span.end;
                if (seen.has(at) || fromB >= end || toB <= at || !agents.has(span.login) || excluded(state, at)) continue;
                seen.add(at);
                found.push({ at, login: span.login });
            }
        }
    });
    return found;
}

/** The passage an @ at `at` asks about in `doc`: from the @ to the end of its line (trailing blanks left out), or null when no @name of `login` is there now. */
export function askPassage(doc: Text, at: number, login: string): { from: number; to: number; line: number } | null {
    if (at < 0 || at >= doc.length) return null;
    const line = doc.lineAt(at);
    const span = mentionSpans(line.text).find((one) => line.from + one.at === at && one.login === login);
    if (!span) return null;
    const rest = line.text.slice(span.at).replace(/\s+$/u, '');
    const cut = rest.length > MAX_ASK_CHARS ? rest.slice(0, MAX_ASK_CHARS).replace(/[\uD800-\uDBFF]$/u, '').replace(/\s+$/u, '') : rest;
    return { from: at, to: at + cut.length, line: line.number };
}

/** An ask to write: a thread on `from`–`to` of `text` (the editor's text when the line was done). */
export interface BodyAskRequest {
    file: TFile;
    path: string;
    text: string;
    from: number;
    to: number;
    login: string;
    /** 1-based, in `text`. */
    line: number;
}

export interface BodyAskHost {
    readonly active: boolean;
    /** The agents an @ in a note asks: the logins set up and turned on here; none while asking from notes is off. */
    agents(): ReadonlySet<string>;
    /** The note an editor shows, when an @ typed in it can ask: the note's own editor, on a note comments can be on. */
    noteOf(view: EditorView): { file: TFile; path: string } | null;
    /** Write the ask (unless that place already asks that agent). */
    ask(request: BodyAskRequest): Promise<void>;
}

/**
 * The line each ask written here was typed on (1-based), by thread id, for the push outbox (src/agents/inbox.ts): it
 * sends the ask while the thread is written, and the journal keeps no line. The newest few only.
 */
const askLines = new Map<string, number>();

export function rememberAskLine(threadId: string, line: number): void {
    askLines.delete(threadId);
    askLines.set(threadId, line);
    while (askLines.size > 100) askLines.delete(askLines.keys().next().value as string);
}

export function askLine(threadId: string): number | undefined {
    return askLines.get(threadId);
}

/** An @name picked from the suggestions (AgentSuggest), where its @ is in the new text. */
export const pickedMention = StateEffect.define<BodyMention>({ map: (value, mapping) => ({ ...value, at: mapping.mapPos(value.at, 1) }) });

/** Typing, as CodeMirror labels it (an IME's composition included); not a paste, a drop, undo or redo. */
function typed(tr: Transaction): boolean {
    return tr.isUserEvent('input.type') || tr.isUserEvent('input.complete');
}

/** Any edit the user made in this editor (anything else is sync, a file write or a program). */
function byUser(tr: Transaction): boolean {
    return ['input', 'delete', 'move', 'undo', 'redo'].some((event) => tr.isUserEvent(event));
}

/** Whether `changes` replace all of a text `length` long in one change (another note's text put in the editor). */
function replacesAll(changes: ChangeDesc, length: number): boolean {
    let all = false;
    changes.iterChangedRanges((fromA, toA) => {
        if (fromA === 0 && toA === length) all = true;
    });
    return all;
}

interface Pending extends BodyMention {
    file: TFile;
    path: string;
    /** When its line last changed. */
    edited: number;
}

export interface BodyAsks {
    extension: Extension;
    /** Ask now for every line waiting (Obsidian is going, say). */
    flush(): void;
}

export function createBodyAsks(host: BodyAskHost, options: { idleMs?: number; now?: () => number; excluded?: (state: EditorState, pos: number) => boolean } = {}): BodyAsks {
    const idleMs = options.idleMs ?? IDLE_MS;
    const now = options.now ?? (() => Date.now());
    const excluded = options.excluded ?? excludedAt;
    const instances = new Set<BodyAskEditor>();

    class BodyAskEditor implements PluginValue {
        private pending: Pending[] = [];
        /** The text the pending positions are in. */
        private doc: Text;
        private timer: ReturnType<typeof setTimeout> | null = null;

        constructor(readonly view: EditorView) {
            this.doc = view.state.doc;
            instances.add(this);
        }

        update(update: ViewUpdate): void {
            if (!host.active) {
                this.pending = [];
                this.doc = update.state.doc;
                this.schedule();
                return;
            }
            if (update.docChanged && this.pending.length) {
                // Another note's text put in this editor: the old note's lines are done, in its old text.
                if (!update.transactions.some(byUser) && update.startState.doc.length && replacesAll(update.changes, update.startState.doc.length)) {
                    this.commitAll(update.startState.doc);
                } else {
                    // The changes' positions are in the old text: whether the user changed a waiting line is asked there.
                    const old = update.startState.doc;
                    const user = update.transactions.some(byUser);
                    for (const one of this.pending) {
                        const line = old.lineAt(Math.min(one.at, old.length));
                        if (user && update.changes.touchesRange(line.from, line.to)) one.edited = now();
                        one.at = update.changes.mapPos(one.at, 1);
                    }
                }
            }
            const typedNow = update.docChanged && update.transactions.some(typed) && update.transactions.every((tr) => !tr.docChanged || typed(tr));
            const picked = update.transactions.flatMap((tr) => tr.effects.filter((effect) => effect.is(pickedMention)).map((effect) => effect.value as BodyMention));
            if (typedNow || picked.length) {
                const agents = host.agents();
                const note = agents.size ? host.noteOf(this.view) : null;
                if (note) {
                    const found = [...(typedNow ? typedMentions(update.state, update.changes, agents, excluded) : []), ...picked.filter((one) => agents.has(one.login))];
                    for (const mention of found) {
                        const same = this.pending.findIndex((one) => one.at === mention.at);
                        if (same >= 0 && this.pending[same].login === mention.login) continue;
                        if (!askPassage(update.state.doc, mention.at, mention.login)) continue;
                        // Another name at the same @ now (one login extends another, or the name was typed over): it replaces the old one.
                        if (same >= 0) this.pending.splice(same, 1);
                        this.pending.push({ ...mention, file: note.file, path: note.path, edited: now() });
                    }
                }
            }
            this.doc = update.state.doc;
            if (!this.pending.length) return this.schedule();
            if (update.focusChanged && !this.view.hasFocus) {
                this.commitAll(update.state.doc);
            } else if (update.selectionSet || update.docChanged) {
                const head = update.state.doc.lineAt(update.state.selection.main.head).number;
                const away = this.pending.filter((one) => update.state.doc.lineAt(Math.min(one.at, update.state.doc.length)).number !== head);
                for (const one of away) this.commit(one, update.state.doc);
            }
            this.schedule();
        }

        /** Wake up when the oldest line waiting has been still for idleMs. */
        private schedule(): void {
            if (this.timer !== null) clearTimeout(this.timer);
            this.timer = null;
            if (!this.pending.length) return;
            const due = Math.min(...this.pending.map((one) => one.edited + idleMs));
            this.timer = setTimeout(() => {
                this.timer = null;
                const at = now();
                for (const one of this.pending.filter((one) => one.edited + idleMs <= at)) this.commit(one, this.doc);
                this.schedule();
            }, Math.max(0, due - now()));
        }

        commitAll(doc: Text): void {
            for (const one of [...this.pending]) this.commit(one, doc);
        }

        private commit(one: Pending, doc: Text): void {
            this.pending = this.pending.filter((other) => other !== one);
            const passage = askPassage(doc, one.at, one.login);
            if (!passage || !host.active) return;
            // Wrapped in code (say) after it was typed: no longer an ask. Only checkable while this text is the editor's.
            if (doc === this.view.state.doc && excluded(this.view.state, one.at)) return;
            void host.ask({ file: one.file, path: one.file.path || one.path, text: doc.toString(), from: passage.from, to: passage.to, login: one.login, line: passage.line }).catch(() => undefined);
        }

        destroy(): void {
            if (this.timer !== null) clearTimeout(this.timer);
            this.timer = null;
            // A closed note's lines are done; the view's state may already be another note's, so the text last seen.
            this.commitAll(this.doc);
            instances.delete(this);
        }
    }

    return {
        extension: ViewPlugin.fromClass(BodyAskEditor),
        flush() {
            for (const instance of instances) instance.commitAll(instance.view.state.doc);
        },
    };
}

/**
 * The @ menu in a note: typing @ offers the agents set up here (the comment box's @ menu, src/comments/ui/mentions.ts),
 * and the pick says so to the editor (`pickedMention`), so that line asks once it is done. Made when the plugin loads
 * (the class extends Obsidian's, which test stand-ins may lack).
 */
export function createAgentSuggest(
    app: App,
    /** Whether an @ typed in this editor can ask (asking from notes on, a note comments can be on, its own editor). */
    canAsk: (editor: Editor, file: TFile | null) => boolean,
): EditorSuggest<MentionOption> {
    // Read only now: test stand-ins for Obsidian may have no EditorSuggest, and a named import of it fails there on load.
    class AgentSuggest extends obsidian.EditorSuggest<MentionOption> {
        onTrigger(cursor: EditorPosition, editor: Editor, file: TFile | null): EditorSuggestTriggerInfo | null {
            try {
                const options = mentionOptions();
                if (!options.length) return null;
                const found = mentionQueryAt(editor.getLine(cursor.line), cursor.ch);
                if (!found || !matchingOptions(options, found.query).length || !canAsk(editor, file)) return null;
                const cm = (editor as unknown as { cm?: EditorView }).cm;
                if (cm && excludedAt(cm.state, editor.posToOffset({ line: cursor.line, ch: found.from }))) return null;
                return { start: { line: cursor.line, ch: found.from }, end: cursor, query: found.query };
            } catch {
                return null;
            }
        }

        getSuggestions(context: EditorSuggestContext): MentionOption[] {
            return matchingOptions(mentionOptions(), context.query);
        }

        renderSuggestion(option: MentionOption, el: HTMLElement): void {
            el.addClass('alphaino-mention-suggestion');
            el.createSpan({ cls: 'alphaino-mention-name', text: option.name || option.login });
            if (option.name && option.name.toLowerCase() !== option.login) el.createSpan({ cls: 'alphaino-mention-login', text: `@${option.login}` });
        }

        selectSuggestion(option: MentionOption): void {
            const context = this.context;
            if (!context) return;
            const { editor, start, end } = context;
            const text = `@${option.login} `;
            editor.replaceRange(text, start, end);
            editor.setCursor({ line: start.line, ch: start.ch + text.length });
            const cm = (editor as unknown as { cm?: EditorView }).cm;
            try {
                cm?.dispatch({ effects: pickedMention.of({ at: editor.posToOffset(start), login: option.login }) });
            } catch {
                // The editor went away.
            }
        }
    }
    return new AgentSuggest(app);
}
