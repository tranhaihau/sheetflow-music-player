import React from 'react';
import { midiToNoteName } from '../audio/synthEngine';

interface PianoKeyboardProps {
  activeNotes: Map<number, 'right' | 'left'>;
  onKeyPress: (midi: number) => void;
}

const START_MIDI = 48; // C3
const END_MIDI = 84;   // C6

function isBlackKey(midi: number): boolean {
  const pc = midi % 12;
  return pc === 1 || pc === 3 || pc === 6 || pc === 8 || pc === 10;
}

export const PianoKeyboard: React.FC<PianoKeyboardProps> = ({ activeNotes, onKeyPress }) => {
  const whiteKeys: number[] = [];
  const blackKeys: Array<{ midi: number; leftPercent: number }> = [];

  for (let m = START_MIDI; m <= END_MIDI; m++) {
    if (!isBlackKey(m)) {
      whiteKeys.push(m);
    }
  }

  const whiteWidthPercent = 100 / whiteKeys.length;

  for (let m = START_MIDI; m <= END_MIDI; m++) {
    if (isBlackKey(m)) {
      const prevWhiteIdx = whiteKeys.indexOf(m - 1);
      if (prevWhiteIdx >= 0) {
        const leftPercent = (prevWhiteIdx + 1) * whiteWidthPercent - whiteWidthPercent * 0.32;
        blackKeys.push({ midi: m, leftPercent });
      }
    }
  }

  return (
    <div className="piano-wrapper" aria-label="Bàn phím piano trực quan">
      <div className="piano-keys">
        {whiteKeys.map((midi) => {
          const hand = activeNotes.get(midi);
          const isMiddleC = midi === 60;
          const label = midi % 12 === 0 ? midiToNoteName(midi) : '';
          return (
            <button
              key={midi}
              type="button"
              className={`piano-key white ${hand ? `active-${hand}` : ''} ${isMiddleC ? 'middle-c' : ''}`}
              style={{ width: `${whiteWidthPercent}%` }}
              onMouseDown={() => onKeyPress(midi)}
              title={midiToNoteName(midi)}
            >
              {label && <span className="key-label">{label}</span>}
            </button>
          );
        })}

        {blackKeys.map(({ midi, leftPercent }) => {
          const hand = activeNotes.get(midi);
          return (
            <button
              key={midi}
              type="button"
              className={`piano-key black ${hand ? `active-${hand}` : ''}`}
              style={{
                left: `${leftPercent}%`,
                width: `${whiteWidthPercent * 0.64}%`,
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                onKeyPress(midi);
              }}
              title={midiToNoteName(midi)}
            />
          );
        })}
      </div>
    </div>
  );
};
