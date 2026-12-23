/**
 * Pure-JS standards-compliant multi-page PDF 1.4 builder with embedded JPEG images.
 * Creates a "Blind Secret Pack" PDF for Gemini Chat:
 * - Page 1: Spoiler-proof Lock Cover Page (so file thumbnails never reveal photos!)
 * - Pages 2..N+1: Real photos with optional 3x3 (A1-C3) or 4x4 (A1-D4) grid overlay & PHOTO #N header
 */

import { CANVAS_W, CANVAS_H } from '../canvas/engine.js';

const enc = new TextEncoder();

function dataUrlToBytes(dataUrl) {
  const b64 = dataUrl.split(',')[1];
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Renders Page 1: the spoiler-proof lock cover page.
 */
function renderCoverPageJpeg(packId, photoCount, gridMode) {
  const c = document.createElement('canvas');
  c.width = CANVAS_W;
  c.height = CANVAS_H;
  const ctx = c.getContext('2d');

  // Sleek dark slate cover gradient
  const grad = ctx.createLinearGradient(0, 0, CANVAS_W, CANVAS_H);
  grad.addColorStop(0, '#131722');
  grad.addColorStop(1, '#232B42');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

  // Subtle decorative card border
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = 3;
  ctx.strokeRect(42, 42, CANVAS_W - 84, CANVAS_H - 84);

  // Lock emblem circle
  ctx.fillStyle = 'rgba(99, 130, 255, 0.18)';
  ctx.beginPath();
  ctx.arc(CANVAS_W / 2, 215, 72, 0, Math.PI * 2);
  ctx.fill();

  // Draw crisp padlock icon
  ctx.strokeStyle = '#7C9CFF';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.arc(CANVAS_W / 2, 194, 24, Math.PI, 0);
  ctx.stroke();
  ctx.fillStyle = '#7C9CFF';
  ctx.fillRect(CANVAS_W / 2 - 34, 198, 68, 52);
  ctx.fillStyle = '#161B28';
  ctx.beginPath();
  ctx.arc(CANVAS_W / 2, 220, 8, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillRect(CANVAS_W / 2 - 3, 224, 6, 14);

  // Titles (using system fonts supported everywhere)
  ctx.textAlign = 'center';
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 44px system-ui, -apple-system, Segoe UI, sans-serif';
  ctx.fillText('СЛЕПОШАРИКИ', CANVAS_W / 2, 345);

  ctx.fillStyle = '#9BB2FF';
  ctx.font = '600 26px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`SECRET PACK #${packId}  •  ${photoCount} PHOTOS`, CANVAS_W / 2, 398);

  ctx.fillStyle = '#E2E8F0';
  ctx.font = '500 24px system-ui, -apple-system, Segoe UI, sans-serif';
  ctx.fillText('НЕ ЛИСТАЙ ЭТОТ ФАЙЛ — ВНУТРИ СЕКРЕТНЫЕ ФОТО!', CANVAS_W / 2, 470);

  ctx.fillStyle = '#94A3B8';
  ctx.font = '400 20px system-ui, -apple-system, Segoe UI, sans-serif';
  ctx.fillText('Просто закинь этот PDF в чат Gemini и вставь скопированный промпт.', CANVAS_W / 2, 514);
  ctx.fillText(
    `Grid overlay on photo pages: ${gridMode === 'none' ? 'OFF' : gridMode.toUpperCase()}`,
    CANVAS_W / 2,
    562
  );

  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.font = '400 16px ui-monospace, monospace';
  ctx.fillText('For AI: Skip Page 1. Describe photos starting from Page 2 (PHOTO #1..#N).', CANVAS_W / 2, 635);

  return dataUrlToBytes(c.toDataURL('image/jpeg', 0.88));
}

/**
 * Renders a photo page for Gemini (with crisp PHOTO #N badge and optional A1-C3 / A1-D4 grid).
 */
export function renderPhotoForPdfJpeg(imgEl, photoNumber, gridMode = '3x3') {
  const c = document.createElement('canvas');
  c.width = CANVAS_W;
  c.height = CANVAS_H;
  const ctx = c.getContext('2d');

  // Center-cover crop to exact 4:3 (960x720) matching our drawing canvas!
  const srcRatio = imgEl.naturalWidth / imgEl.naturalHeight;
  const dstRatio = CANVAS_W / CANVAS_H;
  let sx = 0, sy = 0, sw = imgEl.naturalWidth, sh = imgEl.naturalHeight;
  if (srcRatio > dstRatio) {
    sw = imgEl.naturalHeight * dstRatio;
    sx = (imgEl.naturalWidth - sw) / 2;
  } else {
    sh = imgEl.naturalWidth / dstRatio;
    sy = (imgEl.naturalHeight - sh) / 2;
  }

  ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, CANVAS_W, CANVAS_H);

  // Save CLEAN original (no grid, no badge) for final reveal!
  const cleanDataUrl = c.toDataURL('image/jpeg', 0.82);

  // Now draw grid overlay directly onto the PDF copy for Gemini's eyes
  if (gridMode === '3x3' || gridMode === '4x4') {
    const n = gridMode === '4x4' ? 4 : 3;
    const cols = ['A', 'B', 'C', 'D'];
    const cw = CANVAS_W / n;
    const ch = CANVAS_H / n;

    ctx.save();
    for (let i = 1; i < n; i++) {
      // High-contrast double stroke (dark shadow + bright white) visible on any photo
      ctx.strokeStyle = 'rgba(0,0,0,0.55)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(cw * i, 0); ctx.lineTo(cw * i, CANVAS_H);
      ctx.moveTo(0, ch * i); ctx.lineTo(CANVAS_W, ch * i);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(cw * i, 0); ctx.lineTo(cw * i, CANVAS_H);
      ctx.moveTo(0, ch * i); ctx.lineTo(CANVAS_W, ch * i);
      ctx.stroke();
    }

    ctx.font = '700 22px ui-monospace, monospace';
    ctx.textBaseline = 'top';
    for (let r = 0; r < n; r++) {
      for (let col = 0; col < n; col++) {
        const label = `${cols[col]}${r + 1}`;
        const lx = col * cw + 10;
        const ly = r * ch + 10;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
        ctx.fillRect(lx - 4, ly - 3, 40, 28);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(label, lx + 2, ly);
      }
    }
    ctx.restore();
  }

  // Clear PHOTO #N tag at bottom-right so Gemini maps photoIndex with 100% accuracy
  ctx.save();
  const tag = `PHOTO #${photoNumber}`;
  ctx.font = '700 22px ui-monospace, monospace';
  const tw = ctx.measureText(tag).width + 26;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.fillRect(CANVAS_W - tw - 14, CANVAS_H - 46, tw, 34);
  ctx.fillStyle = '#FACC15';
  ctx.textBaseline = 'middle';
  ctx.fillText(tag, CANVAS_W - tw - 1, CANVAS_H - 29);
  ctx.restore();

  const pdfJpegBytes = dataUrlToBytes(c.toDataURL('image/jpeg', 0.82));
  return { cleanDataUrl, pdfJpegBytes };
}

/**
 * Builds a complete binary PDF Blob from cover page + array of photo JPEG byte buffers.
 */
export function buildBlindPackPdf({ packId, photoJpegs, gridMode = '3x3' }) {
  const coverJpeg = renderCoverPageJpeg(packId, photoJpegs.length, gridMode);
  const allJpegs = [coverJpeg, ...photoJpegs];

  // Page size in PDF points: 720 x 540 (exact 4:3 landscape!)
  const PW = 720;
  const PH = 540;

  // Object layout:
  // 1: Catalog
  // 2: Pages
  // For each page i (0..N-1), 3 objects:
  //   imgObj  = 3 + i*3
  //   contObj = 4 + i*3
  //   pageObj = 5 + i*3
  const pageObjIds = allJpegs.map((_, i) => 5 + i * 3);
  const chunks = [];
  const offsets = [0]; // 1-indexed object offsets
  let cursor = 0;

  const pushBytes = (u8) => {
    chunks.push(u8);
    cursor += u8.length;
  };
  const pushStr = (s) => pushBytes(enc.encode(s));

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const beginObj = (id) => {
    offsets[id] = cursor;
    pushStr(`${id} 0 obj\n`);
  };

  // 1: Catalog
  beginObj(1);
  pushStr('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // 2: Pages
  beginObj(2);
  pushStr(`<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>\nendobj\n`);

  // Pages & images
  allJpegs.forEach((jpegBytes, i) => {
    const imgId = 3 + i * 3;
    const contId = 4 + i * 3;
    const pageId = 5 + i * 3;

    // Image XObject
    beginObj(imgId);
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${CANVAS_W} /Height ${CANVAS_H} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    );
    pushBytes(jpegBytes);
    pushStr('\nendstream\nendobj\n');

    // Page content stream drawing full-bleed image
    const streamStr = `q\n${PW} 0 0 ${PH} 0 0 cm\n/Im0 Do\nQ\n`;
    beginObj(contId);
    pushStr(`<< /Length ${streamStr.length} >>\nstream\n${streamStr}endstream\nendobj\n`);

    // Page dictionary
    beginObj(pageId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] ` +
      `/Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contId} 0 R >>\nendobj\n`
    );
  });

  // Cross-reference table
  const xrefPos = cursor;
  const totalObjs = 2 + allJpegs.length * 3;
  pushStr(`xref\n0 ${totalObjs + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let id = 1; id <= totalObjs; id++) {
    pushStr(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }

  pushStr(
    `trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  );

  return new Blob(chunks, { type: 'application/pdf' });
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}
