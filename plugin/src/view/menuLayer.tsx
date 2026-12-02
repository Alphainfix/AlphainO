import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { withoutTitleTooltips } from './noTitles';

/**
 * AlphainZ's pop-up menus (ContextMenu, SearchMenu), drawn in the window's body as Obsidian draws its own.
 *
 * They are `position: fixed` at window coordinates (the button's corner, where the "@" was typed), which is right
 * in Zotero. In Obsidian every workspace leaf has `contain: strict`, so a fixed element inside one is placed
 * against the leaf instead: in the right sidebar a menu landed past the window's right edge, out of sight, and
 * one that takes focus (an answer's More menu) had the browser scroll the whole leaf to show it, which left the
 * panel blank behind the menu. In the body they are placed against the window and float over every pane.
 *
 * The bundler puts LayerContextMenu.tsx and LayerSearchMenu.tsx in place of the shared modules everywhere
 * (`menusInBody` in esbuild.config.mjs, as NoTooltip.tsx for the shared Tooltip), so MenuButton and every other
 * shared user gets them too. The layer carries `alphainz-root`, the class the shared sheets are scoped to, so a
 * menu looks as it did in place (styles/alphaino.css: `.alphaino-menu-layer`), and like AlphainO's views it shows
 * no hover tooltips (noTitles.ts; `--no-tooltip` comes with the class).
 */
export function inMenuLayer(menu: React.ReactNode): React.ReactPortal {
    // The window the menu was opened from: a pop-out window has its own body.
    const doc = typeof activeDocument !== 'undefined' ? activeDocument : document;
    return createPortal(<MenuLayer>{menu}</MenuLayer>, doc.body);
}

function MenuLayer({ children }: { children: React.ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => (ref.current ? withoutTitleTooltips(ref.current) : undefined), []);
    return (
        <div ref={ref} className="alphainz-root alphaino-menu-layer">
            {children}
        </div>
    );
}
