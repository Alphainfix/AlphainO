/**
 * Where commented passages are in a note's text, as Orbit Comments works it
 * out (comment-ranges.js, and quoteMarkdown from excerpt.js):
 *
 * - Underline lanes: every distinct author of an unresolved thread underlines
 *   its passage in their colour; overlapping passages are cut into segments,
 *   and each range keeps one lane (a stacked line) through all its segments.
 * - Reading view: a rendered section is matched to its source lines, exactly
 *   (the rendered text is the source) or through the formatting (the source's
 *   visible characters aligned with the rendered ones).
 * - The display Markdown of a passage: whole inline spans (code, math, links)
 *   and closed fences, as it renders in the note.
 *
 * Ported from Orbit Comments (MIT License, Copyright (c) 2026 Orbit Labs);
 * see anchor.ts for the full notice.
 */
import { personHue } from './dom';
import type { ThreadTopic } from './types';

// ---------------------------------------------------------------------------
// Underline lanes
// ---------------------------------------------------------------------------

/** A passage underlined for one author: `id` is `<thread id>:<author>`. */
export interface OwnedRange {
    id: string;
    topicId?: string;
    owner: string;
    from: number;
    to: number;
}

/** One author's line in a segment: its lane (0 nearest the text) and colour. */
export interface LaneMark {
    id: string;
    topicId: string;
    owner: string;
    lane: number;
    hue: number;
}

export interface RangeSegment {
    from: number;
    to: number;
    marks: LaneMark[];
}

/** Overlapping ranges cut into segments, each range in its own lane (stacked, never overwritten). */
export function stackedRanges(ranges: OwnedRange[], length: number): RangeSegment[] {
    const valid = ranges.filter((r) => Number.isInteger(r.from) && Number.isInteger(r.to) && r.from >= 0 && r.to > r.from && r.to <= length && r.owner && r.id);
    if (!valid.length) return [];
    const pointSet = new Set<number>();
    for (const range of valid) {
        pointSet.add(range.from);
        pointSet.add(range.to);
    }
    const points = [...pointSet].sort((a, b) => a - b);
    const result: RangeSegment[] = [];
    const lanes = new Map<string, number>();
    const ends: number[] = [];
    const hues = new Map<string, number>();
    const hue = (owner: string) => {
        if (!hues.has(owner)) hues.set(owner, personHue(owner));
        return hues.get(owner) as number;
    };
    const sorted = valid.sort((a, b) => a.from - b.from || a.to - b.to || a.owner.localeCompare(b.owner) || a.id.localeCompare(b.id));
    for (const range of sorted) {
        let index = ends.findIndex((end) => end <= range.from);
        if (index < 0) index = ends.length;
        ends[index] = range.to;
        lanes.set(range.id, index);
    }
    const open = new Set<OwnedRange>();
    let next = 0;
    for (let i = 0; i < points.length - 1; i++) {
        const from = points[i];
        const to = points[i + 1];
        while (next < sorted.length && sorted[next].from <= from) open.add(sorted[next++]);
        for (const range of open) if (range.to <= from) open.delete(range);
        if (!open.size) continue;
        const marks: LaneMark[] = [];
        for (const range of open) marks.push({ id: range.id, topicId: range.topicId || range.id, owner: range.owner, lane: lanes.get(range.id) as number, hue: hue(range.owner) });
        if (marks.length > 1) marks.sort((a, b) => a.lane - b.lane);
        result.push({ from, to, marks });
    }
    return result;
}

/**
 * The inline style that draws a segment's lanes: one 2px line per author, 3px apart, lane 0 nearest the text.
 * Each lane is placed from the top of the padding (the text's foot), so a lane runs level from one segment to
 * the next whatever their depths, as in Reading view.
 */
export function underlineStyle(marks: LaneMark[]): string {
    const depth = Math.max(...marks.map((mark) => mark.lane)) + 1;
    return [
        `background-image:${marks.map((m) => `linear-gradient(hsl(${m.hue} 65% 50%),hsl(${m.hue} 65% 50%))`).join(',')}`,
        `background-size:${marks.map(() => '100% 2px').join(',')}`,
        `background-position:${marks.map((m) => `left bottom ${(depth - 1 - m.lane) * 3}px`).join(',')}`,
        'background-repeat:no-repeat',
        `padding-bottom:${depth * 3}px`,
        `line-height:calc(1.5em + ${depth * 3}px)`,
    ].join(';');
}

/** A thread's authors as its underline shows them: none for a resolved thread. */
export interface ThreadOwners {
    resolved: boolean;
    owners: string[];
}

/** Distinct authors of the comments not deleted, per unresolved thread (Orbit's threadOwners). */
export function threadOwners(topics: readonly ThreadTopic[]): Map<string, ThreadOwners> {
    const result = new Map<string, ThreadOwners>();
    for (const topic of topics) {
        const owners = topic.resolved ? [] : [...new Set(topic.comments.filter((record) => !record.deleted && record.owner).map((record) => record.owner))];
        result.set(topic.id, { resolved: topic.resolved, owners });
    }
    return result;
}

