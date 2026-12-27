import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { midiToNoteName } from '../audio/synthEngine';
import type { ParsedScore, PlayableNote, RenderedPage, TimelineStep } from '../types/music';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type PdfStaffMode = 'auto' | 'single-treble' | 'grand-staff';

export interface PdfOmrOptions {
  /** Number of sharps (>0) or flats (<0), e.g., -1 = F major / D minor (Bb), +1 = G major / E minor (F#) */
  keyFifths?: number;
  staffMode?: PdfStaffMode;
}

interface StaffGroup {
  lines: number[]; // 5 y-coordinates from top to bottom
  spacing: number;
  topY: number;
  bottomY: number;
  leftX: number;
  rightX: number;
  clef: 'treble' | 'bass';
  systemIndex: number;
}

interface DetectedBlob {
  x: number;
  y: number;
  midi: number;
  hand: 'right' | 'left';
  isHollow: boolean;
  beamCount: number; // 0 = quarter/half, 1 = eighth, 2 = sixteenth
  systemIndex: number;
  systemTopY: number;
  systemBottomY: number;
}

// Base C Major diatonic scale pitch classes: C, D, E, F, G, A, B
const BASE_DIATONIC_PC = [0, 2, 4, 5, 7, 9, 11];
// Order of sharps by diatonic step index: F(3), C(0), G(4), D(1), A(5), E(2), B(6)
const SHARP_ORDER = [3, 0, 4, 1, 5, 2, 6];
// Order of flats by diatonic step index: B(6), E(2), A(5), D(1), G(4), C(0), F(3)
const FLAT_ORDER = [6, 2, 5, 1, 4, 0, 3];

function buildDiatonicScaleForKey(fifths: number): number[] {
  const scale = [...BASE_DIATONIC_PC];
  if (fifths > 0) {
    const n = Math.min(7, Math.round(fifths));
    for (let i = 0; i < n; i++) {
      scale[SHARP_ORDER[i]] += 1;
    }
  } else if (fifths < 0) {
    const n = Math.min(7, Math.round(-fifths));
    for (let i = 0; i < n; i++) {
      scale[FLAT_ORDER[i]] -= 1;
    }
  }
  return scale;
}

function diatonicStepToMidi(
  baseOctave: number,
  baseStepIndex: number,
  deltaSteps: number,
  keyScale: number[]
): number {
  const totalStep = baseOctave * 7 + baseStepIndex + deltaSteps;
  const octave = Math.floor(totalStep / 7);
  const stepInOctave = ((totalStep % 7) + 7) % 7;
  return (octave + 1) * 12 + keyScale[stepInOctave];
}

function mapStaffYToMidi(y: number, staff: StaffGroup, keyScale: number[]): number {
  // bottom line is staff.lines[4]; going UP decreases y and increases pitch
  const halfSpace = staff.spacing / 2;
  const diatonicOffset = Math.round((staff.lines[4] - y) / halfSpace);
  // Treble bottom line = E4 (octave 4, step 2); Bass bottom line = G2 (octave 2, step 4)
  const rawMidi =
    staff.clef === 'treble'
      ? diatonicStepToMidi(4, 2, diatonicOffset, keyScale)
      : diatonicStepToMidi(2, 4, diatonicOffset, keyScale);
  return Math.max(28, Math.min(96, rawMidi));
}

function findStaffHorizontalBounds(
  dark: Uint8Array,
  width: number,
  lines: number[]
): { leftX: number; rightX: number } {
  const colVotes = new Uint8Array(width);
  for (const ly of lines) {
    const y0 = Math.max(0, Math.round(ly) - 1);
    const y1 = Math.round(ly) + 1;
    for (let x = 0; x < width; x++) {
      let hit = 0;
      for (let y = y0; y <= y1; y++) {
        if (dark[y * width + x]) {
          hit = 1;
          break;
        }
      }
      colVotes[x] += hit;
    }
  }

  let leftX = Math.floor(width * 0.05);
  for (let x = 0; x < width; x++) {
    if (colVotes[x] >= 3) {
      leftX = x;
      break;
    }
  }

  let rightX = Math.floor(width * 0.95);
  for (let x = width - 1; x >= 0; x--) {
    if (colVotes[x] >= 3) {
      rightX = x;
      break;
    }
  }

  return { leftX, rightX };
}

