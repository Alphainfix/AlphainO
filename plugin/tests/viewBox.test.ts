import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// What keeps the chat still in Obsidian's sidebar (checked 11-28 in a separate Obsidian: before these, a scroll bar
// flashed on the whole view while an answer's status line showed, and an answer's More menu left the panel blank).
const css = readFileSync(new URL('../styles/alphaino.css', import.meta.url), 'utf8');
const build = readFileSync(new URL('../esbuild.config.mjs', import.meta.url), 'utf8');

/** The declarations of the rule whose selector list is exactly `selector`. */
function ruleFor(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css.replace(/\/\*[\s\S]*?\*\//g, ''));
    return match?.[1] ?? '';
}

describe('the chat view in its leaf', () => {
    it('never scrolls as a whole: overflow clip, important (Obsidian sets auto on a sidebar view by a longer selector)', () => {
        const rule = ruleFor('.alphaino-view');
        expect(rule).toMatch(/overflow:\s*clip\s*!important/);
        expect(rule).toMatch(/overflow:\s*hidden\s*!important[\s\S]*overflow:\s*clip\s*!important/);
    });

    it('keeps what is placed absolutely inside the conversation in it (the status line’s live region)', () => {
        expect(ruleFor('.alphaino-messages')).toMatch(/position:\s*relative/);
    });

    it('draws menus in a layer with no box of its own and an opaque background', () => {
        const rule = ruleFor('.alphaino-menu-layer');
        expect(rule).toMatch(/display:\s*contents/);
        expect(rule).toMatch(/--material-mix-quarternary:\s*var\(--menu-background/);
    });

    it('has every shared ContextMenu and SearchMenu replaced by the layered ones in the bundle', () => {
        expect(build).toMatch(/plugins:\s*\[[^\]]*menusInBody/);
        expect(build).toContain('LayerContextMenu.tsx');
        expect(build).toContain('LayerSearchMenu.tsx');
    });
});
