// End-to-end smoke test: loads the built plugin (build/main.js, copied to a .cjs file) against a
// stand-in Obsidian in jsdom, with a fake OpenAI-compatible model server, and checks the chat end to end:
// streaming, saving, titles, chips, context, selection, comments, edit & resend, outline and history.
//
//   npm run smoke   (builds, copies build/main.js to build/main.cjs and runs this file on it)
//
// DUMP_END / DUMP_COMPOSER / DUMP_OUTLINE / DUMP_HISTORY / DUMP_COMMENTS=<file> write the view's HTML for a visual check.
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const REPO = path.resolve(__dirname, '..', '..');
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
const w = dom.window;
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLTextAreaElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(globalThis, key, { value: key === 'window' ? w : w[key], configurable: true, writable: true });
}
w.HTMLElement.prototype.empty = function () { this.replaceChildren(); };
w.HTMLElement.prototype.addClass = function (c) { this.classList.add(c); };
w.HTMLElement.prototype.toggleClass = function (c, on) { this.classList.toggle(c, on); };
w.HTMLElement.prototype.isShown = function () { return true; };
// Obsidian's element helpers, as far as the dialogs use them.
w.HTMLElement.prototype.setText = function (text) { this.textContent = text; };
w.HTMLElement.prototype.createEl = function (tag, options = {}) {
    const el = w.document.createElement(tag);
    if (options.text) el.textContent = options.text;
    if (options.cls) el.className = options.cls;
    this.appendChild(el);
    return el;
};
w.HTMLElement.prototype.createDiv = function (options = {}) { return this.createEl('div', options); };
Object.defineProperty(w.Node.prototype, 'doc', { get() { return this.ownerDocument; } });
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
w.confirm = () => true;
w.HTMLElement.prototype.scrollTo = function (o) { this.scrollTop = (o && o.top) || 0; };
w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const calls = [];

const icons = new Map();
// A few of Obsidian's built-in (Lucide) icons, so a dumped view shows them where they sit.
const LUCIDE = {
    'trash-2': '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
    'more-horizontal': '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    'message-square-plus': '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="9" x2="15" y1="10" y2="10"/><line x1="12" x2="12" y1="7" y2="13"/>',
};
// Enough of Obsidian's Component for the comment threads: children load and unload with their owner.
class Component {
    constructor() { this._children = []; this._cleanups = []; this._loaded = false; }
    load() { if (this._loaded) return; this._loaded = true; this.onload?.(); for (const child of this._children) child.load(); }
    unload() { if (!this._loaded) return; this._loaded = false; for (const child of this._children.splice(0)) child.unload(); for (const cleanup of this._cleanups.splice(0)) { try { cleanup(); } catch {} } this.onunload?.(); }
    addChild(child) { this._children.push(child); if (this._loaded) child.load(); return child; }
    removeChild(child) { const at = this._children.indexOf(child); if (at >= 0) this._children.splice(at, 1); child.unload(); return child; }
    register(cleanup) { this._cleanups.push(cleanup); }
    registerEvent() {} registerDomEvent() {} registerInterval(id) { this._cleanups.push(() => w.clearInterval(id)); return id; }
}
// Menus record their items, so a check can choose one by its title.
const menus = [];
const views = {};
const settingTabs = [];
const obsidian = {
    apiVersion: '1.15.1',
    getLanguage: () => process.env.LANG_UI || 'en',
    normalizePath: (p) => p.replace(/\/+/g, '/').replace(/^\/|\/$/g, ''),
    addIcon: (id, svg) => {
        calls.push(['addIcon', id]);
        icons.set(id, svg);
    },
    // As Obsidian draws an icon added with addIcon: its content in a 0 0 100 100 box.
    setIcon: (el, name) => {
        el.dataset.icon = name;
        const svg = icons.get(name);
        if (svg) el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" class="svg-icon" width="24" height="24">${svg}</svg>`;
        else if (LUCIDE[name]) el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" class="svg-icon lucide-${name}" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${LUCIDE[name]}</svg>`;
    },
    Component,
    Keymap: { isModEvent: () => false },
    Platform: { isDesktop: true, isDesktopApp: true, isMobile: false, isMacOS: true, isWin: false, isLinux: false },
    Notice: class { constructor(m) { calls.push(['notice', m]); } },
    TFolder: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    // A dialog shows in the document while open, so a check can answer it.
    Modal: class {
        constructor(app) { this.app = app; this.modalEl = w.document.createElement('div'); this.modalEl.className = 'modal'; this.titleEl = this.modalEl.appendChild(w.document.createElement('div')); this.contentEl = this.modalEl.appendChild(w.document.createElement('div')); }
        open() { w.document.body.appendChild(this.modalEl); this.onOpen(); }
        close() { if (!this.modalEl.isConnected) return; this.modalEl.remove(); this.onClose(); }
        onOpen() {} onClose() {}
    },
    FuzzySuggestModal: class { constructor(app) { this.app = app; } setPlaceholder() {} open() {} close() {} onClose() {} },
    ButtonComponent: class {}, TextComponent: class {}, ToggleComponent: class {}, DropdownComponent: class {},
    Menu: class {
        constructor() { this.items = []; menus.push(this); }
        addItem(build) {
            const item = { title: '', disabled: false, run: null };
            const api = { setTitle: (t) => { item.title = t; return api; }, setIcon: () => api, setWarning: () => api, setDisabled: (off) => { item.disabled = Boolean(off); return api; }, setChecked: () => api, setSection: () => api, onClick: (run) => { item.run = run; return api; } };
            build?.(api); this.items.push(item); return this;
        }
        addSeparator() { return this; } showAtMouseEvent() {} showAtPosition() {} hide() {}
    },
    Scope: class { constructor() {} register() {} unregister() {} },
    EditorSuggest: class { constructor(app) { this.app = app; this.context = null; } close() {} },
    MarkdownRenderChild: class extends Component { constructor(containerEl) { super(); this.containerEl = containerEl; } },
    editorInfoField: { name: 'editorInfoField' },
    prepareFuzzySearch: (q) => (text) => (text.toLowerCase().includes(q.toLowerCase()) ? { score: 1, matches: [] } : null),
    MarkdownView: class {},
    MarkdownRenderer: { render: async (app, md, el) => { el.textContent = md; } },
    Plugin: class extends Component {
        constructor(app, manifest) { super(); this._loaded = true; this.app = app; this.manifest = manifest; this._data = null; }
        async loadData() { return this._data; }
        async saveData(d) { this._data = JSON.parse(JSON.stringify(d)); }
        addRibbonIcon(icon, title) { calls.push(['ribbon', icon, title]); return w.document.createElement('div'); }
        addCommand(c) { calls.push(['command', c.id]); }
        addSettingTab(tab) { settingTabs.push(tab); }
        registerView(type, make) { views[type] = make; }
        registerEvent() {}
        registerHoverLinkSource() {}
        registerEditorExtension(ext) { calls.push(['editorExtension', !!ext]); }
        registerEditorSuggest(suggest) { calls.push(['editorSuggest', !!suggest]); globalThis.__editorSuggests = [...(globalThis.__editorSuggests || []), suggest]; }
        registerMarkdownPostProcessor() {}
        registerDomEvent() {}
        registerObsidianProtocolHandler(action, handler) { calls.push(['protocol', action]); globalThis.__protocol = handler; }
    },
    ItemView: class extends Component { constructor(leaf) { super(); this.leaf = leaf; this.app = globalThis.__app; this.contentEl = w.document.createElement('div'); w.document.body.appendChild(this.contentEl); } },
    PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = w.document.createElement('div'); } hide() {} },
    // Obsidian's setting row (name and description on the left, controls on the right), enough for the native sections.
    Setting: class {
        constructor(containerEl) {
            this.settingEl = containerEl.createDiv({ cls: 'setting-item' });
            this.infoEl = this.settingEl.createDiv({ cls: 'setting-item-info' });
            this.nameEl = this.infoEl.createDiv({ cls: 'setting-item-name' });
            this.descEl = this.infoEl.createDiv({ cls: 'setting-item-description' });
            this.controlEl = this.settingEl.createDiv({ cls: 'setting-item-control' });
        }
        setName(name) { if (typeof name === 'string') this.nameEl.textContent = name; else if (name) this.nameEl.replaceChildren(name); return this; }
        setDesc(desc) { if (typeof desc === 'string') this.descEl.textContent = desc; else if (desc) this.descEl.replaceChildren(desc); return this; }
        setHeading() { this.settingEl.classList.add('setting-item-heading'); return this; }
        setDisabled(off) { this.settingEl.classList.toggle('is-disabled', Boolean(off)); return this; }
        setClass(cls) { this.settingEl.classList.add(cls); return this; }
        then(callback) { callback(this); return this; }
        addText(callback) {
            const inputEl = this.controlEl.createEl('input');
            inputEl.type = 'text';
            const text = { inputEl, setValue(v) { inputEl.value = v ?? ''; return text; }, setPlaceholder(v) { inputEl.placeholder = v; return text; }, onChange(f) { inputEl.addEventListener('input', () => f(inputEl.value)); return text; }, setDisabled(v) { inputEl.disabled = Boolean(v); return text; } };
            callback(text);
            return this;
        }
        addToggle(callback) {
            const toggleEl = this.controlEl.createDiv({ cls: 'checkbox-container' });
            const toggle = { toggleEl, setValue(v) { toggleEl.classList.toggle('is-enabled', Boolean(v)); return toggle; }, onChange(f) { toggleEl.addEventListener('click', () => { toggleEl.classList.toggle('is-enabled'); f(toggleEl.classList.contains('is-enabled')); }); return toggle; }, setDisabled() { return toggle; }, setTooltip() { return toggle; } };
            callback(toggle);
            return this;
        }
        addSlider(callback) {
            const sliderEl = this.controlEl.createEl('input');
            sliderEl.type = 'range';
            const slider = { sliderEl, setLimits(min, max, step) { sliderEl.min = String(min); sliderEl.max = String(max); sliderEl.step = String(step); return slider; }, setValue(v) { sliderEl.value = String(v); return slider; }, setDynamicTooltip() { return slider; }, onChange(f) { sliderEl.addEventListener('input', () => f(Number(sliderEl.value))); return slider; }, setDisabled() { return slider; } };
            callback(slider);
            return this;
        }
        addExtraButton(callback) {
            const extraSettingsEl = this.controlEl.createDiv({ cls: 'clickable-icon extra-setting-button' });
            const button = { extraSettingsEl, setIcon(v) { extraSettingsEl.dataset.icon = v; return button; }, setTooltip(v) { extraSettingsEl.setAttribute('aria-label', v); return button; }, onClick(f) { extraSettingsEl.addEventListener('click', f); return button; }, setDisabled() { return button; } };
            callback(button);
            return this;
        }
        addDropdown(callback) {
            const selectEl = this.controlEl.createEl('select');
            const dropdown = { selectEl, addOption(value, label) { const option = selectEl.createEl('option'); option.value = value; option.textContent = label; return dropdown; }, setValue(v) { selectEl.value = v; return dropdown; }, getValue() { return selectEl.value; }, onChange(f) { selectEl.addEventListener('change', () => f(selectEl.value)); return dropdown; }, setDisabled(v) { selectEl.disabled = Boolean(v); return dropdown; } };
            callback(dropdown);
            return this;
        }
        addButton(callback) {
            const buttonEl = this.controlEl.createEl('button');
            const button = { buttonEl, setButtonText(v) { buttonEl.textContent = v; return button; }, setCta() { buttonEl.classList.add('mod-cta'); return button; }, setWarning() { buttonEl.classList.add('mod-warning'); return button; }, onClick(f) { buttonEl.addEventListener('click', f); return button; }, setDisabled(v) { buttonEl.disabled = Boolean(v); return button; }, setTooltip() { return button; } };
            callback(button);
            return this;
        }
    },
    SecretComponent: class {},
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'obsidian') return 'obsidian';
    if (request.startsWith('@codemirror/')) return resolve.call(this, request, rest[0], rest[1], { paths: [path.join(REPO, 'node_modules')] });
    return resolve.call(this, request, ...rest);
};
require.cache.obsidian = { id: 'obsidian', filename: 'obsidian', loaded: true, exports: obsidian };