/** The underlined passages of a note's threads: attached, unresolved, not empty, one range per author. */
export function attachedRanges(topics: readonly ThreadTopic[]): OwnedRange[] {
    const owners = threadOwners(topics);
    const ranges: OwnedRange[] = [];
    for (const topic of topics) {
        const { status, from, to } = topic.source;
        if (topic.whole || topic.resolved || status !== 'attached' || !Number.isInteger(from) || !Number.isInteger(to) || (to as number) <= (from as number)) continue;
        for (const owner of owners.get(topic.id)?.owners ?? []) ranges.push({ id: `${topic.id}:${owner}`, topicId: topic.id, owner, from: from as number, to: to as number });
    }
    return ranges;
}

// ---------------------------------------------------------------------------
// Reading view: rendered sections and their source
// ---------------------------------------------------------------------------

const startsCache = new Map<string, number[]>();
const STARTS_CACHE_MAX = 16;
let largeStarts: { text: string | null; list: number[] } = { text: null, list: [0] };

/** Offsets where each line starts (cached for the last few texts). */
export function lineStarts(text: string): number[] {
    if (text.length <= 262144) {
        const hit = startsCache.get(text);
        if (hit) {
            startsCache.delete(text);
            startsCache.set(text, hit);
            return hit;
        }
        const list = [0];
        for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) list.push(at + 1);
        startsCache.set(text, list);
        if (startsCache.size > STARTS_CACHE_MAX) startsCache.delete(startsCache.keys().next().value as string);
        return list;
    }
    if (largeStarts.text !== text) {
        const list = [0];
        for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) list.push(at + 1);
        largeStarts = { text, list };
    }
    return largeStarts.list;
}

/** A section's source lines (getSectionInfo) and, for a check, the note text they were read from. */
export interface SectionLines {
    text?: string;
    lineStart: number;
    lineEnd: number;
}

/** A rendered section whose text is exactly its source: rendered offsets are source offsets from `from`. */
export interface ExactSectionMap {
    from: number;
    length: number;
}

/** A section mapped through its formatting: rendered positions to source ranges and back. */
export interface SectionMap {
    from: number;
    length: number;
    renderedLength: number;
    formatted: boolean;
    /** Rendered range of a source range (note offsets), or null when nothing of it renders. */
    range(docFrom: number, docTo: number): { from: number; to: number } | null;
    /** Source range (note offsets) of a rendered range. */
    sourceRange(rFrom: number, rTo: number): { from: number; to: number } | null;
    /** Rendered position of a source offset relative to the section. */
    renderedAt(srcRel: number): number;
}

/** Exact mapping: only when the whole rendered section reads as its source. */
export function exactSectionMap(source: string, info: SectionLines, rendered: string): ExactSectionMap | null {
    if (source !== info.text || !Number.isInteger(info.lineStart) || !Number.isInteger(info.lineEnd)) return null;
    const list = lineStarts(source);
    if (info.lineStart < 0 || info.lineEnd < info.lineStart || info.lineEnd >= list.length) return null;
    const from = list[info.lineStart];
    const end = info.lineEnd + 1 < list.length ? list[info.lineEnd + 1] - 1 : source.length;
    if (end - from !== rendered.length || source.slice(from, end) !== rendered) return null;
    return { from, length: rendered.length };
}

const PUNCT_CHAR = /[\p{P}\p{S}]/u;
const ESCAPABLE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const THEMATIC_BREAK = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
export const thematicBreak = (line: string): boolean => THEMATIC_BREAK.test(line);
const isSpace = (ch: string | undefined) => !ch || /\s/.test(ch);
const isPunct = (ch: string | undefined) => Boolean(ch && PUNCT_CHAR.test(ch));

interface SeqChar {
    ch: string;
    pos: number;
}
type BlockChunk = { code: true; from: number; to: number } | { code: false; lines: Array<{ from: number; to: number }> };

function appendSlice(seq: SeqChar[], raw: string, from: number, to: number): void {
    for (let i = from; i < to; i++) seq.push({ ch: raw[i], pos: i });
}