function hasConnectingLeftBarline(
  dark: Uint8Array,
  width: number,
  height: number,
  upper: StaffGroup,
  lower: StaffGroup
): boolean {
  const yStart = Math.max(0, Math.round(upper.bottomY + 2));
  const yEnd = Math.min(height - 1, Math.round(lower.topY - 2));
  const span = yEnd - yStart;
  if (span <= 2) return false;

  const baseX = Math.round((upper.leftX + lower.leftX) / 2);
  const searchMin = Math.max(0, baseX - 6);
  const searchMax = Math.min(width - 1, baseX + 6);

  for (let x = searchMin; x <= searchMax; x++) {
    let darkCount = 0;
    for (let y = yStart; y <= yEnd; y++) {
      if (dark[y * width + x] === 1) darkCount++;
    }
    if (darkCount / span >= 0.72) {
      return true;
    }
  }
  return false;
}

function checkStemAndBeams(
  cleaned: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  rx: number,
  d: number
): { hasStem: boolean; beamCount: number } {
  const minStemLen = Math.max(8, Math.round(d * 1.9));
  const maxStemLen = Math.round(d * 4.2);

  // Check right edge going UP, or left edge going DOWN
  const checks: Array<{ xRange: [number, number]; dir: -1 | 1 }> = [
    { xRange: [cx + rx - 2, cx + rx + 3], dir: -1 }, // stem up on right
    { xRange: [cx - rx - 3, cx - rx + 2], dir: 1 },  // stem down on left
  ];

  for (const chk of checks) {
    for (let x = Math.max(0, chk.xRange[0]); x <= Math.min(width - 1, chk.xRange[1]); x++) {
      let run = 0;
      let gaps = 0;
      let tipY = cy;

      for (let step = 1; step <= maxStemLen; step++) {
        const y = cy + chk.dir * step;
        if (y < 0 || y >= height) break;
        const hit =
          cleaned[y * width + x] === 1 ||
          (x > 0 && cleaned[y * width + (x - 1)] === 1) ||
          (x + 1 < width && cleaned[y * width + (x + 1)] === 1);

        if (hit) {
          run++;
          tipY = y;
        } else {
          gaps++;
          if (gaps > 3) break;
        }
      }

      if (run >= minStemLen) {
        // Check for horizontal beams near stem tip
        let beamBands = 0;
        let inBand = false;
        const beamScanDist = Math.round(d * 1.3);
        const sideSpan = Math.max(6, Math.round(d * 1.1));

        for (let offset = 0; offset <= beamScanDist; offset++) {
          const by = tipY - chk.dir * offset;
          if (by < 0 || by >= height) break;

          let leftDark = 0;
          let rightDark = 0;
          for (let dx = 2; dx <= sideSpan; dx++) {
            if (x - dx >= 0 && cleaned[by * width + (x - dx)] === 1) leftDark++;
            if (x + dx < width && cleaned[by * width + (x + dx)] === 1) rightDark++;
          }
          const isBeamRow =
            leftDark >= sideSpan * 0.65 || rightDark >= sideSpan * 0.65;

          if (isBeamRow && !inBand) {
            beamBands++;
            inBand = true;
          } else if (!isBeamRow) {
            inBand = false;
          }
        }

        return { hasStem: true, beamCount: Math.min(2, beamBands) };
      }
    }
  }

  return { hasStem: false, beamCount: 0 };
}

