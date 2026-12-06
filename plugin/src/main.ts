/**
 * AlphainO: AlphainZ's research assistant, in Obsidian's right sidebar.
 */
import { FileSystemAdapter, MarkdownView, Notice, Platform, Plugin, TFile, TFolder, View, addIcon, type Editor, type WorkspaceLeaf, type WorkspaceSplit } from 'obsidian';
import { watch, type FSWatcher } from 'fs';
import * as nodePath from 'path';
import { PROVIDER_PRESETS, type ProviderPresetId } from '@beaver/agent-llm/openAICompatible';
import { readRunLimits } from '@beaver/agent-llm/runLimits';
import { buildChatProvider, type BuiltProvider } from './agent/provider';
import { nodeFetch } from './agent/nodeFetch';
import { AGENTS_KEY, AgentInbox, BODY_ASKS_KEY, OUTBOX_KEY, agentTokenSecret, normalizeAgents, type AgentConfig, type FetchLike } from './agents/inbox';
import { connectedStatuses } from './agents/asks';
import { REQUEST_WRITE_TOOLS, createRequestToolDispatcher, requestToolSchemas } from './agents/requestTools';
import type { AgentSettingsHost } from './agents/settingsSection';
import { setAgentStatusSource } from './comments/ui/agentStatus';
import { setAgentNameSource } from './comments/ui/dom';
import { setMentionSource } from './comments/ui/mentions';
import { buildSystemPrompt, type SystemPromptOptions } from './agent/systemPrompt';
import type { AttachedImage, Quote } from './agent/quote';
import { explainPrompt } from './agent/explain';
import { captureAnchor, normalized, resolveAnchor } from './comments/anchor';
import { EditorContext } from './context/editorContext';
import { KeptSelection } from './context/keptSelection';
import { isExcludedPath } from './search/paths';
import { LINE_END_ATTR, LINE_START_ATTR, liveSectionInfo } from './context/readingSelection';
import { CommentStore } from './comments/store';
import { isCommentId } from './comments/journal';
import { commentToolSchemas, createCommentToolDispatcher } from './comments/tools';
import { CommentsView, VIEW_TYPE_COMMENTS, type CommentDraft } from './comments/CommentsView';
import { CommentsController } from './comments/controller';
import { askLine, createAgentSuggest, createBodyAsks } from './comments/bodyAsks';
import { commentSettingsFrom } from './comments/ui/types';
import type { CommentAnchor } from './comments/anchor';
import type { EditorView } from '@codemirror/view';
import { SUGGESTIONS_TOOLS, combineToolSets, type ToolSet } from './agent/tools';
import { SKILL_TOOLS, skillsGuidance } from './skills';
import { AlphainZClient, zoteroForQuestion, zoteroTools, type ZoteroTools } from './zotero';
import { NoteIndex } from './search';
import { buildNoteEmbedder, isEmbeddingPreset } from './search/embedder';
import { ImageIndex } from './search/imageIndex';
import { createImageToolDispatcher, imageToolSchemas } from './tools/imageTools';
import { vaultTools } from './tools/vaultTools';
import { createNoteMetaToolDispatcher, noteMetaToolSchemas } from './tools/noteMetaTools';
import { CREATE_NOTE_SCHEMA, createNoteDispatcher, safeTitle } from './tools/createNote';
import { EDIT_NOTE_SCHEMA, EDIT_STATUS_SCHEMA, EditRegistry, createEditDispatcher } from './edits/tool';
import { WRITE_TOOL_CATEGORY, permissionGuidance } from './permissions/policy';
import { READ_ONLY_ERROR, changeBoard, gateTools } from './permissions/gate';
import { checkChange, snapshotChange, type CheckDeps } from './permissions/checks';
import { cleanPasted, type AttachedFile } from './files/attachments';
import { attachedFileTools } from './files/tool';
import { locateNote } from './tools/vaultTools';
import { chunkAt, jumpToChunk, reviewExtension, reviewLabels, setSettledListener, settleAll, settleChunk } from './edits/review';
import { AlphainOMcpServer, DEFAULT_MCP_PORT, MCP_PATH, MCP_SERVER_NAME, bridgeScript, type McpTools } from './mcp/server';
import { isDestructiveTool, isReadOnlyTool } from './mcp/readOnly';
import type { ThreadCompaction } from '@beaver/agent-llm/threadCompaction';
import { validPort } from './settings';
import { ollamaApiBaseUrl } from './agent/provider';
import { defaultDataFolder, followRename } from './dataFolder';
import { t } from './i18n';
import { PANDA_ICON, PANDA_SVG } from './icon';
import { installRuntime } from './runtime';
import { DEFAULT_SETTINGS, PrefStore, settingsSnapshot, startupSettings, withSyncedSettings, type AlphainOSettings } from './settings';
import { AlphainOSettingTab } from './settingsTab';
import { ConversationStore, type Conversation } from './store/conversations';
import { DraftShelf } from './view/drafts';
import { chatMarkdown } from './view/chatContent';
import { chooseFolder } from './settings/confirm';
import { ChatView, VIEW_TYPE_CHAT } from './view/ChatView';

const DEVICE_ID_KEY = 'alphaino-device-id';
/** Local storage key: whether AlphainZ has offered its tools on this computer. */
const ZOTERO_SEEN_KEY = 'alphaino-zotero-seen';
/**
 * Local storage keys: whether the chat and the comments have been put in the right sidebar on this computer
 * (placeViewsOnce). Not in data.json: that syncs with the vault to computers whose sidebars never had them.
 */
const CHAT_PLACED_KEY = 'alphaino-chat-placed';
const COMMENTS_PLACED_KEY = 'alphaino-comments-placed';
/** The tabs open when AlphainO was last turned off, to put back when it is turned on (this computer only). */
const TABS_TO_RESTORE_KEY = 'alphaino-tabs-to-restore';
/** Local storage key: the vault's permissions as this computer last read or set them (settings.ts, startupSettings). */
const PERMISSIONS_KEPT_KEY = 'alphaino-permissions';

/** What AlphainO reads of a tab group (Obsidian's WorkspaceTabs, not in the public API). */
interface TabGroup {
    children?: WorkspaceLeaf[];
    currentTab?: number;
    selectTab?: (leaf: WorkspaceLeaf) => void;
}

/** The tab a tab group shows, or null. */
function shownTab(group: TabGroup | null | undefined): WorkspaceLeaf | null {
    if (!group || !Array.isArray(group.children) || typeof group.currentTab !== 'number') return null;
    return group.children[group.currentTab] ?? null;
}

/** What a chat command asks of the open chat. */
export type ChatCommand = 'new-chat' | 'history' | 'outline' | 'focus';

/** What Claude is told about this server when it connects (it reads English). */
const MCP_INSTRUCTIONS = [
    "You have access to the user's Obsidian vault through AlphainO.",
    'Use these tools when the task would benefit from the user’s own notes: what they wrote about a topic, their plans, drafts and',
    'references, or the comments they left on their notes.',
    '',
    '## Tool strategy',
    '- `get_active_note` tells you which note the user has open and what they selected.',
    '- To find notes by meaning use `note_search_by_topic` when it is listed; by words or a quoted phrase, `search_vault_fulltext`;',
    '  by title, tag, property, folder or date, `note_search_by_metadata`. `list_notes`, `list_folders` and `list_tags` show how the vault is organised.',
    '- Read a note with `read_note` (whole, by heading, or by lines) before making claims about it; `search_in_note` finds where a word is',
    '  in a long note, and `get_note_metadata` gives its outline. `get_note_links` follows links and backlinks.',
    '- Comments: `get_comments` and `find_comments` read the threads (each with its passage); `add_comment`, `reply_to_comment` and',
    '  `resolve_comment` write them, signed as Claude. Quote passages exactly as they appear in the note.',
    '- `create_note` adds a new note (it never changes an existing one).',
    '',
    '## Citations',
    'Name notes with the `link` the results give, e.g. `[[Folder/Note#Heading]]`, so the user can open them in Obsidian.',
].join('\n');

/** What an agent that connects under its name (Settings → Agents) is told besides MCP_INSTRUCTIONS. */
function agentInstructions(login: string): string {
    return [
        MCP_INSTRUCTIONS.replace('signed as Claude', `signed with your name (@${login})`),
        '',
        '## Requests',
        `The user asks you in comments on their notes, with @${login} or by replying to a comment of yours. \`list_requests\` lists`,
        'the ones with work left, oldest first. For each: `update_request` with state "working", do what it asks (read the note and',
        'search the vault first), then `answer_request` with your answer, which goes into the thread. If you need the user to decide',
        'something, ask it with `answer_request` and state "input-required": the request comes back once they answer. If you cannot',
        'do it, `update_request` with "failed" and say why. Write in the language of the request.',
        '',
        `A request with "in_body": true was typed in the note's text: @${login} at \`line\`, alone or followed by what the user wants.`,
        'Read the note around it (the heading it is under, the paragraphs before and after) to see what is wanted, then decide:',
        '- Something to put in the note (complete, rewrite, translate, tidy, write a section, fill in references…): change the note',
        `  with \`edit_note\`, putting what you wrote where the @${login} and its request were (they go), change nothing else the user`,
        '  wrote, then `answer_request` with one or two sentences on what you changed.',
        '- An answer, an opinion, a check, or something the user must decide: answer in the thread with `answer_request` and leave',
        `  the note alone (the @${login} stays; the user removes it).`,
        `If "marker_present" is false, the user took the @${login} out: \`update_request\` with "completed" and a short note, nothing else.`,
    ].join('\n');
}

/** This computer's kind, kept with what an agent records (`device`). */
function platformName(): string {
    try {
        return Platform.isMacOS ? 'mac' : Platform.isWin ? 'windows' : Platform.isLinux ? 'linux' : 'other';
    } catch {
        return 'other';
    }
}

/** How the model is told to use the comments (it reads English). */
const COMMENT_GUIDANCE = [
    'The user comments on passages of their notes, like margin notes in a document review. `get_comments` lists the threads on a note',
    '(with the passage each is on) and `find_comments` searches them across the vault. You can comment too (`add_comment`, quoting the passage',
    'exactly), answer in a thread (`reply_to_comment`) and resolve one (`resolve_comment`). When asked to work through comments, take the',
    'threads one by one: do what each asks, say in a reply what you did, then resolve it. Comment only when asked to review or annotate.',
].join(' ');

