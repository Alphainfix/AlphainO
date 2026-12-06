/**
 * Settings → Agents: who can be asked with @ in a comment, kept on this
 * computer only (local storage; tokens in Obsidian's secret storage), so each
 * computer has its own (the Mac's agent is 127.0.0.1 there, a tailnet name on
 * the other computer).
 */
import { Notice, Setting } from 'obsidian';
import { copyText } from '../clipboard';
import { t } from '../i18n';
import { AGENT_LOGIN, inboxUrl, reservedLogin, type AgentConfig, type FetchLike } from './inbox';

export interface AgentSettingsHost {
    agents(): AgentConfig[];
    saveAgents(agents: AgentConfig[]): void;
    agentToken(login: string): string;
    setAgentToken(login: string, token: string): void;
    fetch: FetchLike;
    /** The MCP address an agent connects to under its name, or null while AlphainO's MCP server is off. */
    mcpAddress(login: string): string | null;
    /** Whether "@name" typed in a note asks that agent (src/comments/bodyAsks.ts); this computer's choice, on by default. */
    bodyAsks(): boolean;
    setBodyAsks(on: boolean): void;
}

const CHECK_TIMEOUT_MS = 10_000;

/** Ask an agent's inbox whether it takes this token (a look-up of an id it cannot have; nothing is sent to it). */
export async function checkAgent(host: AgentSettingsHost, agent: AgentConfig): Promise<string> {
    const url = inboxUrl(agent.url);
    if (!url) return t('Enter the inbox address first.');
    const token = host.agentToken(agent.login);
    if (!token) return t('Enter the token first.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    try {
        const response = await host.fetch(`${url}?source=alphaino&ids=alphaino-check`, {
            method: 'GET',
            headers: { authorization: `Bearer ${token}` },
            signal: controller.signal,
        });
        if (response.status === 200) return t('Connected: the inbox takes this token.');
        if (response.status === 401) return t('The inbox did not accept the token.');
        if (response.status === 403) return t('The inbox is turned off on the agent’s side.');
        if (response.status === 404) return t('Nothing answers at this address as an inbox. Check the address.');
        return t('The inbox answered with HTTP {status}.', { status: response.status });
    } catch (error) {
        return t('Not reachable: {reason}', { reason: String((error as Error)?.message ?? error) });
    } finally {
        clearTimeout(timer);
    }
}

/** An agent as edited here; `typed` is what its @ box holds while that is not a name it can be saved under. */
type EditedAgent = AgentConfig & { typed?: string };

/**
 * Agents added here that cannot be saved yet (no name after @ they can go by), kept while Settings is open, so a
 * redraw (choosing a Way, removing another agent) does not lose them. Settings drawn afresh forgets them.
 */
let drafts: EditedAgent[] = [];

export function forgetAgentDrafts(): void {
    drafts = [];
}

type LoginProblem = '' | 'format' | 'connect-only' | 'reserved' | 'taken';

/** Why a name after @ cannot be this agent's ('' when it can): `claude` only for an agent that connects. */
function loginProblem(login: string, agent: AgentConfig, agents: readonly AgentConfig[]): LoginProblem {
    if (!AGENT_LOGIN.test(login)) return 'format';
    if (reservedLogin(login, agent.mode)) return reservedLogin(login, 'connect') ? 'reserved' : 'connect-only';
    if (agents.some((other) => other !== agent && other.login === login)) return 'taken';
    return '';
}

