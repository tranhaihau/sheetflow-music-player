import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { midiToNoteName } from '../audio/synthEngine';
import type { ParsedScore, PlayableNote, RenderedPage, TimelineStep } from '../types/music';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface StaffGroup {
  lines: number[]; // 5 y-coordinates from top to bottom
  spacing: number;
  topY: number;
  bottomY: number;
  clef: 'treble' | 'bass';
  systemIndex: number;
}

interface DetectedBlob {
  x: number;
  y: number;
  midi: number;
  hand: 'right' | 'left';
  systemIndex: number;
  systemTopY: number;
  systemBottomY: number;
}

// C Major diatonic scale MIDI offsets from C0 (12)
const DIATONIC_C_MAJOR = [0, 2, 4, 5, 7, 9, 11];

function diatonicStepToMidi(baseOctave: number, baseStepIndex: number, deltaSteps: number): number {
  const totalStep = baseOctave * 7 + baseStepIndex + deltaSteps;
  const octave = Math.floor(totalStep / 7);
  const stepInOctave = ((totalStep % 7) + 7) % 7;
  return (octave + 1) * 12 + DIATONIC_C_MAJOR[stepInOctave];
}

function mapStaffYToMidi(y: number, staff: StaffGroup): number {
  // bottom line is staff.lines[4]; going UP decreases y and increases pitch
  const halfSpace = staff.spacing / 2;
  const diatonicOffset = Math.round((staff.lines[4] - y) / halfSpace);
  // Treble bottom line = E4 (octave 4, step 2); Bass bottom line = G2 (octave 2, step 4)
  const rawMidi =
    staff.clef === 'treble'
      ? diatonicStepToMidi(4, 2, diatonicOffset)
      : diatonicStepToMidi(2, 4, diatonicOffset);
  return Math.max(28, Math.min(96, rawMidi));
}

