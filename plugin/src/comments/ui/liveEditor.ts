/**
 * The comment composer: Obsidian's own Live Preview editor, embedded (the
 * approach of the Kanban plugin, which Orbit Comments follows in
 * live-editor.js), so formulas, lists, code and links render as they are
 * typed. Every internal step is feature-detected; without it the composer is
 * a growing text box with a rendered preview under it.
 *
 * Mod+Enter submits and Escape cancels, unless a popup inside the editor
 * (a link suggestion) used the Escape first.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { Component, Scope, type App } from 'obsidian';
import { EditorView, keymap, placeholder as placeholderExtension } from '@codemirror/view';
import { Prec, type Extension } from '@codemirror/state';
import { liveMarkdown } from './render';
import { MentionMenu, matchingOptions, mentionOptions, mentionQueryAt, type MentionOption } from './mentions';

const PREVIEW_DELAY = 150;

export interface LiveEditorOptions {
    owner: Component;
    value?: string;
    placeholder?: string;
    sourcePath?: string | (() => string);
    className?: string;
    onChange?: (text: string) => void;
    onSubmit?: () => void;
    onEscape?: () => void;
    /** CSS lengths: the editor grows with its text up to maxHeight, then scrolls. */
    maxHeight?: string;
    minHeight?: string;
    /** false: always the fallback text box. */
    native?: boolean;
}

export interface LiveEditor {
    el: HTMLElement;
    native: boolean;
    focus(): void;
    getValue(): string;
    setValue(text: string): void;
    refreshPreview(): void;
    layout(): void;
    hasFocus(): boolean;
    readonly composing: boolean;
    disabled: boolean;
    destroy(): void;
}

type EditorClass = new (app: App, container: HTMLElement, owner: unknown) => {
    cm?: EditorView;
    editor?: unknown;
    sourceMode?: boolean;
    set(text: string, clear?: boolean): void;
    focus(): void;
    destroy(): void;
    onUpdate(update: { docChanged?: boolean }, changed: boolean): void;
    buildLocalExtensions(): Extension[];
    onunload(): void;
};

const editorClasses = new WeakMap<App, EditorClass | null>();
const pathOf = (sourcePath: LiveEditorOptions['sourcePath']) => {
    try {
        return (typeof sourcePath === 'function' ? sourcePath() : sourcePath) || '';
    } catch {
        return '';
    }
};

/**
 * Obsidian's reusable MarkdownEditor class: the grandparent prototype of a
 * Markdown embed's edit mode. Cached per app; null means "use the fallback".
 */
function markdownEditorClass(app: App): EditorClass | null {
    if (editorClasses.has(app)) return editorClasses.get(app) ?? null;
    let found: EditorClass | null = null;
    let probe: { load?(): void; unload?(): void; editable?: boolean; showEditor?(): void; editMode?: object } | null = null;
    try {
        const registry = (app as unknown as { embedRegistry?: { embedByExtension?: Record<string, unknown> } }).embedRegistry;
        const create = registry?.embedByExtension?.md as ((context: unknown, file: unknown, subpath: string) => typeof probe) | undefined;
        const doc = app.workspace?.containerEl?.ownerDocument ?? document;
        if (typeof create === 'function') {
            probe = create({ app, containerEl: doc.createElement('div'), state: {} }, null, '');
            probe?.load?.();
            if (probe) probe.editable = true;
            probe?.showEditor?.();
            const mode = probe?.editMode;
            const base = mode ? Object.getPrototypeOf(Object.getPrototypeOf(mode)) : null;
            const candidate = base?.constructor as EditorClass | undefined;
            if (typeof candidate === 'function' && ['set', 'buildLocalExtensions', 'destroy'].every((name) => typeof (candidate.prototype as Record<string, unknown>)?.[name] === 'function')) {
                found = candidate;
            }
        }
    } catch {
        found = null;
    }
    try {
        probe?.unload?.();
    } catch {
        // The detached probe holds no visible state.
    }
    editorClasses.set(app, found);
    return found;
}

