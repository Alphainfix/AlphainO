import { afterEach, describe, expect, it } from 'vitest';
import type { ToolCallPart } from '@beaver/agent-core/agents/types';
import { ownToolLabel } from '../src/view/parts';
import { setLanguageForTests } from './obsidianStub';

const call = (tool_name: string, args: Record<string, unknown>) => ({ part_kind: 'tool-call', tool_name, tool_call_id: 'c1', args }) as unknown as ToolCallPart;

describe('the step labels of the note tools (as AlphainZ labels them under obsidian_)', () => {
    afterEach(() => setLanguageForTests('en'));

    it('says where a read starts when only a first line is given, and the range when both are', () => {
        expect(ownToolLabel(call('read_note', { note_id: 'Plants/Ferns', start_line: 120 }))).toBe('Reading: Ferns, from line 120');
        expect(ownToolLabel(call('read_note', { note_id: 'Ferns', start_line: '3', end_line: '9' }))).toBe('Reading: Ferns, lines 3–9');
        expect(ownToolLabel(call('read_note', { note_id: 'Ferns', end_line: 9 }))).toBe('Reading: Ferns, lines 1–9');
        expect(ownToolLabel(call('read_note', { note_id: 'Ferns', start_line: 0 }))).toBe('Reading: Ferns');
        setLanguageForTests('zh');
        expect(ownToolLabel(call('read_note', { note_id: 'Ferns', start_line: 120 }))).toContain('第 120 行起');
        expect(ownToolLabel(call('read_note', { note_id: 'Ferns', start_line: 3, end_line: 9 }))).toContain('第 3–9 行');
        expect(ownToolLabel(call('read_note', { note_id: 'Ferns', end_line: 9 }))).toContain('第 1–9 行');
    });

    it('takes the heading from a [[Note#Heading]] link when none is given apart, and lines over either', () => {
        expect(ownToolLabel(call('read_note', { note_id: '[[Plan#Risks]]' }))).toBe('Reading: Plan, #Risks');
        expect(ownToolLabel(call('read_note', { note_id: '[[Plan#Risks]]', heading: 'Budget' }))).toBe('Reading: Plan, #Budget');
        // read_note goes by the heading only when no line is given.
        expect(ownToolLabel(call('read_note', { note_id: '[[Plan#Risks]]', start_line: 812 }))).toBe('Reading: Plan, from line 812');
        expect(ownToolLabel(call('read_note', { note_id: 'Plan', heading: 'Budget', end_line: 9 }))).toBe('Reading: Plan, lines 1–9');
    });

    it('names the first note of several, with how many more', () => {
        expect(ownToolLabel(call('get_note_metadata', { note_ids: ['A/B', 'C', 'D'] }))).toBe('Note details: B +2');
        expect(ownToolLabel(call('get_note_metadata', { note_ids: ['[[Plan#Risks]]'] }))).toBe('Note details: Plan');
        expect(ownToolLabel(call('get_note_metadata', { note_ids: [] }))).toBe('Note details');
    });

    it('says which pages or lines of an attached file are read', () => {
        expect(ownToolLabel(call('read_attached_file', { file_id: 'f1a2b3c', pages: '2' }))).toBe('Reading attached file: page 2');
        expect(ownToolLabel(call('read_attached_file', { file_id: 'f1a2b3c', pages: '4 - 7' }))).toBe('Reading attached file: pages 4–7');
        expect(ownToolLabel(call('read_attached_file', { file_id: 'f1a2b3c', start_line: 1, end_line: 3 }))).toBe('Reading attached file: lines 1–3');
        expect(ownToolLabel(call('read_attached_file', { file_id: 'f1a2b3c' }))).toBe('Reading attached file');
        setLanguageForTests('zh');
        expect(ownToolLabel(call('read_attached_file', { file_id: 'f1a2b3c', pages: '2' }))).toBe('读附件：第 2 页');
    });
});