/** How the model is told to use the vault's tools (it reads English). */
const VAULT_GUIDANCE = [
    "The user's notes are reachable through the vault tools: `get_active_note` (the note open in the editor and any selected text),",
    '`read_note` (a note, whole or by heading or lines), `search_in_note` (where a word is in one note), `get_note_metadata` (properties,',
    'tags, outline, links), `get_note_links` (links and backlinks), `note_search_by_metadata` (by title, tag, property, folder, date),',
    '`list_notes`, `list_folders`, `list_tags`, `search_vault_fulltext` (words and quoted phrases) and, when an embedding model is set up,',
    '`note_search_by_topic` (by meaning). Read a note before you answer about it; do not answer from its title. Cite notes with the',
    '`link` the results give (`[[Note#Heading]]`), so the user can click through; never make up a link.',
].join(' ');

/** What a question's tool sets may depend on: whether the chosen model can see pictures. */
export interface RunContext {
    vision: boolean;
    /** The files attached anywhere in the chat, the new question's included (read with `read_attached_file`). */
    files?: AttachedFile[];
    /** The chat and answer that a change waiting for approval shows its card in. */
    place?: { threadId: string; runId: string };
}

export default class AlphainOPlugin extends Plugin {
    settings: AlphainOSettings = { ...DEFAULT_SETTINGS };
    /** The settings as this computer last read data.json or wrote it (onExternalSettingsChange weighs changes against it). */
    private savedSettings: AlphainOSettings = { ...DEFAULT_SETTINGS };
    /** data.json lacked the permissions this computer had: they go back into it with the first save. */
    private permissionsRestored = false;
    prefs!: PrefStore;
    conversations!: ConversationStore;
    private saveTimer: number | null = null;
    private ribbonEl: HTMLElement | null = null;
    private readonly settingsListeners = new Set<() => void>();
    private readonly quoteListeners = new Set<(quote: Quote | null, text?: string, sendNow?: boolean) => void>();
    private readonly commentListeners = new Set<(request: { kind: 'draft' } | { kind: 'thread'; threadId: string }) => void>();
    private commentDraft: CommentDraft | null = null;
    /** Text for the chat's message box, handed over with a passage (Ask AlphainO about a comment). */
    pendingInput: string | null = null;
    /** A passage asked about before the chat was open, for it to pick up. */
    pendingQuote: Quote | null = null;
    /** Half-written messages, per conversation, kept while Obsidian runs (AlphainZ's parked drafts). */
    readonly drafts = new DraftShelf();
    /** The conversation the chat showed when it was closed; it reopens with it, as AlphainZ's pane keeps its chat. */
    lastConversation: Conversation | null = null;
    /** A chat a link asked for (obsidian://alphaino?thread=…), until the chat opens it. */
    pendingThread: { id: string; runId?: string } | null = null;
    private readonly threadListeners = new Set<(id: string, runId?: string) => void>();
    /** The handed-over passage and question go at once ("Explain"), once the chat is open. */
    pendingSend = false;
    /** What `handOver` is delivering, until a chat takes it (see there). */
    pendingHandOver: object | null = null;
    /** AlphainZ's library tools, while the Zotero setting is on. */
    zotero: ZoteroTools | null = null;
    /** The note in view and the passage selected in it, for the chat's context chips. */
    editorContext!: EditorContext;
    private keptSelection!: KeptSelection;
    /** The comment threads on the vault's notes (Orbit's journal, in the data folder). */
    comments!: CommentStore;
    /** Asks to agents written in comments here (Settings → Agents); see src/agents/inbox. */
    agentInbox!: AgentInbox;
    private agentList: AgentConfig[] = [];
    private agentsChangedTimer: number | null = null;
    /** Orbit Comments' surfaces: threads, the margin, marks, the selection pill, the floating card, Reading view. */
    commentsUI!: CommentsController;
    private commentsWatcher: FSWatcher | null = null;
    private commentsWatchTimer: number | null = null;
    /** The comments folder watched, or waited for while it is not there yet (vault path); null before the first watch. */
    private commentsWatched: string | null = null;
    /** The data folder a rename just moved it to: the same comments, so they are not read from scratch. */
    private dataFolderFollowed: string | null = null;
    private commentsRetryTimer: number | null = null;
    /** Whether the saved layout had AlphainO's tabs when the plugin loaded (placeViewsOnce). */
    private tabsInLayout = { chat: false, comments: false };
    /** Set when the plugin is turned off: nothing new starts after that. */
    private unloaded = false;
    /** The search index of the vault's notes (keywords always, meanings with an embedding model). */
    noteIndex: NoteIndex | null = null;
    /** The vault's pictures, found by what they show (Settings → Note search → Pictures). */
    imageIndex: ImageIndex | null = null;
    /** What became of the edits the assistant (or Claude) made, piece by piece. */
    readonly edits = new EditRegistry();
    /** The MCP server for Claude, while it is turned on. */
    mcp: AlphainOMcpServer | null = null;
    private mcpKey = '';
    private embedderKey = '';
    zoteroClient: AlphainZClient | null = null;
    private zoteroKey = '';

