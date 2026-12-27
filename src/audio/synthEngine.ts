import type { InstrumentType } from '../types/music';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToNoteName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const octave = Math.floor(clamped / 12) - 1;
  return `${NOTE_NAMES[clamped % 12]}${octave}`;
}

export function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

interface ActiveVoice {
  stop: (fadeOutSec?: number) => void;
}

class SynthEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private reverbSend: GainNode | null = null;
  private activeVoices: Set<ActiveVoice> = new Set();
  private volume = 0.8;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();

      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -14;
      this.compressor.knee.value = 18;
      this.compressor.ratio.value = 4;
      this.compressor.attack.value = 0.005;
      this.compressor.release.value = 0.15;

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;

      // Subtle stereo room ambience using a short damped delay network
      this.reverbSend = this.ctx.createGain();
      this.reverbSend.gain.value = 0.16;

      const delayL = this.ctx.createDelay(0.5);
      delayL.delayTime.value = 0.043;
      const delayR = this.ctx.createDelay(0.5);
      delayR.delayTime.value = 0.067;

      const feedback = this.ctx.createGain();
      feedback.gain.value = 0.28;

      const dampFilter = this.ctx.createBiquadFilter();
      dampFilter.type = 'lowpass';
      dampFilter.frequency.value = 2600;

      this.reverbSend.connect(delayL);
      delayL.connect(dampFilter);
      dampFilter.connect(delayR);
      delayR.connect(feedback);
      feedback.connect(delayL);
      delayR.connect(this.compressor);

      this.compressor.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }

    return this.ctx;
  }

  public unlock(): void {
    this.ensureContext();
  }

  public setVolume(value: number): void {
    this.volume = Math.max(0, Math.min(1, value));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
    }
  }

  public stopAll(): void {
    for (const voice of Array.from(this.activeVoices)) {
      voice.stop(0.03);
    }
    this.activeVoices.clear();
  }

  public playNote(
    midi: number,
    durationSec: number,
    velocity = 0.75,
    instrument: InstrumentType = 'piano',
    transposeSemitones = 0
  ): void {
    const ctx = this.ensureContext();
    if (!this.compressor || !this.reverbSend) return;

    const transposedMidi = Math.max(21, Math.min(108, Math.round(midi + transposeSemitones)));
    const freq = midiToFrequency(transposedMidi);
    const now = ctx.currentTime;
    const dur = Math.max(0.08, Math.min(8, durationSec));
    const vel = Math.max(0.1, Math.min(1, velocity));

    const envGain = ctx.createGain();
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';

    const oscs: OscillatorNode[] = [];
    const subGains: GainNode[] = [];

    if (instrument === 'piano') {
      // Warm acoustic grand piano model: fundamental + 2nd + 3rd harmonics
      const osc1 = ctx.createOscillator();
      osc1.type = 'triangle';
      osc1.frequency.setValueAtTime(freq, now);

      const osc2 = ctx.createOscillator();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(freq * 2, now);

      const osc3 = ctx.createOscillator();
      osc3.type = 'sine';
      osc3.frequency.setValueAtTime(freq * 3, now);

      const g1 = ctx.createGain();
      g1.gain.value = 0.68;
      const g2 = ctx.createGain();
      g2.gain.value = 0.24;
      const g3 = ctx.createGain();
      g3.gain.value = 0.08;

      osc1.connect(g1).connect(filter);
      osc2.connect(g2).connect(filter);
      osc3.connect(g3).connect(filter);

      oscs.push(osc1, osc2, osc3);
      subGains.push(g1, g2, g3);

      // Velocity-dependent brightness that mellows over time
      const peakCutoff = Math.min(8000, freq * (3.5 + vel * 4.5));
      filter.frequency.setValueAtTime(peakCutoff, now);
      filter.frequency.exponentialRampToValueAtTime(Math.max(450, freq * 1.8), now + dur * 0.8 + 0.2);

      const peakGain = 0.34 * vel;
      envGain.gain.setValueAtTime(0.0001, now);
      envGain.gain.linearRampToValueAtTime(peakGain, now + 0.012);
      envGain.gain.exponentialRampToValueAtTime(peakGain * 0.42, now + Math.min(0.28, dur * 0.45));
      envGain.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.38);
    } else if (instrument === 'epiano') {
      // Rhodes-like electric piano
      const osc1 = ctx.createOscillator();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(freq, now);

      const osc2 = ctx.createOscillator();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(freq * 4, now);

      const g1 = ctx.createGain();
      g1.gain.value = 0.82;
      const g2 = ctx.createGain();
      g2.gain.setValueAtTime(0.22 * vel, now);
      g2.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

      osc1.connect(g1).connect(filter);
      osc2.connect(g2).connect(filter);

      oscs.push(osc1, osc2);
      subGains.push(g1, g2);

      filter.frequency.setValueAtTime(4200, now);

      const peakGain = 0.32 * vel;
      envGain.gain.setValueAtTime(0.0001, now);
      envGain.gain.linearRampToValueAtTime(peakGain, now + 0.008);
      envGain.gain.exponentialRampToValueAtTime(peakGain * 0.5, now + dur * 0.6);
      envGain.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.42);
    } else if (instrument === 'strings') {
      // Lush detuned ensemble strings
      const osc1 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc1.frequency.setValueAtTime(freq, now);
      osc1.detune.setValueAtTime(-6, now);

      const osc2 = ctx.createOscillator();
      osc2.type = 'sawtooth';
      osc2.frequency.setValueAtTime(freq, now);
      osc2.detune.setValueAtTime(6, now);

      const g1 = ctx.createGain();
      g1.gain.value = 0.25;
      const g2 = ctx.createGain();
      g2.gain.value = 0.25;

      osc1.connect(g1).connect(filter);
      osc2.connect(g2).connect(filter);

      oscs.push(osc1, osc2);
      subGains.push(g1, g2);

      filter.frequency.setValueAtTime(Math.min(3200, freq * 3.2), now);

      const peakGain = 0.24 * vel;
      const attack = Math.min(0.14, dur * 0.3);
      envGain.gain.setValueAtTime(0.0001, now);
      envGain.gain.linearRampToValueAtTime(peakGain, now + attack);
      envGain.gain.setValueAtTime(peakGain * 0.9, now + Math.max(attack, dur * 0.85));
      envGain.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.35);
    } else {
      // Flute / woodwind with gentle vibrato
      const osc1 = ctx.createOscillator();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(freq, now);

      const osc2 = ctx.createOscillator();
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(freq * 2, now);

      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = 5.2;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = freq * 0.006;
      lfo.connect(lfoGain).connect(osc1.frequency);

      const g1 = ctx.createGain();
      g1.gain.value = 0.78;
      const g2 = ctx.createGain();
      g2.gain.value = 0.14;

      osc1.connect(g1).connect(filter);
      osc2.connect(g2).connect(filter);

      oscs.push(osc1, osc2, lfo);
      subGains.push(g1, g2, lfoGain);

      filter.frequency.setValueAtTime(3600, now);

      const peakGain = 0.28 * vel;
      const attack = Math.min(0.07, dur * 0.25);
      envGain.gain.setValueAtTime(0.0001, now);
      envGain.gain.linearRampToValueAtTime(peakGain, now + attack);
      envGain.gain.setValueAtTime(peakGain * 0.85, now + Math.max(attack, dur * 0.85));
      envGain.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.2);
    }

    filter.connect(envGain);
    envGain.connect(this.compressor);
    envGain.connect(this.reverbSend);

    const stopAt = now + dur + 0.45;
    for (const osc of oscs) {
      osc.start(now);
      osc.stop(stopAt);
    }

    let cleaned = false;
    const voice: ActiveVoice = {
      stop: (fadeOutSec = 0.03) => {
        if (cleaned) return;
        cleaned = true;
        const t = ctx.currentTime;
        try {
          envGain.gain.cancelScheduledValues(t);
          envGain.gain.setValueAtTime(Math.max(0.0001, envGain.gain.value), t);
          envGain.gain.exponentialRampToValueAtTime(0.0001, t + fadeOutSec);
          for (const osc of oscs) {
            try {
              osc.stop(t + fadeOutSec + 0.01);
            } catch {
              // Oscillator may already have stopped
            }
          }
        } catch {
          // Ignore cleanup errors
        }
        this.activeVoices.delete(voice);
      },
    };

    this.activeVoices.add(voice);
    oscs[0].onended = () => {
      if (!cleaned) {
        cleaned = true;
        this.activeVoices.delete(voice);
      }
      envGain.disconnect();
      filter.disconnect();
      for (const g of subGains) {
        g.disconnect();
      }
    };
  }

  public playMetronomeClick(accent: boolean): void {
    const ctx = this.ensureContext();
    if (!this.compressor) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(accent ? 1280 : 880, now);
    osc.frequency.exponentialRampToValueAtTime(accent ? 640 : 440, now + 0.035);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(accent ? 0.24 : 0.14, now + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);

    osc.connect(gain).connect(this.compressor);
    osc.start(now);
    osc.stop(now + 0.05);
  }
}

export const synthEngine = new SynthEngine();
