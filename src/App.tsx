import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import {
  Download,
  ExternalLink,
  FileMusic,
  Keyboard,
  Music,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Upload,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { synthEngine } from './audio/synthEngine';
import { PianoKeyboard } from './components/PianoKeyboard';
import { renderAndParseAbc } from './music/abcParser';
import {
  convertPagesToMusicXmlWithGemini,
  getSavedGeminiApiKey,
  renderFileToPages,
  saveGeminiApiKey,
} from './music/aiPdfToMusicXml';
import { convertMidiToMusicXml } from './music/midiToMusicXml';
import { extractOsmdTimeline } from './music/osmdTimeline';
import {
  parseImageSheet,
  parsePdfSheet,
  type PdfStaffMode,
} from './music/pdfOmrParser';
import { SAMPLE_SHEETS } from './music/sampleSheets';
import type {
  InstrumentType,
  ParsedScore,
  RenderedPage,
  SheetFormat,
  VisualCursorPos,
} from './types/music';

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

function getInitialIsMobile(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= 768;
}

export function App() {
  const osmdContainerRef = useRef<HTMLDivElement | null>(null);
  const abcContainerRef = useRef<HTMLDivElement | null>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pageRefs = useRef<Array<HTMLDivElement | null>>([]);
  const lastMediaFileRef = useRef<{ file: File; ext: string; title: string } | null>(null);
  const pendingMediaFileRef = useRef<{ file: File; ext: string; title: string } | null>(null);

  const [score, setScore] = useState<ParsedScore | null>(null);
  const [pdfKeyFifths, setPdfKeyFifths] = useState<number>(0);
  const [pdfStaffMode, setPdfStaffMode] = useState<PdfStaffMode>('auto');
  const [geminiApiKey, setGeminiApiKey] = useState<string>(() => getSavedGeminiApiKey());
  const [apiKeyDraft, setApiKeyDraft] = useState<string>(() => getSavedGeminiApiKey());
  const [showAiModal, setShowAiModal] = useState<boolean>(false);
  const [convertedXml, setConvertedXml] = useState<{ xml: string; filename: string } | null>(null);
  const [originalPdfPages, setOriginalPdfPages] = useState<RenderedPage[]>([]);
  const [activeSampleId, setActiveSampleId] = useState<string | null>(SAMPLE_SHEETS[0].id);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadingText, setLoadingText] = useState<string>('Đang đọc và dựng khuông nhạc...');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  // Playback state
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [currentMeasure, setCurrentMeasure] = useState<number>(1);
  const [visualCursor, setVisualCursor] = useState<VisualCursorPos | null>(null);
  const [speed, setSpeed] = useState<number>(1.0);
  const [instrument, setInstrument] = useState<InstrumentType>('piano');
  const [transpose, setTranspose] = useState<number>(0);
  const [volume, setVolume] = useState<number>(0.8);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isLooping, setIsLooping] = useState<boolean>(false);
  const [metronomeOn, setMetronomeOn] = useState<boolean>(false);
  const [zoom, setZoom] = useState<number>(() => (getInitialIsMobile() ? 0.65 : 1.0));
  const [showPiano, setShowPiano] = useState<boolean>(() => !getInitialIsMobile());
  const [showMobileSettings, setShowMobileSettings] = useState<boolean>(false);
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

  const playbackPosRef = useRef<number>(0);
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

  const isOsmdFormat = (fmt?: SheetFormat) =>
    fmt === 'musicxml' || fmt === 'mxl' || fmt === 'midi';

  const isPageFormat = (fmt?: SheetFormat) => fmt === 'pdf' || fmt === 'image';

  const syncOsmdCursorToIndex = useCallback((targetIdx: number) => {
    const osmd = osmdRef.current;
    const currentScore = scoreRef.current;
    if (!osmd || !currentScore || !isOsmdFormat(currentScore.format)) return;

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
        setVisualCursor(scoreRef.current?.steps[0]?.visualPos ?? null);
        if (osmdRef.current && isOsmdFormat(scoreRef.current?.format)) {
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

  const highlightNoteTemporarily = useCallback(
    (midi: number, hand: 'right' | 'left', durationMs: number) => {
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
    },
    []
  );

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

      if (metronomeRef.current && currentScore.defaultBpm > 0) {
        const secPerBeat = 60 / currentScore.defaultBpm;
        const beatIdx = Math.floor(pos / secPerBeat);
        if (beatIdx !== lastBeatIndexRef.current && beatIdx >= 0) {
          lastBeatIndexRef.current = beatIdx;
          synthEngine.playMetronomeClick(beatIdx % 4 === 0);
        }
      }

      const steps = currentScore.steps;
      while (
        nextStepIdxRef.current < steps.length &&
        steps[nextStepIdxRef.current].timeSec <= pos
      ) {
        const step = steps[nextStepIdxRef.current];
        if (isOsmdFormat(currentScore.format)) {
          syncOsmdCursorToIndex(step.stepIndex);
        } else if (step.visualPos) {
          setVisualCursor(step.visualPos);
          const pageEl = pageRefs.current[step.visualPos.pageIndex];
          if (pageEl && step.stepIndex % 6 === 0) {
            pageEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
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
          if (isOsmdFormat(currentScore.format)) {
            syncOsmdCursorToIndex(0);
          } else {
            setVisualCursor(currentScore.steps[0]?.visualPos ?? null);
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
      if (isOsmdFormat(currentScore.format)) {
        syncOsmdCursorToIndex(0);
      } else {
        setVisualCursor(currentScore.steps[0]?.visualPos ?? null);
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

      let idx = 0;
      while (idx < currentScore.steps.length && currentScore.steps[idx].timeSec < clamped) {
        idx += 1;
      }
      nextStepIdxRef.current = idx;
      const stepForDisplay = currentScore.steps[Math.max(0, idx - 1)] || currentScore.steps[0];
      if (stepForDisplay) {
        setCurrentMeasure(stepForDisplay.measureNumber);
        if (isOsmdFormat(currentScore.format)) {
          syncOsmdCursorToIndex(stepForDisplay.stepIndex);
        } else if (stepForDisplay.visualPos) {
          setVisualCursor(stepForDisplay.visualPos);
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
      setLoadingText('Đang đọc và dựng khuông nhạc...');
      setErrorMsg(null);
      setInfoMsg(null);
      setVisualCursor(null);
      setShowAbcEditor(false);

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
      setLoadingText('Đang dựng ký âm ABC...');
      setErrorMsg(null);
      setInfoMsg(null);
      setVisualCursor(null);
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
          err instanceof Error ? err.message : 'Không thể đọc file ABC notation.'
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

  useEffect(() => {
    loadSample(SAMPLE_SHEETS[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (osmdRef.current && score && isOsmdFormat(score.format)) {
      try {
        osmdRef.current.Zoom = zoom;
        osmdRef.current.render();
        osmdRef.current.cursor.show();
      } catch {
        // Ignore zoom render edge cases
      }
    }
  }, [zoom, score]);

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

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      synthEngine.stopAll();
    };
  }, []);

  const loadMediaSheet = useCallback(
    async (
      file: File,
      ext: string,
      baseTitle: string,
      keyFifths: number,
      staffMode: PdfStaffMode
    ) => {
      stopPlayback(true);
      setIsLoading(true);
      setLoadingText(
        ext === 'pdf'
          ? 'Đang mở trang PDF & quét nốt nhạc tự động...'
          : 'Đang mở ảnh bản nhạc & quét nốt nhạc tự động...'
      );
      setShowAbcEditor(false);
      setErrorMsg(null);
      setInfoMsg(null);
      try {
        if (osmdContainerRef.current) {
          osmdContainerRef.current.innerHTML = '';
          osmdRef.current = null;
        }
        if (abcContainerRef.current) {
          abcContainerRef.current.innerHTML = '';
        }
        const options = { keyFifths, staffMode };
        const parsed =
          ext === 'pdf'
            ? await parsePdfSheet(file, baseTitle, options)
            : await parseImageSheet(file, baseTitle, options);

        setScore(parsed);
        setCurrentMeasure(1);
        setCurrentTimeSec(0);
        setVisualCursor(parsed.steps[0]?.visualPos ?? null);
        if (parsed.omrNotice) {
          setInfoMsg(parsed.omrNotice);
        }
      } catch (err) {
        console.error(err);
        setErrorMsg(
          err instanceof Error
            ? `Không thể mở file ${ext.toUpperCase()}: ${err.message}`
            : 'Không thể mở file PDF/ảnh này.'
        );
      } finally {
        setIsLoading(false);
      }
    },
    [stopPlayback]
  );

  const convertPdfWithAi = useCallback(
    async (file: File, ext: string, baseTitle: string, apiKey: string) => {
      stopPlayback(true);
      setIsLoading(true);
      setLoadingText('Bước 1/2: Đang tách ảnh từng trang PDF...');
      setErrorMsg(null);
      setInfoMsg(null);
      setConvertedXml(null);
      setShowAbcEditor(false);

      try {
        const pages = await renderFileToPages(file, 6);
        setOriginalPdfPages(pages);

        const xml = await convertPagesToMusicXmlWithGemini(pages, apiKey, (status) => {
          setLoadingText(`Bước 2/2: ${status}`);
        });

        setConvertedXml({ xml, filename: `${baseTitle}.musicxml` });
        await loadOsmdContent(xml, 'musicxml', baseTitle);
        setInfoMsg(
          `Đã tự động chuyển đổi ${pages.length} trang ${ext.toUpperCase()} sang MusicXML bằng AI! Bạn có thể bấm nút "Tải .musicxml" để lưu lại dùng sau.`
        );
      } catch (err) {
        console.error(err);
        const message =
          err instanceof Error ? err.message : 'Chuyển đổi AI thất bại.';
        setErrorMsg(`Chuyển đổi AI chưa thành công: ${message} — Đã mở bản PDF gốc để bạn xem.`);
        // Fall back gracefully to displaying the PDF
        await loadMediaSheet(file, ext, baseTitle, pdfKeyFifths, pdfStaffMode);
      }
    },
    [loadMediaSheet, loadOsmdContent, pdfKeyFifths, pdfStaffMode, stopPlayback]
  );

  const downloadConvertedXml = useCallback(() => {
    if (!convertedXml) return;
    const blob = new Blob([convertedXml.xml], {
      type: 'application/vnd.recordare.musicxml+xml;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = convertedXml.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [convertedXml]);

  const handleUploadedFile = useCallback(
    async (file: File) => {
      const ext = getFileExtension(file.name);
      const baseTitle = stripExtension(file.name);
      setActiveSampleId(null);
      setErrorMsg(null);
      setInfoMsg(null);
      setConvertedXml(null);
      setOriginalPdfPages([]);

      if (ext === 'xml' || ext === 'musicxml') {
        lastMediaFileRef.current = null;
        const text = await file.text();
        await loadOsmdContent(text, 'musicxml', baseTitle);
      } else if (ext === 'mxl') {
        lastMediaFileRef.current = null;
        await loadOsmdContent(file, 'mxl', baseTitle);
      } else if (ext === 'mid' || ext === 'midi') {
        lastMediaFileRef.current = null;
        try {
          setIsLoading(true);
          setLoadingText('Đang chuyển đổi MIDI sang khuông nhạc...');
          const buffer = await file.arrayBuffer();
          const xml = convertMidiToMusicXml(buffer, baseTitle);
          setConvertedXml({ xml, filename: `${baseTitle}.musicxml` });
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
        lastMediaFileRef.current = null;
        const text = await file.text();
        await loadAbcContent(text, baseTitle);
      } else if (ext === 'pdf' || ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') {
        lastMediaFileRef.current = { file, ext, title: baseTitle };
        setPdfKeyFifths(0);
        setPdfStaffMode('auto');

        const activeKey = getSavedGeminiApiKey();
        if (activeKey) {
          await convertPdfWithAi(file, ext, baseTitle, activeKey);
        } else {
          pendingMediaFileRef.current = { file, ext, title: baseTitle };
          setApiKeyDraft('');
          setShowAiModal(true);
        }
      } else {
        setErrorMsg(
          `Định dạng .${ext || '?'} chưa được hỗ trợ. Vui lòng chọn file .pdf, ảnh (.png/.jpg), .musicxml, .mxl, .mid hoặc .abc.`
        );
      }
    },
    [convertPdfWithAi, loadAbcContent, loadOsmdContent]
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

  const canPlay = Boolean(score && score.steps.length > 0 && !isLoading);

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
        accept=".pdf,.png,.jpg,.jpeg,.webp,.musicxml,.xml,.mxl,.mid,.midi,.abc,.txt"
        style={{ display: 'none' }}
        onChange={handleFileInputChange}
      />

      {/* Top Studio Header */}
      <header className="top-header">
        <div className="brand">
          <div className="brand-icon">
            <Music size={18} />
          </div>
          <div className="brand-text">
            <div className="brand-title">SheetFlow</div>
            <div className="brand-subtitle">Đọc &amp; Chơi Bản Nhạc</div>
          </div>
        </div>

        <div className="header-actions">
          <button
            type="button"
            className={`btn btn-ghost-dark hide-xs ${showAbcEditor ? 'active' : ''}`}
            onClick={() => {
              if (!showAbcEditor && !abcDraft) {
                setAbcDraft(SAMPLE_SHEETS[2].content);
              }
              setShowAbcEditor((v) => !v);
            }}
            title="Soạn nhanh ABC"
          >
            <SlidersHorizontal size={15} />
            <span className="btn-label">Soạn ABC</span>
          </button>

          <button
            type="button"
            className={`btn btn-ghost-dark ${geminiApiKey ? 'active' : ''}`}
            onClick={() => {
              pendingMediaFileRef.current = null;
              setApiKeyDraft(geminiApiKey);
              setShowAiModal(true);
            }}
            title="Cài đặt AI đọc PDF sang MusicXML"
          >
            <Sparkles size={14} />
            <span>AI</span>
            {geminiApiKey && <span className="ai-dot" />}
          </button>

          <button
            type="button"
            className={`btn btn-ghost-dark ${showPiano ? 'active' : ''}`}
            onClick={() => setShowPiano((v) => !v)}
            title="Ẩn/hiện bàn phím đàn"
          >
            <Keyboard size={15} />
            <span className="btn-label">Phím đàn</span>
          </button>

          <button
            type="button"
            className="btn btn-primary"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={15} />
            <span>Tải sheet</span>
          </button>
        </div>
      </header>

      {/* Sample Library & Supported Formats Bar */}
      <div className="library-bar">
        <div className="library-pills">
          <span className="library-label">Mẫu:</span>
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
          Hỗ trợ: <strong>.pdf</strong>, <strong>ảnh</strong>, <strong>.musicxml</strong>,{' '}
          <strong>.mxl</strong>, <strong>.mid</strong>, <strong>.abc</strong>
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

        {infoMsg && (
          <div className="status-banner info" role="status">
            <span>{infoMsg}</span>
            <button
              type="button"
              className="icon-btn-light"
              onClick={() => setInfoMsg(null)}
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
                Hiển thị &amp; Nạp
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
                {score.steps.length > 0 && (
                  <>
                    <span>{score.totalMeasures} ô nhịp</span>
                    <span>•</span>
                    <span>{effectiveBpm} BPM</span>
                  </>
                )}
              </div>
            </div>

            <div className="pdf-omr-bar">
              {convertedXml && (
                <button
                  type="button"
                  className="export-xml-btn"
                  onClick={downloadConvertedXml}
                  title="Tải file MusicXML đã chuyển đổi về máy"
                >
                  <Download size={14} />
                  <span>Tải .musicxml</span>
                </button>
              )}

              {isOsmdFormat(score.format) && (
                <div className="zoom-controls" aria-label="Phóng to thu nhỏ bản nhạc">
                  <button
                    type="button"
                    className="icon-btn-light"
                    onClick={() => setZoom((z) => Math.max(0.45, +(z - 0.1).toFixed(2)))}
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

              {isPageFormat(score.format) && (
                <>
                  <button
                    type="button"
                    className="export-xml-btn"
                    onClick={() => {
                      const last = lastMediaFileRef.current;
                      if (!last) return;
                      const activeKey = getSavedGeminiApiKey();
                      if (activeKey) {
                        void convertPdfWithAi(last.file, last.ext, last.title, activeKey);
                      } else {
                        pendingMediaFileRef.current = last;
                        setApiKeyDraft('');
                        setShowAiModal(true);
                      }
                    }}
                  >
                    <Sparkles size={14} />
                    <span>Đổi sang MusicXML (AI)</span>
                  </button>

                  <label className="pdf-omr-select">
                    <span>Hóa biểu:</span>
                    <select
                      value={pdfKeyFifths}
                      onChange={(e) => {
                        const nextKey = Number(e.target.value);
                        setPdfKeyFifths(nextKey);
                        const last = lastMediaFileRef.current;
                        if (last) {
                          void loadMediaSheet(last.file, last.ext, last.title, nextKey, pdfStaffMode);
                        }
                      }}
                    >
                      <option value={0}>C / Am (0)</option>
                      <option value={-1}>F / Dm (1♭ Si♭)</option>
                      <option value={-2}>Bb / Gm (2♭)</option>
                      <option value={-3}>Eb / Cm (3♭)</option>
                      <option value={1}>G / Em (1♯ Fa♯)</option>
                      <option value={2}>D / Bm (2♯)</option>
                      <option value={3}>A / F♯m (3♯)</option>
                    </select>
                  </label>

                  <label className="pdf-omr-select">
                    <span>Khuông:</span>
                    <select
                      value={pdfStaffMode}
                      onChange={(e) => {
                        const nextMode = e.target.value as PdfStaffMode;
                        setPdfStaffMode(nextMode);
                        const last = lastMediaFileRef.current;
                        if (last) {
                          void loadMediaSheet(last.file, last.ext, last.title, pdfKeyFifths, nextMode);
                        }
                      }}
                    >
                      <option value="auto">Tự động</option>
                      <option value="single-treble">1 dòng (Khóa Sol)</option>
                      <option value="grand-staff">2 dòng Piano</option>
                    </select>
                  </label>
                </>
              )}
            </div>
          </div>
        )}

        <div className="sheet-paper">
          {isLoading && (
            <div className="sheet-loading">
              <div className="spinner" />
              <span>{loadingText}</span>
            </div>
          )}

          {/* OSMD Container */}
          <div
            ref={osmdContainerRef}
            className="osmd-mount"
            style={{ display: isOsmdFormat(score?.format) || !score ? 'block' : 'none' }}
          />

          {/* ABC Container */}
          <div
            ref={abcContainerRef}
            className="abc-mount"
            style={{ display: score?.format === 'abc' ? 'block' : 'none' }}
          />

          {/* PDF / Image Pages Container with Animated OMR Playhead */}
          {isPageFormat(score?.format) && score?.pages && (
            <div className="pdf-pages-stack">
              {score.pages.map((pg) => {
                const cursorHere =
                  visualCursor && visualCursor.pageIndex === pg.pageIndex ? visualCursor : null;
                return (
                  <div
                    key={pg.pageIndex}
                    ref={(el) => {
                      pageRefs.current[pg.pageIndex] = el;
                    }}
                    className="pdf-page-frame"
                  >
                    <img
                      src={pg.dataUrl}
                      alt={`Trang ${pg.pageIndex + 1}`}
                      className="pdf-page-img"
                    />
                    {cursorHere && (
                      <div
                        className="pdf-playhead"
                        style={{
                          left: `${cursorHere.xRatio * 100}%`,
                          top: `${cursorHere.yTopRatio * 100}%`,
                          height: `${Math.max(4, (cursorHere.yBottomRatio - cursorHere.yTopRatio) * 100)}%`,
                        }}
                      />
                    )}
                    <span className="page-number-tag">
                      Trang {pg.pageIndex + 1} / {score.pages!.length}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>

      {/* Interactive Piano Visualizer */}
      {showPiano && (
        <PianoKeyboard activeNotes={activeNotes} onKeyPress={handleManualPianoPress} />
      )}

      {/* Studio Transport & Playback Controls */}
      <footer className="transport-bar">
        {canPlay && (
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
              aria-label="Tiến độ phát bản nhạc"
            />
            <span className="time-code right">
              {formatTime((score?.totalDurationSec || 0) / speed)}
            </span>
          </div>
        )}

        <div className="controls-row">
          {/* Primary Transport */}
          <div className="controls-group primary-controls">
            <button
              type="button"
              className="play-btn"
              onClick={togglePlay}
              disabled={!canPlay}
              title={isPlaying ? 'Tạm dừng (Space)' : 'Phát nhạc (Space)'}
            >
              {isPlaying ? <Pause size={18} /> : <Play size={18} style={{ marginLeft: 2 }} />}
            </button>

            <button
              type="button"
              className="ctrl-icon-btn"
              onClick={() => stopPlayback(true)}
              disabled={!canPlay}
              title="Về đầu bài"
            >
              <RotateCcw size={15} />
            </button>

            <button
              type="button"
              className={`ctrl-icon-btn ${isLooping ? 'active' : ''}`}
              onClick={() => setIsLooping((v) => !v)}
              title="Lặp lại bản nhạc"
            >
              <Repeat size={15} />
            </button>

            <button
              type="button"
              className={`btn btn-ghost-dark compact-btn ${metronomeOn ? 'active' : ''}`}
              onClick={() => setMetronomeOn((v) => !v)}
              title="Bật/tắt máy đếm nhịp"
            >
              Đếm nhịp
            </button>

            {score && score.steps.length > 0 && (
              <span className="measure-pill">
                {currentMeasure}/{score.totalMeasures}
              </span>
            )}

            <button
              type="button"
              className={`ctrl-icon-btn mobile-settings-btn ${showMobileSettings ? 'active' : ''}`}
              onClick={() => setShowMobileSettings((v) => !v)}
              title="Cài đặt nhạc cụ, tốc độ, tone"
              aria-label="Cài đặt phát nhạc"
            >
              <Settings2 size={16} />
            </button>
          </div>

          {/* Secondary Settings (always visible on desktop, collapsible drawer on mobile) */}
          <div className={`controls-group secondary-controls ${showMobileSettings ? 'open' : ''}`}>
            <label className="control-chip" title="Chọn nhạc cụ phát">
              <span>Nhạc cụ:</span>
              <select
                value={instrument}
                onChange={(e) => setInstrument(e.target.value as InstrumentType)}
              >
                <option value="piano">Grand Piano</option>
                <option value="epiano">Electric Piano</option>
                <option value="strings">Dàn dây</option>
                <option value="flute">Sáo</option>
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
              <span style={{ minWidth: 24, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>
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
            <p>Hỗ trợ PDF, ảnh (.png, .jpg), MusicXML (.musicxml, .xml, .mxl), MIDI (.mid) và ABC (.abc)</p>
          </div>
        </div>
      )}

      {/* AI PDF-to-MusicXML Setup Modal */}
      {showAiModal && (
        <div
          className="modal-backdrop"
          onClick={() => {
            setShowAiModal(false);
            pendingMediaFileRef.current = null;
          }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">
                <Sparkles size={18} color="#d97706" />
                <span>Chuyển PDF → MusicXML bằng AI</span>
              </div>
              <button
                type="button"
                className="icon-btn-light"
                onClick={() => {
                  setShowAiModal(false);
                  pendingMediaFileRef.current = null;
                }}
                aria-label="Đóng"
              >
                ✕
              </button>
            </div>

            <p className="modal-desc">
              Dán <strong>Gemini API Key miễn phí</strong> để mỗi khi tải file PDF/ảnh lên, app tự
              động nhận diện toàn bộ nốt nhạc, hóa biểu và tiết tấu rồi chuyển thẳng thành file{' '}
              <strong>MusicXML</strong> để phát chuẩn xác. Key chỉ lưu trên trình duyệt của bạn.
            </p>

            <a
              className="modal-link"
              href="https://aistudio.google.com/apikey"
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>Lấy Gemini API Key miễn phí tại Google AI Studio</span>
              <ExternalLink size={14} />
            </a>

            <input
              type="password"
              className="modal-input"
              placeholder="AIzaSy..."
              value={apiKeyDraft}
              onChange={(e) => setApiKeyDraft(e.target.value)}
              autoComplete="off"
            />

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-primary"
                style={{ justifyContent: 'center' }}
                disabled={!apiKeyDraft.trim()}
                onClick={() => {
                  const trimmed = apiKeyDraft.trim();
                  saveGeminiApiKey(trimmed);
                  setGeminiApiKey(trimmed);
                  setShowAiModal(false);

                  const pending = pendingMediaFileRef.current;
                  pendingMediaFileRef.current = null;
                  if (pending) {
                    void convertPdfWithAi(pending.file, pending.ext, pending.title, trimmed);
                  } else if (lastMediaFileRef.current) {
                    const last = lastMediaFileRef.current;
                    void convertPdfWithAi(last.file, last.ext, last.title, trimmed);
                  }
                }}
              >
                <Sparkles size={15} />
                <span>
                  {pendingMediaFileRef.current
                    ? 'Lưu Key & Đổi PDF sang MusicXML ngay'
                    : 'Lưu Gemini API Key'}
                </span>
              </button>

              {pendingMediaFileRef.current && (
                <button
                  type="button"
                  className="btn btn-secondary-light"
                  onClick={() => {
                    const pending = pendingMediaFileRef.current;
                    pendingMediaFileRef.current = null;
                    setShowAiModal(false);
                    if (pending) {
                      void loadMediaSheet(pending.file, pending.ext, pending.title, 0, 'auto');
                    }
                  }}
                >
                  Bỏ qua — mở bằng chế độ quét offline (Beta)
                </button>
              )}

              {geminiApiKey && !pendingMediaFileRef.current && (
                <button
                  type="button"
                  className="btn btn-secondary-light"
                  onClick={() => {
                    saveGeminiApiKey('');
                    setGeminiApiKey('');
                    setApiKeyDraft('');
                    setShowAiModal(false);
                  }}
                >
                  Xóa API Key đã lưu
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
