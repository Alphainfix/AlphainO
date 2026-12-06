/**
 * Small DOM helpers shared by the comment surfaces (threads, margin notes,
 * the floating card, the selection pill), ported from Orbit Comments, which
 * builds these views without a framework. Interface text goes through `t`;
 * what people wrote never does.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { setIcon } from 'obsidian';
import { isChinese, t, type TranslationVars } from '../../i18n';

/** A child element with a class and (translated) text. */
export function node<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className = '', text?: string, vars?: TranslationVars): HTMLElementTagNameMap[K] {
    const el = parent.ownerDocument.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = t(text, vars);
    parent.appendChild(el);
    return el;
}

/** Icon-only controls are named by aria-label, which Obsidian shows as their tooltip. */
export function named<T extends HTMLElement>(el: T, label: string): T {
    el.setAttribute('aria-label', label);
    return el;
}

export function icon(el: HTMLElement, name: string): void {
    try {
        setIcon(el, name);
    } catch {
        // A host without icons keeps the label.
    }
}

/** A small icon button named by its (translated) label. */
export function iconButton(parent: HTMLElement, iconName: string, label: string, callback: ((event: MouseEvent) => void) | null, className = ''): HTMLButtonElement {
    const el = node(parent, 'button', `alphaino-ui-icon-btn mod-small ${className}`.trim());
    el.type = 'button';
    named(el, t(label));
    icon(el, iconName);
    if (callback) {
        el.addEventListener('click', (event) => {
            event.preventDefault();
            callback(event);
        });
    }
    return el;
}

/** A text button (Orbit's orbit-ui-btn) with a translated label. */
export function textButton(parent: HTMLElement, label: string, className: string, callback?: (event: MouseEvent) => void): HTMLButtonElement {
    const el = kitButton(parent, { label: t(label), onClick: callback });
    for (const name of className.split(/\s+/).filter(Boolean)) el.classList.add(name);
    return el;
}

// ---------------------------------------------------------------------------
// Orbit's UI kit (orbit-core/ui/ui-kit.js): buttons, icon buttons and the
// segmented control, with the same structure and modifier classes.
// ---------------------------------------------------------------------------

export type KitVariant = 'primary' | 'soft' | 'quiet' | 'danger' | 'link';

function glyph(parent: HTMLElement, name: string | undefined, className = ''): void {
    if (!name) return;
    const holder = parent.ownerDocument.createElement('span');
    icon(holder, name);
    const svg = holder.querySelector('svg');
    if (!svg) return;
    if (className) svg.classList.add(className);
    svg.setAttribute('aria-hidden', 'true');
    parent.appendChild(svg);
}

/** `alphaino-ui-btn` with `mod-<variant>`, `mod-<size>`, an icon and a label span (`alphaino-ui-btn-label`). Labels are passed translated. */
export function kitButton(
    parent: HTMLElement,
    options: { label?: string; icon?: string; trailingIcon?: string; variant?: KitVariant | string; size?: 'small' | 'large'; onClick?: (event: MouseEvent) => void; tooltip?: string; disabled?: boolean; pressed?: boolean },
): HTMLButtonElement {
    const el = parent.ownerDocument.createElement('button');
    el.className = 'alphaino-ui-btn';
    el.type = 'button';
    for (const name of String(options.variant ?? '').split(/\s+/)) if (['primary', 'soft', 'quiet', 'danger', 'link'].includes(name)) el.classList.add(`mod-${name}`);
    if (options.size) el.classList.add(`mod-${options.size}`);
    glyph(el, options.icon);
    if (options.label) {
        const label = parent.ownerDocument.createElement('span');
        label.className = 'alphaino-ui-btn-label';
        label.textContent = options.label;
        el.appendChild(label);
    } else if (!options.trailingIcon) {
        el.classList.add('mod-icon');
    }
    if (options.trailingIcon) glyph(el, options.trailingIcon, 'alphaino-ui-btn-trail');
    if (options.tooltip) el.setAttribute('aria-label', options.tooltip);
    if (options.pressed !== undefined) el.setAttribute('aria-pressed', String(Boolean(options.pressed)));
    el.disabled = Boolean(options.disabled);
    if (options.onClick) el.addEventListener('click', options.onClick);
    parent.appendChild(el);
    return el;
}