export function renderAgentSettings(containerEl: HTMLElement, host: AgentSettingsHost, rerender: () => void): void {
    new Setting(containerEl).setName(t('Agents')).setHeading();
    containerEl.createEl('p', {
        cls: 'setting-item-description',
        text: t('To ask an agent in a comment, type @ and its name; replying to its comment asks it again, and it answers in the thread. An agent either takes requests in its own inbox (AlphainO sends it the comments you write on this computer) or connects to AlphainO and picks them up itself. These settings are kept on this computer only.'),
    });
    new Setting(containerEl)
        .setName(t('Ask with @ in notes'))
        .setDesc(t('Type @ and an agent’s name in a note’s text, alone or followed by what you want. Once you leave the line, it is asked about that place: it reads the note around the @, then edits the note or answers in a comment. A chip at the end of the line shows where it stands; take the @ out before it answers to withdraw it.'))
        .addToggle((toggle) => toggle.setValue(host.bodyAsks()).onChange((value) => host.setBodyAsks(value)));
    // A working copy: the saved agents, then the ones added here that cannot be saved yet. Only complete agents are
    // saved; the others stay on screen through a redraw (drafts).
    const working: EditedAgent[] = [...host.agents().map((agent) => ({ ...agent })), ...drafts];
    const savable = (agent: EditedAgent) => AGENT_LOGIN.test(agent.login) && !reservedLogin(agent.login, agent.mode);
    const save = () => {
        host.saveAgents(working.filter(savable));
        drafts = working.filter((agent) => !savable(agent));
    };
    /** Give the agent a name; its token, kept under its name, moves with it. */
    const rename = (agent: EditedAgent, next: string) => {
        const token = agent.login ? host.agentToken(agent.login) : '';
        if (agent.login && agent.login !== next) host.setAgentToken(agent.login, '');
        if (token) host.setAgentToken(next, token);
        agent.login = next;
        agent.typed = undefined;
    };
    working.forEach((agent, index) => {
        const head = new Setting(containerEl).setName(agent.name || (agent.login ? `@${agent.login}` : t('New agent'))).setClass('alphaino-agent-head');
        head.addToggle((toggle) =>
            toggle.setTooltip(t('Ask this agent')).setValue(agent.enabled).onChange((value) => {
                agent.enabled = value;
                save();
            }),
        );
        head.addExtraButton((button) =>
            button
                .setIcon('trash-2')
                .setTooltip(t('Remove this agent'))
                .onClick(() => {
                    working.splice(index, 1);
                    host.setAgentToken(agent.login, '');
                    save();
                    rerender();
                }),
        );
        // First how it takes requests: the rows below, and which names it can go by, follow from it.
        new Setting(containerEl)
            .setName(t('Way'))
            .setDesc(t('Sends: AlphainO sends the comment to the agent’s inbox. Connects: the agent connects to AlphainO’s MCP server under its name and picks up its requests itself (Claude Code, Codex and others).'))
            .addDropdown((dropdown) =>
                dropdown
                    .addOption('push', t('Sends to its inbox'))
                    .addOption('connect', t('Connects to AlphainO'))
                    .setValue(agent.mode)
                    .onChange((value) => {
                        const mode = value === 'connect' ? 'connect' : 'push';
                        if (agent.login && reservedLogin(agent.login, mode)) {
                            dropdown.setValue(agent.mode);
                            new Notice(t('AlphainO keeps the name @{login} for itself when it sends. Pick another name first.', { login: agent.login }));
                            return;
                        }
                        agent.mode = mode;
                        // A name typed while this agent could not take it (claude while it sends) is its name now.
                        if (agent.typed && !loginProblem(agent.typed, agent, working)) rename(agent, agent.typed);
                        save();
                        rerender();
                    }),
            );
        new Setting(containerEl)
            .setName(t('Display name'))
            .setDesc(t('Shown for its replies and in the @ menu.'))
            .addText((text) =>
                text.setPlaceholder(t('Assistant')).setValue(agent.name).onChange((value) => {
                    agent.name = value.trim();
                    head.setName(agent.name || (agent.login ? `@${agent.login}` : t('New agent')));
                    save();
                }),
            );
        const login = new Setting(containerEl).setName(t('Name after @'));
        const describe = (problem: LoginProblem, name: string) => {
            login.descEl.toggleClass('mod-warning', problem !== '');
            login.setDesc(
                problem === 'connect-only'
                    ? t('@{login} is only for an agent that connects to AlphainO: choose Connects to AlphainO under Way.', { login: name })
                    : problem === 'reserved'
                      ? t('AlphainO uses @{login} itself. Pick another name.', { login: name })
                      : problem === 'taken'
                        ? t('Another agent already goes by @{login}.', { login: name })
                        : t('What you type after @: lowercase letters, digits and hyphens. It must be the name the agent goes by.'),
            );
        };
        // A name it could not take stays in the box, and says why, through a redraw.
        describe(agent.typed ? loginProblem(agent.typed, agent, working) : '', agent.typed ?? '');
        login.addText((text) =>
            text.setPlaceholder('assistant').setValue(agent.typed ?? agent.login).onChange((value) => {
                const next = value.trim().toLowerCase();
                const problem: LoginProblem = next ? loginProblem(next, agent, working) : 'format';
                // An empty box or a name half typed is only marked; a name that is taken or kept for AlphainO says so.
                describe(next && problem !== 'format' ? problem : '', next);
                login.descEl.toggleClass('mod-warning', problem !== '' && next !== '');
                if (problem) {
                    agent.typed = next;
                    return;
                }
                rename(agent, next);
                save();
            }),
        );
        if (agent.mode === 'connect') {
            const address = agent.login ? host.mcpAddress(agent.login) : null;
            const row = new Setting(containerEl).setName(t('Address for the agent'));
            if (!agent.login) row.setDesc(t('Enter the name after @ first.'));
            else if (!address) row.setDesc(t('Turn on the MCP server first (Settings → AlphainO → MCP); the address shows here.'));
            else {
                row.setDesc(t('Add this MCP server to the agent (Claude Code: claude mcp add --transport http alphaino "{url}"). It answers only while this agent is turned on here. Set an agent up on one computer only, so two do not take the same requests.', { url: address }));
                row.addText((text) => {
                    text.setValue(address).setDisabled(true);
                    text.inputEl.addClass('alphaino-agent-address');
                });
                row.addButton((button) =>
                    button
                        .setButtonText(t('Copy'))
                        .onClick(() => copyText(address, button.buttonEl.ownerDocument, t('Could not copy. Select the address and copy it.'))),
                );
            }
            return;
        }
        new Setting(containerEl)
            .setName(t('Inbox address'))
            .setDesc(t('Where the agent takes requests on this computer. wechat-clawbot: http://127.0.0.1:3080 on the computer it runs on; from another computer, that computer’s name in your private network.'))
            .addText((text) =>
                text.setPlaceholder('http://127.0.0.1:3080').setValue(agent.url).onChange((value) => {
                    agent.url = value.trim();
                    save();
                }),
            );
        new Setting(containerEl)
            .setName(t('Token'))
            .setDesc(t('Kept in Obsidian’s secret storage on this computer, never in the vault. wechat-clawbot keeps it in the file inbox-token in its state folder.'))
            .addText((text) => {
                text.inputEl.type = 'password';
                text.inputEl.autocomplete = 'off';
                const saved = agent.login ? host.agentToken(agent.login) : '';
                text.setPlaceholder(saved ? t('Saved') : t('Paste the token')).onChange((value) => {
                    if (!AGENT_LOGIN.test(agent.login)) return;
                    if (value.trim()) host.setAgentToken(agent.login, value.trim());
                    save();
                });
            });
        const check = new Setting(containerEl).setName(t('Connection')).setDesc(t('Not checked yet.'));
        check.addButton((button) =>
            button.setButtonText(t('Check')).onClick(async () => {
                button.setDisabled(true);
                check.setDesc(t('Checking…'));
                try {
                    check.setDesc(await checkAgent(host, agent));
                } finally {
                    button.setDisabled(false);
                }
            }),
        );
    });
    new Setting(containerEl).addButton((button) =>
        button.setButtonText(t('Add an agent')).onClick(() => {
            // Not saved until it has a name after @; kept on screen as a draft meanwhile.
            drafts = [...working.filter((agent) => !savable(agent)), { login: '', name: '', url: '', enabled: true, mode: 'push' }];
            rerender();
        }),
    );
}
