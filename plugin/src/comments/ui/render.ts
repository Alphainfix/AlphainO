/**
 * A comment's Markdown (and math) drawn by Obsidian's own renderer, as Orbit
 * Comments draws it (comment-render.js): rendered off-DOM, and only the newest
 * finished render is shown. Obsidian's renderer cannot be cancelled, so a
 * superseded render's resources are released at once and again when it ends.
 *
 * Links and tags behave as they do in a note's Reading view: Obsidian's
 * renderer only draws them (its views add the clicks themselves), so a click
 * on a note link opens it (a new tab with the platform modifier or the middle
 * button), pointing at one shows the page preview, and a click on a tag
 * searches for it.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { Component, Keymap, MarkdownRenderer, type App } from 'obsidian';
import { t } from '../../i18n';

export interface LiveMarkdown {
    update(text: string): Promise<boolean>;
    dispose(): void;
}

type SourcePath = string | (() => string);

/** The note each rendered target's links resolve against (the newest render's). */
const linkSources = new WeakMap<HTMLElement, SourcePath>();

const pathOf = (source: SourcePath | undefined) => {
    try {
        return (typeof source === 'function' ? source() : source) || '';
    } catch {
        return '';
    }
};

/** Clicks and hovers on the links and tags drawn in `target`, once per element. */
function followLinks(app: App, target: HTMLElement, sourcePath: SourcePath): void {
    const known = linkSources.has(target);
    linkSources.set(target, sourcePath);
    if (known) return;
    const source = () => pathOf(linkSources.get(target));
    const inside = (event: Event, selector: string): HTMLElement | null => {
        const found = (event.target as Element | null)?.closest?.(selector) as HTMLElement | null | undefined;
        return found && target.contains(found) ? found : null;
    };
    const linktext = (link: HTMLElement) => link.getAttribute('data-href') ?? link.getAttribute('href') ?? '';
    // One parent for the page previews shown from this text, so pointing at the same link again keeps its preview.
    const hoverParent = { hoverPopover: null };
    const open = (event: MouseEvent) => {
        if (event.button !== 0 && event.button !== 1) return;
        const link = inside(event, 'a.internal-link');
        const text = link ? linktext(link) : '';
        if (!text) return;
        event.preventDefault();
        void app.workspace.openLinkText(text, source(), Keymap.isModEvent(event));
    };
    target.addEventListener('click', open);
    target.addEventListener('auxclick', open);
    target.addEventListener('mouseover', (event) => {
        const link = inside(event, 'a.internal-link');
        if (!link) return;
        app.workspace.trigger('hover-link', { event, source: 'preview', hoverParent, targetEl: link, linktext: linktext(link), sourcePath: source() });
    });
    target.addEventListener('click', (event) => {
        if (event.button !== 0) return;
        const tag = inside(event, 'a.tag');
        if (!tag) return;
        event.preventDefault();
        // Obsidian's Search (a core plugin, so not in the public API), as a tag in a note opens it.
        const internal = (app as unknown as { internalPlugins?: { getEnabledPluginById?(id: string): { openGlobalSearch?(query: string): void } | null } }).internalPlugins;
        internal?.getEnabledPluginById?.('global-search')?.openGlobalSearch?.(`tag:${tag.textContent ?? ''}`);
    });
}

export function liveMarkdown(app: App, owner: Component, target: HTMLElement, sourcePath: SourcePath = ''): LiveMarkdown {
    let current: { component: Component; target: HTMLElement } | null = null;
    let alive = true;
    followLinks(app, target, sourcePath);
    const release = (job: { component: Component; target: HTMLElement } | null) => {
        if (!job) return;
        owner.removeChild(job.component);
        job.target.replaceChildren();
    };
    async function update(text: string): Promise<boolean> {
        if (!alive) return false;
        release(current);
        const job = { component: new Component(), target: target.ownerDocument.createElement('div') };
        job.target.className = 'alphaino-comment-render markdown-rendered';
        current = job;
        owner.addChild(job.component);
        target.setAttribute('aria-busy', 'true');
        try {
            await MarkdownRenderer.render(app, text || '', job.target, pathOf(sourcePath), job.component);
            if (!alive || current !== job) {
                release(job);
                return false;
            }
            target.replaceChildren(job.target);
            return true;
        } catch {
            if (alive && current === job) target.textContent = t('Preview unavailable. Your text is kept.');
            release(job);
            return false;
        } finally {
            if (alive && current === job) target.setAttribute('aria-busy', 'false');
        }
    }
    function dispose(): void {
        if (!alive) return;
        alive = false;
        release(current);
        current = null;
    }
    owner.register(dispose);
    return { update, dispose };
}