/** The visible text of each block: markers (quotes, callouts, headings, list bullets, footnote labels) cut off, code kept whole. */
function extractBlockSlices(raw: string): BlockChunk[] {
    const chunks: BlockChunk[] = [];
    let current: Array<{ from: number; to: number }> = [];
    let fence: { ch: string; len: number } | null = null;
    for (let lineStart = 0; lineStart <= raw.length; ) {
        const nl = raw.indexOf('\n', lineStart);
        const lineEnd = nl === -1 ? raw.length : nl;
        const line = raw.slice(lineStart, lineEnd);
        const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
        if (fence) {
            if (fenceMatch && fenceMatch[1][0] === fence.ch && fenceMatch[1].length >= fence.len && !fenceMatch[2].trim()) fence = null;
            else chunks.push({ code: true, from: lineStart, to: lineEnd });
            if (nl === -1) break;
            lineStart = nl + 1;
            continue;
        }
        if (fenceMatch && (fenceMatch[1][0] !== '`' || !fenceMatch[2].includes('`'))) {
            if (current.length) {
                chunks.push({ code: false, lines: current });
                current = [];
            }
            fence = { ch: fenceMatch[1][0], len: fenceMatch[1].length };
            if (nl === -1) break;
            lineStart = nl + 1;
            continue;
        }
        let off = 0;
        const quote = line.match(/^(?:[ \t]*>[ \t]?)+/);
        if (quote) off += quote[0].length;
        const restAfterQuote = line.slice(off);
        let flushBefore = false;
        let flushAfter = false;
        let stripTrailingHashes = false;
        if (quote && /^[ \t]*\[![^\]]+\][+-]?[ \t]*/.test(restAfterQuote)) {
            const callout = restAfterQuote.match(/^[ \t]*\[![^\]]+\][+-]?[ \t]*/) as RegExpMatchArray;
            off += callout[0].length;
            flushBefore = true;
        } else if (!quote && thematicBreak(restAfterQuote)) {
            off = line.length;
            flushBefore = true;
        } else if (/^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/.test(restAfterQuote)) {
            const heading = restAfterQuote.match(/^[ \t]{0,3}#{1,6}[ \t]*/) as RegExpMatchArray;
            off += heading[0].length;
            flushBefore = true;
            flushAfter = true;
            stripTrailingHashes = true;
        } else if (/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/.test(restAfterQuote)) {
            const list = restAfterQuote.match(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX/\-?!]\][ \t]+)?/) as RegExpMatchArray;
            off += list[0].length;
            flushBefore = true;
        } else if (/^[ \t]*\[\^[^\]]+\]:[ \t]*/.test(restAfterQuote)) {
            const footnote = restAfterQuote.match(/^[ \t]*\[\^[^\]]+\]:[ \t]*/) as RegExpMatchArray;
            off += footnote[0].length;
            flushBefore = true;
        }
        let bodyEnd = lineEnd;
        if (stripTrailingHashes) {
            const trailing = raw.slice(lineStart + off, lineEnd).match(/[ \t]+#+[ \t]*$/);
            if (trailing) bodyEnd -= trailing[0].length;
        }
        if (flushBefore && current.length) {
            chunks.push({ code: false, lines: current });
            current = [];
        }
        if (bodyEnd > lineStart + off) current.push({ from: lineStart + off, to: bodyEnd });
        if (flushAfter && current.length) {
            chunks.push({ code: false, lines: current });
            current = [];
        }
        if (nl === -1) break;
        lineStart = nl + 1;
    }
    if (current.length) chunks.push({ code: false, lines: current });
    return chunks;
}

