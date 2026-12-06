/**
 * The @ menu of the comment box: typing @ lists the agents that can be asked
 * (Settings → Agents); ↑/↓ choose, Enter or Tab puts `@login ` in, Escape
 * closes it. It is drawn in the window's body, as AlphainO's other menus are,
 * so a scrolling or clipped panel never cuts it off.
 */
import { t } from '../../i18n';

export interface MentionOption {
    login: string;
    /** Shown first; the login when empty. */
    name: string;
}

let source: (() => MentionOption[]) | null = null;

/** Where the menu gets the agents from (the plugin sets it while it runs). */
export function setMentionSource(next: (() => MentionOption[]) | null): void {
    source = next;
}

export function mentionOptions(): MentionOption[] {
    try {
        return source?.() ?? [];
    } catch {
        return [];
    }
}

/** The @ being typed just before the caret: where it starts and what follows it so far. */
export function mentionQueryAt(text: string, caret: number): { from: number; query: string } | null {
    const before = text.slice(0, caret);
    const match = /(^|[^A-Za-z0-9_@＠./\\-])[@＠]([a-z0-9-]{0,39})$/iu.exec(before);
    if (!match) return null;
    return { from: caret - match[2].length - 1, query: match[2].toLowerCase() };
}

/** The agents matching what was typed after @: logins or names starting with it first. */
export function matchingOptions(options: MentionOption[], query: string): MentionOption[] {
    const q = query.toLowerCase();
    if (!q) return options;
    const starts = options.filter((option) => option.login.startsWith(q) || option.name.toLowerCase().startsWith(q));
    const contains = options.filter((option) => !starts.includes(option) && (option.login.includes(q) || option.name.toLowerCase().includes(q)));
    return [...starts, ...contains];
}

export interface MentionAnchor {
    left: number;
    top: number;
    bottom: number;
}

/** One editor's menu. */
export class MentionMenu {
    private el: HTMLElement | null = null;
    private options: MentionOption[] = [];
    private selected = 0;
    private onPick: ((option: MentionOption) => void) | null = null;

    constructor(private readonly doc: Document) {}

    get isOpen(): boolean {
        return this.el !== null;
    }

    /** Show (or update) the menu for these options under the anchor; closes when there are none. */
    show(options: MentionOption[], anchor: MentionAnchor, onPick: (option: MentionOption) => void): void {
        if (!options.length) {
            this.close();
            return;
        }
        const same = this.options.length === options.length && this.options.every((option, index) => option.login === options[index].login);
        this.options = options;
        if (!same) this.selected = 0;
        this.onPick = onPick;
        if (!this.el) {
            this.el = this.doc.createElement('div');
            this.el.className = 'alphaino-mention-menu';
            this.el.setAttribute('role', 'listbox');
            this.el.setAttribute('aria-label', t('Ask an agent'));
            this.doc.body.appendChild(this.el);
        }
        this.draw();
        this.place(anchor);
    }

    private draw(): void {
        const el = this.el;
        if (!el) return;
        el.replaceChildren();
        this.options.forEach((option, index) => {
            const item = this.doc.createElement('div');
            item.className = `alphaino-mention-item${index === this.selected ? ' is-selected' : ''}`;
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', String(index === this.selected));
            const name = this.doc.createElement('span');
            name.className = 'alphaino-mention-name';
            name.textContent = option.name || option.login;
            item.appendChild(name);
            if (option.name && option.name.toLowerCase() !== option.login) {
                const login = this.doc.createElement('span');
                login.className = 'alphaino-mention-login';
                login.textContent = `@${option.login}`;
                item.appendChild(login);
            }
            // Keep the editor's focus: pick on press, not on click.
            item.addEventListener('mousedown', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.selected = index;
                this.pick();
            });
            el.appendChild(item);
        });
    }

    private place(anchor: MentionAnchor): void {
        const el = this.el;
        if (!el) return;
        const view = this.doc.defaultView;
        const width = view?.innerWidth ?? 1024;
        const height = view?.innerHeight ?? 768;
        el.style.left = `${Math.max(4, Math.min(anchor.left, width - 220))}px`;
        const below = anchor.bottom + 4;
        const room = el.offsetHeight || 40 * this.options.length;
        el.style.top = `${below + room > height - 4 && anchor.top - room - 4 > 4 ? anchor.top - room - 4 : below}px`;
    }

    /** ↑ / ↓: true when the menu took the key. */
    move(step: number): boolean {
        if (!this.el || !this.options.length) return false;
        this.selected = (this.selected + step + this.options.length) % this.options.length;
        this.draw();
        return true;
    }

    /** Enter / Tab: true when the menu took the key. */
    pick(): boolean {
        if (!this.el || !this.options.length) return false;
        const option = this.options[this.selected];
        const onPick = this.onPick;
        this.close();
        onPick?.(option);
        return true;
    }

    /** Escape (and blur): true when there was a menu to close. */
    close(): boolean {
        if (!this.el) return false;
        this.el.remove();
        this.el = null;
        this.options = [];
        this.onPick = null;
        return true;
    }
}