// A fake OpenAI-compatible endpoint: streams the answer, then answers the title request.
const seen = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        const request = JSON.parse(body || '{}');
        seen.push(request);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const isMain = Array.isArray(request.tools) && request.tools.length > 0;
        const slow = JSON.stringify(request.messages?.slice(-1) ?? []).includes('SLOW');
        const cut = JSON.stringify(request.messages?.slice(-1) ?? []).includes('CUTOFF');
        // STEPS: the answer first lists the tags and folders (two tool calls), then writes.
        const lastUser = [...(request.messages ?? [])].reverse().find((m) => m.role === 'user');
        const steps = JSON.stringify(lastUser ?? {}).includes('STEPS');
        // ZWRITE: the answer calls a Zotero tool that changes the library (kept out of the chat), then answers.
        const zwrite = JSON.stringify(lastUser ?? {}).includes('ZWRITE');
        // MAKENOTE: the answer creates a note (behind the permission rules, 11-30), then says what the tool answered.
        const makeNote = JSON.stringify(lastUser ?? {}).includes('MAKENOTE');
        const afterTools = request.messages?.[request.messages.length - 1]?.role === 'tool';
        const mainCount = seen.filter((r) => Array.isArray(r.tools) && r.tools.length > 0).length;
        // THINK: a reasoning model's stream: thinking before each step (two calls, then one more), then the answer.
        const think = JSON.stringify(lastUser ?? {}).includes('THINK');
        // SKILL: the answer first loads Obsidian's Markdown skill with read_skill, then writes.
        const skillAsked = JSON.stringify(lastUser ?? {}).includes('SKILL');
        let toolsSinceUser = 0;
        for (let k = (request.messages ?? []).length - 1; k >= 0 && request.messages[k].role !== 'user'; k -= 1) if (request.messages[k].role === 'tool') toolsSinceUser += 1;
        const chunks = [];
        if (isMain && think && toolsSinceUser === 0) {
            chunks.push({ choices: [{ index: 0, delta: { reasoning_content: 'Let me read the note and search the vault.' } }] });
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_k1', type: 'function', function: { name: 'list_tags', arguments: '{}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_k2', type: 'function', function: { name: 'list_folders', arguments: '{}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else if (isMain && think && toolsSinceUser === 2) {
            chunks.push({ choices: [{ index: 0, delta: { reasoning_content: 'Let me also list the notes in Biology.' } }] });
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_k3', type: 'function', function: { name: 'list_notes', arguments: '{"folder":"Biology"}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else if (isMain && think) {
            chunks.push({ choices: [{ index: 0, delta: { reasoning_content: 'I have enough. Let me write a short answer.' } }] });
            chunks.push({ choices: [{ index: 0, delta: { content: 'Your vault has two folders, two notes and no tags.' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (String(request.messages?.[0]?.content ?? '').startsWith('Summarize the earlier part')) {
            // A long chat's summary (compaction): no tools, AlphainO's summary prompt. __slowSummary holds it back.
            const pieces = globalThis.__slowSummary ? 12 : 1;
            const words = 'Topic: bees in this vault. Key findings so far: what bees eat, and how they dance. Open questions: none yet.';
            for (let k = 0; k < pieces; k += 1) chunks.push({ choices: [{ index: 0, delta: { content: pieces === 1 ? words : k === 0 ? words : '' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (isMain && skillAsked && !afterTools) {
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name: 'read_skill', arguments: '{"name":"obsidian-markdown"}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else if (isMain && skillAsked) {
            chunks.push({ choices: [{ index: 0, delta: { content: 'A callout starts with > [!note].' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (!isMain) {
            chunks.push({ choices: [{ index: 0, delta: { content: 'Bees and nectar' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (isMain && zwrite && !afterTools) {
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_z', type: 'function', function: { name: 'zotero_create_note', arguments: '{"title":"T"}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else if (isMain && zwrite) {
            chunks.push({ choices: [{ index: 0, delta: { content: 'I cannot write to Zotero from here.' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (isMain && makeNote && !afterTools) {
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_n', type: 'function', function: { name: 'create_note', arguments: '{"title":"Pollinators","content":"Bees and hoverflies."}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else if (isMain && makeNote) {
            const said = String(request.messages[request.messages.length - 1]?.content ?? '');
            chunks.push({ choices: [{ index: 0, delta: { content: said.includes('rejected') ? 'The note was not made.' : 'The note is made.' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (steps && !afterTools) {
            chunks.push({ choices: [{ index: 0, delta: { content: 'Let me look.' } }] });
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_t', type: 'function', function: { name: 'list_tags', arguments: '{}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_f', type: 'function', function: { name: 'list_folders', arguments: '{}' } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else if (steps) {
            chunks.push({ choices: [{ index: 0, delta: { content: 'Your vault has two folders and no tags.' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (cut) {
            chunks.push({ choices: [{ index: 0, delta: { content: 'This answer runs out of' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] });
        } else if (slow) {
            for (let n = 0; n < 60; n += 1) chunks.push({ choices: [{ index: 0, delta: { content: `word${n} ` } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        } else if (mainCount === 1) {
            for (const piece of ['Bees eat ', '**nectar** ', 'and pollen.']) chunks.push({ choices: [{ index: 0, delta: { content: piece } }] });
            const args = JSON.stringify({ suggestions: [{ text: 'More about pollen', query: 'Tell me about pollen' }] });
            chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'return_suggestions', arguments: args } }] } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else {
            chunks.push({ choices: [{ index: 0, delta: { content: 'Pollen is protein.' } }] });
            chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        }
        let i = 0;
        const tick = setInterval(() => {
            if (i < chunks.length) {
                res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`);
            } else {
                res.write('data: [DONE]\n\n');
                res.end();
                clearInterval(tick);
            }
        }, slow ? 40 : globalThis.__slowSummary && String(request.messages?.[0]?.content ?? '').startsWith('Summarize') ? 100 : 15);
        res.on('close', () => clearInterval(tick));
    });
});

// A stand-in for AlphainZ's MCP server in Zotero, so the smoke test never reaches the real Zotero on 23119: one tool
// that reads, one that writes (create_note, which AlphainO must not offer).
const zoteroCalls = [];
const zoteroServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        const rpc = JSON.parse(body || '{}');
        zoteroCalls.push(rpc);
        const reply = (result) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
        };
        if (req.url !== '/alphainz/mcp') {
            res.writeHead(404);
            res.end('No endpoint found');
        } else if (rpc.method === 'tools/list') {
            reply({
                tools: [
                    { name: 'search_by_topic', description: 'Search the library by topic.', inputSchema: { type: 'object', properties: { topic_query: { type: 'string' } }, required: ['topic_query'] }, annotations: { readOnlyHint: true } },
                    { name: 'create_note', description: 'Create a note in the library.', inputSchema: { type: 'object', properties: { title: { type: 'string' } } }, annotations: { readOnlyHint: false } },
                ],
            });
        } else {
            reply({ content: [{ type: 'text', text: '[]' }] });
        }
    });
});

// An agent's inbox (wechat-clawbot's protocol, /plugins/clawbot/inbox): keeps what it is given, answers with its state.
const inboxCalls = [];
const inboxItems = new Map();
const inboxServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        const url = new URL(req.url, 'http://inbox');
        inboxCalls.push({ method: req.method, path: url.pathname, ids: url.searchParams.get('ids'), auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
        res.setHeader('content-type', 'application/json');
        if (req.headers.authorization !== 'Bearer smoke-token') {
            res.statusCode = 401;
            return res.end(JSON.stringify({ ok: false, error: 'token' }));
        }
        if (req.method === 'POST') {
            const post = JSON.parse(body);
            const item = inboxItems.get(post.id) ?? { id: post.id, state: 'submitted', updatedAt: new Date().toISOString() };
            if (post.cancel) item.state = 'canceled';
            inboxItems.set(post.id, item);
            return res.end(JSON.stringify({ ok: true, item }));
        }
        const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        res.end(JSON.stringify({ ok: true, items: ids.map((id) => inboxItems.get(id) ?? { id, state: 'unknown' }) }));
    });
});

(async () => {
    await new Promise((r) => inboxServer.listen(0, '127.0.0.1', r));
    const inboxPort = inboxServer.address().port;
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    await new Promise((r) => zoteroServer.listen(0, '127.0.0.1', r));
    const zoteroPort = zoteroServer.address().port;
    const localStore = new Map();
    const files = new Map(), folders = new Set(['Agent']);
    // What is put in the right sidebar while the plugin starts (getRightLeaf answers only then, null as before after).
    const placed = [];
    let rightLeaves = true;
    const NoteFile = require('obsidian').TFile;
    const bees = Object.assign(new NoteFile(), { path: 'Biology/Bees.md', basename: 'Bees', extension: 'md', stat: { mtime: 2 }, parent: { path: 'Biology' } });
    const flowers = Object.assign(new NoteFile(), { path: 'Biology/Flowers.md', basename: 'Flowers', extension: 'md', stat: { mtime: 1 }, parent: { path: 'Biology' } });
    const app = {
        vault: {
            getName: () => 'Test vault',
            getMarkdownFiles: () => [bees, flowers],
            getAbstractFileByPath: (p) => (p === bees.path ? bees : p === flowers.path ? flowers : null),
            cachedRead: async (file) => (file === bees ? (globalThis.__beesText ?? '') : ''),
            read: async (file) => (file === bees ? (globalThis.__beesText ?? '') : ''),
            offref() {},
            getFolderByPath: (p) => (folders.has(p) ? {} : null),
            on: () => ({}),
            adapter: {
                exists: async (p) => files.has(p) || folders.has(p),
                mkdir: async (p) => folders.add(p),
                read: async (p) => files.get(p),
                write: async (p, d) => files.set(p, d),
                remove: async (p) => files.delete(p),
                list: async (p) => ({
                    files: [...files.keys()].filter((f) => f.startsWith(p + '/') && !f.slice(p.length + 1).includes('/')),
                    folders: [...folders].filter((f) => f.startsWith(p + '/') && !f.slice(p.length + 1).includes('/')),
                }),
            },
        },
        workspace: { on: () => ({}), trigger() {}, onLayoutReady: (cb) => cb(), getActiveFile: () => bees, getLastOpenFiles: () => ['Biology/Flowers.md'], offref() {}, getMostRecentLeaf: () => null, rootSplit: {}, getActiveViewOfType: () => null, getLeavesOfType: () => [], getRightLeaf: () => (rightLeaves ? { setViewState: async (state) => void placed.push(state) } : null), revealLeaf: async () => {} },
        secretStorage: { secrets: new Map(), getSecret(name) { return this.secrets.get(name) ?? null; }, setSecret(name, value) { if (value) this.secrets.set(name, value); else this.secrets.delete(name); } },
        loadLocalStorage: (key) => (localStore.has(key) ? localStore.get(key) : null),
        saveLocalStorage: (key, value) => (value === null ? localStore.delete(key) : localStore.set(key, value)),
    };
    globalThis.__app = app;
    const Plugin = require(path.resolve(process.argv[2])).default;
    const plugin = new Plugin(app, { id: 'alphaino', version: '0.0.1' });
    // DUMP_NOMODEL: open the chat with nothing set up and write it out (the "No model" card), skipping the checks.
    plugin._data = process.env.DUMP_NOMODEL
        ? { prefs: {}, zoteroPort }
        : { prefs: { llmProvider: 'ollama', llmModel: 'fake-model', ollamaBaseUrl: `http://127.0.0.1:${port}` }, zoteroPort };
    await plugin.onload();
    const view = views['alphaino-chat']({});
    await view.onOpen();
    await new Promise((r) => setTimeout(r, 50));
    const root = view.contentEl;
    let reopened = null;
    if (process.env.DUMP_NOMODEL) {
        require('node:fs').writeFileSync(process.env.DUMP_NOMODEL, root.outerHTML);
        await view.onClose();
        await plugin.onunload();
        server.close();
        zoteroServer.close();
        return;
    }
    const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) process.exitCode = 1; };
    check('the view renders the chat (header, empty state, composer)', !!root.querySelector('.alphaino-chat .alphaino-header') && !!root.querySelector('#welcome-page') && !!root.querySelector('textarea'));
    check('empty view: AlphainZ’s greeting with the message box in the middle', (root.querySelector('#welcome-page .text-2xl')?.textContent ?? '') === 'How can I help you?' && !!root.querySelector('#welcome-page .alphaino-composer textarea'));
    check('the model button names the model', root.querySelector('.alphaino-model-name')?.textContent === 'fake-model');
    check('the panda icon is registered and used for the ribbon', calls.some((c) => c[0] === 'addIcon' && c[1] === 'alphaino-panda') && calls.some((c) => c[0] === 'ribbon' && c[1] === 'alphaino-panda'));
    // A computer that never had AlphainO's tabs (empty local storage, none in the layout), whatever data.json says.
    check('first run on a computer: the chat and the comments go in the right sidebar, neither focused', placed.some((s) => s.type === 'alphaino-chat' && s.active === false) && placed.some((s) => s.type === 'alphaino-comments' && s.active === false));
    check('… remembered on this computer (local storage), not in data.json', localStore.get('alphaino-chat-placed') === true && localStore.get('alphaino-comments-placed') === true && !('chatPlaced' in (plugin.settings ?? {})));
    const placedBefore = placed.length;
    await plugin.placeViewsOnce();
    check('… once: a later start does not put them back (closing one is the user’s choice)', placed.length === placedBefore);
    rightLeaves = false;

    const textarea = root.querySelector('textarea');
    const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, 'What do bees eat?');
    textarea.dispatchEvent(new w.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    // The model button sits inside the message box's form: choosing a model must not send the message.
    root.querySelector('.alphaino-composer .alphaino-model-button')?.click();
    await new Promise((r) => setTimeout(r, 60));
    check('choosing a model does not send what is in the message box', seen.length === 0 && root.querySelector('textarea')?.value === 'What do bees eat?');
    check('no Obsidian tooltips in the chat (--no-tooltip on the view)', /\.alphainz-root[^{]*\{[^}]*--no-tooltip:\s*true/.test(require('node:fs').readFileSync(require('node:path').join(path.dirname(process.argv[2]), 'styles.css'), 'utf8')));
    root.querySelector('.alphaino-composer button[aria-label="Send message"]').click();

    let answered = false;
    for (let i = 0; i < 100 && !answered; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
        answered = [...files.keys()].some((f) => f.startsWith('Agent/.alphaino/conversations/')) && root.textContent.includes('and pollen.');
    }
    check('the answer streamed into the view', root.textContent.includes('Bees eat **nectar** and pollen.'));
    check('the question went to the model with the system prompt and the tools', seen[0]?.messages?.[0]?.role === 'system' && JSON.stringify(seen[0].messages).includes('What do bees eat?') && seen[0].model === 'fake-model' && seen[0].stream === true && seen[0].tools.some((tool) => tool.function?.name === 'return_suggestions'));
    // The Zotero library through (a stand-in for) AlphainZ: its reading tool is offered, its writing one is not, and
    // this computer now counts as one where AlphainZ answered.
    const firstTools = (seen[0]?.tools ?? []).map((tool) => tool.function?.name);
    check('zotero: AlphainZ’s reading tool is offered with the prefix, its writing tool is not', firstTools.includes('zotero_search_by_topic') && !firstTools.includes('zotero_create_note') && zoteroCalls.some((rpc) => rpc.method === 'tools/list'));
    check('zotero: the system prompt says the library is reachable, and this computer is remembered', String(seen[0]?.messages?.[0]?.content ?? '').includes('reachable through AlphainZ') && localStore.get('alphaino-zotero-seen') === true);
    const skillTool = seen[0]?.tools?.find((tool) => tool.function?.name === 'read_skill');
    const skillNames = ['obsidian-markdown', 'obsidian-bases', 'json-canvas'];
    check('skills: read_skill is offered with Obsidian’s three skills, and the system prompt lists them', JSON.stringify(skillTool?.function?.parameters?.properties?.name?.enum) === JSON.stringify(skillNames) && skillNames.every((name) => String(seen[0]?.messages?.[0]?.content ?? '').includes(`\`${name}\`: `)));
    await new Promise((r) => setTimeout(r, 400));
    const file = [...files.entries()].find(([f]) => f.startsWith('Agent/.alphaino/conversations/'));
    const saved = file && JSON.parse(file[1]);
    check('the conversation was saved under Agent/.alphaino/conversations', !!saved && saved.format === 'alphainz.conversation');
    check('the saved run is completed and holds the answer', saved?.runs?.[0]?.status === 'completed' && JSON.stringify(saved.runs[0].model_messages).includes('and pollen.'));
    check('the conversation got a title from the model', saved?.thread?.name === 'Bees and nectar');
    check('the header is AlphainZ’s: history, new chat, outline with the question count', !!root.querySelector('#alphainz-header [aria-label="Show chat history"]') && root.querySelector('.conversation-outline-count')?.textContent === '1');
    check('no notices (no save errors)', !calls.some((c) => c[0] === 'notice'));
    check('the question rail shows one mark per question', root.querySelectorAll('.conversation-rail-mark').length === 1);
    check('each run and its question carry the ids the rail jumps to', !!root.querySelector('[id^="run-"]') && !!root.querySelector('[id^="user-request-"]'));
    if (process.env.DUMP_HTML) require('node:fs').writeFileSync(process.env.DUMP_HTML, root.outerHTML);
    // Follow-up chips from the suggestions tool; clicking one asks it.
    const chip = root.querySelector('.alphaino-suggestions button.variant-surface-light');
    check('the suggestions tool drew a follow-up chip', chip?.textContent === 'More about pollen' && (root.querySelector('.alphaino-suggestions')?.textContent ?? '').startsWith('Next steps'));
    check('the suggestions call has no row of its own', !root.textContent.includes('return_suggestions'));
    chip?.click();
    for (let i = 0; i < 100 && !root.textContent.includes('Pollen is protein.'); i += 1) await new Promise((r) => setTimeout(r, 30));
    check('clicking the chip asked its question', root.textContent.includes('Tell me about pollen') && root.textContent.includes('Pollen is protein.'));
    await new Promise((r) => setTimeout(r, 200));
    check('the rail has a mark for each question', root.querySelectorAll('.conversation-rail-mark').length === 2);
    check('the chip went with the newer answer', !root.querySelector('.alphaino-suggestion'));
    // An answer's Copy button, through the clipboard of the window the chat is in; one that refuses (a window without
    // focus) is said, not silent (owner, 12-05).
    {
        const copyButton = root.querySelector('.alphaino-run-footer button[aria-label="Copy"]');
        const copied = [];
        Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
        copyButton?.click();
        await new Promise((r) => setTimeout(r, 20));
        check('chat: an answer’s Copy button puts the answer on the clipboard', String(copied.at(-1) ?? '').includes('Bees eat **nectar** and pollen.'));
        const saidBefore = calls.filter((c) => c[0] === 'notice').length;
        Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new w.DOMException('Document is not focused.', 'NotAllowedError'); } } });
        copyButton?.click();
        await new Promise((r) => setTimeout(r, 20));
        check('chat: a Copy the clipboard refuses says so', calls.filter((c) => c[0] === 'notice').slice(saidBefore).some((c) => String(c[1]) === 'Could not copy.'));
        delete w.navigator.clipboard;
    }
    // selection chat: a passage asked about lands in the composer and goes to the model with its source.
    const noteText = Array.from({ length: 11 }, (_, i) => `Line ${i + 1} about bees.`).join('\n') + '\nBees dance to say\nwhere the flowers are.\nMore after.';
    const lineStart = (line) => noteText.split('\n').slice(0, line).reduce((n, l) => n + l.length + 1, 0);
    const editor = {
        getCursor: (which) => (which === 'from' ? { line: 11, ch: 0 } : { line: 12, ch: 22 }),
        getSelection: () => 'Bees dance to say\nwhere the flowers are.',
        getValue: () => noteText,
        posToOffset: (pos) => lineStart(pos.line) + pos.ch,
    };
    await plugin.askAbout(editor, { file: { path: 'Biology/Bees.md' } });
    await new Promise((r) => setTimeout(r, 50));
    const composerChips = [...root.querySelectorAll('.alphaino-composer .composer-attachments .source-button')].map((b) => b.textContent.trim());
    check('context chips: the open note and the passage wait above the message box', composerChips.includes('Bees') && composerChips.includes('Text Selection'));
    check('context chips: the editor extension is registered', calls.some((c) => c[0] === 'editorExtension'));
    if (process.env.DUMP_COMPOSER) require('node:fs').writeFileSync(process.env.DUMP_COMPOSER, root.outerHTML);
    const box = root.querySelector('textarea');
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(box, 'Why do they dance?');
    box.dispatchEvent(new w.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    root.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
    for (let i = 0; i < 100 && seen.filter((r) => Array.isArray(r.tools)).length < 3; i += 1) await new Promise((r) => setTimeout(r, 30));
    await new Promise((r) => setTimeout(r, 300));
    const lastMain = seen.filter((r) => Array.isArray(r.tools)).pop();
    const sentText = JSON.stringify(lastMain?.messages?.[lastMain.messages.length - 1] ?? {});
    check('selection chat: the model reads the open note, the passage, its note and its lines', sentText.includes('Currently open in the editor: [[Biology/Bees]].') && sentText.includes('[[Biology/Bees]] (lines 12–13)') && sentText.includes('Bees dance to say') && sentText.includes('Why do they dance?'));
    const allRuns = root.querySelectorAll('.alphaino-run');
    const sentChips = [...(allRuns[allRuns.length - 1]?.querySelectorAll('.alphaino-user .source-button') ?? [])].map((b) => b.textContent.trim());
    const leftChips = [...root.querySelectorAll('.alphaino-composer .composer-attachments .source-button')].map((b) => b.textContent.trim());
    check('selection chat: the question shows what it carried, and the passage left the composer', sentChips.includes('Text Selection') && sentChips.includes('Bees') && !leftChips.includes('Text Selection'));
    const storedFile = [...files.entries()].filter(([f]) => f.startsWith('Agent/.alphaino/conversations/')).pop();
    const storedRun = storedFile && JSON.parse(storedFile[1]).runs.pop();
    check('selection chat: the stored question keeps its passage with an Orbit anchor', storedRun?.user_prompt?.alphaino_quote?.anchor?.quote === 'Bees dance to say\nwhere the flowers are.' && storedRun?.user_prompt?.alphaino_note === 'Biology/Bees.md');
    // An answer about a passage offers to keep it as a comment on the passage (AlphainZ's "Save to the highlight?").
    const offerCard = root.querySelector('.alphaino-comment-offer');
    check('passage answers: an offer to save it as a comment, with a preview', !!offerCard && !(offerCard.textContent ?? '').includes('— AlphainO') && (offerCard.textContent ?? '').includes('Why do they dance?'));
    if (process.env.DUMP_OFFER) require('node:fs').writeFileSync(process.env.DUMP_OFFER, root.outerHTML);
    [...(offerCard?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Not now')?.click();
    await new Promise((r) => setTimeout(r, 30));
    check('passage answers: "Not now" puts the offer away', !root.querySelector('.alphaino-comment-offer'));
    if (process.env.DUMP_END) require('node:fs').writeFileSync(process.env.DUMP_END, root.outerHTML);
    // The outline lists every question; the history lists the chat.
    root.querySelector('.conversation-outline-button')?.click();
    await new Promise((r) => setTimeout(r, 30));
    check('outline: every question listed', root.querySelectorAll('.thread-overlay-panel [role="option"]').length === 3);
    if (process.env.DUMP_OUTLINE) require('node:fs').writeFileSync(process.env.DUMP_OUTLINE, root.outerHTML);
    root.querySelector('.thread-overlay-backdrop')?.click();
    await new Promise((r) => setTimeout(r, 30));
    root.querySelector('[aria-label="Show chat history"]')?.click();
    for (let i = 0; i < 50 && !root.querySelector('.thread-list-item'); i += 1) await new Promise((r) => setTimeout(r, 20));
    check('history: the chat is listed under Today, marked current', root.querySelector('.thread-group-header')?.textContent === 'Today' && (root.querySelector('.thread-list-item-time')?.textContent ?? '').includes('current chat'));
    if (process.env.DUMP_HISTORY) require('node:fs').writeFileSync(process.env.DUMP_HISTORY, root.outerHTML);
    root.querySelector('.thread-overlay-backdrop')?.click();
    await new Promise((r) => setTimeout(r, 30));
    // Editing a sent question: click it, change it, send; the answers after it are replaced.
    const boxes = root.querySelectorAll('.user-request-view');
    const before = root.querySelectorAll('.alphaino-run').length;
    boxes[1].dispatchEvent(new w.MouseEvent('click', { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    const questionEditor = root.querySelector('.user-request-edit-overlay textarea');
    if (process.env.DUMP_EDIT) require('node:fs').writeFileSync(process.env.DUMP_EDIT, root.outerHTML);
    check('edit & resend: clicking a question opens it for editing, with its text', questionEditor?.value === 'Tell me about pollen');
    if (questionEditor) {
        Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(questionEditor, 'What is pollen made of?');
        questionEditor.dispatchEvent(new w.Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
        const sendButton = root.querySelector('.user-request-edit-overlay button[type="submit"]');
        sendButton?.click();
        // Replacing a later answer is asked first, in Obsidian's dialog (AlphainZ's "Retry from here?").
        for (let i = 0; i < 50 && !w.document.querySelector('.modal .mod-warning'); i += 1) await new Promise((r) => setTimeout(r, 10));
        const retryDialog = w.document.querySelector('.modal')?.textContent ?? '';
        w.document.querySelector('.modal .mod-warning')?.click();
        check('edit & resend: replacing the later answer is asked first', retryDialog.includes('Retry from here?') && retryDialog.includes('removes the question and answer after it'));
        for (let i = 0; i < 100 && !root.textContent.includes('What is pollen made of?'); i += 1) await new Promise((r) => setTimeout(r, 30));
        await new Promise((r) => setTimeout(r, 500));
        const runsAfter = root.querySelectorAll('.alphaino-run').length;
        check('edit & resend: the edited question replaced it and the answers after it', before === 3 && runsAfter === 2 && root.textContent.includes('What is pollen made of?') && !root.textContent.includes('Why do they dance?'));
        const savedNow = [...files.entries()].filter(([f]) => f.startsWith('Agent/.alphaino/conversations/')).map(([, v]) => JSON.parse(v));
        check('edit & resend: the saved conversation has the edited question and no later ones', savedNow.some((c) => c.runs.length === 2 && c.runs[1].user_prompt.content === 'What is pollen made of?'));
    }
    // "@" in the message box opens AlphainZ's Add Sources search; what follows it is the query, picking attaches.
    {
        const area = root.querySelector('.alphaino-composer textarea');
        const setValue = async (text) => {
            Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(area, text);
            area.dispatchEvent(new w.Event('input', { bubbles: true }));
            await new Promise((r) => setTimeout(r, 30));
        };
        await setValue('Compare @');
        await setValue('Compare @Flo');
        const option = [...w.document.querySelectorAll('[role="option"], [role="menuitem"], .search-menu-item, button')].find((el) => (el.textContent ?? '').includes('Flowers'));
        if (!option && process.env.DEBUG_AT) console.log('AT-DEBUG', area.value, '|', (w.document.body.innerHTML.match(/.{0,300}Flowers.{0,200}/) ?? ['(no Flowers)'])[0], '| menus:', w.document.querySelectorAll('.search-menu').length);
        check('@ search: typing after "@" lists matching notes', !!option);
        option?.click();
        await new Promise((r) => setTimeout(r, 60));
        const chips = [...root.querySelectorAll('.alphaino-composer .composer-attachments .source-button')].map((b) => b.textContent.trim());
        check('@ search: picking attaches the note and takes "@query" out of the message', chips.includes('Flowers') && area.value === 'Compare ');
        await setValue('');
        [...root.querySelectorAll('.alphaino-composer .composer-attachments .source-button')].find((b) => b.textContent.trim() === 'Flowers')?.dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true }));
    }
    // A new chat shows the empty view again, with the chat just had listed as related to the open note.
    root.querySelector('#alphainz-header [aria-label="New chat"]')?.click();
    for (let i = 0; i < 50 && !root.querySelector('.recent-chats-item'); i += 1) await new Promise((r) => setTimeout(r, 20));
    const recentLabel = root.querySelector('.recent-chats-label')?.textContent ?? '';
    const recentItems = [...root.querySelectorAll('.recent-chats-item')];
    check('empty view: the chat is listed under "Related to this note"', recentLabel === 'Related to this note' && recentItems.length === 1 && (recentItems[0].textContent ?? '').length > 0);
    if (process.env.DUMP_HOME) require('node:fs').writeFileSync(process.env.DUMP_HOME, root.outerHTML);
    [...root.querySelectorAll('.recent-chats-header button')].find((b) => b.textContent === 'View All')?.click();
    for (let i = 0; i < 50 && !root.querySelector('.thread-filter-count'); i += 1) await new Promise((r) => setTimeout(r, 20));
    check('empty view: View All opens the history filtered to the note', (root.querySelector('.thread-filter-chip')?.textContent ?? '').includes('Bees') && (root.querySelector('.thread-filter-count')?.textContent ?? '') === 'Showing 1 chat related to Bees');
    root.querySelector('.thread-overlay-backdrop')?.click();
    await new Promise((r) => setTimeout(r, 30));
    root.querySelector('.recent-chats-item')?.click();
    for (let i = 0; i < 50 && !root.querySelector('.alphaino-run'); i += 1) await new Promise((r) => setTimeout(r, 20));
    check('empty view: clicking a listed chat opens it', root.querySelectorAll('.alphaino-run').length === 2 && !root.querySelector('#welcome-page'));
    // Explain: the passage and the question go at once, and the message box is left empty.
    const requestsBefore = seen.filter((r) => Array.isArray(r.tools)).length;
    await plugin.handOver(plugin.editorPassage(editor, { file: { path: 'Biology/Bees.md' } }), 'Explain this, please.', true);
    for (let i = 0; i < 100 && seen.filter((r) => Array.isArray(r.tools)).length === requestsBefore; i += 1) await new Promise((r) => setTimeout(r, 30));
    await new Promise((r) => setTimeout(r, 300));
    const explainSent = JSON.stringify(seen.filter((r) => Array.isArray(r.tools)).pop()?.messages?.slice(-1) ?? {});
    const leftInBox = root.querySelector('.alphaino-composer textarea')?.value ?? '';
    const leftChipsAfter = [...root.querySelectorAll('.alphaino-composer .composer-attachments .source-button')].map((b) => b.textContent.trim());
    check('explain: the passage and the question were sent at once', explainSent.includes('Explain this, please.') && explainSent.includes('Bees dance to say') && root.querySelectorAll('.alphaino-run').length === 3);
    check('explain: the message box is empty afterwards', leftInBox === '' && !leftChipsAfter.includes('Text Selection'));
    // Drafts: closing the chat keeps its conversation and the half-written message; a new chat parks the draft.
    const typeInto = async (container, text) => {
        const area = container.querySelector('.alphaino-composer textarea');
        Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(area, text);
        area.dispatchEvent(new w.Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
    };
    await typeInto(root, 'half a thought');
    await view.onClose();
    reopened = views['alphaino-chat']({});
    await reopened.onOpen();
    await new Promise((r) => setTimeout(r, 100));
    const root2 = reopened.contentEl;
    const boxValue = () => root2.querySelector('.alphaino-composer textarea')?.value;
    check('drafts: the chat reopens with its conversation and the half-written message', root2.querySelectorAll('.alphaino-run').length === 3 && boxValue() === 'half a thought');
    root2.querySelector('#alphainz-header [aria-label="New chat"]')?.click();
    await new Promise((r) => setTimeout(r, 60));
    const inNewChat = boxValue();
    for (let i = 0; i < 50 && !root2.querySelector('.recent-chats-item'); i += 1) await new Promise((r) => setTimeout(r, 20));
    root2.querySelector('.recent-chats-item')?.click();
    for (let i = 0; i < 50 && !root2.querySelector('.alphaino-run'); i += 1) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 30));
    check('drafts: a new chat starts empty, and going back brings the draft back', inNewChat === '' && boxValue() === 'half a thought');
    // A new chat while it answers: asked first; yes stops the answer, which is kept in its chat.
    await typeInto(root2, 'Answer SLOW please');
    root2.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
    for (let i = 0; i < 100 && !(root2.textContent ?? '').includes('word3'); i += 1) await new Promise((r) => setTimeout(r, 20));
    const slowChat = (() => { const files2 = [...files.entries()].filter(([f]) => f.startsWith('Agent/.alphaino/conversations/')); return files2.length; })();
    const savedWhileAnswering = [...files.entries()].filter(([f]) => f.startsWith('Agent/.alphaino/conversations/')).map(([, v]) => JSON.parse(v)).flatMap((c) => c.runs).find((r) => r.user_prompt.content === 'Answer SLOW please');
    check('while answering: the question is saved before the answer ends', !!savedWhileAnswering && savedWhileAnswering.status === 'in_progress');
    const newChatButton = root2.querySelector('#alphainz-header [aria-label="New chat"]');
    const newChatEnabled = !!newChatButton && !newChatButton.disabled;
    newChatButton?.click();
    for (let i = 0; i < 50 && !w.document.querySelector('.modal .mod-warning'); i += 1) await new Promise((r) => setTimeout(r, 10));
    const dialogText = w.document.querySelector('.modal')?.textContent ?? '';
    w.document.querySelector('.modal .mod-warning')?.click();
    for (let i = 0; i < 100 && !root2.querySelector('#welcome-page'); i += 1) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 400));
    const keptRun = [...files.entries()].filter(([f]) => f.startsWith('Agent/.alphaino/conversations/')).map(([, v]) => JSON.parse(v)).flatMap((c) => c.runs).find((r) => r.user_prompt.content === 'Answer SLOW please');
    check('while answering: New chat stays usable and asks before stopping the answer', newChatEnabled && dialogText.includes('Start new chat?') && dialogText.includes('Starting a new chat will stop it.'));
    const whileAnsweringOk = !!root2.querySelector('#welcome-page');
    check('while answering: yes opens a new chat and keeps the stopped answer in its own chat', !!root2.querySelector('#welcome-page') && root2.querySelectorAll('.alphaino-run').length === 0 && !!keptRun && keptRun.status !== 'in_progress' && slowChat >= 1);
    // Archiving the chat while it answers: it stays in the archive (the stopped answer is not saved back over it).
    if (whileAnsweringOk) {
        await typeInto(root2, 'Archive me SLOW');
        root2.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 100 && !(root2.textContent ?? '').includes('word2'); i += 1) await new Promise((r) => setTimeout(r, 20));
        root2.querySelector('#alphainz-header [aria-label="Show chat history"]')?.click();
        for (let i = 0; i < 50 && !root2.querySelector('.thread-list-item'); i += 1) await new Promise((r) => setTimeout(r, 20));
        const currentRow = [...root2.querySelectorAll('.thread-list-item')].find((row) => (row.textContent ?? '').includes('current chat'));
        currentRow?.querySelector('[aria-label="Move this chat to the archive"]')?.click();
        await new Promise((r) => setTimeout(r, 1500));
        const archivedChat = [...files.entries()].filter(([f]) => f.startsWith('Agent/.alphaino/conversations/')).map(([, v]) => JSON.parse(v)).find((c) => c.runs.some((r) => r.user_prompt.content === 'Archive me SLOW'));
        check('while answering: a chat archived from the history stays archived', !!currentRow && !!archivedChat && !!archivedChat.thread.archivedAt);
        root2.querySelector('.thread-overlay-backdrop')?.click();
        await new Promise((r) => setTimeout(r, 30));
    }
    // A cut-off answer comes with AlphainZ's warning box, which links to the settings and can be dismissed.
    if (whileAnsweringOk) {
        await typeInto(root2, 'CUTOFF here');
        root2.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 100 && !root2.querySelector('[data-warning-tone]'); i += 1) await new Promise((r) => setTimeout(r, 30));
        const warningBox = root2.querySelector('[data-warning-tone="warning"]');
        if (process.env.DUMP_WARNING) require('node:fs').writeFileSync(process.env.DUMP_WARNING, root2.outerHTML);
        check('warnings: a cut-off answer shows the warning box with a settings link', !!warningBox && (warningBox.textContent ?? '').includes('Open Settings'));
        warningBox?.querySelector('[aria-label="Dismiss this warning"]')?.click();
        await new Promise((r) => setTimeout(r, 30));
        check('warnings: dismissing puts it away', !root2.querySelector('[data-warning-tone="warning"]'));
    }
    // A link to an answer (obsidian://alphaino?thread=…&run=…) opens its chat in the view.
    if (reopened && globalThis.__protocol) {
        const savedChats = [...files.entries()].filter(([f]) => f.startsWith('Agent/.alphaino/conversations/')).map(([, v]) => JSON.parse(v));
        // The chat with the most questions (not the one on screen, which has one).
        const target = savedChats.sort((a, b) => b.runs.length - a.runs.length)[0];
        const want = target?.runs.length ?? -1;
        if (target) {
            globalThis.__protocol({ action: 'alphaino', thread: target.thread.id, run: target.runs[1].id });
            for (let i = 0; i < 100 && reopened.contentEl.querySelectorAll('.alphaino-run').length !== want; i += 1) await new Promise((r) => setTimeout(r, 20));
        }
        check('links: obsidian://alphaino?thread=… opens that chat', want > 1 && reopened.contentEl.querySelectorAll('.alphaino-run').length === want && calls.some((c) => c[0] === 'protocol' && c[1] === 'alphaino'));
        // A chat whose answer was still being written when Obsidian closed shows it as interrupted, with Retry.
        if (target) {
            const cut = JSON.parse(JSON.stringify(target));
            cut.thread.id = 'cut-off-chat';
            cut.thread.updatedAt = new Date().toISOString();
            cut.runs = cut.runs.slice(0, 1).map((r) => ({ ...r, id: 'cut-run', thread_id: 'cut-off-chat', status: 'in_progress' }));
            files.set('Agent/.alphaino/conversations/cut-off-chat.json', JSON.stringify(cut));
            globalThis.__protocol({ action: 'alphaino', thread: 'cut-off-chat' });
            for (let i = 0; i < 100 && !reopened.contentEl.querySelector('.alphaino-interrupted'); i += 1) await new Promise((r) => setTimeout(r, 20));
            const card = reopened.contentEl.querySelector('.alphaino-interrupted');
            check('interrupted: an answer cut off by closing shows AlphainZ’s card with Retry', !!card && (card.textContent ?? '').includes('Response interrupted') && (card.textContent ?? '').includes('Retry'));
            globalThis.__protocol({ action: 'alphaino', thread: target.thread.id });
            for (let i = 0; i < 100 && reopened.contentEl.querySelectorAll('.alphaino-run').length !== want; i += 1) await new Promise((r) => setTimeout(r, 20));
        }
        const menuButton = reopened.contentEl.querySelector('#alphainz-header [aria-label="Chat actions"]');
        check('chat actions: the ⋯ menu is in the header of a chat with questions', !!menuButton);
        // AlphainZ's menus are drawn in the window's body (src/view/menuLayer.tsx): inside the view, which in Obsidian sits
        // in a leaf with `contain: strict`, a fixed menu lands away from its button (off screen in the right sidebar).
        menuButton?.click();
        for (let i = 0; i < 50 && !w.document.querySelector('[role="menu"]'); i += 1) await new Promise((r) => setTimeout(r, 10));
        const openMenu = w.document.querySelector('[role="menu"]');
        const menuLayer = openMenu?.closest('.alphaino-menu-layer');
        check(
            'menus: the ⋯ menu opens in a layer in the window’s body, styled as the chat (alphainz-root), not inside the view',
            !!openMenu && !!menuLayer && menuLayer.parentElement === w.document.body && menuLayer.classList.contains('alphainz-root') && !reopened.contentEl.contains(openMenu),
        );
        w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        for (let i = 0; i < 50 && w.document.querySelector('.alphaino-menu-layer'); i += 1) await new Promise((r) => setTimeout(r, 10));
        check('menus: Escape closes it, and its layer goes with it', !w.document.querySelector('[role="menu"]') && !w.document.querySelector('.alphaino-menu-layer'));
        // Working steps fold behind one line once the answer is done (AlphainZ's work stream, collapsed by default).
        const rootR = reopened.contentEl;
        // A Zotero tool AlphainO keeps out (it changes the library): the call fails, the model reads why, and the step is red.
        const runsBeforeZ = rootR.querySelectorAll('.alphaino-run').length;
        const seenBeforeZ = seen.length;
        await typeInto(rootR, 'ZWRITE a note into Zotero');
        rootR.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 150 && !(rootR.textContent ?? '').includes('I cannot write to Zotero from here.'); i += 1) await new Promise((r) => setTimeout(r, 30));
        await new Promise((r) => setTimeout(r, 200));
        const zRun = [...rootR.querySelectorAll('.alphaino-run')].pop();
        const zFold = zRun?.querySelector('.work-stream [data-step-group="true"]');
        if (zFold?.getAttribute('aria-expanded') === 'false') zFold.click();
        await new Promise((r) => setTimeout(r, 30));
        if (process.env.DUMP_ZWRITE) require('node:fs').writeFileSync(process.env.DUMP_ZWRITE, zRun?.outerHTML ?? '');
        const zReply = seen.slice(seenBeforeZ).flatMap((request) => request.messages ?? []).find((message) => message.role === 'tool' && message.name === 'zotero_create_note');
        check('zotero: a Zotero tool that changes the library fails, and the model reads why', String(zReply?.content ?? '').includes('failed') && String(zReply?.content ?? '').includes('turned off in AlphainO'));
        check('zotero: that step shows as failed, in red with an alert', rootR.querySelectorAll('.alphaino-run').length === runsBeforeZ + 1 && !!zRun?.querySelector('.font-color-red'));
        // Permissions (11-30): at Manual a change waits on a card under its answer; Reject leaves the vault alone and the
        // model reads that, Apply makes it. (This smoke vault is an install from before permissions, so Full access.)
        check('permissions: an install from before 11-30 keeps Full access', plugin.settings.permissions?.level === 'full_access');
        app.vault.create = async (p, data) => {
            files.set(p, data);
            return Object.assign(new NoteFile(), { path: p, basename: p.replace(/\.md$/, ''), extension: 'md', stat: { mtime: 3 }, parent: null });
        };
        plugin.settings.permissions = { level: 'manual', rules: { note_creation: 'always_ask', note_edits: 'always_ask', comments: 'always_ask' } };
        const cardRun = async (decision, answer) => {
            const seenBefore = seen.length;
            await typeInto(rootR, 'MAKENOTE about pollinators');
            rootR.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
            for (let i = 0; i < 150 && !rootR.querySelector('.alphaino-change-card.is-pending'); i += 1) await new Promise((r) => setTimeout(r, 30));
            const card = rootR.querySelector('.alphaino-change-card.is-pending');
            const shown = { card: !!card, text: card?.textContent ?? '', written: files.has('Pollinators.md'), inRun: !!card?.closest('.alphaino-run') };
            [...(card?.querySelectorAll('button') ?? [])].find((button) => (button.textContent ?? '').trim() === decision)?.click();
            for (let i = 0; i < 150 && !(rootR.textContent ?? '').includes(answer); i += 1) await new Promise((r) => setTimeout(r, 30));
            await new Promise((r) => setTimeout(r, 100));
            // The newest create_note result the model read (earlier ones come along in the history).
            const reply = (seen.slice(seenBefore).pop()?.messages ?? []).filter((message) => message.role === 'tool' && message.name === 'create_note').pop();
            const last = [...rootR.querySelectorAll('.alphaino-change-card')].pop();
            return { ...shown, answered: (rootR.textContent ?? '').includes(answer), reply: String(reply?.content ?? ''), state: last?.getAttribute('data-change-state'), buttons: last?.querySelectorAll('button').length ?? -1 };
        };
        const rejected = await cardRun('Reject', 'The note was not made.');
        check('permissions: at Manual, create_note waits on a card in its answer, titled with the note, and nothing is written yet', rejected.card && rejected.inRun && rejected.text.includes('Pollinators') && rejected.text.includes('Bees and hoverflies.') && !rejected.written);
        check('permissions: Reject leaves the vault alone, the card says so, and the model reads that it was rejected', !files.has('Pollinators.md') && rejected.state === 'rejected' && rejected.buttons === 0 && rejected.reply.includes('rejected') && rejected.answered);
        const applied = await cardRun('Apply', 'The note is made.');
        check('permissions: Apply makes the note, and the card says Applied', files.get('Pollinators.md') === 'Bees and hoverflies.' && applied.state === 'applied' && /\bok"?\s*:\s*true/.test(applied.reply) && applied.answered);
        // Each card is stored with its answer, in the conversation file (AlphainZ's agent_actions), so it outlives a restart.
        const storedCards = () => {
            const text = [...files.entries()].filter(([p]) => p.startsWith('Agent/.alphaino/conversations/')).map(([, body]) => body).find((body) => body.includes('MAKENOTE about pollinators'));
            return text ? JSON.parse(text).runs.flatMap((one) => one.agent_actions ?? []).filter((one) => one.action_type === 'create_note') : [];
        };
        for (let i = 0; i < 50 && storedCards().map((one) => one.status).join(',') !== 'rejected,applied'; i += 1) await new Promise((r) => setTimeout(r, 30));
        const cardsInFile = storedCards();
        check(
            'permissions: each card is stored with its answer in the conversation file (rejected, then applied with the tool’s result)',
            cardsInFile.map((one) => one.status).join(',') === 'rejected,applied' && cardsInFile[1]?.result_data?.ok === true && cardsInFile.every((one) => one.proposed_data?.title === 'Pollinators'),
        );
        plugin.settings.permissions = { level: 'full_access', rules: { note_creation: 'always_apply', note_edits: 'always_apply', comments: 'always_apply' } };
        const runsBefore = rootR.querySelectorAll('.alphaino-run').length;
        await typeInto(rootR, 'Show STEPS please');
        rootR.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 150 && !(rootR.textContent ?? '').includes('Your vault has two folders'); i += 1) await new Promise((r) => setTimeout(r, 30));
        await new Promise((r) => setTimeout(r, 200));
        const lastRun = [...rootR.querySelectorAll('.alphaino-run')].pop();
        const fold = lastRun?.querySelector('.work-stream');
        const foldButton = fold?.querySelector('[data-step-group="true"]');
        if (process.env.DUMP_STEPS) require('node:fs').writeFileSync(process.env.DUMP_STEPS, rootR.outerHTML);
        check('steps: the work folds behind one line, closed, naming what it did', rootR.querySelectorAll('.alphaino-run').length === runsBefore + 1 && !!fold && foldButton?.getAttribute('aria-expanded') === 'false' && (foldButton?.textContent ?? '').includes('List tags') && (foldButton?.textContent ?? '').includes('List folders'));
        check('steps: the answer stays outside the fold', (lastRun?.textContent ?? '').includes('Your vault has two folders') && !(fold?.textContent ?? '').includes('Your vault has two folders'));
        foldButton?.click();
        await new Promise((r) => setTimeout(r, 30));
        check('steps: a click opens the fold, with the narration and the steps inside', (lastRun?.querySelector('.work-stream')?.textContent ?? '').includes('Let me look.'));
        plugin.prefs.set('streamDisplay', 'answer');
        // The eye menu writes the same setting; a new view reads it.
        await reopened.onClose();
        reopened = views['alphaino-chat']({});
        await reopened.onOpen();
        await new Promise((r) => setTimeout(r, 100));
        const lastAfter = [...reopened.contentEl.querySelectorAll('.alphaino-run')].pop();
        check('steps: "Answer only" leaves just the answer', !!lastAfter && !lastAfter.querySelector('.work-stream') && !(lastAfter.textContent ?? '').includes('Let me look.') && (lastAfter.textContent ?? '').includes('Your vault has two folders'));
        plugin.prefs.set('streamDisplay', 'collapsed');
        // Thinking between the steps, the fold opened (DUMP_THINK for a visual check): every row in AlphainZ's frame.
        await reopened.onClose();
        reopened = views['alphaino-chat']({});
        await reopened.onOpen();
        await new Promise((r) => setTimeout(r, 100));
        const rootT = reopened.contentEl;
        await typeInto(rootT, 'THINK then answer');
        rootT.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 200 && !(rootT.textContent ?? '').includes('two notes and no tags'); i += 1) await new Promise((r) => setTimeout(r, 30));
        await new Promise((r) => setTimeout(r, 200));
        const thinkRun = [...rootT.querySelectorAll('.alphaino-run')].pop();
        thinkRun?.querySelector('.work-stream [data-step-group="true"]')?.click();
        await new Promise((r) => setTimeout(r, 50));
        if (process.env.DUMP_THINK) require('node:fs').writeFileSync(process.env.DUMP_THINK, rootT.outerHTML);
        if (process.env.DUMP_THINK_OPEN) {
            // The same fold with the first thought and the notes list opened.
            thinkRun?.querySelector('.work-stream .alphaino-thinking button')?.click();
            [...(thinkRun?.querySelectorAll('.work-stream .alphaino-tool button') ?? [])].pop()?.click();
            await new Promise((r) => setTimeout(r, 50));
            require('node:fs').writeFileSync(process.env.DUMP_THINK_OPEN, rootT.outerHTML);
        }
        const stepRows = [...(thinkRun?.querySelectorAll('.work-stream .alphaino-thinking, .work-stream .alphaino-tool') ?? [])];
        check('steps: thinking rows between the tool rows, each row in the same px-3 frame', stepRows.filter((r) => r.classList.contains('alphaino-thinking')).length === 3 && stepRows.filter((r) => r.classList.contains('alphaino-tool')).length === 3 && stepRows.every((r) => !!r.querySelector(':scope > div > button > .px-3')));
        // Skills: a question that needs one loads it with read_skill; its instructions go back to the model, and the step says which.
        await typeInto(rootT, 'Write a SKILL callout');
        rootT.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 200 && !(rootT.textContent ?? '').includes('A callout starts with'); i += 1) await new Promise((r) => setTimeout(r, 30));
        await new Promise((r) => setTimeout(r, 200));
        const skillRequest = seen.filter((r) => Array.isArray(r.tools)).pop();
        const skillResult = (skillRequest?.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content)).find((c) => c.includes('"skill":"obsidian-markdown"')) ?? '';
        check('skills: read_skill hands the model the Markdown skill’s instructions, without the frontmatter', skillResult.includes('"instructions":"# Obsidian Flavored Markdown Skill') && !skillResult.includes('name: obsidian-markdown') && skillResult.includes('references/CALLOUTS.md'));
        const skillRun = [...rootT.querySelectorAll('.alphaino-run')].pop();
        skillRun?.querySelector('.work-stream [data-step-group="true"]')?.click();
        await new Promise((r) => setTimeout(r, 50));
        if (process.env.DUMP_SKILL) require('node:fs').writeFileSync(process.env.DUMP_SKILL, rootT.outerHTML);
        check('skills: the step says which skill was loaded, and the answer follows', (skillRun?.textContent ?? '').includes('Loading skill: Obsidian Flavored Markdown') && (skillRun?.textContent ?? '').includes('A callout starts with'));
    }
    // Long chats (AlphainZ's compaction): a chat of 12 exchanges gets a 13th; once it is saved, the first 9 are
    // summarized on the chat's model, a marker sits after the 9th, and the next question sends the summary in their
    // place. DUMP_COMPACTION=<file> writes the chat with the summary card open.
    if (reopened && globalThis.__protocol) {
        const nap = (ms) => new Promise((r) => setTimeout(r, ms));
        const rootC = reopened.contentEl;
        const LONG = 'Agent/.alphaino/conversations/0c0c0c0c-1111-4222-8333-444444444444.json';
        const longId = '0c0c0c0c-1111-4222-8333-444444444444';
        const exchange = (n) => ({
            id: `long-${n}`, user_id: 'local', thread_id: longId, agent_name: 'alphaino', user_prompt: { content: `Question ${n} about bees` }, status: 'completed',
            model_messages: [{ kind: 'response', parts: [{ part_kind: 'text', content: `Answer ${n}: bees do thing ${n}.` }] }],
            model_name: 'fake-model', provider_name: 'Ollama', created_at: '2026-11-20T00:00:00.000Z', completed_at: '2026-11-20T00:00:01.000Z', consent_to_share: false,
        });
        files.set(LONG, JSON.stringify({
            format: 'alphainz.conversation', version: 1, generator: { name: 'AlphainO', version: '0.0.1' },
            thread: { id: longId, name: 'A long chat', createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z', archivedAt: null, compaction: null },
            messages: [], runs: Array.from({ length: 12 }, (_, i) => exchange(i + 1)), exportedBy: 'smoke', exportedAt: '2026-11-20T00:00:00.000Z',
        }));
        const stored = () => JSON.parse(files.get(LONG));
        const notices = () => calls.filter((c) => c[0] === 'notice').map((c) => (typeof c[1] === 'string' ? c[1] : c[1]?.textContent ?? ''));
        const ask = async (text, runs) => {
            await typeInto(rootC, text);
            rootC.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
            for (let i = 0; i < 200 && (rootC.querySelectorAll('.alphaino-run').length !== runs || rootC.querySelector('.alphaino-composer button[aria-label="Stop generating"]')); i += 1) await nap(20);
        };
        globalThis.__protocol({ action: 'alphaino', thread: longId });
        for (let i = 0; i < 100 && rootC.querySelectorAll('.alphaino-run').length !== 12; i += 1) await nap(20);
        check('long chats: a chat of 12 exchanges opens with no marker', rootC.querySelectorAll('.alphaino-run').length === 12 && !rootC.querySelector('.alphaino-compaction-marker'));
        const seenBefore = seen.length;
        const noticesBefore = notices().length;
        await ask('Question 13 about bees', 13);
        for (let i = 0; i < 200 && !stored().thread.compaction; i += 1) await nap(20);
        const record = stored().thread.compaction;
        const summaryRequest = seen.slice(seenBefore).find((r) => String(r.messages?.[0]?.content ?? '').startsWith('Summarize the earlier part'));
        check('long chats: once the 13th is saved, the first 9 are summarized on the chat’s model', record?.throughRunId === 'long-9' && record?.runCount === 9 && stored().runs.length === 13 && summaryRequest?.model === 'fake-model');
        const summaryInput = JSON.stringify(summaryRequest?.messages?.[1] ?? '');
        check('long chats: the summary is asked with AlphainO’s prompt (note links kept) and no tools, over those 9 only', String(summaryRequest?.messages?.[0]?.content).includes('[[Note#Heading]] links') && String(summaryRequest?.messages?.[0]?.content).includes('Obsidian vault') && summaryInput.includes('Question 9 about bees') && !summaryInput.includes('Question 10 about bees') && !(summaryRequest?.tools?.length));
        check('long chats: the runs stay as they were', JSON.stringify(stored().runs.slice(0, 12)) === JSON.stringify(Array.from({ length: 12 }, (_, i) => exchange(i + 1))));
        await nap(50);
        const said = notices().slice(noticesBefore).join(' | ');
        check('long chats: a notice says how many were summarized and where to read them', said.includes('Compacted 9 earlier exchanges') && said.includes('Click the marker in the chat'));
        const marker = rootC.querySelector('.alphaino-compaction-marker');
        check('long chats: the marker sits right after the 9th exchange and says the model reads a summary', !!marker && marker.previousElementSibling?.id === 'run-long-9' && (marker.textContent ?? '').includes('9 earlier exchanges compacted — the model reads a summary of them instead') && rootC.querySelectorAll('.alphaino-compaction-marker').length === 1);
        // The next question sends the summary in place of the 9.
        const seenBefore2 = seen.length;
        await ask('Question 14 about bees', 14);
        const nextRequest = seen.slice(seenBefore2).find((r) => Array.isArray(r.tools) && r.tools.length > 0);
        const nextSent = JSON.stringify(nextRequest?.messages ?? []);
        check('long chats: the next question sends the summary right after the instructions, not the 9 exchanges', String(nextRequest?.messages?.[1]?.content ?? '').startsWith('[Summary of 9 earlier exchanges in this conversation') && nextSent.includes('what bees eat') && !nextSent.includes('Question 9 about bees') && nextSent.includes('Question 10 about bees') && nextSent.includes('Question 13 about bees'));
        check('long chats: a later save keeps the summary', stored().runs.length === 14 && stored().thread.compaction?.throughRunId === 'long-9');
        // The marker opens the summary as written.
        rootC.querySelector('.alphaino-compaction-marker button')?.click();
        await nap(40);
        const card = () => rootC.querySelector('.alphaino-compaction-card');
        check('long chats: the marker opens the summary card: the summary as written, what it means, Keep and Discard summary', !!card() && (card().textContent ?? '').includes('Summary of 9 earlier exchanges') && (card().textContent ?? '').includes(record?.summary ?? '?') && (card().textContent ?? '').includes('They stay here in full, and your notes do not change.') && [...card().querySelectorAll('button')].map((b) => b.textContent).join('|') === 'Keep|Discard summary');
        if (process.env.DUMP_COMPACTION) require('node:fs').writeFileSync(process.env.DUMP_COMPACTION, rootC.outerHTML);
        [...card().querySelectorAll('button')].find((b) => b.textContent === 'Keep').click();
        await nap(40);
        check('long chats: Keep puts the card away and keeps the summary', !card() && !!stored().thread.compaction);
        // Turned off in the settings: the marker says the summary is not used, and the question goes without it.
        plugin.prefs.set('contextCompactionEnabled', false);
        await nap(40);
        check('long chats: with compaction off the marker says the summary is not used', (rootC.querySelector('.alphaino-compaction-marker')?.textContent ?? '').includes('the summary is not used while automatic compaction is off'));
        const seenBefore3 = seen.length;
        await ask('Question 15 about bees', 15);
        const offSent = JSON.stringify(seen.slice(seenBefore3).find((r) => Array.isArray(r.tools) && r.tools.length > 0)?.messages ?? []);
        check('long chats: with compaction off a question sends the last 10 exchanges and no summary', !offSent.includes('[Summary of') && !offSent.includes('Question 4 about bees') && offSent.includes('Question 5 about bees') && offSent.includes('Question 14 about bees') && stored().thread.compaction?.throughRunId === 'long-9');
        rootC.querySelector('.alphaino-compaction-marker button')?.click();
        await nap(40);
        check('long chats: the card says where to turn it back on', (card()?.textContent ?? '').includes('Automatic compaction is off in Settings → AlphainO → Long Conversations'));
        plugin.prefs.set('contextCompactionEnabled', true);
        await nap(40);
        // Discard: the summary is gone from the file and the chat; the next answer writes a new one from the originals.
        [...card().querySelectorAll('button')].find((b) => b.textContent === 'Discard summary').click();
        for (let i = 0; i < 100 && (stored().thread.compaction || card()); i += 1) await nap(20);
        check('long chats: Discard summary removes it from the file and the chat', stored().thread.compaction === null && !card() && !rootC.querySelector('.alphaino-compaction-marker') && stored().runs.length === 15);
        const seenBefore4 = seen.length;
        await ask('Question 16 about bees', 16);
        for (let i = 0; i < 200 && !stored().thread.compaction; i += 1) await nap(20);
        const discardedSent = JSON.stringify(seen.slice(seenBefore4).find((r) => Array.isArray(r.tools) && r.tools.length > 0)?.messages ?? []);
        check('long chats: after discarding, the next question goes without it and a new summary is written from the originals', !discardedSent.includes('[Summary of') && stored().thread.compaction?.throughRunId === 'long-12' && stored().thread.compaction?.runCount === 12 && JSON.stringify(seen.slice(seenBefore4).find((r) => String(r.messages?.[0]?.content ?? '').startsWith('Summarize'))?.messages?.[1] ?? '').includes('Question 1 about bees'));
        // A summary whose last exchange is not in the chat (an edited question replaced it) is marked at the top.
        const moved = stored();
        moved.thread.compaction = { ...moved.thread.compaction, throughRunId: 'gone' };
        moved.thread.updatedAt = new Date().toISOString();
        files.set(LONG, JSON.stringify(moved));
        globalThis.__protocol({ action: 'alphaino', thread: 'cut-off-chat' });
        for (let i = 0; i < 100 && rootC.querySelectorAll('.alphaino-run').length === 16; i += 1) await nap(20);
        globalThis.__protocol({ action: 'alphaino', thread: longId });
        for (let i = 0; i < 100 && rootC.querySelectorAll('.alphaino-run').length !== 16; i += 1) await nap(20);
        await nap(40);
        const top = rootC.querySelector('.alphaino-compaction-marker');
        check('long chats: a summary whose last exchange is gone is marked at the top', !!top && top.parentElement?.firstElementChild === top && rootC.querySelectorAll('.alphaino-compaction-marker').length === 1);
        // The view is closed while the summary is being written (the review's case): the reopened chat has it, the next
        // question sends it, and no save erases it.
        rootC.querySelector('.alphaino-compaction-marker button')?.click();
        await nap(40);
        [...(card()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Discard summary')?.click();
        for (let i = 0; i < 100 && stored().thread.compaction; i += 1) await nap(20);
        globalThis.__slowSummary = true;
        const summariesBefore = seen.filter((r) => String(r.messages?.[0]?.content ?? '').startsWith('Summarize')).length;
        await ask('Question 17 about bees', 17);
        for (let i = 0; i < 100 && seen.filter((r) => String(r.messages?.[0]?.content ?? '').startsWith('Summarize')).length === summariesBefore; i += 1) await nap(10);
        const noneWhenClosed = stored().thread.compaction === null;
        await reopened.onClose();
        for (let i = 0; i < 200 && !stored().thread.compaction; i += 1) await nap(20);
        globalThis.__slowSummary = false;
        reopened = views['alphaino-chat']({});
        await reopened.onOpen();
        const rootD = reopened.contentEl;
        for (let i = 0; i < 100 && rootD.querySelectorAll('.alphaino-run').length !== 17; i += 1) await nap(20);
        await nap(40);
        const markerD = rootD.querySelector('.alphaino-compaction-marker');
        // The 13th exchange was asked here, so its id is a new one.
        const thirteenth = stored().runs[12]?.id;
        check('long chats: closed while the summary was written, the reopened chat shows it after the 13th exchange', noneWhenClosed && !!thirteenth && stored().thread.compaction?.throughRunId === thirteenth && markerD?.previousElementSibling?.id === `run-${thirteenth}`);
        const seenBefore5 = seen.length;
        await typeInto(rootD, 'Question 18 about bees');
        rootD.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 200 && (rootD.querySelectorAll('.alphaino-run').length !== 18 || rootD.querySelector('.alphaino-composer button[aria-label="Stop generating"]')); i += 1) await nap(20);
        await nap(60);
        const afterClose = seen.slice(seenBefore5).find((r) => Array.isArray(r.tools) && r.tools.length > 0);
        const summariesAfter = seen.filter((r) => String(r.messages?.[0]?.content ?? '').startsWith('Summarize')).length;
        check('long chats: …and the next question sends it, its saves keep it, and it is not paid for twice', String(afterClose?.messages?.[1]?.content ?? '').startsWith('[Summary of 13 earlier exchanges') && stored().thread.compaction?.throughRunId === thirteenth && stored().runs.length === 18 && summariesAfter === summariesBefore + 1);
        // Closed and opened again at once (a pop-out) while the summary is written: the new view takes it when it is stored.
        rootD.querySelector('.alphaino-compaction-marker button')?.click();
        await nap(40);
        [...(rootD.querySelector('.alphaino-compaction-card')?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Discard summary')?.click();
        for (let i = 0; i < 100 && stored().thread.compaction; i += 1) await nap(20);
        globalThis.__slowSummary = true;
        const summariesBefore2 = seen.filter((r) => String(r.messages?.[0]?.content ?? '').startsWith('Summarize')).length;
        await typeInto(rootD, 'Question 19 about bees');
        rootD.querySelector('.alphaino-composer button[aria-label="Send message"]').click();
        for (let i = 0; i < 200 && seen.filter((r) => String(r.messages?.[0]?.content ?? '').startsWith('Summarize')).length === summariesBefore2; i += 1) await nap(10);
        const noneAtPopOut = stored().thread.compaction === null;
        await reopened.onClose();
        reopened = views['alphaino-chat']({});
        await reopened.onOpen();
        const rootE = reopened.contentEl;
        for (let i = 0; i < 200 && !stored().thread.compaction; i += 1) await nap(20);
        globalThis.__slowSummary = false;
        await nap(60);
        const nineteenthCut = stored().runs[14]?.id;
        const markerE = rootE.querySelector('.alphaino-compaction-marker');
        check('long chats: opened again at once while the summary was written, the new view takes it when it is stored', noneAtPopOut && stored().runs.length === 19 && stored().thread.compaction?.throughRunId === nineteenthCut && markerE?.previousElementSibling?.id === `run-${nineteenthCut}`);
    }
    // Comments: a thread written through the store shows in the comments list of the open note, drawn as Orbit's
    // discussion (avatar, name, time, hover actions), and can be edited, answered, liked and deleted there.
    globalThis.__beesText = noteText;
    const commentPause = (ms) => new Promise((r) => setTimeout(r, ms));
    const commentsView = views['alphaino-comments']?.({});
    check('comments: the comments view is registered', !!commentsView);
    if (commentsView) {
        await commentsView.onOpen();
        await commentPause(30);
        const anchor = plugin.anchorFor('Biology/Bees.md', noteText, noteText.indexOf('Bees dance'), noteText.indexOf('Bees dance') + 'Bees dance to say'.length);
        const first = await plugin.comments.addThread({ actor: 'user', anchor, text: 'Is this from von Frisch?' });
        await commentPause(80);
        const card = (id) => commentsView.contentEl.querySelector(`[data-thread="${id}"]`);
        const rowOf = (id) => commentsView.contentEl.querySelector(`.alphaino-discussion-comment[data-comment-id="${id}"]`);
        const action = (id, label) => [...(rowOf(id)?.querySelectorAll('.alphaino-discussion-actions button') ?? [])].find((b) => b.getAttribute('aria-label') === label);
        check('comments: the new thread shows on the open note, with its passage and its comment row', !!card(first.root.id) && card(first.root.id).querySelector('.alphaino-comments-card-quote')?.textContent.includes('Bees dance to say') && (rowOf(first.root.id)?.textContent ?? '').includes('Is this from von Frisch?') && !!rowOf(first.root.id)?.querySelector('.alphaino-person'));
        const eventFiles = [...files.keys()].filter((f) => f.startsWith('Agent/.alphaino/comments/'));
        check('comments: one Orbit event file under Agent/.alphaino/comments/<month>/', eventFiles.length === 1 && /comments\/\d{4}-\d{2}\/[0-9a-f-]{36}\.json$/.test(eventFiles[0]));
        const filterButtons = [...commentsView.contentEl.querySelectorAll('.alphaino-comments-filter [role="radio"]')];
        check('comments: Unresolved / Resolved / All, with the one that is on marked', filterButtons.length === 3 && filterButtons[0].getAttribute('aria-checked') === 'true' && filterButtons[0].classList.contains('is-active'));
        check('comments: a comment row offers Like, Dislike, Reply, Edit and More actions', ['Like', 'Dislike', 'Reply', 'Edit', 'More actions'].every((label) => !!action(first.root.id, label)) && !action(first.root.id, 'Mark as resolved'));
        // Under the thread: Reply and Resolve side by side; no composer is built until one is asked for.
        const foot = card(first.root.id)?.querySelector('.alphaino-discussion-foot');
        const footLabels = [...(foot?.querySelectorAll('button') ?? [])].filter((b) => !b.hidden).map((b) => b.textContent);
        check('comments: Reply and Resolve sit side by side under the thread', JSON.stringify(footLabels) === JSON.stringify(['Reply', 'Resolve']));
        check('comments: no composer is built until Reply asks for one', !card(first.root.id)?.querySelector('.alphaino-discussion-live'));
        // Edit (the owner's request): the pencil swaps the text for a composer holding it; Save comment writes it.
        action(first.root.id, 'Edit').click();
        await commentPause(40);
        const editBox = rowOf(first.root.id)?.querySelector('.alphaino-discussion-edit textarea');
        check('comments: Edit opens a composer holding the comment’s text', !!editBox && editBox.value === 'Is this from von Frisch?');
        if (editBox) {
            editBox.value = 'Is this from Karl von Frisch’s 1967 book?';
            editBox.dispatchEvent(new w.Event('input', { bubbles: true }));
            [...rowOf(first.root.id).querySelectorAll('.alphaino-discussion-edit button')].find((b) => b.textContent.includes('Save comment'))?.click();
            await commentPause(80);
        }
        const editedRecord = plugin.comments.record(first.root.id);
        check('comments: Save comment writes the new text, and the row says Edited', editedRecord?.text === 'Is this from Karl von Frisch’s 1967 book?' && (rowOf(first.root.id)?.textContent ?? '').includes('Karl von Frisch') && !!rowOf(first.root.id)?.querySelector('.alphaino-discussion-edited'));
        // Reply from the row: the composer moves under it; Send posts the answer.
        action(first.root.id, 'Reply').click();
        await commentPause(40);
        const replyBox = card(first.root.id)?.querySelector('.alphaino-discussion-editor textarea');
        if (replyBox) {
            replyBox.value = 'Yes, in The Dance Language and Orientation of Bees.';
            replyBox.dispatchEvent(new w.Event('input', { bubbles: true }));
            card(first.root.id).querySelector('.alphaino-discussion-post')?.click();
            await commentPause(80);
        }
        const replyRecord = plugin.comments.thread(first.root.id)?.replies[0];
        check('comments: Reply then Send posts an answer under the comment', replyRecord?.text === 'Yes, in The Dance Language and Orientation of Bees.' && !!rowOf(replyRecord?.id ?? '')?.classList.contains('is-reply'));
        // Like: a pill with the count appears under the text.
        action(first.root.id, 'Like')?.click();
        await commentPause(60);
        check('comments: Like leaves a pill with its count', plugin.comments.reactions(first.root.id, 'user').own === 'like' && (rowOf(first.root.id)?.querySelector('.alphaino-discussion-reaction')?.textContent ?? '').includes('1'));
        // Resolve from under the thread; the All filter keeps it on screen, where it offers Reopen.
        filterButtons[2]?.click();
        await commentPause(40);
        card(first.root.id)?.querySelector('.alphaino-discussion-resolve')?.click();
        await commentPause(80);
        const reopen = card(first.root.id)?.querySelector('.alphaino-discussion-resolve');
        check('comments: Resolve under the thread resolves it, and offers Reopen in its place', plugin.comments.record(first.root.id)?.resolved === true && reopen?.textContent === 'Reopen' && !!card(first.root.id)?.querySelector('.alphaino-discussion-start')?.hidden);
        reopen?.click();
        await commentPause(80);
        check('comments: Reopen opens it again', plugin.comments.record(first.root.id)?.resolved === false);
        // Unresolved: resolving a thread takes it out of the list at once (it was kept while focused before 12-03).
        filterButtons[0]?.click();
        await commentPause(40);
        card(first.root.id)?.querySelector('.alphaino-discussion-resolve')?.click();
        await commentPause(80);
        check('comments: under Unresolved, Resolve takes the thread out of the list', plugin.comments.record(first.root.id)?.resolved === true && !card(first.root.id));
        await plugin.comments.setResolved({ actor: 'user', threadId: first.root.id, resolved: false });
        filterButtons[2]?.click();
        await commentPause(80);
        // Five comments: the first three show, top down; the other two fold under them.
        for (const text of ['Third', 'Fourth', 'Fifth']) await plugin.comments.reply({ actor: 'alphaino', threadId: first.root.id, text });
        await commentPause(80);
        const shownRows = [...(card(first.root.id)?.querySelectorAll('.alphaino-discussion-comment') ?? [])].filter((row) => !row.hidden).map((row) => row.textContent);
        const foldLink = card(first.root.id)?.querySelector('.alphaino-discussion-fold');
        check('comments: a long thread shows its first three comments and folds the rest under them', shownRows.length === 3 && shownRows[0].includes('Karl von Frisch') && shownRows[2].includes('Third') && foldLink?.textContent === 'Show 2 more replies' && !foldLink.hidden);
        // obsidian://alphaino?comment=<id> (an agent's board): the thread's note at its passage, the comment flashed.
        if (globalThis.__protocol) {
            const revealed = [];
            const reveal = plugin.commentsUI.reveal;
            plugin.commentsUI.reveal = async (threadId, commentId = '') => void revealed.push([threadId, commentId]);
            const replyId = plugin.comments.thread(first.root.id)?.replies[1]?.id;
            globalThis.__protocol({ action: 'alphaino', comment: replyId });
            globalThis.__protocol({ action: 'alphaino', comment: first.root.id });
            globalThis.__protocol({ action: 'alphaino', comment: 'not-a-comment' });
            await commentPause(40);
            plugin.commentsUI.reveal = reveal;
            check('comments: a link to a comment opens its thread (a reply by its thread), and nothing for a malformed id', JSON.stringify(revealed) === JSON.stringify([[first.root.id, replyId], [first.root.id, '']]) && !!replyId);
        }
        filterButtons[0]?.click();
        await commentPause(40);
        const anchor2 = plugin.anchorFor('Biology/Bees.md', noteText, 0, 4);
        const second = await plugin.comments.addThread({ actor: 'user', anchor: anchor2, text: 'A second comment' });
        const reply = await plugin.comments.reply({ actor: 'alphaino', threadId: second.root.id, text: 'A reply to delete' });
        await commentPause(80);
        const marks = commentsView.contentEl.querySelectorAll('.alphaino-comment-rail .conversation-rail-mark');
        check('comments: one tick per thread on the rail, beside the list', marks.length === 2 && !!commentsView.contentEl.querySelector('.alphaino-comments-body.has-rail'));
        // Delete from ⋯ (the assistant's reply: the user's vault): the row says Deleted · Undo; Undo brings it back.
        const chooseFrom = (id, title) => {
            menus.length = 0;
            action(id, 'More actions')?.click();
            const item = menus.pop()?.items.find((entry) => entry.title === title);
            item?.run?.();
            return Boolean(item);
        };
        const chose = chooseFrom(reply.id, 'Delete');
        await commentPause(80);
        check('comments: ⋯ → Delete leaves Deleted · Undo where the reply was', chose && plugin.comments.record(reply.id)?.deleted === true && !!rowOf(reply.id)?.querySelector('.alphaino-discussion-undo'));
        rowOf(reply.id)?.querySelector('.alphaino-discussion-undo')?.click();
        await commentPause(80);
        check('comments: Undo brings the reply back', plugin.comments.record(reply.id)?.deleted === false && (rowOf(reply.id)?.textContent ?? '').includes('A reply to delete'));
        // A comment's text can be selected and copied (owner, 12-04): ⋯ → Copy takes the comment as written; a right-click
        // on text selected in the thread offers Copy (nothing without a selection); the sheet lets the text be selected.
        {
            const copied = [];
            Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
            const choseCopy = chooseFrom(reply.id, 'Copy');
            await commentPause(20);
            check('comments: ⋯ → Copy puts the whole comment on the clipboard, as written', choseCopy && copied.at(-1) === 'A reply to delete');
            // A clipboard that refuses (a window without focus): said, not silent.
            const saidBefore = calls.filter((c) => c[0] === 'notice').length;
            Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new w.DOMException('Document is not focused.', 'NotAllowedError'); } } });
            chooseFrom(reply.id, 'Copy');
            await commentPause(20);
            const saidNow = calls.filter((c) => c[0] === 'notice').slice(saidBefore).map((c) => String(c[1]));
            check('comments: a Copy the clipboard refuses says so', saidNow.includes('Could not copy.'));
            Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
            const textEl = rowOf(reply.id)?.querySelector('.alphaino-discussion-text');
            const rightClick = () => {
                menus.length = 0;
                const event = new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
                textEl?.dispatchEvent(event);
                return { event, menu: menus.pop() };
            };
            const selection = w.document.getSelection();
            selection.removeAllRanges();
            const bare = rightClick();
            const walker = w.document.createTreeWalker(textEl ?? w.document.body, w.NodeFilter.SHOW_TEXT);
            let words = walker.nextNode();
            while (words && !words.data.includes('reply')) words = walker.nextNode();
            const selectReply = () => {
                if (!words) return;
                const range = w.document.createRange();
                range.setStart(words, words.data.indexOf('reply'));
                range.setEnd(words, words.data.indexOf('reply') + 'reply'.length);
                selection.removeAllRanges();
                selection.addRange(range);
            };
            selectReply();
            const picked = rightClick();
            picked.menu?.items.find((entry) => entry.title === 'Copy')?.run?.();
            await commentPause(20);
            check('comments: right-click on text selected in a comment offers Copy, which copies just the selection; nothing without one',
                !!words && !bare.menu && !bare.event.defaultPrevented && picked.event.defaultPrevented && copied.at(-1) === 'reply');
            // In-note comments sit inside the note's editor (its scroller): only the thread's own editors keep their menu.
            const outer = textEl?.closest('.alphaino-comments-card');
            outer?.classList.add('cm-editor');
            selectReply();
            const inNote = rightClick();
            outer?.classList.remove('cm-editor');
            selection.removeAllRanges();
            check('comments: a thread inside the note’s editor (in-note comments) still offers Copy on a selection',
                !!outer && inNote.event.defaultPrevented && (inNote.menu?.items ?? []).some((entry) => entry.title === 'Copy'));
            const sheet = require('node:fs').readFileSync(require('node:path').join(path.dirname(process.argv[2]), 'styles.css'), 'utf8');
            check('comments: the sheet lets a comment’s text be selected (Obsidian turns selection off on its interface)', /\.alphaino-discussion-text\s*\{[^}]*user-select:\s*text/.test(sheet));
        }
        // Delete permanently asks inline first, then a receipt hides the whole thread; Undo removes the receipt.
        chooseFrom(second.root.id, 'Delete permanently');
        await commentPause(60);
        const confirmBox = card(second.root.id)?.querySelector('.alphaino-discussion-confirm');
        check('comments: Delete permanently asks first, saying the reply goes too', !!confirmBox && confirmBox.textContent.includes('its reply'));
        confirmBox?.querySelector('.alphaino-discussion-confirm-delete')?.click();
        await commentPause(100);
        const receipts = [...files.keys()].filter((f) => f.startsWith('Agent/.alphaino/comments/purged/'));
        check('comments: a deletion receipt hides the thread (its events stay)', receipts.length === 1 && !plugin.comments.thread(second.root.id) && !!plugin.comments.anyRecord(second.root.id));
        const ghostUndo = card(second.root.id)?.querySelector('.alphaino-discussion-undo');
        check('comments: the gone thread keeps an Undo row for a moment', !!ghostUndo);
        ghostUndo?.click();
        await commentPause(100);
        check('comments: Undo removes the receipt and the thread is back', !!plugin.comments.thread(second.root.id) && [...files.keys()].filter((f) => f.startsWith('Agent/.alphaino/comments/purged/')).length === 0);
        // Asking an agent with @ (Settings → Agents): the comment goes to its inbox at once; the row shows where it is.
        const agentHost = plugin.agentSettingsHost();
        agentHost.saveAgents([{ login: 'helper', name: 'Helper Bot', url: `127.0.0.1:${inboxPort}`, enabled: true }]);
        agentHost.setAgentToken('helper', 'smoke-token');
        const asked = await plugin.comments.addThread({ actor: 'user', anchor, text: '@helper what does the angle mean?' });
        for (let i = 0; i < 100 && !inboxCalls.some((c) => c.method === 'POST'); i += 1) await commentPause(20);
        const post = inboxCalls.find((c) => c.method === 'POST');
        check('agents: a comment with @ goes to the agent’s inbox at once, with its token and the thread to answer in', post?.path === '/plugins/clawbot/inbox' && post.auth === 'Bearer smoke-token' && post.body?.id === asked.root.id && post.body?.agent === 'helper' && post.body?.reply?.kind === 'alphaino-comment' && post.body?.reply?.thread === asked.root.id && post.body?.context?.note === 'Biology/Bees.md' && post.body?.device === 'mac');
        await commentPause(60);
        const agentChip = rowOf(asked.root.id)?.querySelector('.alphaino-discussion-agent');
        check('agents: the comment’s row says the agent has it queued', agentChip?.textContent === 'Helper Bot: Queued' && agentChip.dataset.tone === 'gray' && (agentChip.getAttribute('aria-label') ?? '').startsWith('In Helper Bot’s queue'));
        const notAsked = inboxCalls.length;
        await plugin.comments.addThread({ actor: 'alphaino', anchor, text: '@helper written by the chat' });
        await commentPause(100);
        check('agents: a comment AlphainO writes is never sent', inboxCalls.length === notAsked);
        // The @ menu in a comment box: typing @ lists the agents; Enter puts the name in.
        action(asked.root.id, 'Reply').click();
        await commentPause(40);
        const askBox = card(asked.root.id)?.querySelector('.alphaino-discussion-editor textarea');
        askBox?.focus();
        if (askBox) {
            askBox.value = 'Also ask @he';
            askBox.setSelectionRange(askBox.value.length, askBox.value.length);
            askBox.dispatchEvent(new w.Event('input', { bubbles: true }));
        }
        await commentPause(20);
        const mentionMenu = w.document.querySelector('.alphaino-mention-menu');
        check('agents: typing @ in a comment box lists the agents that can be asked', !!mentionMenu && mentionMenu.parentElement === w.document.body && mentionMenu.getAttribute('role') === 'listbox' && (mentionMenu.querySelector('.alphaino-mention-item.is-selected')?.textContent ?? '') === 'Helper Bot@helper');
        askBox?.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await commentPause(20);
        check('agents: Enter puts the agent’s name in, sends nothing yet, and closes the menu', askBox?.value === 'Also ask @helper ' && !w.document.querySelector('.alphaino-mention-menu') && plugin.comments.thread(asked.root.id)?.replies.length === 0);
        askBox?.blur();
        if (process.env.DUMP_COMMENTS) require('node:fs').writeFileSync(process.env.DUMP_COMMENTS, commentsView.contentEl.outerHTML);
        if (process.env.DUMP_COMMENTS_PEEK) {
            // The pointer on the rail: the card previews the nearest thread (no layout here, so the first).
            commentsView.contentEl.querySelector('.alphaino-comment-rail .conversation-rail-marks')?.dispatchEvent(new w.MouseEvent('pointerenter', { clientY: 0 }));
            await commentPause(50);
            require('node:fs').writeFileSync(process.env.DUMP_COMMENTS_PEEK, commentsView.contentEl.outerHTML);
        }
        await commentsView.onClose();
    }
    // Settings: AlphainZ's model settings and AlphainO's own sections in one page (DUMP_SETTINGS for a visual check).
    const tab = settingTabs[0];
    check('settings: a settings tab is registered', !!tab);
    if (tab) {
        w.document.body.appendChild(tab.containerEl);
        tab.display();
        await new Promise((r) => setTimeout(r, 300));
        const page = tab.containerEl.querySelector('[data-testid="alphaino-settings"]');
        check('settings: the model settings and the native sections draw', !!page && tab.containerEl.querySelectorAll('.setting-item-heading').length >= 2 && tab.containerEl.querySelectorAll('select').length >= 2);
        // Long Conversations: AlphainZ's four rows on its prefs and defaults.
        const longHeading = [...tab.containerEl.querySelectorAll('[role="heading"]')].find((h) => h.textContent === 'Long Conversations');
        const compactBox = tab.containerEl.querySelector('input[aria-label="Compact old exchanges automatically"]');
        const afterSelect = tab.containerEl.querySelector('select[aria-label="Compact after this many exchanges"]');
        const sizeSelect = tab.containerEl.querySelector('select[aria-label="Compact sooner above this size"]');
        const trimBox = tab.containerEl.querySelector('input[aria-label="Trim tool detail from old turns"]');
        check('settings: Long Conversations has AlphainZ’s four rows, on its defaults', !!longHeading && compactBox?.checked === true && afterSelect?.value === '10' && sizeSelect?.value === '80000' && trimBox?.checked === true && afterSelect?.options.length === 5 && sizeSelect?.options.length === 5);
        compactBox?.click();
        await new Promise((r) => setTimeout(r, 30));
        const offNow = plugin.prefs.get('contextCompactionEnabled') === false && tab.containerEl.querySelector('select[aria-label="Compact after this many exchanges"]')?.disabled === true && tab.containerEl.querySelector('select[aria-label="Compact sooner above this size"]')?.disabled === true;
        tab.containerEl.querySelector('input[aria-label="Compact old exchanges automatically"]')?.click();
        await new Promise((r) => setTimeout(r, 30));
        check('settings: turning compaction off sets the pref and greys out its two sizes; on again restores them', offNow && plugin.prefs.get('contextCompactionEnabled') === true && tab.containerEl.querySelector('select[aria-label="Compact after this many exchanges"]')?.disabled === false);
        const afterNow = tab.containerEl.querySelector('select[aria-label="Compact after this many exchanges"]');
        afterNow.value = '6';
        afterNow.dispatchEvent(new w.Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
        const pickedSix = plugin.prefs.get('contextCompactionAfterRuns') === 6;
        tab.containerEl.querySelector('input[aria-label="Trim tool detail from old turns"]')?.click();
        await new Promise((r) => setTimeout(r, 30));
        check('settings: choosing 6 exchanges and unticking the trim set their prefs', pickedSix && plugin.prefs.get('contextPruneOldToolDetail') === false);
        plugin.prefs.set('contextCompactionAfterRuns', 10);
        plugin.prefs.set('contextPruneOldToolDetail', true);
        // Agents: who can be asked with @, kept on this computer; Check asks the inbox whether it takes the token.
        const settingRow = (name) => [...tab.containerEl.querySelectorAll('.setting-item')].find((row) => row.querySelector('.setting-item-name')?.textContent === name);
        const agentsHeading = settingRow('Agents');
        const addressBox = settingRow('Inbox address')?.querySelector('input');
        const tokenBox = settingRow('Token')?.querySelector('input');
        check('settings: Agents lists the agent with its name, address and a saved token', !!agentsHeading?.classList.contains('setting-item-heading') && !!settingRow('Helper Bot')?.classList.contains('alphaino-agent-head') && settingRow('Name after @')?.querySelector('input')?.value === 'helper' && addressBox?.value === `127.0.0.1:${inboxPort}` && tokenBox?.type === 'password' && tokenBox.value === '' && tokenBox.placeholder === 'Saved');
        // Asking with @ in a note's text: on by default, this computer's choice (local storage), with the @ menu registered for notes.
        const bodyToggle = settingRow('Ask with @ in notes')?.querySelector('.checkbox-container');
        const onAtFirst = bodyToggle?.classList.contains('is-enabled') === true && !localStore.has('alphaino-body-asks');
        bodyToggle?.click();
        const bodyOff = localStore.get('alphaino-body-asks') === false;
        bodyToggle?.click();
        check('settings: Ask with @ in notes is on by default and kept on this computer', onAtFirst && bodyOff && !localStore.has('alphaino-body-asks') && (globalThis.__editorSuggests || []).length === 1);
        const before = inboxCalls.length;
        settingRow('Connection')?.querySelector('button')?.click();
        for (let i = 0; i < 100 && settingRow('Connection')?.querySelector('.setting-item-description')?.textContent === 'Checking…'; i += 1) await new Promise((r) => setTimeout(r, 20));
        const checkCall = inboxCalls[before];
        check('settings: Check looks the token up at the inbox without sending anything', settingRow('Connection')?.querySelector('.setting-item-description')?.textContent === 'Connected: the inbox takes this token.' && checkCall?.method === 'GET' && checkCall.ids === 'alphaino-check' && !inboxCalls.slice(before).some((c) => c.method === 'POST'));
        // Way: Connects to AlphainO shows the address the agent adds to its MCP servers instead of the inbox rows.
        const pickWay = async (value) => {
            const select = settingRow('Way')?.querySelector('select');
            if (!select) return;
            select.value = value;
            select.dispatchEvent(new w.Event('change', { bubbles: true }));
            await new Promise((r) => setTimeout(r, 50));
        };
        await pickWay('connect');
        const connectRow = settingRow('Address for the agent');
        const connectText = connectRow?.querySelector('.setting-item-description')?.textContent ?? '';
        check('settings: Way → Connects to AlphainO replaces the inbox rows with the address for the agent', !!connectRow && !settingRow('Inbox address') && plugin.agentSettingsHost().agents()[0]?.mode === 'connect' && (plugin.mcpEnabled() ? connectText.includes('/alphaino/mcp?agent=helper') : connectText.startsWith('Turn on the MCP server first')));
        await pickWay('push');
        check('settings: back to Sends to its inbox, the inbox rows return', !!settingRow('Inbox address') && plugin.agentSettingsHost().agents()[0]?.mode === 'push');
        // The owner's way in (12-03): a new agent named claude while it still sends (refused, and said why), then
        // Connects to AlphainO: it stays, takes the name and shows the address. It used to vanish on the redraw.
        const lastRow = (name) => [...tab.containerEl.querySelectorAll('.setting-item')].filter((row) => row.querySelector('.setting-item-name')?.textContent === name).pop();
        const typeInto = (input, value) => {
            if (!input) return;
            input.value = value;
            input.dispatchEvent(new w.Event('input', { bubbles: true }));
        };
        const addAgent = async () => {
            [...tab.containerEl.querySelectorAll('button')].find((button) => button.textContent === 'Add an agent')?.click();
            await new Promise((r) => setTimeout(r, 30));
        };
        const pickLastWay = async (value) => {
            const select = lastRow('Way')?.querySelector('select');
            if (!select) return;
            select.value = value;
            select.dispatchEvent(new w.Event('change', { bubbles: true }));
            await new Promise((r) => setTimeout(r, 50));
        };
        await addAgent();
        typeInto(lastRow('Display name')?.querySelector('input'), 'Claude');
        typeInto(lastRow('Name after @')?.querySelector('input'), 'claude');
        const refusedWhy = lastRow('Name after @')?.querySelector('.setting-item-description')?.textContent ?? '';
        await pickLastWay('connect');
        const savedClaude = plugin.agentSettingsHost().agents().find((agent) => agent.login === 'claude');
        check('settings: a new agent named claude stays once switched to Connects to AlphainO, saved under that name, and was told why first', refusedWhy.includes('Connects to AlphainO') && savedClaude?.mode === 'connect' && savedClaude?.name === 'Claude' && !!settingRow('Claude') && lastRow('Name after @')?.querySelector('input')?.value === 'claude' && !!lastRow('Address for the agent'));
        // A new agent switched to connecting before it has a name stays on screen too, asking for the name.
        await addAgent();
        await pickLastWay('connect');
        check('settings: a new agent switched to Connects to AlphainO before it has a name stays, asking for the name', !!settingRow('New agent') && lastRow('Address for the agent')?.querySelector('.setting-item-description')?.textContent === 'Enter the name after @ first.');
        if (process.env.DUMP_SETTINGS) require('node:fs').writeFileSync(process.env.DUMP_SETTINGS, tab.containerEl.outerHTML);
        tab.hide();
    }
    await (reopened ?? view).onClose();
    // As Obsidian unloads a plugin: what it registered goes first (newest first), then onunload.
    for (const cleanup of plugin._cleanups.splice(0).reverse()) {
        try { cleanup(); } catch {}
    }
    await plugin.onunload();
    server.close();
    zoteroServer.close();
    inboxServer.close();
})().catch((error) => { console.error('SMOKE ERROR', error); process.exitCode = 1; server.close(); zoteroServer.close(); inboxServer.close(); });