function detectNotesFromCanvas(
  canvas: HTMLCanvasElement,
  pageIndex: number
): { blobs: DetectedBlob[]; staffCount: number } {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { blobs: [], staffCount: 0 };

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height).data;

  // 1. Build binary dark mask (1 = ink, 0 = paper)
  const dark = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < imgData.length; i += 4, p++) {
    const lum = imgData[i] * 0.299 + imgData[i + 1] * 0.587 + imgData[i + 2] * 0.114;
    if (lum < 175 && imgData[i + 3] > 100) {
      dark[p] = 1;
    }
  }

  // 2. Horizontal projection across middle 70% of width to locate staff lines
  const xStart = Math.floor(width * 0.15);
  const xEnd = Math.floor(width * 0.85);
  const spanW = Math.max(1, xEnd - xStart);
  const candidateRows: number[] = [];

  for (let y = 0; y < height; y++) {
    let count = 0;
    const rowOff = y * width;
    for (let x = xStart; x < xEnd; x++) {
      count += dark[rowOff + x];
    }
    if (count / spanW >= 0.36) {
      candidateRows.push(y);
    }
  }

  // Merge contiguous dark rows into single line centers
  const lineCenters: number[] = [];
  let rIdx = 0;
  while (rIdx < candidateRows.length) {
    let end = rIdx;
    while (end + 1 < candidateRows.length && candidateRows[end + 1] - candidateRows[end] <= 2) {
      end++;
    }
    const thickness = candidateRows[end] - candidateRows[rIdx] + 1;
    // Staff lines are thin; ignore thick horizontal borders/banners
    if (thickness <= Math.max(4, Math.round(height * 0.006))) {
      lineCenters.push((candidateRows[rIdx] + candidateRows[end]) / 2);
    }
    rIdx = end + 1;
  }

  // 3. Group into 5-line staves
  const staves: StaffGroup[] = [];
  let i = 0;
  while (i + 4 < lineCenters.length) {
    const d1 = lineCenters[i + 1] - lineCenters[i];
    const d2 = lineCenters[i + 2] - lineCenters[i + 1];
    const d3 = lineCenters[i + 3] - lineCenters[i + 2];
    const d4 = lineCenters[i + 4] - lineCenters[i + 3];
    const avg = (d1 + d2 + d3 + d4) / 4;

    const validSpacing = avg >= 5 && avg <= 34;
    const consistent =
      validSpacing &&
      Math.abs(d1 - avg) <= avg * 0.32 &&
      Math.abs(d2 - avg) <= avg * 0.32 &&
      Math.abs(d3 - avg) <= avg * 0.32 &&
      Math.abs(d4 - avg) <= avg * 0.32;

    if (consistent) {
      staves.push({
        lines: [
          lineCenters[i],
          lineCenters[i + 1],
          lineCenters[i + 2],
          lineCenters[i + 3],
          lineCenters[i + 4],
        ],
        spacing: avg,
        topY: lineCenters[i],
        bottomY: lineCenters[i + 4],
        clef: 'treble',
        systemIndex: staves.length,
      });
      i += 5;
    } else {
      i += 1;
    }
  }

  if (staves.length === 0) {
    return { blobs: [], staffCount: 0 };
  }

  // 4. Pair adjacent staves into grand staff systems (Treble + Bass)
  let sysIdx = 0;
  let s = 0;
  while (s < staves.length) {
    staves[s].systemIndex = sysIdx;
    staves[s].clef = 'treble';
    if (s + 1 < staves.length) {
      const gap = staves[s + 1].topY - staves[s].bottomY;
      const avgSpace = (staves[s].spacing + staves[s + 1].spacing) / 2;
      if (gap < avgSpace * 11.5) {
        staves[s + 1].systemIndex = sysIdx;
        staves[s + 1].clef = 'bass';
        s += 2;
        sysIdx += 1;
        continue;
      }
    }
    s += 1;
    sysIdx += 1;
  }

  // Compute system bounding boxes
  const systemBounds = new Map<number, { topY: number; bottomY: number }>();
  for (const st of staves) {
    const existing = systemBounds.get(st.systemIndex);
    if (!existing) {
      systemBounds.set(st.systemIndex, {
        topY: Math.max(0, st.topY - st.spacing * 2.2),
        bottomY: Math.min(height, st.bottomY + st.spacing * 2.2),
      });
    } else {
      existing.topY = Math.min(existing.topY, Math.max(0, st.topY - st.spacing * 2.2));
      existing.bottomY = Math.max(existing.bottomY, Math.min(height, st.bottomY + st.spacing * 2.2));
    }
  }

  // 5. Remove thin horizontal staff lines while preserving noteheads & stems
  const cleaned = new Uint8Array(dark);
  const maxStaffThickness = Math.max(2, Math.round(staves[0].spacing * 0.28));
  for (const st of staves) {
    for (const ly of st.lines) {
      const yCenter = Math.round(ly);
      for (let x = 0; x < width; x++) {
        // Measure vertical run around yCenter
        let top = yCenter;
        while (top > 0 && dark[(top - 1) * width + x] === 1 && yCenter - top <= maxStaffThickness + 2) {
          top--;
        }
        let bot = yCenter;
        while (bot + 1 < height && dark[(bot + 1) * width + x] === 1 && bot - yCenter <= maxStaffThickness + 2) {
          bot++;
        }
        if (bot - top + 1 <= maxStaffThickness) {
          for (let yy = top; yy <= bot; yy++) {
            cleaned[yy * width + x] = 0;
          }
        }
      }
    }
  }

  // 6. Scan each staff for dense notehead blobs
  const blobs: DetectedBlob[] = [];
  const scanXStart = Math.floor(width * 0.14); // skip clef & key signature on far left
  const scanXEnd = Math.floor(width * 0.94);

  for (const st of staves) {
    const d = st.spacing;
    const rx = Math.max(3, Math.round(d * 0.56));
    const ry = Math.max(2, Math.round(d * 0.42));
    const winArea = (rx * 2 + 1) * (ry * 2 + 1);
    const yMin = Math.max(ry + 1, Math.round(st.topY - d * 2.2));
    const yMax = Math.min(height - ry - 2, Math.round(st.bottomY + d * 2.2));
    const stepX = Math.max(2, Math.round(d * 0.28));
    const stepY = Math.max(1, Math.round(d * 0.22));

    const candidates: Array<{ x: number; y: number; score: number }> = [];

    for (let y = yMin; y <= yMax; y += stepY) {
      for (let x = scanXStart; x <= scanXEnd; x += stepX) {
        let sum = 0;
        for (let dy = -ry; dy <= ry; dy++) {
          const rowOff = (y + dy) * width;
          for (let dx = -rx; dx <= rx; dx++) {
            sum += cleaned[rowOff + x + dx];
          }
        }
        const density = sum / winArea;
        if (density >= 0.52 && density <= 0.96) {
          // Reject long solid beams/bars by checking immediate outer horizontal/vertical context
          const leftBorder = x - rx - 3 >= 0 ? cleaned[y * width + (x - rx - 3)] : 0;
          const rightBorder = x + rx + 3 < width ? cleaned[y * width + (x + rx + 3)] : 0;
          if (leftBorder === 1 && rightBorder === 1) continue;
          candidates.push({ x, y, score: density });
        }
      }
    }

    // Non-maximum suppression
    candidates.sort((a, b) => b.score - a.score);
    const kept: Array<{ x: number; y: number }> = [];
    const minDx = d * 0.92;
    const minDy = d * 0.72;

    for (const c of candidates) {
      const overlaps = kept.some(
        (k) => Math.abs(k.x - c.x) < minDx && Math.abs(k.y - c.y) < minDy
      );
      if (!overlaps) {
        kept.push({ x: c.x, y: c.y });
        const bounds = systemBounds.get(st.systemIndex)!;
        const midi = mapStaffYToMidi(c.y, st);
        blobs.push({
          x: c.x,
          y: c.y,
          midi,
          hand: st.clef === 'treble' ? 'right' : 'left',
          systemIndex: st.systemIndex,
          systemTopY: bounds.topY,
          systemBottomY: bounds.bottomY,
        });
      }
    }
  }

  return { blobs, staffCount: staves.length };
}