/** Change a kit button's label (its label span), keeping the icon. */
export function setButtonLabel(button: HTMLElement, text: string): void {
    let label = button.querySelector<HTMLElement>('.alphaino-ui-btn-label');
    if (!label) {
        label = button.ownerDocument.createElement('span');
        label.className = 'alphaino-ui-btn-label';
        button.appendChild(label);
    }
    if (label.textContent !== text) label.textContent = text;
    button.classList.remove('mod-icon');
}

/** A segmented control (`alphaino-ui-segmented`, radio buttons with a sliding thumb). */
export function segmented(
    parent: HTMLElement,
    options: { options: Array<{ id: string; label: string }>; value: string; label?: string; onChange?: (id: string) => void },
): { el: HTMLElement; set(id: string): void; relabel(labels: Record<string, string>): void } {
    const root = node(parent, 'div', 'alphaino-ui-segmented');
    root.setAttribute('role', 'radiogroup');
    if (options.label) root.setAttribute('aria-label', options.label);
    const items = new Map<string, HTMLButtonElement>();
    let current = '';
    const win = root.ownerDocument.defaultView ?? window;
    const place = () => {
        win.requestAnimationFrame(() => {
            const item = items.get(current);
            if (!root.isConnected || !item?.offsetWidth) {
                root.classList.remove('has-thumb');
                return;
            }
            root.style.setProperty('--alphaino-ui-thumb-x', `${item.offsetLeft}px`);
            root.style.setProperty('--alphaino-ui-thumb-w', `${item.offsetWidth}px`);
            root.classList.add('has-thumb');
        });
    };
    const set = (id: string) => {
        current = id;
        for (const [key, item] of items) {
            const on = key === id;
            item.classList.toggle('is-active', on);
            item.setAttribute('aria-checked', String(on));
            item.tabIndex = on ? 0 : -1;
        }
        place();
    };
    for (const option of options.options) {
        const item = node(root, 'button');
        item.type = 'button';
        item.dataset.id = option.id;
        item.setAttribute('role', 'radio');
        const label = node(item, 'span', 'alphaino-ui-segmented-label');
        label.textContent = option.label;
        item.addEventListener('click', () => {
            if (option.id === current) return;
            set(option.id);
            options.onChange?.(option.id);
        });
        items.set(option.id, item);
    }
    root.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const ids = [...items.keys()];
        const next = ids[(ids.indexOf(current) + (event.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
        event.preventDefault();
        set(next);
        items.get(next)?.focus();
        options.onChange?.(next);
    });
    set(options.value);
    return {
        el: root,
        set: (id: string) => {
            if (id !== current) set(id);
        },
        relabel: (labels: Record<string, string>) => {
            for (const [id, item] of items) {
                const span = item.querySelector('.alphaino-ui-segmented-label');
                if (span && labels[id] !== undefined && span.textContent !== labels[id]) span.textContent = labels[id];
            }
            place();
        },
    };
}

export function language(): string {
    return isChinese() ? 'zh-CN' : 'en';
}

/** "Just now", "3 minutes ago", "yesterday"… (Orbit's relativeTime). */
export function relativeTime(at: string, now = Date.now()): string {
    const time = Date.parse(at || '');
    if (!Number.isFinite(time)) return '';
    const seconds = Math.round((time - now) / 1000);
    const size = Math.abs(seconds);
    if (size < 45) return t('Just now');
    const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
        ['year', 31536000],
        ['month', 2592000],
        ['week', 604800],
        ['day', 86400],
        ['hour', 3600],
    ];
    const [unit, span] = steps.find(([, step]) => size >= step) ?? ['minute', 60];
    try {
        return new Intl.RelativeTimeFormat(language(), { numeric: 'auto' }).format(Math.round(seconds / span), unit);
    } catch {
        return new Date(time).toLocaleString();
    }
}