/** While the editor has focus, Mod+Enter and Escape reach it instead of Obsidian's hotkeys. Returns the release. */
function keyScope(app: App, el: HTMLElement): () => void {
    const keymapHost = (app as unknown as { keymap?: { pushScope?(scope: Scope): void; popScope?(scope: Scope): void } }).keymap;
    if (typeof keymapHost?.pushScope !== 'function') return () => {};
    let scope: Scope;
    let pushed = false;
    try {
        scope = new Scope(app.scope);
        scope.register(['Mod'], 'Enter', () => true);
        scope.register([], 'Escape', () => true);
    } catch {
        return () => {};
    }
    const pop = () => {
        if (!pushed) return;
        pushed = false;
        try {
            keymapHost.popScope?.(scope);
        } catch {
            // Already removed.
        }
    };
    el.addEventListener('focusin', () => {
        if (pushed) return;
        try {
            keymapHost.pushScope?.(scope);
            pushed = true;
        } catch {
            // Keep the defaults.
        }
    });
    el.addEventListener('focusout', (event) => {
        if (!event.relatedTarget || !el.contains(event.relatedTarget as Node)) pop();
    });
    return pop;
}

function container(parent: HTMLElement, options: LiveEditorOptions, kind: string): HTMLElement {
    const el = parent.ownerDocument.createElement('div');
    el.className = `alphaino-live-editor ${kind} ${options.className ?? ''}`.trim();
    if (options.maxHeight) el.style.setProperty('--alphaino-live-editor-max', options.maxHeight);
    if (options.minHeight) el.style.setProperty('--alphaino-live-editor-min', options.minHeight);
    parent.appendChild(el);
    return el;
}

/** Whether a popup inside the editor already took the last Escape (the link suggestion handles it first). */
function watchEscape(el: HTMLElement): () => boolean {
    let used = false;
    el.addEventListener(
        'keydown',
        (event) => {
            if (event.key === 'Escape') used = event.defaultPrevented;
        },
        true,
    );
    return () => {
        const value = used;
        used = false;
        return value;
    };
}