function buildScoreFromPages(
  pages: RenderedPage[],
  allPageBlobs: Array<{ pageIndex: number; width: number; height: number; blobs: DetectedBlob[] }>,
  totalStaves: number,
  title: string,
  format: 'pdf' | 'image'
): ParsedScore {
  const defaultBpm = 100;
  const steps: TimelineStep[] = [];
  let cumulativeSec = 0;
  let stepIndex = 0;

  for (const pageData of allPageBlobs) {
    const bySystem = new Map<number, DetectedBlob[]>();
    for (const b of pageData.blobs) {
      const arr = bySystem.get(b.systemIndex) || [];
      arr.push(b);
      bySystem.set(b.systemIndex, arr);
    }

    const sortedSysIds = Array.from(bySystem.keys()).sort((a, b) => a - b);
    for (const sysId of sortedSysIds) {
      const sysBlobs = (bySystem.get(sysId) || []).sort((a, b) => a.x - b.x);
      if (sysBlobs.length === 0) continue;

      // Cluster horizontally close noteheads into chords
      const chords: Array<{ x: number; blobs: DetectedBlob[] }> = [];
      const chordTolPx = Math.max(12, pageData.width * 0.014);

      for (const b of sysBlobs) {
        const last = chords[chords.length - 1];
        if (last && Math.abs(b.x - last.x) <= chordTolPx) {
          if (!last.blobs.some((existing) => existing.midi === b.midi)) {
            last.blobs.push(b);
          }
        } else {
          chords.push({ x: b.x, blobs: [b] });
        }
      }

      // Compute median horizontal gap in this system for natural pacing
      const gaps: number[] = [];
      for (let k = 1; k < chords.length; k++) {
        gaps.push(chords[k].x - chords[k - 1].x);
      }
      gaps.sort((a, b) => a - b);
      const medianGap = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 36;
      const baseBeatSec = 60 / defaultBpm; // 0.6s per quarter note

      for (let k = 0; k < chords.length; k++) {
        const chord = chords[k];
        const nextGap = k + 1 < chords.length ? chords[k + 1].x - chord.x : medianGap;
        const relDur = Math.max(0.45, Math.min(2.2, nextGap / Math.max(14, medianGap)));
        const durSec = relDur * baseBeatSec * 0.72;

        // Limit simultaneous notes per chord to avoid noise
        const notes: PlayableNote[] = chord.blobs.slice(0, 5).map((b) => ({
          midi: b.midi,
          durationSec: Math.max(0.22, durSec * 1.15),
          velocity: b.hand === 'right' ? 0.78 : 0.6,
          hand: b.hand,
          noteName: midiToNoteName(b.midi),
        }));

        const refBlob = chord.blobs[0];
        steps.push({
          stepIndex,
          timeSec: cumulativeSec,
          measureNumber: Math.floor(stepIndex / 4) + 1,
          bpm: defaultBpm,
          notes,
          visualPos: {
            pageIndex: pageData.pageIndex,
            xRatio: Math.max(0, Math.min(1, chord.x / pageData.width)),
            yTopRatio: Math.max(0, Math.min(1, refBlob.systemTopY / pageData.height)),
            yBottomRatio: Math.max(0, Math.min(1, refBlob.systemBottomY / pageData.height)),
          },
        });

        cumulativeSec += durSec;
        stepIndex += 1;
      }

      // Small breath between systems
      cumulativeSec += 0.25;
    }
  }

  let omrNotice: string;
  if (steps.length > 0) {
    omrNotice = `Chế độ đọc PDF/Ảnh (Beta): đã nhận diện ${totalStaves} khuông nhạc và ${steps.length} cụm nốt. Để phát chính xác 100% (nhịp, hóa biểu, sắc thái), hãy dùng file .musicxml hoặc .mid.`;
  } else {
    omrNotice = `Đã mở hiển thị ${pages.length} trang PDF/Ảnh để bạn xem và tập cùng máy đếm nhịp. Không tự động nhận diện được nốt nhạc từ ảnh này — để phát nhạc tự động chuẩn xác, hãy dùng file .musicxml, .mxl, .mid hoặc .abc.`;
  }

  return {
    title,
    composer: format === 'pdf' ? `PDF (${pages.length} trang)` : 'Ảnh bản nhạc',
    format,
    defaultBpm,
    totalDurationSec: Math.max(cumulativeSec + 0.5, 1),
    totalMeasures: Math.max(1, Math.ceil(steps.length / 4)),
    steps,
    pages,
    omrNotice,
  };
}

