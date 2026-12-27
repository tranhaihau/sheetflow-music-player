import abcjs from 'abcjs';
import { Midi } from '@tonejs/midi';
import { midiToNoteName } from '../audio/synthEngine';
import type { ParsedScore, PlayableNote, TimelineStep } from '../types/music';

function parseAbcHeader(abc: string, key: string): string {
  const regex = new RegExp(`^${key}:\\s*(.+)$`, 'm');
  const match = abc.match(regex);
  return match ? match[1].trim() : '';
}

export function renderAndParseAbc(
  container: HTMLElement,
  abcSource: string,
  fallbackTitle: string
): ParsedScore {
  container.innerHTML = '';
  const visualObjs = abcjs.renderAbc(container, abcSource, {
    responsive: 'resize',
    add_classes: true,
    staffwidth: 860,
    paddingtop: 16,
    paddingbottom: 24,
    paddingleft: 16,
    paddingright: 16,
  });

  const visualObj = visualObjs[0];
  if (!visualObj) {
    throw new Error('Không thể đọc nội dung ABC notation. Vui lòng kiểm tra cú pháp.');
  }

  const midiFiles = abcjs.synth.getMidiFile(visualObj, {
    midiOutputType: 'binary',
  }) as unknown as Uint8Array[];

  const midiBytes = Array.isArray(midiFiles) ? midiFiles[0] : (midiFiles as unknown as Uint8Array);
  const midi = new Midi(midiBytes);

  const defaultBpm = Math.round(midi.header.tempos[0]?.bpm || 110);
  const grouped = new Map<number, PlayableNote[]>();
  let maxEndSec = 0;

  for (const track of midi.tracks) {
    for (const note of track.notes) {
      const bucketKey = Math.round(note.time * 1000);
      const list = grouped.get(bucketKey) || [];
      list.push({
        midi: note.midi,
        durationSec: Math.max(0.08, note.duration),
        velocity: Math.max(0.25, Math.min(1, note.velocity || 0.78)),
        hand: note.midi >= 60 ? 'right' : 'left',
        noteName: midiToNoteName(note.midi),
      });
      grouped.set(bucketKey, list);
      if (note.time + note.duration > maxEndSec) {
        maxEndSec = note.time + note.duration;
      }
    }
  }

  const sortedTimes = Array.from(grouped.keys()).sort((a, b) => a - b);
  const secPerMeasure = (60 / defaultBpm) * 4;
  const steps: TimelineStep[] = sortedTimes.map((ms, idx) => {
    const timeSec = ms / 1000;
    return {
      stepIndex: idx,
      timeSec,
      measureNumber: Math.floor(timeSec / secPerMeasure) + 1,
      bpm: defaultBpm,
      notes: grouped.get(ms) || [],
    };
  });

  const title = parseAbcHeader(abcSource, 'T') || fallbackTitle || 'Bản nhạc ABC';
  const composer = parseAbcHeader(abcSource, 'C') || '';

  return {
    title,
    composer,
    format: 'abc',
    defaultBpm,
    totalDurationSec: Math.max(maxEndSec, 0.5),
    totalMeasures: Math.max(1, steps[steps.length - 1]?.measureNumber || 1),
    steps,
    abcSource,
  };
}
