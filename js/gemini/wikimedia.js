/**
 * Blind real-photo collector for «Слепошарики».
 * Fetches random award-winning real photographs silently from Wikimedia Commons
 * Featured Pictures categories (1 fast API call = 40+ verified JPEGs, CORS=*, zero API keys!)
 * OR picks randomly from a user-selected local folder — NEVER displaying previews before Reveal!
 */

import { renderPhotoForPdfJpeg } from './pdf-builder.js';

export const PHOTO_CATEGORIES = [
  { id: 'all', label: 'Случайный микс' },
  { id: 'animals', label: 'Животные (коты, собаки, природа)' },
  { id: 'food', label: 'Еда и напитки' },
  { id: 'places', label: 'Замки, маяки и архитектура' },
  { id: 'transport', label: 'Корабли, самолёты и транспорт' },
  { id: 'nature', label: 'Цветы, грибы и объекты' },
];

// 100% verified high-yield Wikimedia Commons Featured / Quality JPEG categories
const CATEGORY_POOL = {
  animals: [
    'Category:Featured_pictures_of_cats',
    'Category:Featured_pictures_of_dogs',
  ],
  food: [
    'Category:Featured_pictures_of_food',
    'Category:Quality_images_of_food',
  ],
  places: [
    'Category:Featured_pictures_of_castles',
    'Category:Featured_pictures_of_lighthouses',
    'Category:Featured_pictures_of_architecture',
  ],
  transport: [
    'Category:Featured_pictures_of_ships',
    'Category:Featured_pictures_of_vehicles',
    'Category:Featured_pictures_of_aircraft',
  ],
  nature: [
    'Category:Featured_pictures_of_flowers',
    'Category:Featured_pictures_of_fungi',
    'Category:Quality_images_of_objects',
  ],
};

const BLOCKED_NAME_WORDS = [
  'diagram', 'map', 'chart', 'logo', 'icon', 'flag_of', 'coat_of_arms',
  'signature', 'stamp', 'poster', 'graph', 'plan', 'blueprint', 'text',
  'scan', 'newspaper', 'screenshot', 'collage', 'montage', 'dead_',
];

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function loadImageCors(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => reject(new Error('Image load timeout')), 14000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); reject(new Error('Image load failed')); };
    img.src = url;
  });
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Failed reading file')); };
    img.src = url;
  });
}

async function fetchCategoryCandidates(catTitle) {
  const params = new URLSearchParams({
    action: 'query',
    generator: 'categorymembers',
    gcmtitle: catTitle,
    gcmtype: 'file',
    gcmlimit: '45',
    prop: 'imageinfo',
    iiprop: 'url|mime|size',
    iiurlwidth: '960',
    format: 'json',
    origin: '*',
  });

  const resp = await fetch(`https://commons.wikimedia.org/w/api.php?${params.toString()}`);
  if (!resp.ok) throw new Error(`Wikimedia HTTP ${resp.status}`);
  const data = await resp.json();
  const pages = Object.values(data?.query?.pages || {});

  return pages.filter((p) => {
    const title = String(p.title || '').toLowerCase();
    if (BLOCKED_NAME_WORDS.some((w) => title.includes(w))) return false;
    const ii = p.imageinfo?.[0];
    if (!ii) return false;
    if (ii.mime !== 'image/jpeg' && ii.mime !== 'image/png') return false;
    if ((ii.width || 0) < 500 || (ii.height || 0) < 360) return false;
    const ratio = ii.width / ii.height;
    return ratio >= 0.75 && ratio <= 1.9 && Boolean(ii.thumburl || ii.url);
  });
}

/**
 * Silently fetches `count` random real photos from Wikimedia Commons Featured Pictures,
 * returns hidden cleanDataUrls (for Reveal) + pdfJpegs (for Gemini PDF).
 */
export async function fetchBlindWikimediaPack({
  count = 5,
  category = 'all',
  gridMode = '3x3',
  onProgress = () => {},
}) {
  const cats = category === 'all'
    ? shuffle(Object.values(CATEGORY_POOL).flat()).slice(0, 4)
    : shuffle(CATEGORY_POOL[category] || Object.values(CATEGORY_POOL).flat());

  onProgress(0, count, 'Загружаем список случайных фото из Wikimedia...');
  let pool = [];
  for (const cat of cats) {
    try {
      const items = await fetchCategoryCandidates(cat);
      pool.push(...items);
      if (pool.length >= count * 5) break;
    } catch {
      // Skip failing category cleanly
    }
  }

  pool = shuffle(pool);
  const photos = [];
  const usedTitles = new Set();

  for (const item of pool) {
    if (photos.length >= count) break;
    if (usedTitles.has(item.title)) continue;
    usedTitles.add(item.title);

    const ii = item.imageinfo[0];
    onProgress(photos.length, count, `Скачиваем фото вслепую (${photos.length + 1}/${count})...`);
    try {
      const img = await loadImageCors(ii.thumburl || ii.url);
      const idx = photos.length + 1;
      const { cleanDataUrl, pdfJpegBytes } = renderPhotoForPdfJpeg(img, idx, gridMode);
      photos.push({
        photoIndex: idx,
        cleanDataUrl,
        pdfJpegBytes,
        fallbackTitle: 'Секретное фото #' + idx,
      });
      onProgress(photos.length, count, `Спрятано фото ${photos.length} из ${count}`);
      // Gentle spacing to avoid rate limiting
      if (photos.length < count) await new Promise((r) => setTimeout(r, 250));
    } catch {
      // Skip any image that fails to load
    }
  }

  if (photos.length === 0) {
    throw new Error('Не удалось загрузить фото с Wikimedia Commons. Проверьте интернет или выберите папку фото с ПК.');
  }
  return photos;
}

/**
 * Picks `count` random images silently from a user-selected FileList (no thumbnails shown!).
 */
export async function buildBlindLocalFilesPack({
  files,
  count = 5,
  gridMode = '3x3',
  onProgress = () => {},
}) {
  const imageFiles = shuffle(
    Array.from(files || []).filter((f) => f.type?.startsWith('image/'))
  );
  if (imageFiles.length === 0) {
    throw new Error('В выбранных файлах не нашлось картинок');
  }

  const targetCount = Math.min(count, imageFiles.length);
  const photos = [];

  for (let i = 0; i < imageFiles.length && photos.length < targetCount; i++) {
    onProgress(photos.length, targetCount, `Обрабатываем файл вслепую ${photos.length + 1}/${targetCount}...`);
    try {
      const img = await loadImageFromFile(imageFiles[i]);
      const idx = photos.length + 1;
      const { cleanDataUrl, pdfJpegBytes } = renderPhotoForPdfJpeg(img, idx, gridMode);
      photos.push({
        photoIndex: idx,
        cleanDataUrl,
        pdfJpegBytes,
        fallbackTitle: 'Секретное фото #' + idx,
      });
    } catch {
      // Skip unreadable file
    }
  }

  if (photos.length === 0) {
    throw new Error('Не удалось прочитать выбранные картинки');
  }
  return photos;
}