function nativeEditor(app: App, parent: HTMLElement, options: LiveEditorOptions, Base: EditorClass): LiveEditor {
    const el = container(parent, options, 'is-native');
    let silent = false;
    let finished = false;
    let editor: InstanceType<EditorClass> | null = null;
    let popScope = () => {};
    let savedEditor: unknown = null;
    const owner = {
        app,
        alphainoLiveEditor: true,
        file: null,
        getMode: () => 'source',
        onMarkdownScroll() {},
        syncScroll() {},
        onMarkdownFold() {},
        applyScope() {},
        getHoverSource: () => 'editor',
        get path() {
            return pathOf(options.sourcePath);
        },
        editMode: null as unknown,
        editor: null as unknown,
    };
    const workspace = app.workspace as unknown as { activeEditor: unknown };
    // The link suggestion serves a file-less composer only while it is the workspace's active editor; the note's
    // editor gets the place back when focus leaves the composer (Orbit's newer live editor).
    const claim = () => {
        try {
            if (finished || !workspace || workspace.activeEditor === owner) return;
            const current = workspace.activeEditor as { alphainoLiveEditor?: boolean } | null;
            if (current && !current.alphainoLiveEditor) savedEditor = current;
            workspace.activeEditor = owner;
        } catch {
            // Read-only host field.
        }
    };
    const release = () => {
        try {
            if (workspace?.activeEditor === owner) {
                const restore = savedEditor && (savedEditor as { _loaded?: boolean })._loaded !== false ? savedEditor : null;
                workspace.activeEditor = restore;
            }
            savedEditor = null;
        } catch {
            // Read-only host field.
        }
    };
    const menu = new MentionMenu(el.ownerDocument);
    const syncMenu = (view: EditorView) => {
        const options = mentionOptions();
        const selection = view.state.selection.main;
        if (finished || !options.length || !view.hasFocus || view.composing || !selection.empty) {
            menu.close();
            return;
        }
        const line = view.state.doc.lineAt(selection.head);
        const found = mentionQueryAt(line.text, selection.head - line.from);
        const coords = found ? view.coordsAtPos(line.from + found.from) : null;
        if (!found || !coords) {
            menu.close();
            return;
        }
        menu.show(matchingOptions(options, found.query), coords, (option: MentionOption) => {
            const from = line.from + found.from;
            const insert = `@${option.login} `;
            view.dispatch({ changes: { from, to: view.state.selection.main.head, insert }, selection: { anchor: from + insert.length } });
            view.focus();
        });
    };
    const finish = () => {
        if (finished) return;
        finished = true;
        menu.close();
        popScope();
        release();
        try {
            editor?.destroy();
        } catch {
            // Partly built editor.
        }
        el.remove();
    };
    const escapeUsed = watchEscape(el);
    const key = (callback: (() => void) | undefined, escape = false) => (view: EditorView) => {
        if (!callback || view?.composing || (escape && escapeUsed())) return false;
        callback();
        return true;
    };
    const Live = class extends (Base as unknown as new (...args: unknown[]) => InstanceType<EditorClass>) {
        onUpdate(update: { docChanged?: boolean }, changed: boolean) {
            super.onUpdate(update, changed);
            if (update?.docChanged && this.cm?.hasFocus) claim();
            if (changed && !silent) options.onChange?.(this.cm?.state.doc.toString() ?? '');
        }
        buildLocalExtensions() {
            const extensions = super.buildLocalExtensions();
            if (options.placeholder) extensions.push(placeholderExtension(options.placeholder));
            // The @ menu takes its keys before anything else, while it is open.
            extensions.push(
                Prec.highest(
                    keymap.of([
                        { key: 'ArrowDown', run: () => menu.move(1) },
                        { key: 'ArrowUp', run: () => menu.move(-1) },
                        { key: 'Enter', run: () => menu.pick() },
                        { key: 'Tab', run: () => menu.pick() },
                        { key: 'Escape', run: () => menu.close() },
                    ]),
                ),
                EditorView.updateListener.of((update) => {
                    if (update.docChanged || update.selectionSet || update.focusChanged) syncMenu(update.view);
                }),
            );
            extensions.push(
                Prec.highest(
                    keymap.of([
                        { key: 'Mod-Enter', run: key(options.onSubmit), preventDefault: true, stopPropagation: true },
                        { key: 'Escape', run: key(options.onEscape, true), preventDefault: true, stopPropagation: true },
                    ]),
                ),
            );
            return extensions;
        }
        onunload() {
            super.onunload();
            finish();
        }
    };
    try {
        editor = new Live(app, el, owner) as InstanceType<EditorClass>;
        owner.editMode = editor;
        owner.editor = editor.editor;
        // Live Preview whatever the vault's default editing mode is.
        try {
            editor.sourceMode = false;
        } catch {
            // Keep the host default.
        }
        options.owner.addChild(editor as unknown as Component);
        silent = true;
        try {
            editor.set(options.value ?? '', true);
        } finally {
            silent = false;
        }
        popScope = keyScope(app, el);
        el.addEventListener('focusin', claim);
        el.addEventListener('focusout', (event) => {
            if (event.relatedTarget && el.contains(event.relatedTarget as Node)) return;
            release();
        });
    } catch (error) {
        try {
            if (editor) options.owner.removeChild(editor as unknown as Component);
        } catch {
            // Fall through to the clean-up.
        }
        finish();
        throw error;
    }
    const live = editor;
    return {
        el,
        native: true,
        focus() {
            try {
                live.focus();
            } catch {
                live.cm?.focus();
            }
        },
        getValue: () => live.cm?.state.doc.toString() ?? '',
        setValue(text: string) {
            silent = true;
            try {
                live.set(String(text ?? ''));
            } finally {
                silent = false;
            }
        },
        refreshPreview() {
            // Live Preview renders in place.
        },
        layout() {
            try {
                live.cm?.requestMeasure();
            } catch {
                // Detached.
            }
        },
        hasFocus: () => Boolean(live.cm?.hasFocus),
        get composing() {
            return Boolean(live.cm?.composing);
        },
        disabled: false,
        destroy() {
            if (finished) return;
            try {
                options.owner.removeChild(live as unknown as Component);
            } catch {
                // The owner already unloaded.
            }
            finish();
        },
    };
}

