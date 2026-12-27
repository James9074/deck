// Short lines above the box: why something was not sent or attached, or that a number changed. They stay until dismissed or the next send; one about the queue goes with it.

import { create } from 'zustand';

export interface Note { id: number; text: string; tone: 'info' | 'bad'; detail?: string; queue?: true }
const NO_NOTES: Note[] = [];
export const useNotes = create<{ by: Record<string, Note[]> }>(() => ({ by: {} }));
let seq = 0;

export const notesFor = (key: string) => (s: { by: Record<string, Note[]> }): Note[] => s.by[key] ?? NO_NOTES;
export function addNote(key: string, text: string, tone: Note['tone'] = 'bad', detail?: string, queue?: true): void {
  useNotes.setState(s => ({ by: { ...s.by, [key]: [...(s.by[key] ?? []).filter(n => n.text !== text), { id: ++seq, text, tone, ...(detail && detail !== text ? { detail } : {}), ...(queue ? { queue } : {}) }].slice(-3) } }));
}
export function dropNote(key: string, id: number): void { useNotes.setState(s => ({ by: { ...s.by, [key]: (s.by[key] ?? []).filter(n => n.id !== id) } })); }
export function dropQueueNotes(key: string): void { if (useNotes.getState().by[key]?.some(n => n.queue)) useNotes.setState(s => ({ by: { ...s.by, [key]: s.by[key]!.filter(n => !n.queue) } })); }
export function clearNotes(key: string): void { if (useNotes.getState().by[key]?.length) useNotes.setState(s => ({ by: { ...s.by, [key]: [] } })); }