export async function parsePdfSheet(file: File, title: string): Promise<ParsedScore> {
  const buffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: buffer });
  const pdf = await loadingTask.promise;

  const maxPages = Math.min(pdf.numPages, 12);
  const pages: RenderedPage[] = [];
  const allPageBlobs: Array<{
    pageIndex: number;
    width: number;
    height: number;
    blobs: DetectedBlob[];
  }> = [];
  let totalStaves = 0;

  for (let p = 1; p <= maxPages; p++) {
    const page = await pdf.getPage(p);
    const baseViewport = page.getViewport({ scale: 1 });
    const targetScale = Math.min(2.0, Math.max(1.2, 1050 / baseViewport.width));
    const viewport = page.getViewport({ scale: targetScale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport, canvas }).promise;

    const { blobs, staffCount } = detectNotesFromCanvas(canvas, p - 1);
    totalStaves += staffCount;

    pages.push({
      pageIndex: p - 1,
      dataUrl: canvas.toDataURL('image/jpeg', 0.88),
      width: canvas.width,
      height: canvas.height,
    });

    allPageBlobs.push({
      pageIndex: p - 1,
      width: canvas.width,
      height: canvas.height,
      blobs,
    });
  }

  return buildScoreFromPages(pages, allPageBlobs, totalStaves, title, 'pdf');
}

export async function parseImageSheet(file: File, title: string): Promise<ParsedScore> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không thể đọc file hình ảnh này.'));
      el.src = objectUrl;
    });

    const scale = Math.min(1, 1200 / Math.max(1, img.naturalWidth));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Không thể khởi tạo canvas.');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const { blobs, staffCount } = detectNotesFromCanvas(canvas, 0);
    const page: RenderedPage = {
      pageIndex: 0,
      dataUrl: canvas.toDataURL('image/jpeg', 0.9),
      width: canvas.width,
      height: canvas.height,
    };

    return buildScoreFromPages(
      [page],
      [{ pageIndex: 0, width: canvas.width, height: canvas.height, blobs }],
      staffCount,
      title,
      'image'
    );
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
