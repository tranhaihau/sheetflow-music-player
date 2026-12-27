import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { RenderedPage } from '../types/music';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const API_KEY_STORAGE = 'sheetflow_gemini_api_key';

export function getSavedGeminiApiKey(): string {
  try {
    return localStorage.getItem(API_KEY_STORAGE)?.trim() || '';
  } catch {
    return '';
  }
}

export function saveGeminiApiKey(key: string): void {
  try {
    const trimmed = key.trim();
    if (trimmed) {
      localStorage.setItem(API_KEY_STORAGE, trimmed);
    } else {
      localStorage.removeItem(API_KEY_STORAGE);
    }
  } catch {
    // Ignore storage errors
  }
}

export async function renderFileToPages(file: File, maxPages = 6): Promise<RenderedPage[]> {
  const ext = file.name.split('.').pop()?.toLowerCase() || '';

  if (ext === 'pdf') {
    const buffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
    const count = Math.min(pdf.numPages, maxPages);
    const pages: RenderedPage[] = [];

    for (let p = 1; p <= count; p++) {
      const page = await pdf.getPage(p);
      const baseVp = page.getViewport({ scale: 1 });
      const scale = Math.min(2.2, Math.max(1.5, 1500 / baseVp.width));
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;

      pages.push({
        pageIndex: p - 1,
        dataUrl: canvas.toDataURL('image/jpeg', 0.88),
        width: canvas.width,
        height: canvas.height,
      });
    }
    return pages;
  }

  // Image file
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không thể đọc file hình ảnh.'));
      el.src = objectUrl;
    });

    const scale = Math.min(1.4, 1500 / Math.max(1, img.naturalWidth));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Không thể khởi tạo canvas.');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    return [
      {
        pageIndex: 0,
        dataUrl: canvas.toDataURL('image/jpeg', 0.9),
        width: canvas.width,
        height: canvas.height,
      },
    ];
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const OMR_PROMPT = `You are an expert Optical Music Recognition (OMR) transcriber.
Convert the attached sheet music page image(s) into a single, 100% valid MusicXML 3.1 (<score-partwise version="3.1">) document.

STRICT RULES:
1. Output ONLY raw XML starting with <?xml version="1.0" encoding="UTF-8"?> and ending with </score-partwise>. Do NOT wrap in markdown code fences or add any explanation.
2. Read the exact title (<work-title>), composer (<creator type="composer">), clef (<sign>G</sign><line>2</line> or F/4), key signature (<fifths>: e.g. -1 for 1 flat Bb, +1 for 1 sharp F#, 0 for C), time signature (<beats>, <beat-type>), and tempo (<sound tempo="..."/>; default 85 for Vietnamese ballads if unmarked).
3. If the sheet is a single vocal/melody staff with lyrics underneath, transcribe it as a SINGLE staff (staves=1, Treble clef) — do NOT invent a bass staff. Ignore lyrics text when reading notes.
4. Use <divisions>12</divisions> per quarter note so all rhythms are exact integers:
   - whole = 48, dotted half = 36, half = 24, dotted quarter = 18, quarter = 12
   - dotted eighth = 9, eighth = 6, sixteenth = 3
   - quarter triplet = 8, eighth triplet = 4 (with <time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>)
5. Transcribe EVERY measure accurately in reading order from top-left to bottom-right across all pages:
   - Ensure the sum of <duration> in each measure matches the time signature (except pickup/anacrusis measure 1 if incomplete).
   - Include exact <pitch><step>, <alter> (remember key signature flats/sharps! e.g. in 1-flat F/Dm, every B is <step>B</step><alter>-1</alter> unless marked natural!), and <octave> (middle C = C4, treble bottom line = E4, top line = F5).
   - Include all rests (<rest/>), dotted notes (<dot/>), ties (<tie type="start"/> / <tie type="stop"/>), and accidentals.
6. Keep XML strictly well-formed (escape & as &amp;, close every tag cleanly).`;

function extractAndCleanXml(rawText: string): string {
  let cleaned = rawText.trim();

  // Strip markdown code fences if model included them
  const fenceMatch = cleaned.match(/```(?:xml|musicxml)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }

  const startIdx = cleaned.indexOf('<?xml');
  const scoreStart = cleaned.indexOf('<score-partwise');
  const cutStart = startIdx >= 0 ? startIdx : scoreStart;
  if (cutStart > 0) {
    cleaned = cleaned.slice(cutStart);
  }

  const endTag = '</score-partwise>';
  const endIdx = cleaned.lastIndexOf(endTag);
  if (endIdx >= 0) {
    cleaned = cleaned.slice(0, endIdx + endTag.length);
  }

  // Escape stray ampersands
  cleaned = cleaned.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g, '&amp;');

  if (!cleaned.includes('<score-partwise') || !cleaned.includes('<measure')) {
    throw new Error('AI không trả về dữ liệu MusicXML hợp lệ. Vui lòng thử lại với ảnh rõ nét hơn.');
  }

  // Validate XML syntax using browser DOMParser
  const parser = new DOMParser();
  const doc = parser.parseFromString(cleaned, 'application/xml');
  const parseError = doc.querySelector('parsererror');
  if (parseError) {
    throw new Error('Cấu trúc MusicXML AI tạo ra bị lỗi cú pháp. Vui lòng thử chuyển đổi lại.');
  }

  return cleaned;
}

async function callGeminiModel(
  model: string,
  apiKey: string,
  pages: RenderedPage[]
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const parts: Array<
    | { text: string }
    | { inline_data: { mime_type: string; data: string } }
  > = [{ text: OMR_PROMPT }];

  for (const pg of pages) {
    const base64Data = pg.dataUrl.split(',')[1] || '';
    if (base64Data) {
      parts.push({
        inline_data: {
          mime_type: 'image/jpeg',
          data: base64Data,
        },
      });
    }
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 32768,
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg =
      (errBody as { error?: { message?: string } })?.error?.message ||
      `HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };

  const text =
    data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('\n') || '';

  if (!text.trim()) {
    throw new Error('AI không trả về nội dung nào.');
  }

  return extractAndCleanXml(text);
}

export async function convertPagesToMusicXmlWithGemini(
  pages: RenderedPage[],
  apiKey: string,
  onStatus?: (msg: string) => void
): Promise<string> {
  const models = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  let lastErr: unknown = null;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      onStatus?.(
        `AI đang đọc ${pages.length} trang bản nhạc & chuyển sang MusicXML (${model})...`
      );
      return await callGeminiModel(model, apiKey, pages);
    } catch (err) {
      lastErr = err;
      const status = (err as { status?: number })?.status;
      // Don't retry on invalid API key (400/401/403)
      if (status === 400 || status === 401 || status === 403) {
        throw new Error(
          `API Key không hợp lệ hoặc bị từ chối (${(err as Error).message}). Hãy kiểm tra lại Gemini API Key.`
        );
      }
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error('Không thể chuyển đổi PDF sang MusicXML bằng AI.');
}