function findClosingBracket(seq: SeqChar[], openIdx: number, endIdx: number): number {
    let depth = 1;
    for (let i = openIdx + 1; i < endIdx; i++) {
        const ch = seq[i].ch;
        if (ch === '\\' && i + 1 < endIdx) {
            i++;
            continue;
        }
        if (ch === '`') {
            let n = 1;
            while (i + n < endIdx && seq[i + n].ch === '`') n++;
            let close = -1;
            for (let j = i + n; j <= endIdx - n; j++) {
                if (seq[j].ch === '`') {
                    let m = 0;
                    while (j + m < endIdx && seq[j + m].ch === '`') m++;
                    if (m === n) {
                        close = j + m - 1;
                        break;
                    }
                    j += m - 1;
                }
            }
            if (close !== -1) {
                i = close;
                continue;
            }
        }
        if (ch === '[') depth++;
        else if (ch === ']') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function findClosingParen(seq: SeqChar[], openIdx: number, endIdx: number): number {
    let depth = 1;
    for (let i = openIdx + 1; i < endIdx; i++) {
        const ch = seq[i].ch;
        if (ch === '\\' && i + 1 < endIdx) {
            i++;
            continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

interface Delimiter {
    ch: string;
    start: number;
    origLen: number;
    len: number;
    canOpen: boolean;
    canClose: boolean;
}

/** Marks the inline syntax (escapes, comments, code ticks, embeds, links, emphasis) of a block that does not render as text. */
function matchInlineSeq(seq: SeqChar[], lo: number, hi: number, hidden: Uint8Array): void {
    const delims: Delimiter[] = [];
    for (let i = lo; i < hi; ) {
        const ch = seq[i].ch;
        if (ch === '\\' && i + 1 < hi && ESCAPABLE.test(seq[i + 1].ch)) {
            hidden[i] = 1;
            i += 2;
            continue;
        }
        if (ch === '%' && i + 1 < hi && seq[i + 1].ch === '%') {
            let close = -1;
            for (let j = i + 2; j + 1 < hi; j++) {
                if (seq[j].ch === '%' && seq[j + 1].ch === '%') {
                    close = j;
                    break;
                }
            }
            if (close !== -1) {
                for (let k = i; k < close + 2; k++) hidden[k] = 1;
                i = close + 2;
                continue;
            }
        }
        if (ch === '`') {
            let n = 1;
            while (i + n < hi && seq[i + n].ch === '`') n++;
            let close = -1;
            for (let j = i + n; j <= hi - n; j++) {
                if (seq[j].ch === '`') {
                    let m = 0;
                    while (j + m < hi && seq[j + m].ch === '`') m++;
                    if (m === n) {
                        close = j;
                        break;
                    }
                    j += m - 1;
                }
            }
            if (close !== -1) {
                for (let k = i; k < i + n; k++) hidden[k] = 1;
                for (let k = close; k < close + n; k++) hidden[k] = 1;
                if (close - (i + n) >= 3 && seq[i + n].ch === ' ' && seq[close - 1].ch === ' ') {
                    let hasNonSpace = false;
                    for (let k = i + n + 1; k < close - 1; k++) {
                        if (seq[k].ch !== ' ') {
                            hasNonSpace = true;
                            break;
                        }
                    }
                    if (hasNonSpace) {
                        hidden[i + n] = 1;
                        hidden[close - 1] = 1;
                    }
                }
                i = close + n;
                continue;
            }
            i += n;
            continue;
        }
        if (ch === '!' && i + 2 < hi && seq[i + 1].ch === '[' && seq[i + 2].ch === '[') {
            let close = -1;
            for (let j = i + 3; j + 1 < hi; j++) {
                if (seq[j].ch === ']' && seq[j + 1].ch === ']') {
                    close = j;
                    break;
                }
            }
            if (close !== -1) {
                for (let k = i; k < close + 2; k++) hidden[k] = 1;
                i = close + 2;
                continue;
            }
        }
        if (ch === '!' && i + 1 < hi && seq[i + 1].ch === '[') {
            const cb = findClosingBracket(seq, i + 1, hi);
            if (cb !== -1 && cb + 1 < hi && seq[cb + 1].ch === '(') {
                const cp = findClosingParen(seq, cb + 1, hi);
                if (cp !== -1) {
                    for (let k = i; k <= cp; k++) hidden[k] = 1;
                    i = cp + 1;
                    continue;
                }
            }
        }
        if (ch === '[' && i + 1 < hi && seq[i + 1].ch === '[') {
            let close = -1;
            let pipe = -1;
            for (let j = i + 2; j + 1 < hi; j++) {
                if (seq[j].ch === '|' && pipe === -1) pipe = j;
                if (seq[j].ch === ']' && seq[j + 1].ch === ']') {
                    close = j;
                    break;
                }
            }
            if (close !== -1) {
                if (pipe !== -1) {
                    for (let k = i; k <= pipe; k++) hidden[k] = 1;
                } else {
                    hidden[i] = 1;
                    hidden[i + 1] = 1;
                }
                hidden[close] = 1;
                hidden[close + 1] = 1;
                matchInlineSeq(seq, pipe !== -1 ? pipe + 1 : i + 2, close, hidden);
                i = close + 2;
                continue;
            }
        }
        if (ch === '[') {
            const cb = findClosingBracket(seq, i, hi);
            if (cb !== -1 && cb + 1 < hi && seq[cb + 1].ch === '(') {
                const cp = findClosingParen(seq, cb + 1, hi);
                if (cp !== -1) {
                    hidden[i] = 1;
                    for (let k = cb; k <= cp; k++) hidden[k] = 1;
                    matchInlineSeq(seq, i + 1, cb, hidden);
                    i = cp + 1;
                    continue;
                }
            }
        }
        if (ch === '<') {
            let end = -1;
            let slice = '';
            for (let j = i + 1; j < hi; j++) {
                if (seq[j].ch === '>') {
                    end = j;
                    break;
                }
                slice += seq[j].ch;
            }
            if (end !== -1) {
                if (/^(?:https?:\/\/|mailto:)[^\s<]+$/i.test(slice)) {
                    hidden[i] = 1;
                    hidden[end] = 1;
                    i = end + 1;
                    continue;
                }
                if (/^\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?$/.test(slice)) {
                    for (let k = i; k <= end; k++) hidden[k] = 1;
                    i = end + 1;
                    continue;
                }
            }
        }
        if (ch === '*' || ch === '_' || ch === '~' || ch === '=') {
            let len = 1;
            while (i + len < hi && seq[i + len].ch === ch) len++;
            if (ch === '*' || ch === '_' || len === 2) {
                const prev = i > lo ? seq[i - 1].ch : '';
                const next = i + len < hi ? seq[i + len].ch : '';
                const left = !isSpace(next) && (!isPunct(next) || isSpace(prev) || isPunct(prev));
                const right = !isSpace(prev) && (!isPunct(prev) || isSpace(next) || isPunct(next));
                const canOpen = ch === '_' ? left && (!right || isPunct(prev)) : left;
                const canClose = ch === '_' ? right && (!left || isPunct(next)) : right;
                if (canOpen || canClose) delims.push({ ch, start: i, origLen: len, len, canOpen, canClose });
            }
            i += len;
            continue;
        }
        i++;
    }
    const openers: Delimiter[] = [];
    for (const close of delims) {
        if (!close.canClose || close.len <= 0) {
            if (close.canOpen && close.len > 0) openers.push(close);
            continue;
        }
        while (close.len > 0) {
            let idx = -1;
            for (let s = openers.length - 1; s >= 0; s--) {
                const open = openers[s];
                if (open.len <= 0 || open.ch !== close.ch) continue;
                if ((open.canClose || close.canOpen) && (open.origLen + close.origLen) % 3 === 0 && (open.origLen % 3 !== 0 || close.origLen % 3 !== 0)) continue;
                idx = s;
                break;
            }
            if (idx === -1) break;
            const open = openers[idx];
            const use = open.ch === '~' || open.ch === '=' ? 2 : open.len >= 2 && close.len >= 2 ? 2 : 1;
            if (use > open.len || use > close.len) break;
            const openEnd = open.start + open.len;
            const closeStart = close.start + close.origLen - close.len;
            for (let k = openEnd - use; k < openEnd; k++) hidden[k] = 1;
            for (let k = closeStart; k < closeStart + use; k++) hidden[k] = 1;
            open.len -= use;
            close.len -= use;
            openers.length = open.len > 0 ? idx + 1 : idx;
        }
        if (close.canOpen && close.len > 0) openers.push(close);
    }
}

interface PlainUnit {
    ch: string;
    from: number;
    to: number;
}
interface RenderedUnit {
    ch: string;
    pos: number;
}

/** The characters of a section's source that render as text (no whitespace), with their source offsets. */
function extractPlainUnits(raw: string): PlainUnit[] {
    const units: PlainUnit[] = [];
    for (const chunk of extractBlockSlices(raw)) {
        if (chunk.code) {
            for (let i = chunk.from; i < chunk.to; i++) if (!isSpace(raw[i])) units.push({ ch: raw[i], from: i, to: i + 1 });
            continue;
        }
        const seq: SeqChar[] = [];
        for (let li = 0; li < chunk.lines.length; li++) {
            if (li > 0) seq.push({ ch: ' ', pos: -1 });
            appendSlice(seq, raw, chunk.lines[li].from, chunk.lines[li].to);
        }
        const hidden = new Uint8Array(seq.length);
        matchInlineSeq(seq, 0, seq.length, hidden);
        for (let i = 0; i < seq.length; i++) {
            if (hidden[i] || seq[i].pos < 0) continue;
            const ch = seq[i].ch;
            if (!isSpace(ch)) units.push({ ch, from: seq[i].pos, to: seq[i].pos + 1 });
        }
    }
    return units;
}

type Pair = [number, number];

function alignByLCS(P: PlainUnit[], pLo: number, pHi: number, R: RenderedUnit[], rLo: number, rHi: number, pairs: Pair[]): void {
    const n = pHi - pLo;
    const m = rHi - rLo;
    if (n <= 0 || m <= 0) return;
    const stride = m + 1;
    const dp = new Uint16Array((n + 1) * stride);
    for (let i = n - 1; i >= 0; i--) {
        const ch = P[pLo + i].ch;
        const row = i * stride;
        const nextRow = (i + 1) * stride;
        for (let j = m - 1; j >= 0; j--) {
            if (ch === R[rLo + j].ch) dp[row + j] = 1 + dp[nextRow + j + 1];
            else {
                const down = dp[nextRow + j];
                const right = dp[row + j + 1];
                dp[row + j] = down >= right ? down : right;
            }
        }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        const row = i * stride;
        const nextRow = (i + 1) * stride;
        if (P[pLo + i].ch === R[rLo + j].ch && dp[row + j] === 1 + dp[nextRow + j + 1]) {
            pairs.push([pLo + i, rLo + j]);
            i++;
            j++;
        } else if (dp[nextRow + j] >= dp[row + j + 1]) i++;
        else j++;
    }
}

function findBestAnchor(P: PlainUnit[], pLo: number, pHi: number, R: RenderedUnit[], rLo: number, rHi: number, minLen: number): { pAt: number; rAt: number; len: number } | null {
    const n = pHi - pLo;
    const m = rHi - rLo;
    if (n < minLen || m < minLen) return null;
    const seen = new Map<string, number>();
    for (let i = pLo; i <= pHi - minLen; i++) {
        let key = '';
        for (let k = 0; k < minLen; k++) key += P[i + k].ch;
        const prev = seen.get(key);
        if (prev === undefined) seen.set(key, i);
        else if (prev !== -2) seen.set(key, -2);
    }
    let best: { pAt: number; rAt: number; len: number } | null = null;
    for (let j = rLo; j <= rHi - minLen; ) {
        let key = '';
        for (let k = 0; k < minLen; k++) key += R[j + k].ch;
        const pAt = seen.get(key);
        if (pAt !== undefined && pAt >= 0) {
            let len = minLen;
            while (pAt + len < pHi && j + len < rHi && P[pAt + len].ch === R[j + len].ch) len++;
            if (!best || len > best.len) best = { pAt, rAt: j, len };
            j += len;
        } else j++;
    }
    return best;
}

function alignSlice(P: PlainUnit[], pLo: number, pHi: number, R: RenderedUnit[], rLo: number, rHi: number, pairs: Pair[]): void {
    while (pLo < pHi && rLo < rHi && P[pLo].ch === R[rLo].ch) pairs.push([pLo++, rLo++]);
    const suffix: Pair[] = [];
    while (pHi > pLo && rHi > rLo && P[pHi - 1].ch === R[rHi - 1].ch) suffix.push([--pHi, --rHi]);
    if (pLo < pHi && rLo < rHi) {
        if ((pHi - pLo) * (rHi - rLo) <= 2500) alignByLCS(P, pLo, pHi, R, rLo, rHi, pairs);
        else {
            const anchor = findBestAnchor(P, pLo, pHi, R, rLo, rHi, 4) || findBestAnchor(P, pLo, pHi, R, rLo, rHi, 2);
            if (anchor) {
                alignSlice(P, pLo, anchor.pAt, R, rLo, anchor.rAt, pairs);
                for (let k = 0; k < anchor.len; k++) pairs.push([anchor.pAt + k, anchor.rAt + k]);
                alignSlice(P, anchor.pAt + anchor.len, pHi, R, anchor.rAt + anchor.len, rHi, pairs);
            }
        }
    }
    for (let k = suffix.length - 1; k >= 0; k--) pairs.push(suffix[k]);
}

interface Aligned {
    rPos: number;
    sFrom: number;
    sTo: number;
}

const sectionAnchorsCache = new Map<string, Aligned[] | null>();
const SECTION_CACHE_MAX = 64;

function remember(key: string, value: Aligned[] | null): void {
    if (!key) return;
    if (sectionAnchorsCache.size >= SECTION_CACHE_MAX) sectionAnchorsCache.delete(sectionAnchorsCache.keys().next().value as string);
    sectionAnchorsCache.set(key, value);
}

function buildSectionResult(from: number, length: number, renderedLength: number, anchors: Aligned[]): SectionMap {
    return {
        from,
        length,
        renderedLength,
        formatted: true,
        range(docFrom, docTo) {
            const sStart = Math.max(0, docFrom - from);
            const sEnd = Math.min(length, docTo - from);
            if (sEnd <= sStart || !anchors.length) return null;
            let lo = 0;
            let hi = anchors.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (anchors[mid].sTo <= sStart) lo = mid + 1;
                else hi = mid;
            }
            if (lo >= anchors.length || anchors[lo].sFrom >= sEnd) return null;
            const first = lo;
            let hi2 = anchors.length;
            while (lo < hi2) {
                const mid = (lo + hi2) >>> 1;
                if (anchors[mid].sFrom < sEnd) lo = mid + 1;
                else hi2 = mid;
            }
            const last = lo - 1;
            if (last < first) return null;
            return { from: anchors[first].rPos, to: anchors[last].rPos + 1 };
        },
        sourceRange(rFrom, rTo) {
            if (!anchors.length) return null;
            const lo = Math.max(0, Math.min(renderedLength, rFrom));
            const hi = Math.max(lo, Math.min(renderedLength, rTo));
            if (lo === hi) {
                let aLo = 0;
                let aHi = anchors.length;
                while (aLo < aHi) {
                    const mid = (aLo + aHi) >>> 1;
                    if (anchors[mid].rPos < lo) aLo = mid + 1;
                    else aHi = mid;
                }
                const prev = aLo > 0 ? anchors[aLo - 1] : null;
                const next = aLo < anchors.length ? anchors[aLo] : null;
                if (next && next.rPos === lo) return { from: from + next.sFrom, to: from + next.sFrom };
                if (prev && prev.rPos + 1 === lo) return { from: from + prev.sTo, to: from + prev.sTo };
                const pos = prev && next ? (lo - prev.rPos <= next.rPos - lo ? prev.sTo : next.sFrom) : prev ? prev.sTo : (next as Aligned).sFrom;
                return { from: from + pos, to: from + pos };
            }
            let aLo = 0;
            let aHi = anchors.length;
            while (aLo < aHi) {
                const mid = (aLo + aHi) >>> 1;
                if (anchors[mid].rPos < lo) aLo = mid + 1;
                else aHi = mid;
            }
            if (aLo >= anchors.length || anchors[aLo].rPos >= hi) return null;
            const first = aLo;
            let bHi = anchors.length;
            while (aLo < bHi) {
                const mid = (aLo + bHi) >>> 1;
                if (anchors[mid].rPos < hi) aLo = mid + 1;
                else bHi = mid;
            }
            const last = aLo - 1;
            if (last < first) return null;
            return { from: from + anchors[first].sFrom, to: from + anchors[last].sTo };
        },
        renderedAt(srcRel) {
            if (!anchors.length) return 0;
            const clamped = Math.max(0, Math.min(length, srcRel));
            let lo = 0;
            let hi = anchors.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (anchors[mid].sTo <= clamped) lo = mid + 1;
                else hi = mid;
            }
            if (lo < anchors.length) return anchors[lo].rPos;
            return Math.min(renderedLength, anchors[anchors.length - 1].rPos + 1);
        },
    };
}

/** Maps a rendered section through its formatting, or null when too little of it lines up. */
export function formattedSectionMap(source: string, info: SectionLines, rendered: string): SectionMap | null {
    if (typeof source !== 'string' || typeof rendered !== 'string' || !info || !Number.isInteger(info.lineStart) || !Number.isInteger(info.lineEnd)) return null;
    if (typeof info.text === 'string' && source !== info.text) return null;
    const list = lineStarts(source);
    if (info.lineStart < 0 || info.lineEnd < info.lineStart || info.lineEnd >= list.length) return null;
    const from = list[info.lineStart];
    const end = info.lineEnd + 1 < list.length ? list[info.lineEnd + 1] - 1 : source.length;
    const raw = source.slice(from, end);
    if (!raw || !rendered) return null;
    if (raw === rendered) {
        const length = raw.length;
        return {
            from,
            length,
            renderedLength: rendered.length,
            formatted: false,
            range(docFrom, docTo) {
                const sStart = Math.max(0, docFrom - from);
                const sEnd = Math.min(length, docTo - from);
                return sEnd > sStart ? { from: sStart, to: sEnd } : null;
            },
            sourceRange(rFrom, rTo) {
                const lo = Math.max(0, Math.min(length, rFrom));
                const hi = Math.max(lo, Math.min(length, rTo));
                return { from: from + lo, to: from + hi };
            },
            renderedAt(srcRel) {
                return Math.max(0, Math.min(rendered.length, srcRel));
            },
        };
    }
    const canCache = raw.length + rendered.length <= 8192;
    const cacheKey = canCache ? `${raw}\0${rendered}` : '';
    if (cacheKey && sectionAnchorsCache.has(cacheKey)) {
        const cached = sectionAnchorsCache.get(cacheKey) ?? null;
        sectionAnchorsCache.delete(cacheKey);
        sectionAnchorsCache.set(cacheKey, cached);
        return cached ? buildSectionResult(from, raw.length, rendered.length, cached) : null;
    }
    const pUnits = extractPlainUnits(raw);
    const rUnits: RenderedUnit[] = [];
    for (let i = 0; i < rendered.length; i++) if (!isSpace(rendered[i])) rUnits.push({ ch: rendered[i], pos: i });
    if (!pUnits.length || !rUnits.length) {
        remember(cacheKey, null);
        return null;
    }
    const pairs: Pair[] = [];
    if (pUnits.length === rUnits.length && pUnits.every((unit, i) => unit.ch === rUnits[i].ch)) {
        for (let i = 0; i < pUnits.length; i++) pairs.push([i, i]);
    } else {
        alignSlice(pUnits, 0, pUnits.length, rUnits, 0, rUnits.length, pairs);
        if (!pairs.length) {
            remember(cacheKey, null);
            return null;
        }
        let good = 0;
        for (let k = 0; k < pairs.length; ) {
            let run = 1;
            while (k + run < pairs.length && pairs[k + run][0] === pairs[k + run - 1][0] + 1 && pairs[k + run][1] === pairs[k + run - 1][1] + 1) run++;
            if (run >= 2) good += run;
            k += run;
        }
        if (good < Math.min(2, rUnits.length) || (pairs.length / rUnits.length < 0.45 && pairs.length / pUnits.length < 0.6)) {
            remember(cacheKey, null);
            return null;
        }
    }
    const anchors = pairs.map(([pi, ri]) => ({ rPos: rUnits[ri].pos, sFrom: pUnits[pi].from, sTo: pUnits[pi].to }));
    remember(cacheKey, anchors);
    return buildSectionResult(from, raw.length, rendered.length, anchors);
}

// ---------------------------------------------------------------------------
// The display Markdown of a passage (Orbit's quoteMarkdown, excerpt.js)
// ---------------------------------------------------------------------------

const TAB = 4;
const MAX_CHARS = 4000;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])(?=\s|$)/;
const FENCE = /^(\s*(?:>\s*)*)(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}#{1,6}(?:\s|$)/;
const QUOTE = /^\s{0,3}>/;
const DELIMITER_ROW = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;
const DISPLAY_MATH_DELIMITER = /(?<!\\)\$\$/;

const normalizeText = (text: string) => String(text ?? '').replace(/\r\n?/g, '\n').replace(/^﻿/, '');
const blank = (line: string) => !line.trim();
const mathOpens = (line: string) => /^\s*(?:>\s*)*\$\$/.test(line);
const mathClosedOnLine = (line: string) => DISPLAY_MATH_DELIMITER.test(line.replace(/^\s*(?:>\s*)*\$\$/, ''));
const tableStart = (lines: string[], i: number) => lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && DELIMITER_ROW.test(lines[i + 1]);
const blockStart = (lines: string[], i: number) => HEADING.test(lines[i]) || QUOTE.test(lines[i]) || FENCE.test(lines[i]) || mathOpens(lines[i]) || LIST.test(lines[i]) || tableStart(lines, i);

function columns(line: string): number {
    let width = 0;
    for (const char of line) {
        if (char === ' ') width++;
        else if (char === '\t') width += TAB - (width % TAB);
        else break;
    }
    return width;
}

function dedentLine(line: string, count: number): string {
    let width = 0;
    let index = 0;
    while (index < line.length && width < count) {
        const char = line[index];
        if (char === ' ') width++;
        else if (char === '\t') width += TAB - (width % TAB);
        else break;
        index++;
    }
    return ' '.repeat(Math.max(0, width - count)) + line.slice(index);
}

interface Block {
    type: string;
    start: number;
    end: number;
}

/** The note's blocks by line (fences, math, quotes, headings, tables, list items, paragraphs). */
function parseBlocks(lines: string[]): Block[] {
    const result: Block[] = [];
    const n = lines.length;
    let i = 0;
    let lastItemIndent = -1;
    const push = (type: string, start: number, end: number) => {
        result.push({ type, start, end });
        i = end + 1;
    };
    if (lines[0] === '---') {
        let j = 1;
        while (j < n && lines[j] !== '---' && lines[j] !== '...') j++;
        if (j < n) push('frontmatter', 0, j);
    }
    while (i < n) {
        const line = lines[i];
        if (blank(line)) {
            i++;
            continue;
        }
        const fence = FENCE.exec(line);
        if (fence) {
            const marker = fence[2];
            const close = new RegExp(`^\\s*(?:>\\s*)*${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
            let j = i + 1;
            while (j < n && !close.test(lines[j])) j++;
            push('code', i, Math.min(j, n - 1));
            continue;
        }
        if (mathOpens(line)) {
            if (mathClosedOnLine(line)) {
                push('math', i, i);
                continue;
            }
            let j = i + 1;
            while (j < n && !DISPLAY_MATH_DELIMITER.test(lines[j])) j++;
            push('math', i, Math.min(j, n - 1));
            continue;
        }
        if (/^\s*<!--/.test(line) && !/-->/.test(line)) {
            let j = i + 1;
            while (j < n && !/-->/.test(lines[j])) j++;
            push('html', i, Math.min(j, n - 1));
            continue;
        }
        if (/^\s*%%/.test(line) && (line.match(/%%/g) || []).length % 2 === 1) {
            let j = i + 1;
            while (j < n && !/%%/.test(lines[j])) j++;
            push('comment', i, Math.min(j, n - 1));
            continue;
        }
        if (QUOTE.test(line)) {
            let j = i;
            while (j + 1 < n && QUOTE.test(lines[j + 1])) j++;
            lastItemIndent = -1;
            push('quote', i, j);
            continue;
        }
        if (HEADING.test(line)) {
            lastItemIndent = -1;
            push('heading', i, i);
            continue;
        }
        if (tableStart(lines, i)) {
            let j = i + 1;
            while (j + 1 < n && !blank(lines[j + 1]) && lines[j + 1].includes('|')) j++;
            lastItemIndent = -1;
            push('table', i, j);
            continue;
        }
        const item = LIST.exec(line);
        if (item) {
            const indent = columns(item[1]);
            let j = i;
            while (j + 1 < n && !blank(lines[j + 1]) && !blockStart(lines, j + 1)) j++;
            lastItemIndent = indent;
            push('item', i, j);
            continue;
        }
        const indent = columns(line);
        if (lastItemIndent >= 0 && indent > lastItemIndent) {
            let j = i;
            while (j + 1 < n && !blank(lines[j + 1]) && !blockStart(lines, j + 1)) j++;
            push('continuation', i, j);
            continue;
        }
        if (indent >= TAB) {
            let j = i;
            while (j + 1 < n && (blank(lines[j + 1]) ? j + 2 < n && columns(lines[j + 2]) >= TAB : columns(lines[j + 1]) >= TAB)) j++;
            push('indented', i, j);
            continue;
        }
        lastItemIndent = -1;
        let j = i;
        while (j + 1 < n && !blank(lines[j + 1]) && !blockStart(lines, j + 1)) j++;
        push('paragraph', i, j);
    }
    return result;
}

/** Closes a fence or display math the passage left open. */
function balance(markdown: string): string {
    let open: string | null = null;
    let math = 0;
    for (const line of markdown.split('\n')) {
        const fence = FENCE.exec(line);
        if (open) {
            if (fence && fence[2][0] === open[0] && fence[2].length >= open.length && !line.slice(fence[0].length).trim()) open = null;
            continue;
        }
        if (fence) {
            open = fence[2];
            continue;
        }
        math += (line.replace(/\\\$/g, '').match(/\$\$/g) || []).length;
    }
    if (open) return `${markdown}\n${open}`;
    return math % 2 ? `${markdown}\n$$` : markdown;
}

function cap(markdown: string, maxChars: number): string {
    if (markdown.length <= maxChars) return markdown;
    const cut = markdown.lastIndexOf('\n', maxChars);
    return `${balance(markdown.slice(0, cut > maxChars / 2 ? cut : maxChars).replace(/\s+$/, ''))}\n\n…`;
}

function inlineSpans(line: string): Array<[number, number]> {
    const spans: Array<[number, number]> = [];
    const patterns = [
        /(`+)[\s\S]*?\1/g,
        /\$\$[\s\S]*?\$\$|(?<![\\$])\$(?!\s)(?:\\.|[^$\\\n])+?(?<!\s)\$(?!\d)/g,
        /!?\[\[[^\]]*\]\]/g,
        /!?\[[^\]]*\]\([^)]*\)/g,
        /==[^=\n]+==/g,
    ];
    for (const pattern of patterns) for (const match of line.matchAll(pattern)) spans.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    return spans;
}

