/**
 * The vendors this plugin ships keys for, and the providers each key unlocks.
 *
 * One entry per key, not per provider: DeepSeek's text and vision models share
 * a key, so asking for it twice would be asking the same question twice.
 * Shared by the provider cards in Settings → Model and the first-run wizard.
 */

import { PROVIDER_PRESETS } from './openAICompatible';
import { msg } from './i18n';

export type ProviderId = keyof typeof PROVIDER_PRESETS;
export type KeyPrefName = 'llmKeyDeepseek' | 'llmKeyOpencodeGo' | 'llmKeyOpenai' | 'llmKeyOpenrouter' | 'llmKeyZhipu' | 'llmKeyGoogle';

interface VendorProvider {
    id: ProviderId;
    /**
     * Models to offer here, when the preset's own list is not the right menu.
     *
     * DeepSeek's text preset lists the vision model as well, but choosing it
     * there would run a vision model without the vision message shape — so
     * vision is offered only under its own preset, and named as such.
     */
    models?: string[];
}

export interface Vendor {
    id: string;
    label: string;
    keyPref: KeyPrefName;
    /** Providers that become usable once this key is present. */
    providers: VendorProvider[];
    keyUrl?: string;
    /** One line, for narrow places (the welcome wizard in the side pane). English; shown through `t`. */
    summary?: string;
    /** The fuller description the provider card shows. English; shown through `t`. */
    note?: string;
}

/**
 * One entry per key, not per provider.
 *
 * DeepSeek's text and vision models share a key, so asking for it twice would
 * be asking the same question twice.
 */
export const VENDORS: Vendor[] = [
    {
        id: 'deepseek',
        label: 'DeepSeek',
        keyPref: 'llmKeyDeepseek',
        providers: [{ id: 'deepseek' }],
        keyUrl: 'https://platform.deepseek.com/api_keys',
        summary: msg('The recommended first pick: reads figures, calls tools, low price.'),
        note: msg('deepseek-flash — DeepSeek V4.1 Flash: 1M context, reads figures, calls tools. $0.15/M in · '
            + '$0.60/M out, twice that at peak hours (weekdays 01:00–04:00 and 06:00–10:00 UTC). A stored '
            + 'choice of a retired V4 model runs as deepseek-flash.'),
    },
    {
        id: 'opencode-go',
        label: 'OpenCode Go',
        keyPref: 'llmKeyOpencodeGo',
        providers: [{ id: 'opencode-go' }],
        keyUrl: 'https://opencode.ai/auth',
        summary: msg('One subscription for DeepSeek V4.1 Flash, GLM 5.4, Kimi K3.1, MiniMax M4 and more.'),
        note: msg('A monthly subscription instead of a per-token bill: DeepSeek V4.1 Flash (the default), GLM 5.3 Flash, '
            + 'GLM 5.4, Kimi K3.1 Pro, MiniMax M4, MiniMax M3.1 Flash, DeepSeek V4 Pro and GLM 5.3 behind one key, '
            + 'within five-hour, weekly and monthly allowances. All call tools; all but the last two read figures. '
            + 'They always think before they answer: the lightest setting is Low, or High for DeepSeek V4 Pro.'),
    },
    {
        id: 'openrouter',
        label: 'OpenRouter',
        keyPref: 'llmKeyOpenrouter',
        providers: [{ id: 'openrouter' }],
        keyUrl: 'https://openrouter.ai/keys',
        summary: msg('GLM 5.3 Flash and DeepSeek V4.1 Flash behind one key.'),
        note: msg('Reaches GLM 5.3 Flash (1.3M context, reads figures, ~$0.08/M in) and DeepSeek V4.1 Flash '
            + '(1M context, reads figures, $0.15/M in · $0.60/M out, no peak hours). Both call tools.'),
    },
    {
        id: 'zhipu',
        label: msg('Zhipu (BigModel)'),
        keyPref: 'llmKeyZhipu',
        providers: [{ id: 'zhipu' }],
        keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
        summary: msg('GLM 5.3 Flash and GLM 5.4 from Zhipu directly.'),
        note: msg('GLM 5.3 Flash (the default) and GLM 5.4 from Zhipu directly — 1M context, both read figures and '
            + 'call tools. GLM 5.4 is the stronger model and costs about ten times as much.'),
    },
    {
        id: 'google',
        label: 'Google Gemini',
        keyPref: 'llmKeyGoogle',
        providers: [{ id: 'google' }],
        keyUrl: 'https://aistudio.google.com/apikey',
        summary: msg('Gemini 4 Hydrogen, 3.8 Flash and 4 Carbon; the same key runs Gemini Embedding for topic search.'),
        note: msg('Gemini 4 Hydrogen (the default; $1.50/M in · $7.50/M out), 3.8 Flash ($0.75/M in · $3.75/M out '
            + 'until 31 Dec 2026, then double), 3.5 Flash-Lite ($0.30/M in · $2.50/M out) and 4 Carbon ($4/M in · '
            + '$20/M out). All read figures, call tools and think before they answer. The same key runs Gemini '
            + 'Embedding 2 for topic and full-text search. A key from a project without billing is free but '
            + 'tightly limited (4 Carbon is not offered free), and Google may use what it is sent to improve its '
            + 'products.'),
    },
    {
        id: 'openai',
        label: 'OpenAI',
        keyPref: 'llmKeyOpenai',
        providers: [{ id: 'openai' }],
        keyUrl: 'https://platform.openai.com/api-keys',
        summary: msg('GPT-6 Luna (the default) and GPT-6.2 Sol.'),
    },
];

