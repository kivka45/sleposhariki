/**
 * Bulletproof parser for Gemini chat responses (Blind PDF packs, Blind SVG rounds,
 * exported JSON packs, or even plain numbered text fallback).
 */

export function decodeTitle(round) {
  // 1. Reversed string (e.g. "т.о.к" or "т о к" or "ток")
  if (typeof round.titleRev === 'string' && round.titleRev.trim()) {
    const raw = round.titleRev.trim();
    // If dot-separated characters like "т.о.к .й.и.ж.ы.р", remove dots cleanly
    const cleaned = raw.includes('.') ? raw.replace(/\./g, '') : raw;
    const reversed = Array.from(cleaned).reverse().join('').replace(/\s+/g, ' ').trim();
    if (reversed) return capitalizeFirst(reversed);
  }

  // 2. UTF-8 Base64
  if (typeof round.titleB64 === 'string' && round.titleB64.trim()) {
    try {
      const bin = atob(round.titleB64.trim());
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const decoded = new TextDecoder().decode(bytes).trim();
      if (decoded) return capitalizeFirst(decoded);
    } catch {}
  }

  // 3. Array of Unicode char codes
  if (Array.isArray(round.titleCodes) && round.titleCodes.length) {
    try {
      const decoded = String.fromCharCode(...round.titleCodes).trim();
      if (decoded) return capitalizeFirst(decoded);
    } catch {}
  }

  // 4. Direct title (already decoded in exported pack or fallback)
  if (typeof round.title === 'string' && round.title.trim()) {
    return capitalizeFirst(round.title.trim());
  }

  return 'Секретная картинка от Gemini';
}

function capitalizeFirst(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/**
 * Sanitizes inline SVG returned by Gemini and converts it into a safe Data URL.
 */
export function sanitizeSvgToDataUrl(svgStr) {
  if (typeof svgStr !== 'string') return null;
  const trimmed = svgStr.trim();
  const match = trimmed.match(/<svg[\s\S]*?<\/svg>/i);
  if (!match) return null;

  let safe = match[0]
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/href\s*=\s*(['"])https?:[\s\S]*?\1/gi, '');

  if (!/xmlns=/.test(safe)) {
    safe = safe.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/viewBox=/i.test(safe)) {
    safe = safe.replace('<svg', '<svg viewBox="0 0 960 720"');
  }

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(safe)}`;
}

function extractJsonBlock(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  // Prefer ```json ... ``` fenced block
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fence) candidates.push(fence[1].trim());

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    // Try strict parse first
    try {
      return JSON.parse(cand);
    } catch {
      // Try forgiving cleanup (trailing commas before } or ])
      try {
        const cleaned = cand
          .replace(/,\s*([}\]])/g, '$1')
          .replace(/[\u201C\u201D]/g, '"');
        return JSON.parse(cleaned);
      } catch {}
    }
  }
  return null;
}

function normalizeStep(step) {
  if (typeof step === 'string') {
    return { text: step.trim(), colors: [], parts: null };
  }
  const text = String(step?.text || step?.instruction || step?.step || '').trim();
  const colors = Array.isArray(step?.colors)
    ? step.colors.filter((c) => /^#[0-9a-fA-F]{3,8}$/.test(String(c).trim()))
    : [];
  const parts = Array.isArray(step?.parts) && step.parts.length >= 2
    ? step.parts.map((p) => String(p || '').trim()).filter(Boolean)
    : null;
  const out = { text, colors, parts };
  if (step?.bwText) out.bwText = String(step.bwText);
  if (Array.isArray(step?.bwParts)) out.bwParts = step.bwParts;
  // Preserve pre-generated VoiceStudio audio when importing a saved .json pack!
  if (step?.audio?.base64) {
    out.audio = { base64: step.audio.base64, mime: step.audio.mime || 'audio/mpeg' };
    if (step.audioText) out.audioText = step.audioText;
  }
  if (Array.isArray(step?.partAudios)) {
    out.partAudios = step.partAudios;
  }
  return out;
}

/**
 * Parses Gemini output into ready-to-play blind round objects!
 * Automatically links `pendingPdfPack` photos by `photoIndex` if present.
 */
export function parseGeminiResponse(rawText, pendingPdfPack = null) {
  const parsed = extractJsonBlock(rawText);

  if (parsed) {
    // Exported full pack format or Gemini rounds array
    const rawRounds = Array.isArray(parsed.rounds)
      ? parsed.rounds
      : Array.isArray(parsed)
        ? parsed
        : parsed.steps
          ? [parsed]
          : [];

    if (rawRounds.length === 0) {
      throw new Error('В JSON не найдены раунды или шаги ("rounds" / "steps").');
    }

    const photoMap = new Map();
    if (pendingPdfPack?.photos?.length) {
      pendingPdfPack.photos.forEach((p) => photoMap.set(Number(p.photoIndex), p));
    }

    const rounds = [];
    rawRounds.forEach((r, idx) => {
      const steps = (Array.isArray(r.steps) ? r.steps : [])
        .map(normalizeStep)
        .filter((s) => s.text.length > 0);
      if (steps.length === 0) return;

      const photoIdx = Number(r.photoIndex || idx + 1);
      const linkedPhoto = photoMap.get(photoIdx);
      const svgDataUrl = r.referenceSvg ? sanitizeSvgToDataUrl(r.referenceSvg) : null;
      const imageData = r.imageData || linkedPhoto?.cleanDataUrl || svgDataUrl || null;

      rounds.push({
        id: `gem_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
        title: decodeTitle(r),
        difficulty: ['easy', 'medium', 'hard'].includes(r.difficulty) ? r.difficulty : 'medium',
        colorMode: parsed.colorMode || r.colorMode || null,
        gridMode: parsed.gridMode || r.gridMode || null,
        source: linkedPhoto ? 'gemini-pdf' : svgDataUrl ? 'gemini-svg' : (r.imageData ? 'pack' : 'gemini-text'),
        imageData,
        steps,
      });
    });

    if (rounds.length === 0) {
      throw new Error('Не нашлось ни одного валидного шага рисования в ответе.');
    }

    return {
      packId: parsed.packId || pendingPdfPack?.packId || null,
      matchedPhotos: rounds.filter((r) => r.source === 'gemini-pdf').length,
      rounds,
    };
  }

  // Graceful fallback: plain numbered text lines ("1. ...", "Шаг 2: ...")
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const steps = [];
  for (const line of lines) {
    const m = line.match(/^(?:шаг\s*)?\d+[\).:\-]\s*(.+)$/i);
    if (m && m[1].trim().length > 4) {
      steps.push({ text: m[1].trim(), colors: [], parts: null });
    }
  }

  if (steps.length >= 2) {
    const linkedPhoto = pendingPdfPack?.photos?.[0] || null;
    return {
      packId: pendingPdfPack?.packId || null,
      matchedPhotos: linkedPhoto ? 1 : 0,
      rounds: [
        {
          id: `txt_${Date.now().toString(36)}`,
          title: 'Секретный раунд от Gemini',
          difficulty: 'medium',
          source: linkedPhoto ? 'gemini-pdf' : 'gemini-text',
          imageData: linkedPhoto?.cleanDataUrl || null,
          steps,
        },
      ],
    };
  }

  throw new Error('Не удалось распознать ответ Gemini. Убедитесь, что вы скопировали весь блок JSON целиком.');
}
