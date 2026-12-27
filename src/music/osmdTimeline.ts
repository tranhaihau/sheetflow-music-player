import type { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import { midiToNoteName } from '../audio/synthEngine';
import type { ParsedScore, PlayableNote, SheetFormat, TimelineStep } from '../types/music';

interface OsmdNoteLike {
  isRest?: () => boolean;
  halfTone?: number;
  Length?: { RealValue: number };
  NoteTie?: {
    StartNote?: unknown;
    Notes?: Array<{ Length?: { RealValue: number } }>;
  };
  ParentStaff?: { Id?: number };
  ParentVoiceEntry?: { ParentVoice?: { Parent?: { Id?: number } } };
}

export function extractOsmdTimeline(
  osmd: OpenSheetMusicDisplay,
  format: SheetFormat,
  fallbackTitle: string
): ParsedScore {
  const cursor = osmd.cursor;
  cursor.reset();

  const steps: TimelineStep[] = [];
  let cumulativeSec = 0;
  let prevWholeNotes = 0;
  let lastBpm = osmd.Sheet?.DefaultStartTempoInBpm || 100;
  if (!Number.isFinite(lastBpm) || lastBpm <= 0) {
    lastBpm = 100;
  }

  const defaultBpm = Math.round(lastBpm);
  let maxEndSec = 0;
  let maxMeasure = 1;
  let stepIndex = 0;
  const MAX_STEPS = 12000;

  while (!cursor.Iterator.EndReached && stepIndex < MAX_STEPS) {
    const iterator = cursor.Iterator;
    const currentWhole = iterator.currentTimeStamp?.RealValue ?? prevWholeNotes;
    const iterBpm = iterator.CurrentBpm;
    if (Number.isFinite(iterBpm) && iterBpm > 0) {
      lastBpm = iterBpm;
    }

    const deltaWhole = Math.max(0, currentWhole - prevWholeNotes);
    cumulativeSec += deltaWhole * (240 / lastBpm);
    prevWholeNotes = currentWhole;

    const measureNumber = (iterator.CurrentMeasureIndex ?? 0) + 1;
    if (measureNumber > maxMeasure) {
      maxMeasure = measureNumber;
    }

    const rawNotes = (cursor.NotesUnderCursor() || []) as unknown as OsmdNoteLike[];
    const playableNotes: PlayableNote[] = [];

    for (const note of rawNotes) {
      if (note.isRest && note.isRest()) continue;
      if (note.NoteTie && note.NoteTie.StartNote && note.NoteTie.StartNote !== note) {
        // Continuation of a tied note: already accounted for on the start note
        continue;
      }

      const halfTone = note.halfTone;
      if (typeof halfTone !== 'number' || !Number.isFinite(halfTone)) continue;
      const midi = Math.round(halfTone + 12);
      if (midi < 21 || midi > 108) continue;

      let wholeLen = note.Length?.RealValue ?? 0.25;
      if (note.NoteTie && Array.isArray(note.NoteTie.Notes) && note.NoteTie.Notes.length > 1) {
        wholeLen = note.NoteTie.Notes.reduce(
          (sum, tiedNote) => sum + (tiedNote.Length?.RealValue ?? 0),
          0
        );
      }

      const durationSec = Math.max(0.08, wholeLen * (240 / lastBpm));
      const staffId = note.ParentStaff?.Id ?? 1;
      const hand: 'right' | 'left' = staffId >= 2 || midi < 60 ? 'left' : 'right';

      playableNotes.push({
        midi,
        durationSec,
        velocity: hand === 'right' ? 0.8 : 0.64,
        hand,
        noteName: midiToNoteName(midi),
      });

      if (cumulativeSec + durationSec > maxEndSec) {
        maxEndSec = cumulativeSec + durationSec;
      }
    }

    steps.push({
      stepIndex,
      timeSec: cumulativeSec,
      measureNumber,
      bpm: Math.round(lastBpm),
      notes: playableNotes,
    });

    stepIndex += 1;
    cursor.next();
  }

  cursor.reset();

  const sheetTitle = osmd.Sheet?.TitleString?.trim() || fallbackTitle || 'Bản nhạc không tiêu đề';
  const composer = osmd.Sheet?.ComposerString?.trim() || '';

  return {
    title: sheetTitle,
    composer,
    format,
    defaultBpm,
    totalDurationSec: Math.max(maxEndSec, cumulativeSec + 0.5),
    totalMeasures: Math.max(maxMeasure, osmd.Sheet?.SourceMeasures?.length || 1),
    steps,
  };
}