/** A time element with the full date as its tooltip. */
export function timeNode(parent: HTMLElement, at: string, className: string): HTMLTimeElement {
    const time = node(parent, 'time', className);
    time.dateTime = at;
    time.textContent = relativeTime(at);
    if (Number.isFinite(Date.parse(at))) time.title = new Date(at).toLocaleString(language());
    return time;
}

/** One plain line from Markdown for summaries: no syntax, links reduced to their text. */
export function excerpt(text: string, limit = 140): string {
    return String(text || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2')
        .replace(/\[\[([^\]]*)\]\]/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]+>/g, '')
        .replace(/[*_~`>#$]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, limit);
}

// ---------------------------------------------------------------------------
// People. Orbit draws each member as a coloured circle with initials; here
// there are three: the user, AlphainO and Claude.
// ---------------------------------------------------------------------------

/** Orbit's curated hues (person-style.js), one per author, so neighbours contrast. */
const HUES: Record<string, number> = { user: 212, alphaino: 280, claude: 28 };

function hashHue(login: string): number {
    let hue = 0;
    for (const char of login.toLowerCase()) hue = (hue * 31 + char.charCodeAt(0)) % 360;
    return hue;
}

/** The colour of an author (`--alphaino-person-hue`). */
export function personHue(actor: string): number {
    return HUES[actor] ?? hashHue(actor);
}

let agentName: ((login: string) => string | null) | null = null;

/** Names of the agents set up here (Settings → Agents), for the replies they write. */
export function setAgentNameSource(next: ((login: string) => string | null) | null): void {
    agentName = next;
}

/** An author's name as the interface shows it. */
export function personLabel(actor: string): string {
    if (actor === 'user') return t('You');
    if (actor === 'alphaino') return 'AlphainO';
    if (actor === 'claude') return 'Claude';
    let named: string | null = null;
    try {
        named = actor && agentName ? agentName(actor) : null;
    } catch {
        named = null;
    }
    if (named) return named;
    return actor ? `@${actor}` : t('Unknown');
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Orbit's avatar text: the first CJK character, else up to two initials. */
export function personInitials(label: string): string {
    const name = String(label || '').normalize('NFC');
    const first = [...name].find((char) => /[\p{L}\p{N}]/u.test(char));
    if (!first) return '?';
    if (CJK.test(first)) return first;
    const words = name.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
    const letters = words.length > 1 ? words.slice(0, 2).map((word) => [...word][0]) : [...words[0]].filter((char) => /[\p{L}\p{N}]/u.test(char)).slice(0, 2);
    return letters.join('').toUpperCase();
}

/** An author's avatar: a circle in their colour; AlphainO's shows its panda. */
export function renderPerson(parent: HTMLElement, actor: string): HTMLElement {
    const el = parent.ownerDocument.createElement('span');
    const label = personLabel(actor);
    const initials = personInitials(label);
    el.className = `alphaino-person${CJK.test(initials) ? ' alphaino-person-cjk' : ''}`;
    el.style.setProperty('--alphaino-person-hue', String(personHue(actor)));
    if (actor === 'alphaino') {
        el.classList.add('alphaino-person-icon');
        icon(el, 'alphaino-panda');
    } else {
        el.textContent = initials;
    }
    el.dataset.initials = initials;
    el.title = label;
    el.setAttribute('aria-label', label);
    parent.appendChild(el);
    return el;
}

/** The platform's way of writing Mod+Enter, shown beside Send. */
export function submitShortcut(): string {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    const mac = /Mac|iPhone|iPad/.test(nav?.platform ?? '') || /Mac OS X/.test(nav?.userAgent ?? '');
    return mac ? '⌘ ↵' : 'Ctrl ↵';
}

/** A short flash on an element, scrolled into view (Orbit's flashElement). */
export function flashElement(el: HTMLElement | null | undefined, block: ScrollLogicalPosition = 'nearest'): void {
    if (!el || !el.isConnected) return;
    try {
        el.scrollIntoView({ block, behavior: 'smooth' });
    } catch {
        // Detached.
    }
    el.classList.remove('alphaino-flash');
    // Restart the animation.
    void el.offsetWidth;
    el.classList.add('alphaino-flash');
    window.setTimeout(() => el.classList.remove('alphaino-flash'), 1700);
}