function detectNotesFromCanvas(
  canvas: HTMLCanvasElement,
  options: PdfOmrOptions
): { blobs: DetectedBlob[]; staffCount: number; detectedGrandStaff: boolean } {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { blobs: [], staffCount: 0, detectedGrandStaff: false };

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height).data;
  const keyScale = buildDiatonicScaleForKey(options.keyFifths ?? 0);
  const staffMode: PdfStaffMode = options.staffMode ?? 'auto';

  // 1. Binary dark mask (1 = ink, 0 = paper)
  const dark = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < imgData.length; i += 4, p++) {
    const lum = imgData[i] * 0.299 + imgData[i + 1] * 0.587 + imgData[i + 2] * 0.114;
    if (lum < 180 && imgData[i + 3] > 100) {
      dark[p] = 1;
    }
  }

  // 2. Horizontal projection across middle 65% of page width
  const xStart = Math.floor(width * 0.18);
  const xEnd = Math.floor(width * 0.83);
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

  const lineCenters: number[] = [];
  let rIdx = 0;
  while (rIdx < candidateRows.length) {
    let end = rIdx;
    while (end + 1 < candidateRows.length && candidateRows[end + 1] - candidateRows[end] <= 2) {
      end++;
    }
    const thickness = candidateRows[end] - candidateRows[rIdx] + 1;
    if (thickness <= Math.max(5, Math.round(height * 0.005))) {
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

    const validSpacing = avg >= 6 && avg <= 48;
    const consistent =
      validSpacing &&
      Math.abs(d1 - avg) <= avg * 0.3 &&
      Math.abs(d2 - avg) <= avg * 0.3 &&
      Math.abs(d3 - avg) <= avg * 0.3 &&
      Math.abs(d4 - avg) <= avg * 0.3;

    if (consistent) {
      const lines = [
        lineCenters[i],
        lineCenters[i + 1],
        lineCenters[i + 2],
        lineCenters[i + 3],
        lineCenters[i + 4],
      ];
      const { leftX, rightX } = findStaffHorizontalBounds(dark, width, lines);
      staves.push({
        lines,
        spacing: avg,
        topY: lines[0],
        bottomY: lines[4],
        leftX,
        rightX,
        clef: 'treble',
        systemIndex: staves.length,
      });
      i += 5;
    } else {
      i += 1;
    }
  }

  if (staves.length === 0) {
    return { blobs: [], staffCount: 0, detectedGrandStaff: false };
  }

  // 4. Determine Grand Staff vs Single Treble Staff
  let detectedGrandStaff = false;
  let sysIdx = 0;
  let s = 0;
  while (s < staves.length) {
    staves[s].systemIndex = sysIdx;
    staves[s].clef = 'treble';

    if (s + 1 < staves.length && staffMode !== 'single-treble') {
      const gap = staves[s + 1].topY - staves[s].bottomY;
      const avgSpace = (staves[s].spacing + staves[s + 1].spacing) / 2;
      const connected =
        staffMode === 'grand-staff' ||
        (gap < avgSpace * 11 &&
          hasConnectingLeftBarline(dark, width, height, staves[s], staves[s + 1]));

      if (connected) {
        detectedGrandStaff = true;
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

  const systemBounds = new Map<number, { topY: number; bottomY: number }>();
  for (const st of staves) {
    const existing = systemBounds.get(st.systemIndex);
    if (!existing) {
      systemBounds.set(st.systemIndex, {
        topY: Math.max(0, st.topY - st.spacing * 2.0),
        bottomY: Math.min(height, st.bottomY + st.spacing * 2.0),
      });
    } else {
      existing.topY = Math.min(existing.topY, Math.max(0, st.topY - st.spacing * 2.0));
      existing.bottomY = Math.max(existing.bottomY, Math.min(height, st.bottomY + st.spacing * 2.0));
    }
  }

  // 5. Remove thin horizontal staff lines while keeping noteheads & stems intact
  const cleaned = new Uint8Array(dark);
  const maxStaffThickness = Math.max(2, Math.round(staves[0].spacing * 0.26));
  for (const st of staves) {
    for (const ly of st.lines) {
      const yCenter = Math.round(ly);
      for (let x = st.leftX; x <= st.rightX; x++) {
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

  // 6. Scan each staff for stem-verified noteheads
  const blobs: DetectedBlob[] = [];

  for (let stIdx = 0; stIdx < staves.length; stIdx++) {
    const st = staves[stIdx];
    const d = st.spacing;
    const rx = Math.max(3, Math.round(d * 0.54));
    const ry = Math.max(2, Math.round(d * 0.4));
    const winArea = (rx * 2 + 1) * (ry * 2 + 1);

    // Skip clef + key signature (+ time signature on first staff)
    const headerSkip = stIdx === 0 ? d * 6.8 : d * 4.0;
    const scanXStart = Math.min(st.rightX - rx - 2, Math.round(st.leftX + headerSkip));
    const scanXEnd = Math.max(scanXStart, Math.round(st.rightX - rx - 2));

    // Keep vertical range tight enough to avoid lyrics underneath
    const yMin = Math.max(ry + 2, Math.round(st.topY - d * 1.6));
    const yMax = Math.min(height - ry - 3, Math.round(st.bottomY + d * 1.6));
    const stepX = Math.max(2, Math.round(d * 0.25));
    const stepY = Math.max(1, Math.round(d * 0.2));

    const candidates: Array<{
      x: number;
      y: number;
      score: number;
      isHollow: boolean;
      beamCount: number;
    }> = [];

    for (let y = yMin; y <= yMax; y += stepY) {
      for (let x = scanXStart; x <= scanXEnd; x += stepX) {
        let sum = 0;
        let innerSum = 0;
        let innerArea = 0;
        const irx = Math.max(1, Math.floor(rx * 0.45));
        const iry = Math.max(1, Math.floor(ry * 0.45));

        for (let dy = -ry; dy <= ry; dy++) {
          const rowOff = (y + dy) * width;
          for (let dx = -rx; dx <= rx; dx++) {
            const val = cleaned[rowOff + x + dx];
            sum += val;
            if (Math.abs(dx) <= irx && Math.abs(dy) <= iry) {
              innerSum += val;
              innerArea++;
            }
          }
        }

        const density = sum / winArea;
        const innerDensity = innerArea > 0 ? innerSum / innerArea : 0;

        const isFilledHead = density >= 0.54 && density <= 0.96 && innerDensity >= 0.6;
        const isHollowHead =
          density >= 0.26 && density <= 0.56 && innerDensity <= 0.25 && sum >= 10;

        if (!isFilledHead && !isHollowHead) continue;

        // Reject continuous horizontal beams
        const farLeft = x - rx - Math.max(3, Math.round(d * 0.4));
        const farRight = x + rx + Math.max(3, Math.round(d * 0.4));
        if (
          farLeft >= 0 &&
          farRight < width &&
          cleaned[y * width + farLeft] === 1 &&
          cleaned[y * width + farRight] === 1
        ) {
          continue;
        }

        // Verify a real vertical stem (eliminates lyrics, rests, dots, barlines)
        const stemInfo = checkStemAndBeams(cleaned, width, height, x, y, rx, d);
        if (!stemInfo.hasStem) continue;

        candidates.push({
          x,
          y,
          score: isFilledHead ? density : density + 0.3,
          isHollow: isHollowHead,
          beamCount: isHollowHead ? 0 : stemInfo.beamCount,
        });
      }
    }

    // Non-maximum suppression
    candidates.sort((a, b) => b.score - a.score);
    const kept: Array<{ x: number; y: number }> = [];
    const minDx = d * 0.95;
    const minDy = d * 0.72;

    for (const c of candidates) {
      const overlaps = kept.some(
        (k) => Math.abs(k.x - c.x) < minDx && Math.abs(k.y - c.y) < minDy
      );
      if (!overlaps) {
        kept.push({ x: c.x, y: c.y });
        const bounds = systemBounds.get(st.systemIndex)!;
        const midi = mapStaffYToMidi(c.y, st, keyScale);
        blobs.push({
          x: c.x,
          y: c.y,
          midi,
          hand: st.clef === 'treble' ? 'right' : 'left',
          isHollow: c.isHollow,
          beamCount: c.beamCount,
          systemIndex: st.systemIndex,
          systemTopY: bounds.topY,
          systemBottomY: bounds.bottomY,
        });
      }
    }
  }

  return { blobs, staffCount: staves.length, detectedGrandStaff };
}

function buildScoreFromPages(
  pages: RenderedPage[],
  allPageBlobs: Array<{ pageIndex: number; width: number; height: number; blobs: DetectedBlob[] }>,
  totalStaves: number,
  detectedGrandStaff: boolean,
  title: string,
  format: 'pdf' | 'image'
): ParsedScore {
  const defaultBpm = 88;
  const beatSec = 60 / defaultBpm;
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

      const chords: Array<{ x: number; blobs: DetectedBlob[] }> = [];
      const chordTolPx = Math.max(12, pageData.width * 0.011);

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

      const gaps: number[] = [];
      for (let k = 1; k < chords.length; k++) {
        gaps.push(chords[k].x - chords[k - 1].x);
      }
      gaps.sort((a, b) => a - b);
      const medianGap = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 42;

      for (let k = 0; k < chords.length; k++) {
        const chord = chords[k];
        const primary = chord.blobs[0];

        // Estimate rhythmic beat value from hollow head + beam count
        let beats = 1.0;
        if (primary.isHollow) {
          beats = 2.0;
        } else if (primary.beamCount >= 2) {
          beats = 0.35;
        } else if (primary.beamCount === 1) {
          beats = 0.55;
        } else {
          beats = 0.95;
        }

        const nextGap = k + 1 < chords.length ? chords[k + 1].x - chord.x : medianGap;
        // Add small phrase pause if there's a large horizontal rest/bar gap
        const extraRestBeats =
          nextGap > medianGap * 2.1 ? Math.min(1.5, (nextGap / medianGap - 1.6) * 0.45) : 0;

        const noteDurSec = Math.max(0.18, beats * beatSec);
        const stepAdvanceSec = noteDurSec + extraRestBeats * beatSec;

        const notes: PlayableNote[] = chord.blobs.slice(0, 4).map((b) => ({
          midi: b.midi,
          durationSec: Math.max(0.18, noteDurSec * 1.08),
          velocity: b.hand === 'right' ? 0.8 : 0.62,
          hand: b.hand,
          noteName: midiToNoteName(b.midi),
        }));

        steps.push({
          stepIndex,
          timeSec: cumulativeSec,
          measureNumber: Math.floor(stepIndex / 4) + 1,
          bpm: defaultBpm,
          notes,
          visualPos: {
            pageIndex: pageData.pageIndex,
            xRatio: Math.max(0, Math.min(1, chord.x / pageData.width)),
            yTopRatio: Math.max(0, Math.min(1, primary.systemTopY / pageData.height)),
            yBottomRatio: Math.max(0, Math.min(1, primary.systemBottomY / pageData.height)),
          },
        });

        cumulativeSec += stepAdvanceSec;
        stepIndex += 1;
      }

      cumulativeSec += 0.2;
    }
  }

  let omrNotice: string;
  if (steps.length > 0) {
    const modeLabel = detectedGrandStaff ? '2 dòng Piano' : '1 dòng giai điệu (Khóa Sol)';
    omrNotice = `Đọc PDF/Ảnh (Beta — ${modeLabel}): nhận diện ${totalStaves} khuông, ${steps.length} nốt/cụm nốt. Hãy chọn đúng Hóa biểu (Giọng) ngay bên dưới nếu bài có dấu thăng/giáng. Để phát giống 100% bản gốc (dấu chấm dôi, liên 3, dấu lặng), hãy xuất file .musicxml hoặc .mid từ phần mềm chép nhạc.`;
  } else {
    omrNotice = `Đã mở hiển thị ${pages.length} trang PDF/Ảnh để bạn xem và tập cùng máy đếm nhịp. Không tự nhận diện được nốt từ ảnh này — hãy dùng file .musicxml, .mxl, .mid hoặc .abc để phát chuẩn 100%.`;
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

export async function parsePdfSheet(
  file: File,
  title: string,
  options: PdfOmrOptions = {}
): Promise<ParsedScore> {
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
  let anyGrandStaff = false;

  for (let p = 1; p <= maxPages; p++) {
    const page = await pdf.getPage(p);
    const baseViewport = page.getViewport({ scale: 1 });
    // High-res render (~1750px wide) so thin staff lines & stems are sharp
    const targetScale = Math.min(2.8, Math.max(1.8, 1750 / baseViewport.width));
    const viewport = page.getViewport({ scale: targetScale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport, canvas }).promise;

    const { blobs, staffCount, detectedGrandStaff } = detectNotesFromCanvas(canvas, options);
    totalStaves += staffCount;
    if (detectedGrandStaff) anyGrandStaff = true;

    pages.push({
      pageIndex: p - 1,
      dataUrl: canvas.toDataURL('image/jpeg', 0.82),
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

  return buildScoreFromPages(pages, allPageBlobs, totalStaves, anyGrandStaff, title, 'pdf');
}

export async function parseImageSheet(
  file: File,
  title: string,
  options: PdfOmrOptions = {}
): Promise<ParsedScore> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không thể đọc file hình ảnh này.'));
      el.src = objectUrl;
    });

    const scale = Math.min(1.5, 1700 / Math.max(1, img.naturalWidth));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Không thể khởi tạo canvas.');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const { blobs, staffCount, detectedGrandStaff } = detectNotesFromCanvas(canvas, options);
    const page: RenderedPage = {
      pageIndex: 0,
      dataUrl: canvas.toDataURL('image/jpeg', 0.86),
      width: canvas.width,
      height: canvas.height,
    };

    return buildScoreFromPages(
      [page],
      [{ pageIndex: 0, width: canvas.width, height: canvas.height, blobs }],
      staffCount,
      detectedGrandStaff,
      title,
      'image'
    );
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
