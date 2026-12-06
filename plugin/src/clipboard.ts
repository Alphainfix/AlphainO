/**
 * Copying text, from the window the user is in. Plugin code runs in the main window's realm, so a bare
 * `navigator.clipboard` is the main window's; when the chat or a note sits in a pop-out window, the main window's
 * document has no focus and the browser refuses its clipboard ("Document is not focused"). Every Copy goes through
 * here, with the document of what was clicked, or Obsidian's active one (the window the menu was opened from).
 */
import { Notice } from 'obsidian';
import { t } from './i18n';

/** Text to the clipboard of `doc`'s window (the active window without one); false when the browser refuses it. */
export async function writeClipboard(text: string, doc?: Document | null): Promise<boolean> {
    try {
        const from = doc ?? (typeof activeDocument !== 'undefined' ? activeDocument : document);
        await (from.defaultView ?? window).navigator.clipboard.writeText(text);
        return true;
    } catch {
        return false;
    }
}

/** Text to the clipboard, said with a notice: Copied, or `failed` (Could not copy.). */
export function copyText(text: string, doc?: Document | null, failed?: string): void {
    void writeClipboard(text, doc).then((copied) => new Notice(copied ? t('Copied') : (failed ?? t('Could not copy.'))));
}
