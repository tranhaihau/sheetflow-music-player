import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import {
  FileMusic,
  Keyboard,
  Music,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
  Upload,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { synthEngine } from './audio/synthEngine';
import { PianoKeyboard } from './components/PianoKeyboard';
import { renderAndParseAbc } from './music/abcParser';
import { convertMidiToMusicXml } from './music/midiToMusicXml';
import { extractOsmdTimeline } from './music/osmdTimeline';
import { SAMPLE_SHEETS } from './music/sampleSheets';
import type { InstrumentType, ParsedScore, SheetFormat } from './types/music';

function formatTime(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function getFileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function stripExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(0, idx) : name;
}

export function App() {
  const osmdContainerRef = useRef<HTMLDivElement | null>(null);
  const abcContainerRef = useRef<HTMLDivElement | null>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [score, setScore] = useState<ParsedScore | null>(null);
  const [activeSampleId, setActiveSampleId] = useState<string | null>(SAMPLE_SHEETS[0].id);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  // Playback state
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [currentMeasure, setCurrentMeasure] = useState<number>(1);
  const [speed, setSpeed] = useState<number>(1.0);
  const [instrument, setInstrument] = useState<InstrumentType>('piano');
  const [transpose, setTranspose] = useState<number>(0);
  const [volume, setVolume] = useState<number>(0.8);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isLooping, setIsLooping] = useState<boolean>(false);
  const [metronomeOn, setMetronomeOn] = useState<boolean>(false);
  const [zoom, setZoom] = useState<number>(1.0);
  const [showPiano, setShowPiano] = useState<boolean>(true);
  const [showAbcEditor, setShowAbcEditor] = useState<boolean>(false);
  const [abcDraft, setAbcDraft] = useState<string>('');
  const [activeNotes, setActiveNotes] = useState<Map<number, 'right' | 'left'>>(new Map());

  // Refs for smooth animation loop
  const isPlayingRef = useRef<boolean>(false);
  const scoreRef = useRef<ParsedScore | null>(null);
  const speedRef = useRef<number>(1.0);
  const instrumentRef = useRef<InstrumentType>('piano');
  const transposeRef = useRef<number>(0);
  const isLoopingRef = useRef<boolean>(false);
  const metronomeRef = useRef<boolean>(false);

  const playbackPosRef = useRef<number>(0); // musical seconds at 1.0x
  const nextStepIdxRef = useRef<number>(0);
  const cursorStepIdxRef = useRef<number>(0);
  const lastFrameMsRef = useRef<number>(0);
  const lastBeatIndexRef = useRef<number>(-1);
  const rafRef = useRef<number | null>(null);
  const activeTimersRef = useRef<number[]>([]);

  useEffect(() => {
    scoreRef.current = score;
  }, [score]);

  useEffect(() => {
    speedRef.current = speed;
  }, [speed]);

  useEffect(() => {
    instrumentRef.current = instrument;
  }, [instrument]);

  useEffect(() => {
    transposeRef.current = transpose;
  }, [transpose]);

  useEffect(() => {
    isLoopingRef.current = isLooping;
  }, [isLooping]);

  useEffect(() => {
    metronomeRef.current = metronomeOn;
  }, [metronomeOn]);

  useEffect(() => {
    synthEngine.setVolume(isMuted ? 0 : volume);
  }, [volume, isMuted]);

  const clearNoteTimers = useCallback(() => {
    for (const id of activeTimersRef.current) {
      window.clearTimeout(id);
    }
    activeTimersRef.current = [];
    setActiveNotes(new Map());
  }, []);

  const syncOsmdCursorToIndex = useCallback((targetIdx: number) => {
    const osmd = osmdRef.current;
    const currentScore = scoreRef.current;
    if (!osmd || !currentScore || currentScore.format === 'abc') return;

    try {
      const cursor = osmd.cursor;
      cursor.show();
      if (targetIdx < cursorStepIdxRef.current) {
        cursor.reset();
        cursorStepIdxRef.current = 0;
      }
      while (cursorStepIdxRef.current < targetIdx && !cursor.Iterator.EndReached) {
        cursor.next();
        cursorStepIdxRef.current += 1;
      }
      const cursorEl = cursor.cursorElement;
      if (cursorEl && typeof cursorEl.scrollIntoView === 'function') {
        cursorEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    } catch {
      // Ignore cursor edge states
    }
  }, []);

  const stopPlayback = useCallback(
    (resetPosition = true) => {
      isPlayingRef.current = false;
      setIsPlaying(false);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      synthEngine.stopAll();
      clearNoteTimers();

      if (resetPosition) {
        playbackPosRef.current = 0;
        nextStepIdxRef.current = 0;
        lastBeatIndexRef.current = -1;
        setCurrentTimeSec(0);
        setCurrentMeasure(1);
        if (osmdRef.current && scoreRef.current?.format !== 'abc') {
          try {
            osmdRef.current.cursor.reset();
            cursorStepIdxRef.current = 0;
          } catch {
            // Ignore
          }
        }
      }
    },
    [clearNoteTimers]
  );

  const highlightNoteTemporarily = useCallback((midi: number, hand: 'right' | 'left', durationMs: number) => {
    const clampedMidi = Math.max(21, Math.min(108, midi));
    setActiveNotes((prev) => {
      const next = new Map(prev);
      next.set(clampedMidi, hand);
      return next;
    });
    const timerId = window.setTimeout(() => {
      setActiveNotes((prev) => {
        if (!prev.has(clampedMidi)) return prev;
        const next = new Map(prev);
        next.delete(clampedMidi);
        return next;
      });
    }, Math.max(90, durationMs));
    activeTimersRef.current.push(timerId);
  }, []);

  const tickPlayback = useCallback(
    (nowMs: number) => {
      if (!isPlayingRef.current) return;
      const currentScore = scoreRef.current;
      if (!currentScore) return;

      const dtSec = Math.min(0.1, Math.max(0, (nowMs - lastFrameMsRef.current) / 1000));
      lastFrameMsRef.current = nowMs;

      const curSpeed = speedRef.current;
      playbackPosRef.current += dtSec * curSpeed;
      const pos = playbackPosRef.current;

      // Metronome pulse
      if (metronomeRef.current && currentScore.defaultBpm > 0) {
        const secPerBeat = 60 / currentScore.defaultBpm;
        const beatIdx = Math.floor(pos / secPerBeat);
        if (beatIdx !== lastBeatIndexRef.current && beatIdx >= 0) {
          lastBeatIndexRef.current = beatIdx;
          synthEngine.playMetronomeClick(beatIdx % 4 === 0);
        }
      }

      // Trigger all steps due up to current musical position
      const steps = currentScore.steps;
      while (
        nextStepIdxRef.current < steps.length &&
        steps[nextStepIdxRef.current].timeSec <= pos
      ) {
        const step = steps[nextStepIdxRef.current];
        if (currentScore.format !== 'abc') {
          syncOsmdCursorToIndex(step.stepIndex);
        }
        setCurrentMeasure(step.measureNumber);

        for (const note of step.notes) {
          const scaledDur = note.durationSec / curSpeed;
          synthEngine.playNote(
            note.midi,
            scaledDur,
            note.velocity,
            instrumentRef.current,
            transposeRef.current
          );
          highlightNoteTemporarily(
            note.midi + transposeRef.current,
            note.hand,
            scaledDur * 950
          );
        }
        nextStepIdxRef.current += 1;
      }

      setCurrentTimeSec(Math.min(pos, currentScore.totalDurationSec));

      if (pos >= currentScore.totalDurationSec) {
        if (isLoopingRef.current) {
          playbackPosRef.current = 0;
          nextStepIdxRef.current = 0;
          lastBeatIndexRef.current = -1;
          setCurrentTimeSec(0);
          setCurrentMeasure(1);
          if (currentScore.format !== 'abc') {
            syncOsmdCursorToIndex(0);
          }
        } else {
          stopPlayback(true);
          return;
        }
      }

      rafRef.current = requestAnimationFrame(tickPlayback);
    },
    [highlightNoteTemporarily, stopPlayback, syncOsmdCursorToIndex]
  );

  const startPlayback = useCallback(() => {
    const currentScore = scoreRef.current;
    if (!currentScore || currentScore.steps.length === 0) return;

    synthEngine.unlock();
    if (playbackPosRef.current >= currentScore.totalDurationSec - 0.05) {
      playbackPosRef.current = 0;
      nextStepIdxRef.current = 0;
      lastBeatIndexRef.current = -1;
      if (currentScore.format !== 'abc') {
        syncOsmdCursorToIndex(0);
      }
    }

    isPlayingRef.current = true;
    setIsPlaying(true);
    lastFrameMsRef.current = performance.now();
    rafRef.current = requestAnimationFrame(tickPlayback);
  }, [syncOsmdCursorToIndex, tickPlayback]);

  const togglePlay = useCallback(() => {
    if (isPlayingRef.current) {
      stopPlayback(false);
    } else {
      startPlayback();
    }
  }, [startPlayback, stopPlayback]);

  const seekTo = useCallback(
    (targetSec: number) => {
      const currentScore = scoreRef.current;
      if (!currentScore) return;

      const clamped = Math.max(0, Math.min(currentScore.totalDurationSec, targetSec));
      synthEngine.stopAll();
      clearNoteTimers();

      playbackPosRef.current = clamped;
      setCurrentTimeSec(clamped);

      // Find first step >= clamped
      let idx = 0;
      while (idx < currentScore.steps.length && currentScore.steps[idx].timeSec < clamped) {
        idx += 1;
      }
      nextStepIdxRef.current = idx;
      const stepForDisplay = currentScore.steps[Math.max(0, idx - 1)] || currentScore.steps[0];
      if (stepForDisplay) {
        setCurrentMeasure(stepForDisplay.measureNumber);
        if (currentScore.format !== 'abc') {
          syncOsmdCursorToIndex(stepForDisplay.stepIndex);
        }
      }

      if (currentScore.defaultBpm > 0) {
        lastBeatIndexRef.current = Math.floor(clamped / (60 / currentScore.defaultBpm));
      }
    },
    [clearNoteTimers, syncOsmdCursorToIndex]
  );

  const loadOsmdContent = useCallback(
    async (content: string | Blob, format: SheetFormat, fallbackTitle: string) => {
      stopPlayback(true);
      setIsLoading(true);
      setErrorMsg(null);
      setShowAbcEditor(false);

      // Give React a frame to ensure container is visible
      await new Promise((r) => requestAnimationFrame(r));

      try {
        const container = osmdContainerRef.current;
        if (!container) {
          throw new Error('Không tìm thấy khung hiển thị bản nhạc.');
        }

        if (abcContainerRef.current) {
          abcContainerRef.current.innerHTML = '';
        }

        if (!osmdRef.current) {
          osmdRef.current = new OpenSheetMusicDisplay(container, {
            autoResize: true,
            backend: 'svg',
            drawTitle: true,
            drawSubtitle: true,
            drawComposer: true,
            drawCredits: false,
            followCursor: false,
            cursorsOptions: [
              {
                type: 0,
                color: '#d97706',
                alpha: 0.35,
                follow: false,
              },
            ],
          });
        }

        const osmd = osmdRef.current;
        osmd.Zoom = zoom;
        await osmd.load(content);
        osmd.render();
        osmd.cursor.show();
        cursorStepIdxRef.current = 0;

        const parsed = extractOsmdTimeline(osmd, format, fallbackTitle);
        setScore(parsed);
        setCurrentMeasure(1);
        setCurrentTimeSec(0);
      } catch (err) {
        console.error(err);
        setErrorMsg(
          err instanceof Error
            ? `Không thể đọc bản nhạc: ${err.message}`
            : 'Không thể đọc file sheet nhạc này. Vui lòng kiểm tra định dạng file.'
        );
      } finally {
        setIsLoading(false);
      }
    },
    [stopPlayback, zoom]
  );

  const loadAbcContent = useCallback(
    async (abcText: string, fallbackTitle: string) => {
      stopPlayback(true);
      setIsLoading(true);
      setErrorMsg(null);
      setAbcDraft(abcText);

      await new Promise((r) => requestAnimationFrame(r));

      try {
        const container = abcContainerRef.current;
        if (!container) {
          throw new Error('Không tìm thấy khung hiển thị ABC.');
        }
        if (osmdContainerRef.current) {
          osmdContainerRef.current.innerHTML = '';
          osmdRef.current = null;
        }
        const parsed = renderAndParseAbc(container, abcText, fallbackTitle);
        setScore(parsed);
        setCurrentMeasure(1);
        setCurrentTimeSec(0);
      } catch (err) {
        console.error(err);
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Không thể đọc file ABC notation.'
        );
      } finally {
        setIsLoading(false);
      }
    },
    [stopPlayback]
  );

  const loadSample = useCallback(
    (sampleId: string) => {
      const sample = SAMPLE_SHEETS.find((s) => s.id === sampleId);
      if (!sample) return;
      setActiveSampleId(sample.id);
      if (sample.format === 'abc') {
        void loadAbcContent(sample.content, sample.title);
      } else {
        void loadOsmdContent(sample.content, 'musicxml', sample.title);
      }
    },
    [loadAbcContent, loadOsmdContent]
  );

  // Load first sample on startup
  useEffect(() => {
    loadSample(SAMPLE_SHEETS[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-render OSMD when zoom changes
  useEffect(() => {
    if (osmdRef.current && score && score.format !== 'abc') {
      try {
        osmdRef.current.Zoom = zoom;
        osmdRef.current.render();
        osmdRef.current.cursor.show();
      } catch {
        // Ignore zoom render edge cases
      }
    }
  }, [zoom, score]);

  // Keyboard shortcut: Space to play/pause
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlay]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      synthEngine.stopAll();
    };
  }, []);

  const handleUploadedFile = useCallback(
    async (file: File) => {
      const ext = getFileExtension(file.name);
      const baseTitle = stripExtension(file.name);
      setActiveSampleId(null);
      setErrorMsg(null);

      if (ext === 'xml' || ext === 'musicxml') {
        const text = await file.text();
        await loadOsmdContent(text, 'musicxml', baseTitle);
      } else if (ext === 'mxl') {
        await loadOsmdContent(file, 'mxl', baseTitle);
      } else if (ext === 'mid' || ext === 'midi') {
        try {
          setIsLoading(true);
          const buffer = await file.arrayBuffer();
          const xml = convertMidiToMusicXml(buffer, baseTitle);
          await loadOsmdContent(xml, 'midi', baseTitle);
        } catch (err) {
          setIsLoading(false);
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Không thể chuyển đổi file MIDI sang bản nhạc.'
          );
        }
      } else if (ext === 'abc' || ext === 'txt') {
        const text = await file.text();
        await loadAbcContent(text, baseTitle);
      } else if (ext === 'pdf' || ext === 'png' || ext === 'jpg' || ext === 'jpeg') {
        setErrorMsg(
          `File .${ext} là hình ảnh/PDF tĩnh nên chưa chứa dữ liệu nốt nhạc số. Hãy xuất bản nhạc từ MuseScore / Finale / Sibelius / Flat.io sang định dạng .musicxml, .mxl, .mid hoặc .abc rồi tải lên nhé!`
        );
      } else {
        setErrorMsg(
          `Định dạng .${ext || '?'} chưa được hỗ trợ. Vui lòng chọn file .musicxml, .xml, .mxl, .mid, .midi hoặc .abc.`
        );
      }
    },
    [loadAbcContent, loadOsmdContent]
  );

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void handleUploadedFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleUploadedFile(file);
    }
  };

  const effectiveBpm = useMemo(() => {
    if (!score) return 100;
    return Math.round(score.defaultBpm * speed);
  }, [score, speed]);

  const handleManualPianoPress = useCallback(
    (midi: number) => {
      synthEngine.unlock();
      synthEngine.playNote(midi, 0.7, 0.8, instrument, 0);
      highlightNoteTemporarily(midi, midi >= 60 ? 'right' : 'left', 320);
    },
    [highlightNoteTemporarily, instrument]
  );

  return (
    <div
      className="app-shell"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      {/* Hidden File Input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".musicxml,.xml,.mxl,.mid,.midi,.abc,.txt"
        style={{ display: 'none' }}
        onChange={handleFileInputChange}
      />

      {/* Top Studio Header */}
      <header className="top-header">
        <div className="brand">
          <div className="brand-icon">
            <Music size={20} />
          </div>
          <div>
            <div className="brand-title">SheetFlow</div>
            <div className="brand-subtitle">Đọc &amp; Chơi Bản Nhạc Trực Tuyến</div>
          </div>
        </div>

        <div className="header-actions">
          <button
            type="button"
            className={`btn btn-ghost-dark ${showAbcEditor ? 'active' : ''}`}
            onClick={() => {
              if (!showAbcEditor && !abcDraft) {
                setAbcDraft(SAMPLE_SHEETS[2].content);
              }
              setShowAbcEditor((v) => !v);
            }}
          >
            <SlidersHorizontal size={15} />
            Soạn ABC
          </button>

          <button
            type="button"
            className={`btn btn-ghost-dark ${showPiano ? 'active' : ''}`}
            onClick={() => setShowPiano((v) => !v)}
          >
            <Keyboard size={15} />
            Phím đàn
          </button>

          <button
            type="button"
            className="btn btn-primary"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={15} />
            Tải file sheet lên
          </button>
        </div>
      </header>

      {/* Sample Library & Supported Formats Bar */}
      <div className="library-bar">
        <div className="library-pills">
          <span className="library-label">Bản nhạc mẫu:</span>
          {SAMPLE_SHEETS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`sample-pill ${activeSampleId === s.id ? 'active' : ''}`}
              onClick={() => loadSample(s.id)}
              title={s.description}
            >
              <FileMusic size={13} />
              {s.title}
            </button>
          ))}
        </div>
        <div className="format-hint">
          Hỗ trợ: <strong>.musicxml</strong>, <strong>.xml</strong>, <strong>.mxl</strong>,{' '}
          <strong>.mid</strong>, <strong>.abc</strong> (kéo thả file vào bất kỳ đâu)
        </div>
      </div>

      {/* Main Sheet Music Workspace */}
      <main className="workspace">
        {errorMsg && (
          <div className="status-banner error" role="alert">
            <span>{errorMsg}</span>
            <button
              type="button"
              className="icon-btn-light"
              onClick={() => setErrorMsg(null)}
              aria-label="Đóng thông báo"
            >
              ✕
            </button>
          </div>
        )}

        {showAbcEditor && (
          <section className="abc-editor-panel">
            <div className="abc-editor-header">
              <span>Trình soạn thảo nhanh ABC Notation</span>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setActiveSampleId(null);
                  void loadAbcContent(abcDraft, 'Bản nhạc ABC tự soạn');
                }}
              >
                Hiển thị &amp; Nạp bản nhạc
              </button>
            </div>
            <textarea
              className="abc-textarea"
              value={abcDraft}
              onChange={(e) => setAbcDraft(e.target.value)}
              spellCheck={false}
              placeholder="Nhập ký âm ABC tại đây..."
            />
          </section>
        )}

        {score && (
          <div className="score-meta-bar">
            <div className="score-heading">
              <h2>{score.title}</h2>
              <div className="score-submeta">
                {score.composer && <span>{score.composer}</span>}
                <span className="badge">{score.format.toUpperCase()}</span>
                <span>{score.totalMeasures} ô nhịp</span>
                <span>•</span>
                <span>{effectiveBpm} BPM</span>
              </div>
            </div>

            {score.format !== 'abc' && (
              <div className="zoom-controls" aria-label="Phóng to thu nhỏ bản nhạc">
                <button
                  type="button"
                  className="icon-btn-light"
                  onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.1).toFixed(2)))}
                  title="Thu nhỏ"
                >
                  <ZoomOut size={16} />
                </button>
                <span className="zoom-value">{Math.round(zoom * 100)}%</span>
                <button
                  type="button"
                  className="icon-btn-light"
                  onClick={() => setZoom((z) => Math.min(1.6, +(z + 0.1).toFixed(2)))}
                  title="Phóng to"
                >
                  <ZoomIn size={16} />
                </button>
              </div>
            )}
          </div>
        )}

        <div className="sheet-paper">
          {isLoading && (
            <div className="sheet-loading">
              <div className="spinner" />
              <span>Đang đọc và dựng khuông nhạc...</span>
            </div>
          )}

          <div
            ref={osmdContainerRef}
            className="osmd-mount"
            style={{ display: score?.format === 'abc' ? 'none' : 'block' }}
          />
          <div
            ref={abcContainerRef}
            className="abc-mount"
            style={{ display: score?.format === 'abc' ? 'block' : 'none' }}
          />
        </div>
      </main>

      {/* Interactive Piano Visualizer */}
      {showPiano && (
        <PianoKeyboard activeNotes={activeNotes} onKeyPress={handleManualPianoPress} />
      )}

      {/* Studio Transport & Playback Controls */}
      <footer className="transport-bar">
        <div className="progress-row">
          <span className="time-code">{formatTime(currentTimeSec / speed)}</span>
          <input
            type="range"
            className="scrub-slider"
            min={0}
            max={score?.totalDurationSec || 1}
            step={0.05}
            value={Math.min(currentTimeSec, score?.totalDurationSec || 1)}
            onChange={(e) => seekTo(Number(e.target.value))}
            disabled={!score}
            aria-label="Tiến độ phát bản nhạc"
          />
          <span className="time-code right">
            {formatTime((score?.totalDurationSec || 0) / speed)}
          </span>
        </div>

        <div className="controls-row">
          {/* Left: Transport */}
          <div className="controls-group">
            <button
              type="button"
              className="play-btn"
              onClick={togglePlay}
              disabled={!score || isLoading}
              title={isPlaying ? 'Tạm dừng (Space)' : 'Phát nhạc (Space)'}
            >
              {isPlaying ? <Pause size={20} /> : <Play size={20} style={{ marginLeft: 2 }} />}
            </button>

            <button
              type="button"
              className="ctrl-icon-btn"
              onClick={() => stopPlayback(true)}
              title="Về đầu bài"
            >
              <RotateCcw size={16} />
            </button>

            <button
              type="button"
              className={`ctrl-icon-btn ${isLooping ? 'active' : ''}`}
              onClick={() => setIsLooping((v) => !v)}
              title="Lặp lại bản nhạc"
            >
              <Repeat size={16} />
            </button>

            <button
              type="button"
              className={`btn btn-ghost-dark ${metronomeOn ? 'active' : ''}`}
              style={{ padding: '7px 11px' }}
              onClick={() => setMetronomeOn((v) => !v)}
              title="Bật/tắt máy đếm nhịp"
            >
              Đếm nhịp
            </button>

            {score && (
              <span className="measure-pill">
                Ô nhịp {currentMeasure} / {score.totalMeasures}
              </span>
            )}
          </div>

          {/* Right: Instrument, Tempo, Transpose, Volume */}
          <div className="controls-group">
            <label className="control-chip" title="Chọn nhạc cụ phát">
              <span>Nhạc cụ:</span>
              <select
                value={instrument}
                onChange={(e) => setInstrument(e.target.value as InstrumentType)}
              >
                <option value="piano">Grand Piano</option>
                <option value="epiano">Electric Piano</option>
                <option value="strings">Dàn dây (Strings)</option>
                <option value="flute">Sáo (Flute)</option>
              </select>
            </label>

            <div className="control-chip" title="Tốc độ phát">
              <span>{Math.round(speed * 100)}%</span>
              <input
                type="range"
                className="mini-slider"
                min={0.5}
                max={1.75}
                step={0.05}
                value={speed}
                onChange={(e) => setSpeed(Number(e.target.value))}
                aria-label="Tốc độ phát"
              />
            </div>

            <div className="control-chip" title="Dịch giọng (bán cung)">
              <span>Tone:</span>
              <button
                type="button"
                className="mini-step-btn"
                onClick={() => setTranspose((t) => Math.max(-12, t - 1))}
              >
                −
              </button>
              <span style={{ minWidth: 26, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>
                {transpose > 0 ? `+${transpose}` : transpose}
              </span>
              <button
                type="button"
                className="mini-step-btn"
                onClick={() => setTranspose((t) => Math.min(12, t + 1))}
              >
                +
              </button>
            </div>

            <div className="control-chip" title="Âm lượng">
              <button
                type="button"
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'inherit',
                  cursor: 'pointer',
                  display: 'flex',
                }}
                onClick={() => setIsMuted((m) => !m)}
                aria-label={isMuted ? 'Bật tiếng' : 'Tắt tiếng'}
              >
                {isMuted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
              </button>
              <input
                type="range"
                className="mini-slider"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => {
                  setIsMuted(false);
                  setVolume(Number(e.target.value));
                }}
                aria-label="Âm lượng"
              />
            </div>
          </div>
        </div>
      </footer>

      {/* Drag & Drop Overlay */}
      {isDragging && (
        <div
          className="drag-overlay"
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
          onClick={() => setIsDragging(false)}
        >
          <div className="drag-card">
            <Upload size={44} color="#d97706" />
            <h3>Thả file bản nhạc vào đây</h3>
            <p>Hỗ trợ MusicXML (.musicxml, .xml, .mxl), MIDI (.mid, .midi) và ABC (.abc)</p>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