function lineIndex(starts: number[], offset: number): number {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle] <= offset) low = middle;
        else high = middle - 1;
    }
    return low;
}

/**
 * The Markdown to show for `text.slice(from, to)`: widened to whole inline
 * spans, inside its code block or display math when it is part of one, without
 * the quote and indent of its first line, with open fences and math closed.
 */
export function quoteMarkdown(text: string, from: number, to: number, { maxChars = MAX_CHARS }: { maxChars?: number } = {}): string {
    const source = normalizeText(text);
    const lines = source.split('\n');
    const starts = lineStarts(source);
    from = Math.max(0, Math.min(from, source.length));
    to = Math.max(from, Math.min(to, source.length));
    const first = lineIndex(starts, from);
    const last = lineIndex(starts, Math.max(from, to - 1));
    const grow = (line: number, offset: number, side: number) => {
        const base = starts[line];
        const column = offset - base;
        for (const [start, end] of inlineSpans(lines[line])) if (start < column && column < end) return base + (side < 0 ? start : end);
        return offset;
    };
    const start = grow(first, from, -1);
    const end = grow(last, to, 1);
    const owner = parseBlocks(lines).find((block) => block.start <= first && block.end >= last && ['code', 'math'].includes(block.type));
    let body = source.slice(start, end).split('\n');
    if (owner?.type === 'code' && owner.start < first && owner.end > last) {
        const fence = FENCE.exec(lines[owner.start]) as RegExpExecArray;
        const info = lines[owner.start].slice(fence[0].length).trim();
        return cap(`${fence[2]}${info}\n${body.join('\n')}\n${fence[2]}`, maxChars);
    }
    if (owner?.type === 'math' && owner.start < first && owner.end > last) return cap(`$$\n${body.join('\n').trim()}\n$$`, maxChars);
    let rest = body.slice(1);
    if (rest.length) {
        if (rest.filter((line) => !blank(line)).every((line) => QUOTE.test(line))) rest = rest.map((line) => line.replace(/^\s{0,3}>\s?/, ''));
        const indent = Math.min(...rest.filter((line) => !blank(line)).map(columns));
        if (Number.isFinite(indent) && indent > 0) rest = rest.map((line) => dedentLine(line, indent));
    }
    body = [body[0].replace(/^\s{0,3}>\s?/, '').replace(/^\s+/, ''), ...rest];
    return cap(balance(body.join('\n').replace(/\s+$/, '')), maxChars);
}
