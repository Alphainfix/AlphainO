/**
 * What a comment that asked an agent shows beside its time: one chip per
 * agent, with the state its outbox or the agent reports (Settings → Agents).
 * The plugin sets the source while it runs; without one, no chips.
 */
import type { AgentStatus } from '../../agents/inbox';
import type { CommentRecord } from '../journal';
import { t } from '../../i18n';

export interface AgentChip {
    label: string;
    tooltip: string;
    tone: 'gray' | 'green' | 'orange' | 'red' | 'accent';
}

export interface AgentStatusSource {
    statuses(record: CommentRecord): AgentStatus[];
    subscribe(listener: () => void): () => void;
}

let source: AgentStatusSource | null = null;
const listeners = new Set<() => void>();
let stopSource: (() => void) | null = null;

export function setAgentStatusSource(next: AgentStatusSource | null): void {
    stopSource?.();
    stopSource = null;
    source = next;
    if (next) stopSource = next.subscribe(() => announce());
    announce();
}

function announce(): void {
    for (const listener of listeners) {
        try {
            listener();
        } catch {
            // One view's failure does not stop the others.
        }
    }
}

/** Be told when a chip may have changed; returns the unsubscribe. */
export function onAgentStatus(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** A time as the chips say it: the clock today, else the date too. */
export function shortTime(at: string | undefined, now = Date.now()): string {
    const time = at ? Date.parse(at) : NaN;
    if (!Number.isFinite(time)) return '';
    const date = new Date(time);
    const pad = (value: number) => String(value).padStart(2, '0');
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return new Date(now).toDateString() === date.toDateString() ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

function chipFor(status: AgentStatus): AgentChip | null {
    const name = status.name;
    const at = shortTime(status.at);
    const label = (state: string) => t('{name}: {state}', { name, state: t(state) });
    switch (status.kind) {
        case 'sending':
            return { label: label('Sending'), tooltip: t('Sending to {name}…', { name }), tone: 'gray' };
        case 'retrying':
            return {
                label: label('Not sent yet'),
                tooltip: t('Could not reach {name}. Trying again at {time}.', { name, time: at || '…' }) + (status.detail ? ` (${status.detail})` : ''),
                tone: 'orange',
            };
        case 'problem': {
            if (status.problem === 'off' && status.detail === 'here') {
                return { label: label('Turned off'), tooltip: t('{name} is turned off in Settings → Agents.', { name }), tone: 'orange' };
            }
            if (status.problem === 'off') {
                return { label: label('Not taking requests'), tooltip: t('{name} is not taking requests now. Trying again at {time}.', { name, time: at || '…' }), tone: 'orange' };
            }
            if (status.problem === 'no-token') return { label: label('No token'), tooltip: t('There is no token for {name} yet. Add it in Settings → Agents.', { name }), tone: 'red' };
            if (status.problem === 'token') return { label: label('Token rejected'), tooltip: t('{name} did not accept the token. Check it in Settings → Agents.', { name }), tone: 'red' };
            if (status.problem === 'name') {
                return { label: label('Name not found'), tooltip: t('{name} does not go by @{login}. Check the name in Settings → Agents.', { name, login: status.agent }), tone: 'red' };
            }
            return { label: label('Refused'), tooltip: t('{name} did not take it: {reason}', { name, reason: status.detail || '…' }), tone: 'red' };
        }
        case 'withdrawing':
            return { label: label('Withdrawing'), tooltip: t('Withdrawing it from {name}…', { name }), tone: 'gray' };
        case 'submitted':
            return {
                label: label('Queued'),
                tooltip: at ? t('In {name}’s queue, next round at {time}.', { name, time: at }) : t('In {name}’s queue.', { name }),
                tone: 'gray',
            };
        case 'working':
            return { label: label('Working'), tooltip: t('{name} is working on it.', { name }), tone: 'accent' };
        case 'input-required':
            return { label: label('Waiting for you'), tooltip: t('{name} asked you something in this thread. Your reply goes to it at once.', { name }), tone: 'orange' };
        case 'completed':
            return { label: label('Answered'), tooltip: t('{name} answered in this thread.', { name }), tone: 'green' };
        case 'failed':
            return { label: label('Failed'), tooltip: t('{name} could not do it.', { name }) + (status.detail ? ` ${status.detail}` : ''), tone: 'red' };
        case 'rejected':
            return { label: label('Ignored'), tooltip: t('Set aside on {name}’s board.', { name }), tone: 'gray' };
        case 'canceled':
            return { label: label('Withdrawn'), tooltip: t('Withdrawn from {name}.', { name }), tone: 'gray' };
        default:
            return null;
    }
}

/** The chips of a comment's row. */
export function agentChips(record: CommentRecord): AgentChip[] {
    if (!source) return [];
    try {
        return source.statuses(record).map(chipFor).filter((chip): chip is AgentChip => chip !== null);
    } catch {
        return [];
    }
}
