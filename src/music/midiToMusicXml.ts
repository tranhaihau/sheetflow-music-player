import { Midi } from '@tonejs/midi';

interface QuantizedNote {
  midi: number;
  startTick: number;
  durationTicks: number;
}

const STEP_MAP: Array<{ step: string; alter: number }> = [
  { step: 'C', alter: 0 },
  { step: 'C', alter: 1 },
  { step: 'D', alter: 0 },
  { step: 'D', alter: 1 },
  { step: 'E', alter: 0 },
  { step: 'F', alter: 0 },
  { step: 'F', alter: 1 },
  { step: 'G', alter: 0 },
  { step: 'G', alter: 1 },
  { step: 'A', alter: 0 },
  { step: 'A', alter: 1 },
  { step: 'B', alter: 0 },
];

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function durationToNotation(ticks: number): { type: string; dot: boolean } {
  // divisions = 4 (16th note = 1 tick, quarter = 4 ticks, whole = 16 ticks)
  if (ticks >= 16) return { type: 'whole', dot: false };
  if (ticks >= 12) return { type: 'half', dot: true };
  if (ticks >= 8) return { type: 'half', dot: false };
  if (ticks >= 6) return { type: 'quarter', dot: true };
  if (ticks >= 4) return { type: 'quarter', dot: false };
  if (ticks >= 3) return { type: 'eighth', dot: true };
  if (ticks >= 2) return { type: 'eighth', dot: false };
  return { type: '16th', dot: false };
}

function emitRestXml(ticks: number, staff: number, voice: number): string {
  let remaining = ticks;
  let xml = '';
  const buckets = [16, 12, 8, 6, 4, 3, 2, 1];
  while (remaining > 0) {
    const chunk = buckets.find((b) => b <= remaining) ?? 1;
    const { type, dot } = durationToNotation(chunk);
    xml += `      <note>\n`;
    xml += `        <rest/>\n`;
    xml += `        <duration>${chunk}</duration>\n`;
    xml += `        <voice>${voice}</voice>\n`;
    xml += `        <type>${type}</type>\n`;
    if (dot) xml += `        <dot/>\n`;
    xml += `        <staff>${staff}</staff>\n`;
    xml += `      </note>\n`;
    remaining -= chunk;
  }
  return xml;
}

function emitMeasureStaff(
  notes: QuantizedNote[],
  measureStart: number,
  measureLen: number,
  staff: number,
  voice: number
): string {
  const inMeasure = notes
    .filter((n) => n.startTick >= measureStart && n.startTick < measureStart + measureLen)
    .sort((a, b) => a.startTick - b.startTick || a.midi - b.midi);

  if (inMeasure.length === 0) {
    return emitRestXml(measureLen, staff, voice);
  }

  // Group notes that start on the same tick into chords
  const groups: Array<{ startTick: number; notes: QuantizedNote[] }> = [];
  for (const n of inMeasure) {
    const last = groups[groups.length - 1];
    if (last && last.startTick === n.startTick) {
      if (!last.notes.some((existing) => existing.midi === n.midi)) {
        last.notes.push(n);
      }
    } else {
      groups.push({ startTick: n.startTick, notes: [n] });
    }
  }

  let xml = '';
  let cursor = measureStart;
  const measureEnd = measureStart + measureLen;

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group.startTick > cursor) {
      xml += emitRestXml(group.startTick - cursor, staff, voice);
      cursor = group.startTick;
    }

    const nextStart = i + 1 < groups.length ? groups[i + 1].startTick : measureEnd;
    const maxAvail = Math.max(1, nextStart - cursor);
    const rawDur = Math.max(1, Math.min(group.notes[0].durationTicks, maxAvail));
    const { type, dot } = durationToNotation(rawDur);

    group.notes.forEach((note, idx) => {
      const pitchInfo = STEP_MAP[((note.midi % 12) + 12) % 12];
      const octave = Math.floor(note.midi / 12) - 1;
      xml += `      <note>\n`;
      if (idx > 0) xml += `        <chord/>\n`;
      xml += `        <pitch>\n`;
      xml += `          <step>${pitchInfo.step}</step>\n`;
      if (pitchInfo.alter !== 0) {
        xml += `          <alter>${pitchInfo.alter}</alter>\n`;
      }
      xml += `          <octave>${octave}</octave>\n`;
      xml += `        </pitch>\n`;
      xml += `        <duration>${rawDur}</duration>\n`;
      xml += `        <voice>${voice}</voice>\n`;
      xml += `        <type>${type}</type>\n`;
      if (dot) xml += `        <dot/>\n`;
      xml += `        <staff>${staff}</staff>\n`;
      xml += `      </note>\n`;
    });

    cursor += rawDur;
  }

  if (cursor < measureEnd) {
    xml += emitRestXml(measureEnd - cursor, staff, voice);
  }

  return xml;
}