    async onload(): Promise<void> {
        const started = startupSettings(await this.loadData(), this.keptPermissions());
        this.settings = started.settings;
        this.savedSettings = settingsSnapshot(this.settings);
        this.permissionsRestored = started.restored;
        // This computer keeps the vault's permissions as it last saw them, for a data.json saved without them.
        this.keepPermissions();
        this.settingsListeners.add(() => this.keepPermissions());
        // Keys live in Obsidian's secret storage from the start, so a hand-added endpoint's key is there for the first question.
        this.prefs = new PrefStore(() => this.settings, () => this.requestSave(), this.app.secretStorage);
        installRuntime(this.prefs, false);
        this.syncZotero();
        this.settingsListeners.add(() => this.syncZotero());
        this.embedderKey = this.embedderSignature();
        const embedder = this.buildEmbedder();
        this.noteIndex = new NoteIndex({ app: this.app, embedder, excludedFolders: this.excludedFolders() });
        // The pictures share the notes' embedding model and wait for the notes to be indexed first.
        this.imageIndex = new ImageIndex({
            app: this.app,
            embedder,
            enabled: this.prefs.get('vaultImageIndex') === true,
            excludedFolders: this.excludedFolders(),
            waitForTurn: () => this.noteIndex?.whenIdle() ?? Promise.resolve(),
        });
        this.settingsListeners.add(() => this.syncNoteIndex());
        // A change of excluded folders takes a note now left out off the message box, and offers one let back in.
        this.settingsListeners.add(() => {
            this.editorContext?.recheck();
            this.editorContext?.refreshNote();
        });
        const vault = vaultTools({ app: this.app, getIndex: () => this.noteIndex, getExcludedFolders: () => this.excludedFolders() });
        this.toolSets.push(() => ({ schemas: vault.schemas(), dispatch: vault.dispatcher }));
        const noteMeta = createNoteMetaToolDispatcher({ app: this.app, getExcludedFolders: () => this.excludedFolders() });
        this.toolSets.push(() => ({ schemas: noteMetaToolSchemas(), dispatch: noteMeta }));
        // Pictures: the search while the picture index is on; the viewer for a model that can see pictures.
        const imageTools = (looking: 'tool' | 'file' | 'none') =>
            createImageToolDispatcher({ app: this.app, getIndex: () => this.imageIndex, getExcludedFolders: () => this.excludedFolders(), looking });
        const imagesSeen = imageTools('tool');
        const imagesUnseen = imageTools('none');
        const imagesOverMcp = imageTools('file');
        this.toolSets.push((context) => {
            const schemas = imageToolSchemas({ search: this.imageIndex?.active() === true, view: context.vision });
            return schemas.length > 0 ? { schemas, dispatch: context.vision ? imagesSeen : imagesUnseen } : null;
        });
        // Edits go into the note at once, marked for review piece by piece (src/edits).
        reviewLabels.accept = t('Accept change');
        reviewLabels.reject = t('Reject change');
        this.registerEditorExtension(reviewExtension());
        setSettledListener((chunk, outcome) => this.edits.settle(chunk, outcome));
        this.register(() => setSettledListener(null));
        const edit = createEditDispatcher({ app: this.app, registry: this.edits, newId: () => crypto.randomUUID(), getExcludedFolders: () => this.excludedFolders() });
        this.toolSets.push(() => ({ schemas: [EDIT_NOTE_SCHEMA], dispatch: edit }));
        this.addReviewCommands();
        // The comment threads come before any comment tool: a tool set keeps the store it is given.
        this.comments = new CommentStore(this.app.vault.adapter, () => this.dataFolder());
        this.startAgents();
        // Claude gets the same tools through MCP, writing comments as Claude, plus create_note.
        const claudeComments = createCommentToolDispatcher({ app: this.app, store: this.comments, actor: 'claude', getExcludedFolders: () => this.excludedFolders() });
        const createNote = createNoteDispatcher(this.app, { getExcludedFolders: () => this.excludedFolders() });
        // The chat creates notes too (since 11-30), under the permission rules like every change (src/permissions).
        this.toolSets.push(() => ({ schemas: [CREATE_NOTE_SCHEMA], dispatch: createNote }));
        // Files the user attached to the chat: read by pages or lines, and nothing else outside the vault (src/files).
        this.toolSets.push((context) =>
            context.files?.some((file) => file.format !== 'image')
                ? attachedFileTools({ app: this.app, files: () => context.files ?? [], device: this.deviceId(), excludedFolders: () => this.excludedFolders() })
                : null,
        );
        this.promptSections.push(() => permissionGuidance(this.settings.permissions));
        this.register(() => changeBoard.clear());
        // Pasted pictures are kept on this computer for 30 days.
        const cleanup = window.setTimeout(() => void cleanPasted().catch(() => 0), 60_000);
        this.register(() => window.clearTimeout(cleanup));
        this.mcpTools = (client) => {
            // An agent that connects under its name (Settings → Agents, "Connects to AlphainO", turned on here) writes
            // comments as itself and gets its requests; a client that gives no name is Claude.
            const agent = client ? this.connectedAgents().find((one) => one.login === client) : undefined;
            if (client && !agent) return null;
            const requests = agent
                ? {
                      schemas: requestToolSchemas(),
                      dispatch: createRequestToolDispatcher({
                          store: this.comments,
                          agent: agent.login,
                          device: platformName(),
                          getExcludedFolders: () => this.excludedFolders(),
                          noteText: (path) => this.noteText(path),
                      }),
                  }
                : null;
            const combined = combineToolSets([
                { schemas: vault.schemas(), dispatch: vault.dispatcher },
                { schemas: noteMetaToolSchemas(), dispatch: noteMeta },
                // MCP results carry text only here: Claude gets the search, and reads a picture it finds from the file.
                { schemas: imageToolSchemas({ search: this.imageIndex?.active() === true, view: false }), dispatch: imagesOverMcp },
                {
                    schemas: commentToolSchemas(),
                    dispatch: agent ? createCommentToolDispatcher({ app: this.app, store: this.comments, actor: agent.login, getExcludedFolders: () => this.excludedFolders() }) : claudeComments,
                },
                ...(requests ? [requests] : []),
                { schemas: [CREATE_NOTE_SCHEMA], dispatch: createNote },
                { schemas: [EDIT_NOTE_SCHEMA, EDIT_STATUS_SCHEMA], dispatch: edit },
            ]);
            // Read only (Settings → Permissions) leaves the writing tools out over MCP too. Otherwise Claude asks the user
            // before each one (they are marked as writing), which is the approval the other levels ask for.
            if (this.settings.permissions.level === 'read_only') {
                const writes = (name: string) => name in WRITE_TOOL_CATEGORY || (REQUEST_WRITE_TOOLS as readonly string[]).includes(name);
                return {
                    schemas: combined.schemas.filter((schema) => !writes(schema.name)),
                    dispatch: (name: string, args: Record<string, unknown>, context: { toolCallId: string }) =>
                        writes(name) ? Promise.resolve({ error: READ_ONLY_ERROR }) : combined.dispatch(name, args, context),
                    readOnly: isReadOnlyTool,
                    destructive: isDestructiveTool,
                };
            }
            // Only the tools known to read are marked so: a tool added later counts as writing until it is listed.
            // edit_note is marked as one that can replace text, so a client that skips asking for additive tools still asks.
            return { schemas: combined.schemas, dispatch: combined.dispatch, readOnly: isReadOnlyTool, destructive: isDestructiveTool };
        };
        this.settingsListeners.add(() => void this.syncMcp());
        this.promptSections.push(() => VAULT_GUIDANCE);
        this.conversations = new ConversationStore(
            this.app.vault.adapter,
            () => this.dataFolder(),
            this.manifest.version,
            this.deviceId(),
        );

        this.toolSets.push(() => ({
            schemas: commentToolSchemas(),
            dispatch: createCommentToolDispatcher({ app: this.app, store: this.comments, actor: 'alphaino', getExcludedFolders: () => this.excludedFolders() }),
        }));
        // Changes waiting for the user are kept with their answers in the conversation files (src/permissions): checked
        // against the vault and made from their cards after a restart, or on another computer the vault syncs to.
        const cardComments = createCommentToolDispatcher({ app: this.app, store: this.comments, actor: 'alphaino', getExcludedFolders: () => this.excludedFolders() });
        const changeDeps: CheckDeps = {
            noteText: async (noteId) => {
                const found = locateNote(this.app, noteId, this.excludedFolders());
                if (!('file' in found)) return null;
                const open = this.app.workspace
                    .getLeavesOfType('markdown')
                    .map((leaf) => leaf.view)
                    .find((view): view is MarkdownView => view instanceof MarkdownView && view.file?.path === found.file.path);
                return { path: found.file.path, text: open ? open.editor.getValue() : await this.app.vault.read(found.file) };
            },
            fileText: async (path) => {
                const file = this.app.vault.getAbstractFileByPath(path);
                return file instanceof TFile ? this.app.vault.read(file) : null;
            },
            folderExists: (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFolder,
            activePath: () => this.app.workspace.getActiveFile()?.path ?? null,
            comments: async () => {
                await this.comments.load();
                return this.comments;
            },
        };
        this.register(
            changeBoard.connect({
                device: this.deviceId(),
                persist: (threadId, runId, records) => this.conversations.setRunChanges(threadId, runId, records),
                stored: (threadId, runId, id) => this.conversations.storedChange(threadId, runId, id),
                execute: async (tool, args) => {
                    const context = { toolCallId: `card-${crypto.randomUUID()}` };
                    if (tool === 'create_note') return createNote(tool, args, context);
                    if (tool === 'edit_note') return edit(tool, args, context);
                    return cardComments(tool, args, context);
                },
                check: (item) => checkChange(changeDeps, item),
                snapshot: (tool, args) => snapshotChange(changeDeps, tool, args),
            }),
        );
        this.promptSections.push(() => COMMENT_GUIDANCE);
        // Obsidian's skills (src/skills): the system prompt lists them, and read_skill hands over one's instructions.
        this.toolSets.push(() => SKILL_TOOLS);
        this.promptSections.push(skillsGuidance);
        // The tabs the saved layout already has, seen before the views are registered (see placeViewsOnce).
        this.tabsInLayout = {
            chat: this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT).length > 0,
            comments: this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS).length > 0,
        };
        this.registerView(VIEW_TYPE_COMMENTS, (leaf) => new CommentsView(leaf, this));
        // Orbit Comments' surfaces. In-note comments (margin, selection pill, floating cards) are a switch, off by
        // default: then a new comment and a click on commented text go to the sidebar list.
        this.commentsUI = new CommentsController({
            app: this.app,
            store: this.comments,
            plugin: this,
            getSettings: () => commentSettingsFrom(this.prefs.get('commentSettings')),
            setSettings: (next) => this.prefs.set('commentSettings', next),
            excludedFolders: () => this.excludedFolders(),
            dataFolder: () => this.dataFolder(),
            openList: () => this.openComments(),
            composeInList: (capture) => this.composeInList(capture.anchor),
            showInList: (threadId) => void this.openThread(threadId),
            readingSelection: (path) => {
                const selection = this.editorContext?.current.selection;
                return selection && selection.mode === 'reading' && selection.path === path && selection.from >= 0
                    ? { text: selection.source, from: selection.from, to: selection.to }
                    : null;
            },
            askAbout: (threadId) => void this.askAboutThread(threadId),
            notice: (message) => new Notice(message),
        });
        this.commentsUI.register();
        // "@name" typed in a note asks that agent once its line is done (src/comments/bodyAsks.ts); the @ menu offers the names.
        const ui = this.commentsUI;
        const bodyAsks = createBodyAsks({
            get active() {
                return ui.active;
            },
            agents: () => new Set(this.bodyAsksOn() ? this.askableAgents().map((agent) => agent.login) : []),
            noteOf: (view) => ui.noteOfEditor(view),
            ask: (request) => ui.askFromBody(request),
        });
        this.registerEditorExtension(bodyAsks.extension);
        // A line still being written when AlphainO is turned off or Obsidian quits is done then (registered after the
        // comments, so it runs before they go: a plugin's cleanups run newest first).
        this.register(() => bodyAsks.flush());
        this.registerEvent(this.app.workspace.on('quit', () => bodyAsks.flush()));
        this.registerEditorSuggest(
            createAgentSuggest(this.app, (editor) => {
                const cm = (editor as unknown as { cm?: EditorView }).cm;
                return this.bodyAsksOn() && Boolean(cm && ui.noteOfEditor(cm));
            }),
        );
        // Excluded folders, the data folder or the comment settings may change in the settings or in a synced data.json.
        this.register(this.onSettingsChange(() => this.commentsUI.refresh()));
        this.addCommand({ id: 'open-comments', name: t('Open comments'), callback: () => void this.openComments() });
        this.addCommand({
            id: 'comment',
            name: t('Comment on the selection or the whole note'),
            // Not an editor command: Obsidian offers those only while a note is edited, and this one also takes a
            // selection in Reading view.
            checkCallback: (checking) => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!view?.file) return false;
                if (!checking) this.commentsUI.commentOnSelection();
                return true;
            },
        });
        this.addCommand({
            id: 'comment-document',
            name: t('Comment on the whole note'),
            checkCallback: (checking) => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!view?.file) return false;
                if (!checking) this.commentsUI.commentOnDocument();
                return true;
            },
        });
        this.addCommand({ id: 'toggle-margin', name: t('Show comments in the margin'), callback: () => this.commentsUI.toggleMargin() });
        // A note in an excluded folder is not offered with questions (AlphainZ's exclusion boundary).
        this.editorContext = new EditorContext(this.app, (path) => !isExcludedPath(path, this.excludedFolders()));
        this.registerEditorExtension(this.editorContext.extension());
        // The passage on offer stays drawn in its note while the page's own selection is elsewhere (in the chat, say).
        this.keptSelection = new KeptSelection({
            selection: () => this.editorContext.current.selection,
            inPage: () => this.editorContext.selectionInPage,
            editors: () => this.editorViews(),
            shown: () => this.alphainOInView(),
        });
        this.registerEditorExtension(this.keptSelection.editorExtension());
        this.editorContext.subscribe(() => this.keptSelection.schedule());
        this.registerEvent(this.app.workspace.on('layout-change', () => this.keptSelection.schedule()));
        this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.keptSelection.schedule()));
        // Bringing the chat's tab forward again sends only this one.
        this.registerEvent(this.app.workspace.on('resize', () => this.keptSelection.schedule()));
        // Reading view: every rendered block carries the source lines it came from, so a selection there can be found in the note.
        this.registerMarkdownPostProcessor((el, ctx) => {
            const info = ctx.getSectionInfo(el);
            if (!info) return;
            el.setAttribute(LINE_START_ATTR, String(info.lineStart));
            el.setAttribute(LINE_END_ATTR, String(info.lineEnd));
            // The lines now, when a selection in it is read (the stamps go stale when lines are added above).
            liveSectionInfo.set(el, () => {
                const now = ctx.getSectionInfo(el);
                return now ? { lineStart: now.lineStart, lineEnd: now.lineEnd } : null;
            });
        });
        this.registerDomEvent(document, 'selectionchange', () => {
            this.editorContext.readingSelectionChanged(document);
            this.keptSelection.schedule();
        });
        this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.editorContext.refreshNote()));
        this.registerEvent(this.app.workspace.on('file-open', () => this.editorContext.refreshNote()));
        this.registerEvent(
            this.app.vault.on('rename', (file, oldPath) => {
                if (!(file instanceof TFile)) return;
                this.editorContext.renamed(file, oldPath);
                // A note's comment threads move with it.
                if (file.extension === 'md') void this.comments.load().then(() => this.comments.noteMoved('user', oldPath, file.path));
            }),
        );
        this.registerEvent(this.app.vault.on('delete', (file) => this.editorContext.deleted(file.path)));

        addIcon(PANDA_ICON, PANDA_SVG);
        this.registerView(VIEW_TYPE_CHAT, (leaf) => new ChatView(leaf, this));
        // Turned off in Settings, AlphainO loses its tabs: Obsidian detaches a user-disabled plugin's views.
        // A plugin's cleanups run newest first, so this one, registered after both views, runs before that and
        // notes which tabs were open; turned on again, they are put back (restoreTabs).
        this.register(() => this.rememberTabs());
        // Links in answers show Obsidian's page preview on hover, as links in a note do.
        this.registerHoverLinkSource(VIEW_TYPE_CHAT, { display: 'AlphainO', defaultMod: false });
        this.ribbonEl = this.addRibbonIcon(PANDA_ICON, 'AlphainO', () => void this.openChat());
        // Like AlphainZ's toolbar button: a line drawing at rest, in colour while the chat is in view.
        this.registerEvent(this.app.workspace.on('layout-change', () => this.updateRibbonState()));
        this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.updateRibbonState()));
        this.addCommand({ id: 'open-chat', name: t('Open chat'), callback: () => void this.openChat() });
        // AlphainZ's chat shortcuts, as commands one can give a hotkey.
        this.addCommand({ id: 'new-chat', name: t('New chat'), callback: () => void this.chatCommand('new-chat') });
        this.addCommand({ id: 'chat-history', name: t('Show chat history'), callback: () => void this.chatCommand('history') });
        this.addCommand({ id: 'conversation-outline', name: t('Conversation outline'), callback: () => void this.chatCommand('outline') });
        this.addCommand({ id: 'focus-composer', name: t('Focus the message box'), callback: () => void this.chatCommand('focus') });
        this.addSettingTab(new AlphainOSettingTab(this.app, this));

        // Links to a chat or one of its answers (AlphainZ's zotero://alphainz/thread/…): obsidian://alphaino?thread=…&run=…
        this.registerObsidianProtocolHandler('alphaino', (params) => {
            if (typeof params.thread === 'string' && params.thread) void this.openChatThread(params.thread, typeof params.run === 'string' && params.run ? params.run : undefined);
            // A comment, as an agent's board links to the thread it answered in: its note at the passage, and the thread.
            else if (isCommentId(params.comment)) {
                const id = params.comment;
                this.app.workspace.onLayoutReady(() => void this.openComment(id));
            }
        });

        // Selection chat: ask about the passage selected in a note (editor, Reading view or PDF), or have it explained at once.
        this.addCommand({
            id: 'ask-about-selection',
            name: t('Ask about the selection'),
            checkCallback: (checking) => {
                const quote = this.selectedPassage();
                if (!quote) return false;
                if (!checking) void this.handOver(quote);
                return true;
            },
        });
        this.addCommand({
            id: 'explain-selection',
            name: t('Explain the selection'),
            checkCallback: (checking) => {
                const quote = this.selectedPassage();
                if (!quote) return false;
                if (!checking) void this.handOver(quote, explainPrompt(this.prefs), true);
                return true;
            },
        });
        this.registerEvent(
            this.app.workspace.on('editor-menu', (menu, editor, view) => {
                if (!editor.somethingSelected() || !(view instanceof MarkdownView) || !view.file) return;
                menu.addItem((item) =>
                    item.setTitle(t('Ask AlphainO about this')).setIcon(PANDA_ICON).onClick(() => void this.askAbout(editor, view)),
                );
                menu.addItem((item) =>
                    item
                        .setTitle(t('Explain'))
                        .setIcon('lightbulb')
                        .onClick(() => void this.handOver(this.editorPassage(editor, view), explainPrompt(this.prefs), true)),
                );
            }),
        );

        // A new data folder's comments are watched and shown instead of the old one's, once watching has begun.
        this.settingsListeners.add(() => {
            const followed = this.dataFolderFollowed;
            this.dataFolderFollowed = null;
            if (this.commentsWatched === null || this.commentsWatched === this.comments.folder()) return;
            this.watchComments();
            // Another folder: the old one's threads go, and only what the new one holds is shown. A folder that moved
            // with a renamed folder holds the same threads, which stay on screen while it is read again.
            if (this.dataFolder() !== followed) this.comments.reset();
            void this.comments.load();
        });
        this.app.workspace.onLayoutReady(() => {
            if (this.unloaded) return;
            if (!this.settings.dataFolder) {
                this.settings.dataFolder = defaultDataFolder(this.app.vault);
                this.requestSave();
            } else if (this.permissionsRestored) {
                // Put back the permissions an older AlphainO on another computer left out of data.json.
                this.requestSave();
            }
            this.editorContext.refreshNote();
            // Watching starts before the first read, so a file that lands while it reads is read too.
            this.watchComments();
            void this.comments
                .load()
                .then(() => this.agentInbox.flush())
                .then(() => this.agentInbox.refresh(true));
            void this.noteIndex?.start((ref) => this.registerEvent(ref));
            void this.imageIndex?.start((ref) => this.registerEvent(ref));
            void this.placeViewsOnce()
                .then(() => this.restoreTabs())
                // A comments tab opened before this rule sits right of the chat's: it moves to its left.
                .then(() => this.withoutStealingFocus(async () => void this.placeCommentsBeforeChat()))
                .then(() => this.updateRibbonState());
            void this.syncMcp();
        });
        // The data folder moves with a renamed folder that contains it.
        this.registerEvent(
            this.app.vault.on('rename', (file, oldPath) => {
                if (!(file instanceof TFolder)) return;
                const moved = followRename(this.dataFolder(), oldPath, file.path);
                if (moved) {
                    this.settings.dataFolder = moved;
                    this.dataFolderFollowed = moved;
                    this.requestSave();
                }
            }),
        );
    }

    async onunload(): Promise<void> {
        this.unloaded = true;
        if (this.saveTimer !== null) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = null;
            await this.saveData(this.settings);
        }
        this.settingsListeners.clear();
        this.keptSelection?.dispose();
        this.editorContext?.dispose();
        // A server change still queued finishes first; none starts after this.
        this.mcpUnloaded = true;
        await this.mcpSyncing;
        await this.mcp?.stop();
        this.mcp = null;
        this.commentsWatcher?.close();
        this.commentsWatcher = null;
        if (this.commentsWatchTimer !== null) window.clearTimeout(this.commentsWatchTimer);
        if (this.commentsRetryTimer !== null) window.clearTimeout(this.commentsRetryTimer);
        this.commentsRetryTimer = null;
        // The pictures first: their indexing may be waiting on the notes.
        await this.imageIndex?.stop();
        this.imageIndex = null;
        await this.noteIndex?.stop();
        this.noteIndex = null;
        this.zoteroClient?.dispose();
        this.zoteroClient = null;
        this.zotero = null;
    }

    /** How long to wait before looking again for a comments folder that is not there yet, or watching it again after a failure. */
    static readonly COMMENTS_WATCH_RETRY_MS = 30_000;

    /**
     * Comment files written on another computer reach the vault without
     * Obsidian telling plugins (the folder is hidden), so the folder is watched
     * on disk and read again, a moment after it settles.
     *
     * The folder may not be there yet (no comment written on any computer so
     * far), and a watcher can fail: then it is tried again every 30 s, and once
     * it watches, the folder is read for what arrived meanwhile. A new data
     * folder (set here, synced, or moved with a renamed folder) is watched
     * instead of the old one (a settings listener in onload).
     */
    private watchComments(): void {
        this.commentsWatcher?.close();
        this.commentsWatcher = null;
        if (this.commentsRetryTimer !== null) window.clearTimeout(this.commentsRetryTimer);
        this.commentsRetryTimer = null;
        if (this.unloaded) return;
        const adapter = this.app.vault.adapter;
        if (!(adapter instanceof FileSystemAdapter)) return;
        const relative = this.comments.folder();
        this.commentsWatched = relative;
        try {
            const watcher = watch(nodePath.join(adapter.getBasePath(), relative), { recursive: true }, () => {
                if (this.commentsWatchTimer !== null) window.clearTimeout(this.commentsWatchTimer);
                this.commentsWatchTimer = window.setTimeout(() => {
                    this.commentsWatchTimer = null;
                    void this.comments.load();
                }, 700);
            });
            watcher.on('error', () => {
                watcher.close();
                if (this.commentsWatcher !== watcher) return;
                this.commentsWatcher = null;
                this.watchCommentsLater();
            });
            this.commentsWatcher = watcher;
        } catch {
            // No comments folder yet: a comment written here, or one synced in, creates it.
            this.watchCommentsLater();
        }
    }

    /** Try watching the comments folder again in a while, and read it once watching. */
    private watchCommentsLater(): void {
        if (this.unloaded || this.commentsRetryTimer !== null) return;
        this.commentsRetryTimer = window.setTimeout(() => {
            this.commentsRetryTimer = null;
            this.watchComments();
            if (this.commentsWatcher) void this.comments.load();
        }, AlphainOPlugin.COMMENTS_WATCH_RETRY_MS);
    }

    /** Commands for reviewing an edit in the note: next/previous change, accept/reject one, accept/reject all. */
    private addReviewCommands(): void {
        const withEditor = (run: (view: EditorView) => boolean) => (checking: boolean, editor: Editor) => {
            const cm = (editor as unknown as { cm?: EditorView }).cm;
            if (!cm) return false;
            if (checking) return true;
            run(cm);
            return true;
        };
        this.addCommand({ id: 'review-next-change', name: t('Next change'), editorCheckCallback: withEditor((view) => jumpToChunk(view, 1)) });
        this.addCommand({ id: 'review-previous-change', name: t('Previous change'), editorCheckCallback: withEditor((view) => jumpToChunk(view, -1)) });
        this.addCommand({
            id: 'review-accept-change',
            name: t('Accept change'),
            editorCheckCallback: withEditor((view) => {
                const chunk = chunkAt(view);
                const done = chunk ? settleChunk(view, chunk.id, 'accepted') : false;
                jumpToChunk(view, 1);
                return done;
            }),
        });
        this.addCommand({
            id: 'review-reject-change',
            name: t('Reject change'),
            editorCheckCallback: withEditor((view) => {
                const chunk = chunkAt(view);
                const done = chunk ? settleChunk(view, chunk.id, 'rejected') : false;
                jumpToChunk(view, 1);
                return done;
            }),
        });
        this.addCommand({ id: 'review-accept-all', name: t('Accept all changes'), editorCheckCallback: withEditor((view) => settleAll(view, 'accepted') > 0) });
        this.addCommand({ id: 'review-reject-all', name: t('Reject all changes'), editorCheckCallback: withEditor((view) => settleAll(view, 'rejected') > 0) });
    }

    /** The tools an MCP client gets (set up in onload): `client` is the name it connects under, '' for Claude; null for no such agent. */
    mcpTools: (client: string) => McpTools | null = () => ({ schemas: [], dispatch: async () => ({ error: 'Not ready.' }), readOnly: () => true });

    /** The agents that connect to AlphainO under their name (Settings → Agents), turned on here. */
    connectedAgents(): AgentConfig[] {
        return this.agentList.filter((agent) => agent.enabled && agent.mode === 'connect');
    }

    /** The agents an @ can ask here: the ones AlphainO sends to and the ones that connect, turned on. */
    askableAgents(): AgentConfig[] {
        return [...(this.agentInbox?.agents() ?? []), ...this.connectedAgents()];
    }

    /** Whether "@name" typed in a note asks (Settings → Agents; this computer's choice, on by default). */
    bodyAsksOn(): boolean {
        try {
            return this.app.loadLocalStorage(BODY_ASKS_KEY) !== false;
        } catch {
            return true;
        }
    }

    /** A note's text as it is now: its open editor's, else the saved file; null for no such note. */
    async noteText(path: string): Promise<string | null> {
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            const view = leaf.view;
            if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === 'source') return view.editor.getValue();
        }
        const file = this.app.vault.getAbstractFileByPath(path);
        return file instanceof TFile ? this.app.vault.cachedRead(file) : null;
    }

    /** The MCP port: the setting, or the default. */
    mcpPort(): number {
        return validPort(this.prefs.get('mcpServerPort')) ?? DEFAULT_MCP_PORT;
    }

    mcpEnabled(): boolean {
        return this.prefs.get('mcpServerEnabled') === true;
    }

    /** The URL Claude Code is given. */
    mcpUrl(): string {
        return `http://127.0.0.1:${this.mcpPort()}${MCP_PATH}`;
    }

    /** Where the stdio bridge for Claude Desktop is written: the plugin's own folder. */
    mcpBridgePath(): { vaultPath: string; absolute: string | null } {
        const vaultPath = `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/alphaino-mcp-stdio.mjs`;
        const adapter = this.app.vault.adapter;
        return { vaultPath, absolute: adapter instanceof FileSystemAdapter ? nodePath.join(adapter.getBasePath(), vaultPath) : null };
    }

    /** Start, restart or stop the MCP server to match the settings. */
    /** The server changes one after another, each reading the settings as they are when it runs. */
    private mcpSyncing: Promise<void> = Promise.resolve();
    private mcpUnloaded = false;

    /**
     * Start, stop or move the MCP server to match the settings. Changes queue: typing a port digit by digit
     * changes the settings at every keystroke, and two of these running at once would leave a server running on
     * a port typed on the way.
     */
    syncMcp(): Promise<void> {
        this.mcpSyncing = this.mcpSyncing.then(() => this.syncMcpNow()).catch((error) => console.warn('[AlphainO] MCP server:', error));
        return this.mcpSyncing;
    }

    private async syncMcpNow(): Promise<void> {
        if (this.mcpUnloaded) return;
        const key = this.mcpEnabled() ? `on:${this.mcpPort()}` : 'off';
        if (key === this.mcpKey) return;
        this.mcpKey = key;
        await this.mcp?.stop();
        this.mcp = null;
        if (key === 'off') {
            this.notifyMcp();
            return;
        }
        const server = new AlphainOMcpServer({
            port: this.mcpPort(),
            version: this.manifest.version,
            tools: (client) => this.mcpTools(client),
            instructions: (client) => (client ? agentInstructions(client) : MCP_INSTRUCTIONS),
            log: (message) => console.warn(`[AlphainO] ${message}`),
        });
        this.mcp = server;
        server.onStateChange(() => this.notifyMcp());
        await server.start();
        try {
            await this.app.vault.adapter.write(this.mcpBridgePath().vaultPath, bridgeScript(this.mcpPort()));
        } catch {
            // The bridge is only for Claude Desktop; Claude Code connects over HTTP.
        }
    }

    private readonly mcpListeners = new Set<() => void>();

    /** Be told when the MCP server starts, stops or fails; returns the unsubscribe. */
    onMcpChange(listener: () => void): () => void {
        this.mcpListeners.add(listener);
        return () => this.mcpListeners.delete(listener);
    }

    private notifyMcp(): void {
        for (const listener of this.mcpListeners) listener();
    }

    /** Folders left out of note search and listing (vault paths). */
    excludedFolders(): string[] {
        const raw = this.prefs.get('vaultExcludedFolders');
        try {
            const list = typeof raw === 'string' && raw ? JSON.parse(raw) : Array.isArray(raw) ? raw : [];
            return Array.isArray(list) ? list.map(String).map((folder) => folder.trim()).filter(Boolean) : [];
        } catch {
            return [];
        }
    }

    /**
     * The embedding model for note search, chosen as AlphainZ chooses it
     * (`embeddingProvider`; the key of the same vendor, Google's own embedding
     * key first), or null while none is chosen or its key is missing.
     */
    private buildEmbedder() {
        const preset = this.prefs.string('embeddingProvider');
        if (!preset || !isEmbeddingPreset(preset)) return null;
        const apiKey =
            preset === 'ollama'
                ? ''
                : preset === 'google'
                    ? this.secretValue('embeddingKeyGoogle') || this.apiKey('google')
                    : this.apiKey(preset as ProviderPresetId);
        const built = buildNoteEmbedder(
            { preset, apiKey, ...(preset === 'ollama' ? { baseUrl: ollamaApiBaseUrl(this.prefs) } : {}) },
            nodeFetch as unknown as typeof fetch,
        );
        return built.ok ? built.embedder : null;
    }

    /** A key kept under a setting's own secret (not a provider's), or ''. */
    private secretValue(setting: string): string {
        const secret = (this.settings.keySecrets as Record<string, string | undefined>)[setting];
        return secret ? (this.app.secretStorage.getSecret(secret) ?? '').trim() : '';
    }

    /** What the embedding model is built from; it is rebuilt when this changes. */
    private embedderSignature(): string {
        const preset = this.prefs.string('embeddingProvider');
        if (!preset || !isEmbeddingPreset(preset)) return '';
        if (preset === 'ollama') return `ollama|${ollamaApiBaseUrl(this.prefs)}`;
        const key = preset === 'google' ? this.secretValue('embeddingKeyGoogle') || this.apiKey('google') : this.apiKey(preset as ProviderPresetId);
        return `${preset}|${key}`;
    }

    /** Hand the note index a new embedding model or folder list when the settings change. */
    private syncNoteIndex(): void {
        if (!this.noteIndex) return;
        const key = this.embedderSignature();
        if (key !== this.embedderKey) {
            this.embedderKey = key;
            const embedder = this.buildEmbedder();
            this.noteIndex.setEmbedder(embedder);
            this.imageIndex?.setEmbedder(embedder);
        }
        this.noteIndex.setExcludedFolders(this.excludedFolders());
        this.imageIndex?.setExcludedFolders(this.excludedFolders());
        this.imageIndex?.setEnabled(this.prefs.get('vaultImageIndex') === true);
    }

    /** Build (or drop) the Zotero client when its settings change. */
    private syncZotero(): void {
        const key = this.settings.zoteroEnabled ? `on:${this.settings.zoteroPort}` : 'off';
        if (key === this.zoteroKey) return;
        this.zoteroKey = key;
        this.zoteroClient?.dispose();
        this.zoteroClient = null;
        this.zotero = null;
        if (!this.settings.zoteroEnabled) return;
        this.zoteroClient = new AlphainZClient({ port: this.settings.zoteroPort });
        this.zotero = zoteroTools(this.zoteroClient, { onListed: (offered) => offered > 0 && this.markZoteroSeen() });
    }

    /** Whether AlphainZ has ever offered its tools on this computer (kept in local storage: it must not sync). */
    zoteroSeen(): boolean {
        try {
            return this.app.loadLocalStorage(ZOTERO_SEEN_KEY) === true;
        } catch {
            return false;
        }
    }

    /** Remembers that AlphainZ answered here, so the prompt says when it is out of reach later. */
    markZoteroSeen(): void {
        if (this.zoteroSeen()) return;
        try {
            this.app.saveLocalStorage(ZOTERO_SEEN_KEY, true);
        } catch {
            // Only decides whether the prompt mentions the library when it is out of reach.
        }
    }

    /** Hand the selected passage to the chat, opening it if need be. */
    async askAbout(editor: Editor, view: MarkdownView): Promise<void> {
        await this.handOver(this.editorPassage(editor, view));
    }

    /** The passage selected in an editor, anchored in its note. */
    editorPassage(editor: Editor, view: MarkdownView): Quote {
        const path = view.file?.path ?? '';
        const from = editor.getCursor('from');
        const to = editor.getCursor('to');
        const quote: Quote = {
            text: editor.getSelection(),
            path,
            from: from.line + 1,
            // A selection ending at the start of a line does not include that line.
            to: to.ch === 0 && to.line > from.line ? to.line : to.line + 1,
        };
        const anchor = this.anchorFor(path, editor.getValue(), editor.posToOffset(from), editor.posToOffset(to));
        if (anchor) quote.anchor = anchor;
        return quote;
    }

    /**
     * The passage selected now, wherever it was made: the active note's editor,
     * or (Reading view, a PDF) the selection the chat follows. Null when nothing
     * is selected.
     */
    selectedPassage(): Quote | null {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (view?.file && view.getMode() === 'source' && view.editor.somethingSelected()) return this.editorPassage(view.editor, view);
        const selection = this.editorContext.current.selection;
        if (!selection || !selection.text.trim()) return null;
        const quote: Quote = {
            text: selection.text,
            path: selection.path,
            from: selection.fromLine,
            to: selection.toLine,
            ...(selection.page ? { page: selection.page } : {}),
        };
        const anchor = selection.from >= 0 ? this.anchorFor(selection.path, selection.source, selection.from, selection.to) : null;
        if (anchor) quote.anchor = anchor;
        return quote;
    }

    /**
     * Give the chat a passage, opening it if need be: in the message box with
     * `question` typed under it, or sent at once (`sendNow`, AlphainZ's Explain).
     */
    async handOver(quote: Quote | null, question?: string, sendNow = false): Promise<void> {
        const handed = { quote, question };
        this.pendingQuote = quote;
        if (question !== undefined) this.pendingInput = question;
        this.pendingSend = sendNow;
        this.pendingHandOver = handed;
        await this.openChat();
        // A chat that opened just now took it when it first drew; one already open takes it here.
        if (this.pendingHandOver !== handed) return;
        this.pendingHandOver = null;
        for (const listener of this.quoteListeners) listener(quote, question, sendNow);
    }

    /**
     * The comment anchor for a passage of a note (Orbit's format): the passage,
     * its context and offsets, so it can be found again after the note changes.
     * Null when it cannot be one (a passage over 4,000 characters, a blank one).
     */
    anchorFor(path: string, text: string, from: number, to: number): Quote['anchor'] | null {
        try {
            return captureAnchor(path, text, { from, to });
        } catch {
            return null;
        }
    }

    /** Open the note a passage came from, with the passage selected: where it is now, if the note changed since. */
    async revealQuote(quote: Quote): Promise<void> {
        if (/\.pdf$/i.test(quote.path)) {
            // A PDF opens at the page the passage is on.
            await this.app.workspace.openLinkText(quote.page ? `${quote.path}#page=${quote.page}` : quote.path, '', false);
            return;
        }
        await this.app.workspace.openLinkText(quote.path, '', false);
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view || view.file?.path !== quote.path) return;
        const editor = view.editor;
        if (quote.anchor) {
            const text = editor.getValue();
            const place = resolveAnchor(quote.anchor, text);
            if (place.status === 'attached' && (place.to > place.from || place.deleted)) {
                // The anchor counts in LF text; the editor's text is LF too.
                const length = normalized(text).length;
                const start = editor.offsetToPos(Math.min(place.from, length));
                const end = editor.offsetToPos(Math.min(place.to, length));
                editor.setSelection(start, end);
                editor.scrollIntoView({ from: start, to: end }, true);
                return;
            }
        }
        if (quote.from <= 0) {
            // Known by its text only: find it in the note.
            const at = editor.getValue().indexOf(quote.text);
            if (at >= 0) {
                const start = editor.offsetToPos(at);
                const end = editor.offsetToPos(at + quote.text.length);
                editor.setSelection(start, end);
                editor.scrollIntoView({ from: start, to: end }, true);
            }
            return;
        }
        const last = Math.min(quote.to, editor.lineCount()) - 1;
        const from = { line: Math.max(0, quote.from - 1), ch: 0 };
        const to = { line: Math.max(from.line, last), ch: editor.getLine(Math.max(from.line, last)).length };
        editor.setSelection(from, to);
        editor.scrollIntoView({ from, to }, true);
    }

    /** The largest image the message box takes (its bytes go to the model base64-encoded). */
    static readonly MAX_IMAGE_BYTES = 8 * 1024 * 1024;

    /** Keep an image pasted or dropped into the message box as a file in the data folder; null when it is not one. */
    async saveAttachment(file: File): Promise<AttachedImage | null> {
        const types: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
        const extension = types[file.type];
        if (!extension) return null;
        if (file.size > AlphainOPlugin.MAX_IMAGE_BYTES) {
            new Notice(t('This image is too large to send (at most {size} MB).', { size: AlphainOPlugin.MAX_IMAGE_BYTES / 1024 / 1024 }));
            return null;
        }
        const folder = `${this.dataFolder()}/attachments`;
        const parts = folder.split('/');
        for (let i = 1; i <= parts.length; i += 1) {
            const path = parts.slice(0, i).join('/');
            if (!(await this.app.vault.adapter.exists(path))) await this.app.vault.adapter.mkdir(path);
        }
        const path = `${folder}/${crypto.randomUUID()}.${extension}`;
        await this.app.vault.adapter.writeBinary(path, await file.arrayBuffer());
        return { path, mimeType: file.type, name: file.name && file.name !== 'image.png' ? file.name : t('Pasted image') };
    }

    /** An attached image's bytes, for the model. */
    async loadImage(path: string): Promise<{ mimeType: string; base64: string } | null> {
        if (!(await this.app.vault.adapter.exists(path))) return null;
        const data = await this.app.vault.adapter.readBinary(path);
        const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
        const mimeType = extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : extension === 'gif' ? 'image/gif' : extension === 'webp' ? 'image/webp' : 'image/png';
        return { mimeType, base64: Buffer.from(data).toString('base64') };
    }

    /** Save an answer (with its question) as a new note in the agent folder, as AlphainZ saves one as a Zotero note. */
    async saveAnswerAsNote(question: string, content: string): Promise<void> {
        const title = safeTitle(question.split('\n')[0].slice(0, 60)) || t('AlphainO answer');
        const result = (await createNoteDispatcher(this.app)('create_note', { title, content }, { toolCallId: 'save' })) as { ok?: boolean; note_id?: string; error?: string };
        if (result.ok && result.note_id) new Notice(t('Saved as {note}', { note: result.note_id }));
        else new Notice(t('Could not save note: {reason}', { reason: result.error ?? '' }));
    }

    /** The link to a chat, or to one of its answers, that opens it here (obsidian://alphaino?…). */
    chatLink(threadId: string, runId?: string): string {
        const params = new URLSearchParams({ vault: this.app.vault.getName(), thread: threadId });
        if (runId) params.set('run', runId);
        return `obsidian://alphaino?${params.toString().replace(/\+/g, '%20')}`;
    }

    /** Open a chat in the chat view (a link to it, or to one of its answers), opening the view if need be. */
    async openChatThread(id: string, runId?: string): Promise<void> {
        const asked = { id, runId };
        this.pendingThread = asked;
        await this.openChat();
        // A chat that opened just now took it when it first drew; one already open takes it here.
        if (this.pendingThread !== asked) return;
        this.pendingThread = null;
        for (const listener of this.threadListeners) listener(id, runId);
    }

    onOpenThread(listener: (id: string, runId?: string) => void): () => void {
        this.threadListeners.add(listener);
        return () => this.threadListeners.delete(listener);
    }

    private readonly compactionListeners = new Set<(id: string, record: ThreadCompaction | null) => void>();

    /**
     * A chat's summary was stored or discarded in its file. The view showing that chat takes it, whichever view
     * started the pass (the one that did may have been closed, or the chat popped out, while the summary was written),
     * and so does the chat parked for the view to reopen with.
     */
    compactionChanged(id: string, record: ThreadCompaction | null): void {
        if (this.lastConversation?.id === id) this.lastConversation = { ...this.lastConversation, compaction: record };
        for (const listener of this.compactionListeners) listener(id, record);
    }

    onCompactionChanged(listener: (id: string, record: ThreadCompaction | null) => void): () => void {
        this.compactionListeners.add(listener);
        return () => this.compactionListeners.delete(listener);
    }

    /**
     * Save a whole chat as a note, in a folder the user picks (AlphainZ's "Save
     * chat as note…"): the chat as AlphainZ writes it, each question linking
     * back to its place in the chat.
     */
    async saveChatAsNote(conversation: Conversation): Promise<void> {
        const agent = this.app.vault.getAbstractFileByPath('Agent');
        const first = agent instanceof TFolder ? agent : this.app.vault.getRoot();
        const folder = await chooseFolder(this.app, first);
        if (!folder) return;
        const title = safeTitle(conversation.name || conversation.runs[0]?.user_prompt?.content?.split('\n')[0]?.slice(0, 60) || '') || t('AlphainO chat');
        const content = chatMarkdown({ name: '', runs: conversation.runs }, { link: (runId) => this.chatLink(conversation.id, runId), quoteQuestions: true });
        const result = (await createNoteDispatcher(this.app)('create_note', { title, content, folder: folder.isRoot() ? '' : folder.path }, { toolCallId: 'save-chat' })) as { ok?: boolean; note_id?: string; error?: string };
        if (result.ok && result.note_id) new Notice(t('Saved as {note}', { note: result.note_id }));
        else new Notice(t('Could not save note: {reason}', { reason: result.error ?? '' }));
    }

    /** Add text at the end of the open note (the chat's "Append chat to the open note"). */
    async appendToOpenNote(text: string): Promise<void> {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView) ?? this.recentMarkdownView();
        const file = view?.file;
        if (!file) {
            new Notice(t('Open a note to add the chat to it.'));
            return;
        }
        await this.app.vault.process(file, (data) => `${data.replace(/\s+$/, '')}${data.trim() ? '\n\n' : ''}${text.trim()}\n`);
        new Notice(t('Added to {note}', { note: file.basename }));
    }

    /** Put an answer into the open note at its cursor (AlphainZ's "save as child note", for a note). */
    insertIntoOpenNote(text: string): void {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView) ?? this.recentMarkdownView();
        if (!view) {
            new Notice(t('Open a note to insert into it.'));
            return;
        }
        const editor = view.editor;
        const cursor = editor.getCursor('to');
        const line = editor.getLine(cursor.line);
        const before = cursor.ch === 0 && line === '' ? '' : '\n\n';
        editor.replaceRange(`${before}${text.trim()}\n`, cursor);
        new Notice(t('Inserted into {note}', { note: view.file?.basename ?? '' }));
    }

    /** Open a note, in a new tab when it is not open yet. */
    async openNote(path: string): Promise<void> {
        await this.app.workspace.openLinkText(path, '', false);
    }

    // -----------------------------------------------------------------------
    // Comments
    // -----------------------------------------------------------------------

    /** Open (or show) the comments view in the right sidebar. */
    async openComments(): Promise<void> {
        const { workspace } = this.app;
        let leaf = this.placeCommentsBeforeChat() ?? workspace.getLeavesOfType(VIEW_TYPE_COMMENTS)[0];
        if (!leaf) {
            const right = this.leafBeforeChat() ?? workspace.getRightLeaf(false);
            if (!right) return;
            await right.setViewState({ type: VIEW_TYPE_COMMENTS, active: true });
            leaf = right;
        }
        await workspace.revealLeaf(leaf);
    }

    /**
     * A new tab just left of the chat's, in its tab group: the chat's tab, whose panda lights up, stays the
     * rightmost (the owner, 11-26). Null when the chat is not open in a tab group.
     */
    private leafBeforeChat(): WorkspaceLeaf | null {
        const chat = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
        const group = chat?.parent as unknown as { children?: unknown[] } | undefined;
        if (!chat || !group || !Array.isArray(group.children)) return null;
        const index = group.children.indexOf(chat);
        if (index < 0) return null;
        return this.app.workspace.createLeafInParent(group as unknown as WorkspaceSplit, index);
    }

    /** Move a comments tab found right of the chat's to its left; returns the comments tab when it moved one. */
    private placeCommentsBeforeChat(): WorkspaceLeaf | null {
        const { workspace } = this.app;
        const chat = workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
        const comments = workspace.getLeavesOfType(VIEW_TYPE_COMMENTS)[0];
        const group = chat?.parent as unknown as { children?: unknown[] } | undefined;
        if (!chat || !comments || !group || comments.parent !== chat.parent || !Array.isArray(group.children)) return null;
        if (group.children.indexOf(comments) < group.children.indexOf(chat)) return null;
        const state = comments.getViewState();
        comments.detach();
        const moved = this.leafBeforeChat();
        if (!moved) return null;
        void moved.setViewState({ ...state, active: false });
        return moved;
    }

    /** Be told when a comment is to be written or a thread shown; returns the unsubscribe. */
    onCommentRequest(listener: (request: { kind: 'draft' } | { kind: 'thread'; threadId: string }) => void): () => void {
        this.commentListeners.add(listener);
        return () => this.commentListeners.delete(listener);
    }

    /** The comment waiting to be written, taken once. */
    takeCommentDraft(): CommentDraft | null {
        const draft = this.commentDraft;
        this.commentDraft = null;
        return draft;
    }

    /** Start a comment on the selection in the open note (editor or Reading view), or on the whole note when nothing is selected. */
    startComment(): void {
        this.commentsUI.commentOnSelection();
    }

    /** The sidebar list takes a new comment on a passage (in-note comments are off): its draft card at the top. */
    composeInList(anchor: CommentAnchor): void {
        this.commentDraft = { anchor };
        void this.openComments().then(() => {
            for (const listener of this.commentListeners) listener({ kind: 'draft' });
        });
    }

    /** A comment from a link (obsidian://alphaino?comment=<id>): its note at its passage, and its thread, the comment flashed. */
    async openComment(commentId: string): Promise<void> {
        await this.comments.load();
        const record = this.comments.anyRecord(commentId);
        // Not here (yet): reveal says the thread is unavailable.
        const threadId = record?.documentId || commentId;
        await this.commentsUI.reveal(threadId, record && record.id !== threadId ? record.id : '');
    }

    /** Show a thread in the comments view. */
    async openThread(threadId: string): Promise<void> {
        await this.openComments();
        for (const listener of this.commentListeners) listener({ kind: 'thread', threadId });
    }

    /** Ask the chat about a comment thread: its passage as the quote, its comment as the question. */
    async askAboutThread(threadId: string): Promise<void> {
        const thread = this.comments.thread(threadId);
        const anchor = thread?.root.anchor;
        if (!thread || !anchor) return;
        const comment = thread.root.deleted ? '' : thread.root.text;
        const quote: Quote | null =
            anchor.kind === 'range' ? { text: anchor.quote, path: anchor.path, from: 0, to: 0, anchor } : null;
        if (quote) {
            const file = this.app.vault.getAbstractFileByPath(anchor.path);
            const text = file instanceof TFile ? await this.app.vault.cachedRead(file) : '';
            const place = text ? resolveAnchor(anchor, text) : null;
            const line = place && place.status === 'attached' ? place.line + 1 : normalized(text).slice(0, anchor.from).split('\n').length;
            const lines = (place && place.status === 'attached' ? place.quote : anchor.quote).split('\n').length;
            quote.from = line;
            quote.to = line + lines - 1;
            if (place && place.status === 'attached' && !place.deleted) quote.text = place.quote;
        }
        await this.handOver(quote, t('About this comment: {comment}', { comment }));
    }

    /** The CodeMirror view of every open Markdown editor. */
    private editorViews(): EditorView[] {
        const views: EditorView[] = [];
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            const view = leaf.view;
            if (!(view instanceof MarkdownView)) continue;
            // The editor's CodeMirror view: not in the public typings, but every editor extension relies on it.
            const cm = (view.editor as unknown as { cm?: EditorView }).cm;
            if (cm) views.push(cm);
        }
        return views;
    }

    /** The Markdown view last used in the main area, while a sidebar has focus. */
    private recentMarkdownView(): MarkdownView | null {
        const leaf = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
        return leaf && leaf.view instanceof MarkdownView ? leaf.view : null;
    }

    private readonly chatCommandListeners = new Set<(command: ChatCommand) => void>();

    /** Be told about chat commands run from the palette or a hotkey; returns the unsubscribe. */
    onChatCommand(listener: (command: ChatCommand) => void): () => void {
        this.chatCommandListeners.add(listener);
        return () => this.chatCommandListeners.delete(listener);
    }

    private async chatCommand(command: ChatCommand): Promise<void> {
        await this.openChat();
        for (const listener of this.chatCommandListeners) listener(command);
    }

    /** Be handed passages to ask about; returns the unsubscribe. */
    onQuote(listener: (quote: Quote | null, text?: string, sendNow?: boolean) => void): () => void {
        this.quoteListeners.add(listener);
        return () => this.quoteListeners.delete(listener);
    }

    /** Save the settings shortly, once however many changes arrive together. */
    requestSave(): void {
        if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => {
            this.saveTimer = null;
            this.savedSettings = settingsSnapshot(this.settings);
            void this.saveData(this.settings);
        }, 300);
        for (const listener of this.settingsListeners) listener();
    }

    /**
     * data.json changed on disk without this plugin writing it: the vault synced it from another computer. Its
     * settings take the place of these, except where a change made here is still waiting to be saved, or the file
     * lacks a setting (an older AlphainO writes no permissions): those keep this computer's value (withSyncedSettings).
     * Everything that reads the settings follows (the permissions, the in-note comments switch, the model, MCP, the
     * data folder). Nothing is saved back for this: a save waiting here writes the merged settings.
     */
    async onExternalSettingsChange(): Promise<void> {
        if (this.unloaded) return;
        let raw: unknown;
        try {
            raw = await this.loadData();
        } catch {
            // Not readable yet (still syncing): the next change reads it again.
            return;
        }
        if (this.unloaded) return;
        const synced = withSyncedSettings(this.settings, this.savedSettings, raw);
        if (!synced) return;
        this.savedSettings = synced.base;
        // The file may come back as this computer wrote it (a sync client touching it): nothing to follow then.
        if (!synced.changed) return;
        Object.assign(this.settings, synced.settings);
        for (const listener of this.settingsListeners) listener();
    }

    /** The vault's permissions as this computer last read or set them, from its local storage (not synced). */
    private keptPermissions(): unknown {
        try {
            return this.app.loadLocalStorage(PERMISSIONS_KEPT_KEY);
        } catch {
            return null;
        }
    }

    /** Remember the permissions in force, for a data.json that comes back without them (startupSettings). */
    private keepPermissions(): void {
        const permissions = this.settings.permissions;
        if (JSON.stringify(this.keptPermissions()) === JSON.stringify(permissions)) return;
        try {
            this.app.saveLocalStorage(PERMISSIONS_KEPT_KEY, permissions);
        } catch {
            // Only a fallback for a data.json saved by an older AlphainO.
        }
    }

    /** Be told when a setting changes; returns the unsubscribe. */
    onSettingsChange(listener: () => void): () => void {
        this.settingsListeners.add(listener);
        return () => this.settingsListeners.delete(listener);
    }

    /**
     * Asking an agent with @ in a comment: the agents and the outbox are this
     * computer's (local storage), tokens in Obsidian's secret storage.
     */
    private startAgents(): void {
        this.agentList = normalizeAgents(this.app.loadLocalStorage(AGENTS_KEY));
        const inbox = new AgentInbox({
            agents: () => this.agentList,
            token: (login) => this.agentToken(login),
            loadOutbox: () => this.app.loadLocalStorage(OUTBOX_KEY),
            saveOutbox: (value) => this.app.saveLocalStorage(OUTBOX_KEY, value),
            fetch: nodeFetch as unknown as FetchLike,
            comments: this.comments,
            vault: () => this.app.vault.getName(),
            dataFolder: () => this.dataFolder(),
            device: platformName,
            bodyAskLine: askLine,
            log: (message) => console.debug(`AlphainO ${message}`),
        });
        this.agentInbox = inbox;
        // Kept until the writes queued at unload are made: an ask typed in a note and flushed then is still sent (or saved to send).
        const stopWrites = this.comments.onLocalWrite((change) => inbox.noteLocalChange(change));
        this.register(() => void this.comments.settled().then(stopWrites));
        setMentionSource(() => this.askableAgents().map((agent) => ({ login: agent.login, name: agent.name })));
        setAgentNameSource((login) => inbox.agentName(login));
        setAgentStatusSource({
            statuses: (record) => {
                const thread = this.comments.thread(record.id);
                if (thread) inbox.watch(record, thread);
                // An agent that connects keeps its state in the vault (request records); the store redraws on a change.
                // An agent switched from sending to connecting shows only its state in the vault, not the old outbox's.
                const connected = this.connectedAgents();
                if (!connected.length) return inbox.statuses(record.id);
                const logins = new Set(connected.map((agent) => agent.login));
                return [...inbox.statuses(record.id).filter((status) => !logins.has(status.agent)), ...connectedStatuses(record, thread, this.comments, connected)];
            },
            subscribe: (listener) => inbox.subscribe(listener),
        });
        this.register(() => {
            setMentionSource(null);
            setAgentNameSource(null);
            setAgentStatusSource(null);
            if (this.agentsChangedTimer !== null) window.clearTimeout(this.agentsChangedTimer);
            this.agentsChangedTimer = null;
            inbox.dispose();
        });
        // Due sends every half minute; states every five (refresh keeps its own pace).
        this.registerInterval(
            window.setInterval(() => {
                void inbox.flush().then(() => inbox.refresh());
            }, 30_000),
        );
    }

    /** Settings → Agents changed: tell the outbox once the typing stops (each key is a save). */
    private agentsChanged(): void {
        if (this.agentsChangedTimer !== null) window.clearTimeout(this.agentsChangedTimer);
        this.agentsChangedTimer = window.setTimeout(() => {
            this.agentsChangedTimer = null;
            this.agentInbox.settingsChanged();
        }, 800);
    }

    agentToken(login: string): string {
        try {
            return login ? (this.app.secretStorage.getSecret(agentTokenSecret(login)) ?? '').trim() : '';
        } catch {
            return '';
        }
    }

    /** For Settings → Agents. */
    agentSettingsHost(): AgentSettingsHost {
        return {
            agents: () => this.agentList,
            saveAgents: (agents) => {
                this.agentList = normalizeAgents(agents);
                this.app.saveLocalStorage(AGENTS_KEY, this.agentList);
                this.agentsChanged();
            },
            agentToken: (login) => this.agentToken(login),
            setAgentToken: (login, token) => {
                if (!login) return;
                this.app.secretStorage.setSecret(agentTokenSecret(login), token);
                this.agentsChanged();
            },
            fetch: nodeFetch as unknown as FetchLike,
            mcpAddress: (login) => (this.mcpEnabled() ? `${this.mcpUrl()}?agent=${encodeURIComponent(login)}` : null),
            bodyAsks: () => this.bodyAsksOn(),
            setBodyAsks: (on) => this.app.saveLocalStorage(BODY_ASKS_KEY, on ? null : false),
        };
    }

    dataFolder(): string {
        return this.settings.dataFolder || defaultDataFolder(this.app.vault);
    }

    /** This computer's id, for the chat (attached files are kept per computer). */
    thisDevice(): string {
        return this.deviceId();
    }

    /** This computer's id, recorded in the files it writes. Kept in local storage: it must not sync. */
    private deviceId(): string {
        const stored = this.app.loadLocalStorage(DEVICE_ID_KEY);
        if (typeof stored === 'string' && stored) return stored;
        const id = crypto.randomUUID();
        this.app.saveLocalStorage(DEVICE_ID_KEY, id);
        return id;
    }

    /** The API key for a provider, from Obsidian's secret storage; '' when none is set. */
    apiKey(providerId: ProviderPresetId): string {
        const secret = this.settings.keySecrets[providerId];
        if (!secret) return '';
        return (this.app.secretStorage.getSecret(secret) ?? '').trim();
    }

    buildProvider(): BuiltProvider {
        return buildChatProvider(this.prefs, (id) => this.apiKey(id), nodeFetch as unknown as typeof fetch);
    }

    /** "DeepSeek · deepseek-flash", or what is missing. */
    modelLabel(): string {
        const id = this.prefs.string('llmProvider');
        if (!(id in PROVIDER_PRESETS)) return t('Choose a provider');
        const preset = PROVIDER_PRESETS[id as ProviderPresetId];
        return `${preset.label} · ${this.prefs.string('llmModel') || preset.defaultModel}`;
    }

    systemPrompt(options: Partial<SystemPromptOptions> = {}): string {
        return buildSystemPrompt({ vaultName: this.app.vault.getName(), now: new Date(), ...options });
    }

    /**
     * The tool sets a question runs with, each asked when a question is sent.
     * Others (the vault's notes, comments) register here.
     */
    readonly toolSets: Array<(context: RunContext) => ToolSet | null> = [() => SUGGESTIONS_TOOLS];
    /** Paragraphs for the system prompt, from the tool sets that are on. */
    readonly promptSections: Array<() => string | null> = [];

    /**
     * What a question runs with: the system prompt, the tools and their
     * dispatcher. Asks AlphainZ which library tools it offers (a listing is
     * reused for a minute); `signal` stops that and every library call.
     */
    async prepareRun(signal: AbortSignal, context: RunContext = { vision: true }): Promise<{ systemPrompt: string; tools: ToolSet['schemas']; dispatch: ToolSet['dispatch'] }> {
        const sets = this.toolSets.map((get) => get(context)).filter((set): set is ToolSet => set !== null);
        // On a computer where AlphainZ has never answered, a question waits for it only briefly (AlphainZ's rule).
        const zotero = await zoteroForQuestion(this.zotero, this.zoteroSeen(), signal);
        const library: SystemPromptOptions['library'] = zotero.library;
        if (zotero.schemas.length > 0) sets.push({ schemas: zotero.schemas, dispatch: zotero.dispatch });
        const combined = combineToolSets(sets);
        // Every zotero_ name is the library's: a call made while none is offered (one the model saw earlier in the
        // chat, say) fails with the reason, not as an unknown tool.
        const dispatch: ToolSet['dispatch'] = (name, args, context) =>
            zotero.owns(name) ? zotero.dispatch(name, args, context) : combined.dispatch(name, args, context);
        // The writing tools behind the permission rules (src/permissions): left out while Read only, asked about on a
        // card in the answer, applied, or kept for review after it.
        const gated = gateTools(
            { schemas: combined.schemas, dispatch },
            {
                settings: () => this.settings.permissions,
                place: context.place,
                signal,
                readNote: async (noteId) => {
                    const found = locateNote(this.app, noteId, this.excludedFolders());
                    return 'file' in found ? this.app.vault.read(found.file) : null;
                },
            },
        );
        const sections = this.promptSections.map((get) => get()).filter((section): section is string => Boolean(section));
        return { systemPrompt: this.systemPrompt({ library, sections }), tools: gated.schemas, dispatch: gated.dispatch };
    }

    maxModelRequests(): number {
        return readRunLimits().modelRequests;
    }

    /** Whether a chat view is on screen: its tab selected and its sidebar open. */
    chatInView(): boolean {
        return this.app.workspace
            .getLeavesOfType(VIEW_TYPE_CHAT)
            .some((leaf) => leaf.view.containerEl.isShown());
    }

    /** Whether an AlphainO view (the chat, the comments) is on screen. */
    private alphainOInView(): boolean {
        return this.chatInView() || this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS).some((leaf) => leaf.view.containerEl.isShown());
    }

    updateRibbonState(): void {
        this.ribbonEl?.toggleClass('is-alphaino-open', this.chatInView());
    }

    /**
     * On the first run on a computer, put the chat and the comments in the right sidebar, so their tabs (the
     * panda, the comments) are there to find: the comments just left of the chat, whose tab stays the
     * rightmost. Neither is shown or focused. Once per view and computer, kept in local storage: closing one
     * is the user's choice there, and data.json, which syncs with the vault, must not decide for another
     * computer (11-29: the owner's Windows PC got the Mac's "placed" and showed neither tab until the panda
     * was clicked and the comments opened).
     *
     * A tab the saved layout had when the plugin loaded counts as there (`tabsInLayout`): when the plugin is
     * turned on in a layout that is ready already (trusting the vault's plugins), this runs right after the
     * views are registered, while Obsidian rebuilds those tabs and they report no type for a moment.
     */
    private async placeViewsOnce(): Promise<void> {
        const { workspace } = this.app;
        const due = (key: string): boolean => {
            if (this.app.loadLocalStorage(key) === true) return false;
            this.app.saveLocalStorage(key, true);
            return true;
        };
        const chat = due(CHAT_PLACED_KEY) && !this.tabsInLayout.chat && workspace.getLeavesOfType(VIEW_TYPE_CHAT).length === 0;
        const comments = due(COMMENTS_PLACED_KEY) && !this.tabsInLayout.comments && workspace.getLeavesOfType(VIEW_TYPE_COMMENTS).length === 0;
        await this.placeTabs(chat, comments);
    }

    /** Which of AlphainO's tabs are open now, kept (on this computer) for when the plugin is turned on again. */
    private rememberTabs(): void {
        try {
            const { workspace } = this.app;
            const chat = workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
            const comments = workspace.getLeavesOfType(VIEW_TYPE_COMMENTS)[0];
            // The one its tab group was showing, if either: it is shown again.
            const isShown = (leaf: WorkspaceLeaf | undefined) => !!leaf && shownTab(leaf.parent as unknown as TabGroup) === leaf;
            const shown = isShown(chat) ? 'chat' : isShown(comments) ? 'comments' : null;
            this.app.saveLocalStorage(TABS_TO_RESTORE_KEY, chat || comments ? { chat: !!chat, comments: !!comments, shown } : null);
        } catch {
            // Nothing to put back next time.
        }
    }

    /**
     * Put back the tabs that were open when AlphainO was last turned off (rememberTabs), where placeViewsOnce
     * puts them and without showing or focusing them. A tab the user had closed stays closed; one the layout
     * still has (quitting Obsidian, or an update, keeps them) is not added twice.
     */
    private async restoreTabs(): Promise<void> {
        const { workspace } = this.app;
        const wanted = this.app.loadLocalStorage(TABS_TO_RESTORE_KEY) as { chat?: unknown; comments?: unknown; shown?: unknown } | null;
        if (!wanted || typeof wanted !== 'object') return;
        this.app.saveLocalStorage(TABS_TO_RESTORE_KEY, null);
        const chat = wanted.chat === true && !this.tabsInLayout.chat && workspace.getLeavesOfType(VIEW_TYPE_CHAT).length === 0;
        const comments = wanted.comments === true && !this.tabsInLayout.comments && workspace.getLeavesOfType(VIEW_TYPE_COMMENTS).length === 0;
        await this.placeTabs(chat, comments);
        // The tab its group was showing is shown again (not focused: the active pane stays where it is).
        const type = wanted.shown === 'chat' && chat ? VIEW_TYPE_CHAT : wanted.shown === 'comments' && comments ? VIEW_TYPE_COMMENTS : '';
        const leaf = type ? workspace.getLeavesOfType(type)[0] : undefined;
        const group = leaf?.parent as unknown as TabGroup | undefined;
        if (!leaf || !group || shownTab(group) === leaf) return;
        const active = workspace.getActiveViewOfType(View)?.leaf ?? null;
        group.selectTab?.(leaf as never);
        if (active && active.view.containerEl.isConnected && workspace.getActiveViewOfType(View)?.leaf !== active) workspace.setActiveLeaf(active, { focus: false });
    }

    /** Add the chat's and/or the comments' tab to the right sidebar, neither shown nor focused. */
    private async placeTabs(chat: boolean, comments: boolean): Promise<void> {
        const { workspace } = this.app;
        if (!chat && !comments) return;
        await this.withoutStealingFocus(async () => {
            // A new tab at the end of the sidebar is neither shown nor focused, so the comments go first and the
            // chat's tab ends up the rightmost. Next to a chat already there, the comments go just left of it.
            if (comments) {
                const leaf = chat ? workspace.getRightLeaf(false) : (this.leafBeforeChat() ?? workspace.getRightLeaf(false));
                await leaf?.setViewState({ type: VIEW_TYPE_COMMENTS, active: false });
            }
            if (chat) await workspace.getRightLeaf(false)?.setViewState({ type: VIEW_TYPE_CHAT, active: false });
        });
    }

    /**
     * Do `change`, which adds or moves AlphainO's tabs, and then give back the tab the chat's group showed and
     * the active pane: createLeafInParent shows the new tab and makes it the active pane (Obsidian 1.15.1,
     * checked 11-29), which at startup took the focus from the note being edited.
     */
    private async withoutStealingFocus(change: () => Promise<void>): Promise<void> {
        const { workspace } = this.app;
        const active = workspace.getActiveViewOfType(View)?.leaf ?? null;
        const hadFocus = !!active && active.view.containerEl.contains(active.view.containerEl.ownerDocument.activeElement);
        const group = workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0]?.parent as unknown as TabGroup | undefined;
        const shown = shownTab(group);
        await change();
        if (group && shown && group.children?.includes(shown) && shownTab(group) !== shown) group.selectTab?.(shown);
        if (active && active.view.containerEl.isConnected && workspace.getActiveViewOfType(View)?.leaf !== active) {
            workspace.setActiveLeaf(active, { focus: hadFocus });
        }
    }

    async openChat(): Promise<void> {
        const { workspace } = this.app;
        let leaf = workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
        if (!leaf) {
            const right = workspace.getRightLeaf(false);
            if (!right) return;
            await right.setViewState({ type: VIEW_TYPE_CHAT, active: true });
            leaf = right;
        }
        await workspace.revealLeaf(leaf);
    }

    openSettings(): void {
        // Not in the public API, but every plugin's settings button does this.
        const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
        setting?.open();
        setting?.openTabById(this.manifest.id);
    }
}
