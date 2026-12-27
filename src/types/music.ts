export type InstrumentType = 'piano' | 'epiano' | 'strings' | 'flute';

export type SheetFormat = 'musicxml' | 'mxl' | 'midi' | 'abc';

export interface PlayableNote {
  midi: number;
  durationSec: number;
  velocity: number;
  hand: 'right' | 'left';
  noteName: string;
}

export interface TimelineStep {
  stepIndex: number;
  timeSec: number;
  measureNumber: number;
  bpm: number;
  notes: PlayableNote[];
}

export interface ParsedScore {
  title: string;
  composer: string;
  format: SheetFormat;
  defaultBpm: number;
  totalDurationSec: number;
  totalMeasures: number;
  steps: TimelineStep[];
  abcSource?: string;
}

export interface SampleSheet {
  id: string;
  title: string;
  composer: string;
  difficulty: 'Cơ bản' | 'Trung bình' | 'Cổ điển';
  format: 'musicxml' | 'abc';
  description: string;
  content: string;
}