export function convertMidiToMusicXml(buffer: ArrayBuffer, fallbackTitle: string): string {
  const midi = new Midi(buffer);
  const title = (midi.name || fallbackTitle || 'Bản nhạc MIDI').trim();
  const bpm = Math.round(midi.header.tempos[0]?.bpm || 110);
  const timeSig = midi.header.timeSignatures[0]?.timeSignature || [4, 4];
  const beats = timeSig[0] || 4;
  const beatType = timeSig[1] || 4;

  const divisions = 4; // 16th note resolution
  const ppq = midi.header.ppq || 480;
  const ticksPerQuarter = divisions;
  const measureLen = Math.max(4, Math.round((beats * 4 / beatType) * ticksPerQuarter));

  const trebleNotes: QuantizedNote[] = [];
  const bassNotes: QuantizedNote[] = [];

  for (const track of midi.tracks) {
    if (track.instrument?.percussion || track.channel === 9) continue;
    for (const note of track.notes) {
      const startTick = Math.max(0, Math.round((note.ticks / ppq) * ticksPerQuarter));
      const durationTicks = Math.max(1, Math.round((note.durationTicks / ppq) * ticksPerQuarter));
      const qNote: QuantizedNote = {
        midi: note.midi,
        startTick,
        durationTicks,
      };
      if (note.midi >= 60) {
        trebleNotes.push(qNote);
      } else {
        bassNotes.push(qNote);
      }
    }
  }

  const allNotes = [...trebleNotes, ...bassNotes];
  if (allNotes.length === 0) {
    throw new Error('File MIDI không chứa nốt nhạc giai điệu nào (chỉ có bộ gõ hoặc rỗng).');
  }

  const maxTick = allNotes.reduce((acc, n) => Math.max(acc, n.startTick + n.durationTicks), measureLen);
  const totalMeasures = Math.min(200, Math.max(1, Math.ceil(maxTick / measureLen)));
  const useGrandStaff = bassNotes.length > 0 && trebleNotes.length > 0;

  let measuresXml = '';
  for (let m = 0; m < totalMeasures; m++) {
    const measureStart = m * measureLen;
    measuresXml += `    <measure number="${m + 1}">\n`;
    if (m === 0) {
      measuresXml += `      <attributes>\n`;
      measuresXml += `        <divisions>${divisions}</divisions>\n`;
      measuresXml += `        <key><fifths>0</fifths></key>\n`;
      measuresXml += `        <time><beats>${beats}</beats><beat-type>${beatType}</beat-type></time>\n`;
      if (useGrandStaff) {
        measuresXml += `        <staves>2</staves>\n`;
        measuresXml += `        <clef number="1"><sign>G</sign><line>2</line></clef>\n`;
        measuresXml += `        <clef number="2"><sign>F</sign><line>4</line></clef>\n`;
      } else {
        const isBassOnly = trebleNotes.length === 0;
        measuresXml += `        <clef><sign>${isBassOnly ? 'F' : 'G'}</sign><line>${isBassOnly ? '4' : '2'}</line></clef>\n`;
      }
      measuresXml += `      </attributes>\n`;
      measuresXml += `      <direction placement="above">\n`;
      measuresXml += `        <direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${bpm}</per-minute></metronome></direction-type>\n`;
      measuresXml += `        <sound tempo="${bpm}"/>\n`;
      measuresXml += `      </direction>\n`;
    }

    if (useGrandStaff) {
      measuresXml += emitMeasureStaff(trebleNotes, measureStart, measureLen, 1, 1);
      measuresXml += `      <backup><duration>${measureLen}</duration></backup>\n`;
      measuresXml += emitMeasureStaff(bassNotes, measureStart, measureLen, 2, 2);
    } else {
      const notes = trebleNotes.length > 0 ? trebleNotes : bassNotes;
      measuresXml += emitMeasureStaff(notes, measureStart, measureLen, 1, 1);
    }

    measuresXml += `    </measure>\n`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <work>
    <work-title>${escapeXml(title)}</work-title>
  </work>
  <identification>
    <creator type="composer">MIDI Import</creator>
  </identification>
  <part-list>
    <score-part id="P1">
      <part-name>Piano</part-name>
    </score-part>
  </part-list>
  <part id="P1">
${measuresXml}  </part>
</score-partwise>`;
}