function fallbackEditor(app: App, parent: HTMLElement, options: LiveEditorOptions): LiveEditor {
    const doc = parent.ownerDocument;
    const el = container(parent, options, 'is-fallback');
    const input = doc.createElement('textarea');
    input.className = 'alphaino-live-editor-input';
    input.rows = 3;
    input.value = options.value ?? '';
    input.placeholder = options.placeholder ?? '';
    el.appendChild(input);
    const preview = doc.createElement('div');
    preview.className = 'alphaino-live-editor-preview markdown-rendered';
    el.appendChild(preview);
    const renderer = liveMarkdown(app, options.owner, preview, options.sourcePath ?? '');
    let timer: number | null = null;
    let lastInput = 0;
    let composing = false;
    let shown = false;
    let finished = false;
    const popScope = keyScope(app, el);
    const grow = () => {
        try {
            input.style.height = 'auto';
            const height = input.scrollHeight;
            if (Number.isFinite(height) && height > 0) input.style.height = `${height + 2}px`;
        } catch {
            // No layout.
        }
    };
    function render() {
        if (finished) return;
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
        const text = input.value;
        const visible = Boolean(text.trim());
        preview.hidden = !visible;
        if (!visible && !shown) return;
        shown = visible;
        void renderer.update(visible ? text : '');
    }
    function schedule() {
        const now = Date.now();
        if (timer === null && now - lastInput >= PREVIEW_DELAY) {
            lastInput = now;
            render();
            return;
        }
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
            timer = null;
            lastInput = Date.now();
            render();
        }, PREVIEW_DELAY);
    }
    input.addEventListener('input', () => {
        grow();
        options.onChange?.(input.value);
        schedule();
    });
    const menu = new MentionMenu(doc);
    const syncMenu = () => {
        const options = mentionOptions();
        const caret = input.selectionStart ?? 0;
        const found = !finished && !composing && options.length && doc.activeElement === input && caret === input.selectionEnd ? mentionQueryAt(input.value, caret) : null;
        if (!found) {
            menu.close();
            return;
        }
        const rect = input.getBoundingClientRect();
        menu.show(matchingOptions(options, found.query), { left: rect.left + 8, top: rect.top, bottom: rect.bottom }, (option: MentionOption) => {
            input.setRangeText(`@${option.login} `, found.from, input.selectionStart ?? caret, 'end');
            input.dispatchEvent(new Event('input'));
            input.focus({ preventScroll: true });
        });
    };
    // Before the box's own keys: the @ menu's, while it is open.
    input.addEventListener('keydown', (event) => {
        if (!menu.isOpen || composing || event.isComposing || event.keyCode === 229) return;
        const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
        const took =
            event.key === 'ArrowDown' ? menu.move(1)
            : event.key === 'ArrowUp' ? menu.move(-1)
            : (event.key === 'Enter' || event.key === 'Tab') && plain ? menu.pick()
            : event.key === 'Escape' ? menu.close()
            : false;
        if (!took) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    });
    input.addEventListener('input', () => syncMenu());
    input.addEventListener('click', () => syncMenu());
    input.addEventListener('keyup', (event) => {
        if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) syncMenu();
    });
    input.addEventListener('blur', () => menu.close());
    input.addEventListener('compositionstart', () => {
        composing = true;
    });
    input.addEventListener('compositionend', () => {
        composing = false;
    });
    input.addEventListener('keydown', (event) => {
        if (composing || event.isComposing || event.keyCode === 229) return;
        const submit = event.key === 'Enter' && (event.metaKey || event.ctrlKey) && options.onSubmit;
        const escape = event.key === 'Escape' && options.onEscape && !event.defaultPrevented;
        if (!submit && !escape) return;
        event.preventDefault();
        event.stopPropagation();
        (submit ? options.onSubmit : options.onEscape)?.();
    });
    preview.hidden = true;
    grow();
    if (input.value.trim()) render();
    return {
        el,
        native: false,
        focus() {
            input.focus({ preventScroll: true });
        },
        getValue: () => input.value,
        setValue(text: string) {
            input.value = String(text ?? '');
            grow();
            render();
        },
        refreshPreview: render,
        layout: grow,
        hasFocus: () => doc.activeElement === input,
        get composing() {
            return composing;
        },
        disabled: false,
        destroy() {
            if (finished) return;
            finished = true;
            menu.close();
            if (timer !== null) window.clearTimeout(timer);
            renderer.dispose();
            popScope();
            el.remove();
        },
    };
}

/**
 * A composer in `parent`, disposed with `options.owner` (a loaded Component).
 */
export function createLiveEditor(app: App, parent: HTMLElement, options: LiveEditorOptions): LiveEditor {
    const Base = options.native === false ? null : markdownEditorClass(app);
    let editor: LiveEditor | null = null;
    if (Base) {
        try {
            editor = nativeEditor(app, parent, options, Base);
        } catch {
            editor = null;
        }
    }
    const made = editor ?? fallbackEditor(app, parent, options);
    // A disabled editor keeps its text visible but takes no input (a save in progress).
    let disabled = false;
    Object.defineProperty(made, 'disabled', {
        configurable: true,
        get: () => disabled,
        set: (next: boolean) => {
            disabled = Boolean(next);
            made.el.classList.toggle('is-disabled', disabled);
            (made.el as HTMLElement & { inert: boolean }).inert = disabled;
            if (!made.native) {
                const input = made.el.querySelector('textarea');
                if (input) input.disabled = disabled;
            }
        },
    });
    options.owner.register(() => made.destroy());
    return made;
}
