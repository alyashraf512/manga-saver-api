/**
 * Manga Saver backend - single-file build.
 * Express API that scrapes a manga chapter, optionally OCRs the speech bubbles,
 * translates them to Arabic and assembles a PDF.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');
const cheerio = require('cheerio');
const express = require('express');
const cors = require('cors');
const sharp = require('sharp');
const PDFDocument = require('pdfkit');
const Tesseract = require('tesseract.js');
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');
const { v4: uuidv4 } = require('uuid');

// The free instance has 0.1 CPU and 512 MB. sharp's thread pool costs memory
// per thread and buys nothing here, so keep it to one.
sharp.concurrency(1);
sharp.cache(false);

// ===================== scraper.js =====================

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const client = axios.create({
  timeout: 30000,
  maxRedirects: 5,
  decompress: true,
  maxContentLength: 80 * 1024 * 1024,
  headers: {
    'User-Agent': UA,
    'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
  }
});

const JUNK = /(logo|avatar|icon|favicon|sprite|banner|placeholder|loading|lazy-load|spinner|emoji|flag|advert|pixel|1x1|blank|spacer|button|arrow|next|prev|share|social|discord|patreon|telegram|facebook|twitter|brand|mascot)/i;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function withRetry(fn, tries = 3, label = '') {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = err && err.response && err.response.status;
      // Do not waste retries on hard client errors other than rate limits.
      if (code && code >= 400 && code < 500 && code !== 403 && code !== 408 && code !== 429) break;
      if (i < tries - 1) await sleep(1200 * (i + 1));
    }
  }
  const code = lastErr && lastErr.response && lastErr.response.status;
  throw new Error(`${label}فشل الجلب${code ? ' (HTTP ' + code + ')' : ''}: ${lastErr && lastErr.message}`);
}

async function fetchHtml(url) {
  const res = await withRetry(() => client.get(url, { responseType: 'text' }), 3, 'الصفحة ');
  return res.data;
}

async function fetchBinary(url, referer) {
  const headers = { Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' };
  if (referer) headers.Referer = referer;
  const res = await withRetry(
    () => client.get(url, { responseType: 'arraybuffer', headers, timeout: 45000 }),
    3,
    'الصورة '
  );
  return Buffer.from(res.data);
}

function normalizeUrl(raw, base) {
  if (!raw) return null;
  let u = String(raw).trim();
  if (!u || u.startsWith('data:') || u.startsWith('blob:')) return null;
  u = u.split(',')[0].trim().split(/\s+/)[0]; // srcset candidates
  try {
    const abs = new URL(u, base).href;
    if (!/^https?:\/\//i.test(abs)) return null;
    return abs;
  } catch {
    return null;
  }
}

function looksLikeImage(u) {
  return /\.(jpe?g|png|webp|gif|avif|bmp)(\?.*)?$/i.test(u) || /\/(image|img|page|chapter|viewer|media)\//i.test(u);
}

function isJunk(u) {
  return JUNK.test(u);
}

function collectFromDom($, base) {
  const urls = [];
  const push = (raw) => {
    const u = normalizeUrl(raw, base);
    if (!u || !looksLikeImage(u) || isJunk(u)) return;
    urls.push(u);
  };

  $('img').each((_, el) => {
    const $el = $(el);
    push($el.attr('data-src'));
    push($el.attr('data-original'));
    push($el.attr('data-lazy-src'));
    push($el.attr('data-url'));
    push($el.attr('data-image'));
    push($el.attr('data-srcset'));
    push($el.attr('srcset'));
    push($el.attr('src'));
  });

  $('picture source').each((_, el) => {
    push($(el).attr('data-srcset'));
    push($(el).attr('srcset'));
  });

  return urls;
}

function collectFromRawHtml(html, base) {
  const urls = [];
  const re = /(https?:\\?\/\\?\/[^"'\s<>()\\]+?\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s<>()\\]*)?)/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].replace(/\\\//g, '/');
    const u = normalizeUrl(raw, base);
    if (u && !isJunk(u)) urls.push(u);
  }
  return urls;
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const u of list) {
    const key = u.split('#')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(u);
  }
  return out;
}

let readerNote = null;

// Some readers put a JavaScript challenge in front of their HTML while leaving
// the page images on plain URLs. A reader proxy renders that page for us, so the
// app can still work without a browser of its own.
async function fetchViaReader(targetUrl) {
  const r = await axios.get('https://r.jina.ai/' + targetUrl, {
    timeout: 45000,
    headers: { 'User-Agent': UA, Accept: 'text/plain' },
    validateStatus: () => true,
  });
  if (r.status !== 200 || typeof r.data !== 'string') throw new Error('reader status ' + r.status);
  return r.data;
}

function imagesFromMarkdown(md) {
  const re = /https?:\/\/[^\s)"'<>\]]+\.(?:webp|jpe?g|png|gif)(?:\?[^\s)"'<>\]]*)?/gi;
  const found = md.match(re) || [];
  return dedupe(found.filter((u) => !/(logo|icon|avatar|banner|favicon)/i.test(u)));
}

function chapterLinksFromMarkdown(md, pageUrl) {
  try {
    const u = new URL(pageUrl);
    const path = u.pathname.replace(/\/$/, '');
    const esc = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('https?://' + u.host.replace(/\./g, '\\.') + esc + '/\\d+', 'g');
    return dedupe(md.match(re) || []);
  } catch {
    return [];
  }
}

async function extractViaReader(pageUrl) {
  const md = await fetchViaReader(pageUrl);
  const direct = imagesFromMarkdown(md);
  if (direct.length >= 2) return direct;

  // A manga landing page lists chapters instead of pages: take the newest one.
  const chapters = chapterLinksFromMarkdown(md, pageUrl);
  if (chapters.length) {
    const md2 = await fetchViaReader(chapters[0]);
    const imgs = imagesFromMarkdown(md2);
    if (imgs.length >= 2) {
      readerNote = 'نزّلنا أحدث فصل من صفحة المانجا: ' + chapters[0];
      return imgs;
    }
  }
  return [];
}

async function extractImageUrls(chapterUrl) {
  readerNote = null;
  let urls = [];
  try {
    const html = await fetchHtml(chapterUrl);
    const $ = cheerio.load(html);
    urls = dedupe(collectFromDom($, chapterUrl));
    if (urls.length < 2) {
      const raw = dedupe(collectFromRawHtml(html, chapterUrl));
      if (raw.length > urls.length) urls = raw;
    }
  } catch (e) {
    console.log('[scrape] direct fetch failed:', e.message);
  }

  if (urls.length < 2) {
    try {
      const viaReader = await extractViaReader(chapterUrl);
      if (viaReader.length >= 2) {
        console.log('[scrape] reader fallback used,', viaReader.length, 'images');
        return viaReader;
      }
    } catch (e) {
      console.log('[scrape] reader fallback failed:', e.message);
    }
  }

  // Some readers keep a single "pages" JSON array; prefer the longest consistent run.
  if (urls.length === 0) {
    throw new Error(
      'لم أجد صور الفصل في هذه الصفحة. الموقع قد يحمي محتواه أو يعرض الصور عبر جافاسكربت فقط.'
    );
  }

  return urls;
}



// ===================== translate.js =====================

const cache = new Map();
const MAX_CACHE = 4000;

const stats = { ok: 0, failed: 0 };

function normalize(text) {
  return String(text || '')
    .replace(/[|_~\\^`<>{}[\]]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s.,!?'"’-]/gu, ' ')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .split(' ')
    .filter((tok) => {
      const l = (tok.match(/[\p{L}\p{N}]/gu) || []).length;
      if (l === 0) return false;
      if (tok.length === 1 && !/[IiAa]/.test(tok) && !/\p{N}/u.test(tok)) return false;
      return true;
    })
    .join(' ')
    .replace(/[\u2018\u2019]/g, "'")
    .trim();
}

async function viaGtx(text) {
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=' +
    encodeURIComponent(text);
  const { data } = await axios.get(url, { timeout: 15000, headers: { 'User-Agent': UA } });
  const parts = Array.isArray(data) && Array.isArray(data[0]) ? data[0] : [];
  const out = parts.map((p) => (Array.isArray(p) ? p[0] : '')).join('').trim();
  if (!out) throw new Error('empty');
  return out;
}

async function viaDictChrome(text) {
  const url =
    'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=ar&q=' +
    encodeURIComponent(text);
  const { data } = await axios.get(url, { timeout: 15000, headers: { 'User-Agent': UA } });
  const out = Array.isArray(data) ? data.map((p) => (Array.isArray(p) ? p[0] : p)).join(' ') : '';
  if (!out || typeof out !== 'string') throw new Error('empty');
  return out.trim();
}

async function viaMyMemory(text) {
  const url =
    'https://api.mymemory.translated.net/get?q=' +
    encodeURIComponent(text) +
    '&langpair=' + encodeURIComponent(sourceLangPair());
  const { data } = await axios.get(url, { timeout: 12000, headers: { 'User-Agent': UA } });
  const out = data && data.responseData && data.responseData.translatedText;
  if (!out || typeof out !== 'string') throw new Error('empty');
  if (/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(out)) throw new Error('quota');
  return out.trim();
}

async function viaDeepL(text) {
  const key = (process.env.DEEPL_API_KEY || '').trim();
  if (!key) throw new Error('no key');
  const host = key.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
  const r = await axios.post(
    host + '/v2/translate',
    { text: [text], target_lang: 'AR' },
    { timeout: 15000, headers: { Authorization: 'DeepL-Auth-Key ' + key, 'Content-Type': 'application/json' }, validateStatus: () => true }
  );
  if (r.status !== 200) throw new Error('status ' + r.status);
  const t = r.data && r.data.translations && r.data.translations[0];
  if (!t || !t.text) throw new Error('empty');
  return t.text.trim();
}

let SOURCE_LANG = 'en';
function sourceLangPair() {
  return SOURCE_LANG + '|ar';
}

// Which providers answer from this host is not something to guess: the free
// instance runs on a datacenter IP, and Google's endpoint refuses some of them.
// Probe once, log it, and only use the ones that replied.
let workingProviders = null;
async function pickProviders() {
  if (workingProviders) return workingProviders;
  const candidates = [['deepl', viaDeepL], ['gtx', viaGtx], ['dict-chrome', viaDictChrome], ['mymemory', viaMyMemory]];
  const ok = [];
  for (const [name, fn] of candidates) {
    try {
      const out = await fn('hello world');
      if (out) {
        ok.push(fn);
        console.log('[translate] provider ok:', name);
      }
    } catch (e) {
      console.log('[translate] provider failed:', name, e && e.message);
    }
  }
  workingProviders = ok.length ? ok : candidates.map((c) => c[1]);
  if (!ok.length) console.log('[translate] no provider answered the probe; will still try all');
  return workingProviders;
}

/**
 * Returns the Arabic translation, or '' when translation is impossible.
 * Never returns the source text, so a failed bubble keeps the original art.
 */
async function translateToArabic(text) {
  const clean = normalize(text);
  if (!clean || clean.length < 2) return '';
  if (!/[\p{L}]/u.test(clean)) return '';
  if (/^[\p{Script=Arabic}\s\p{P}\p{N}]+$/u.test(clean)) return ''; // already Arabic

  if (cache.has(clean)) return cache.get(clean);

  const providers = await pickProviders();
  for (const provider of providers) {
    for (let attempt = 0; attempt < 1; attempt++) {
      try {
        const out = await provider(clean);
        if (out) {
          if (cache.size > MAX_CACHE) cache.clear();
          cache.set(clean, out);
          stats.ok++;
          return out;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 400 + attempt * 800));
      }
    }
  }
  stats.failed++;
  return '';
}

function translationStats() {
  return { ...stats };
}



// ===================== bubbles.js =====================

/**
 * Finds candidate speech-bubble regions on a manga page.
 * Bright, enclosed blobs are white bubbles; dark solid blobs are black bubbles.
 * Works on a downscaled grayscale copy and maps boxes back to full resolution.
 */
function labelComponents(mask, W, H) {
  const labels = new Int32Array(W * H).fill(-1);
  const stack = new Int32Array(W * H);
  const comps = [];
  let id = 0;

  for (let start = 0; start < W * H; start++) {
    if (!mask[start] || labels[start] !== -1) continue;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = id;
    let area = 0;
    let minx = W;
    let miny = H;
    let maxx = 0;
    let maxy = 0;

    while (sp > 0) {
      const p = stack[--sp];
      const x = p % W;
      const y = (p - x) / W;
      area++;
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;

      if (x > 0 && mask[p - 1] && labels[p - 1] === -1) {
        labels[p - 1] = id;
        stack[sp++] = p - 1;
      }
      if (x < W - 1 && mask[p + 1] && labels[p + 1] === -1) {
        labels[p + 1] = id;
        stack[sp++] = p + 1;
      }
      if (y > 0 && mask[p - W] && labels[p - W] === -1) {
        labels[p - W] = id;
        stack[sp++] = p - W;
      }
      if (y < H - 1 && mask[p + W] && labels[p + W] === -1) {
        labels[p + W] = id;
        stack[sp++] = p + W;
      }
    }

    comps.push({ area, minx, miny, maxx, maxy });
    id++;
  }
  return comps;
}

function iou(a, b) {
  const x0 = Math.max(a.left, b.left);
  const y0 = Math.max(a.top, b.top);
  const x1 = Math.min(a.left + a.width, b.left + b.width);
  const y1 = Math.min(a.top + a.height, b.top + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  return inter / (a.width * a.height + b.width * b.height - inter);
}

/**
 * Grows a text box to the white region that surrounds it, so an open speech
 * bubble is whited out completely instead of leaving text around the overlay.
 */
async function expandToWhiteRegion(imageBuffer, meta, bbox) {
  const targetW = 900;
  const scale = Math.min(1, targetW / meta.width);
  const W = Math.max(50, Math.round(meta.width * scale));
  const H = Math.max(50, Math.round(meta.height * scale));

  const { data } = await sharp(imageBuffer).greyscale().resize(W, H, { fit: 'fill' }).raw().toBuffer();
  const bright = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) bright[i] = data[i] > 208 ? 1 : 0;

  const cx = Math.round(((bbox.x0 + bbox.x1) / 2) * scale);
  const cy = Math.round(((bbox.y0 + bbox.y1) / 2) * scale);
  if (cx < 0 || cy < 0 || cx >= W || cy >= H) return null;
  const startIdx = cy * W + cx;
  if (!bright[startIdx]) return null;

  const labels = new Int32Array(W * H).fill(-1);
  const stack = new Int32Array(W * H);
  let sp = 0;
  stack[sp++] = startIdx;
  labels[startIdx] = 1;
  let area = 0;
  let minx = W;
  let miny = H;
  let maxx = 0;
  let maxy = 0;

  while (sp > 0) {
    const p = stack[--sp];
    const x = p % W;
    const y = (p - x) / W;
    area++;
    if (x < minx) minx = x;
    if (x > maxx) maxx = x;
    if (y < miny) miny = y;
    if (y > maxy) maxy = y;
    if (area > W * H * 0.25) return null;

    if (x > 0 && bright[p - 1] && labels[p - 1] === -1) {
      labels[p - 1] = 1;
      stack[sp++] = p - 1;
    }
    if (x < W - 1 && bright[p + 1] && labels[p + 1] === -1) {
      labels[p + 1] = 1;
      stack[sp++] = p + 1;
    }
    if (y > 0 && bright[p - W] && labels[p - W] === -1) {
      labels[p - W] = 1;
      stack[sp++] = p - W;
    }
    if (y < H - 1 && bright[p + W] && labels[p + W] === -1) {
      labels[p + W] = 1;
      stack[sp++] = p + W;
    }
  }

  const bw = maxx - minx + 1;
  const bh = maxy - miny + 1;
  const fill = area / (bw * bh);
  if (fill < 0.45) return null;

  return {
    x0: Math.round(minx / scale),
    y0: Math.round(miny / scale),
    x1: Math.round(maxx / scale),
    y1: Math.round(maxy / scale)
  };
}

async function detectBubbles(imageBuffer, meta) {
  const targetW = 900;
  const scale = Math.min(1, targetW / meta.width);
  const W = Math.max(50, Math.round(meta.width * scale));
  const H = Math.max(50, Math.round(meta.height * scale));

  const { data } = await sharp(imageBuffer)
    .greyscale()
    .resize(W, H, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const bright = new Uint8Array(W * H);
  const dark = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const v = data[i];
    bright[i] = v > 208 ? 1 : 0;
    dark[i] = v < 60 ? 1 : 0;
  }

  const pageArea = W * H;
  const boxes = [];

  for (const [mask, kind] of [
    [bright, 'light'],
    [dark, 'dark']
  ]) {
    const comps = labelComponents(mask, W, H);
    for (const c of comps) {
      const bw = c.maxx - c.minx + 1;
      const bh = c.maxy - c.miny + 1;
      const bboxArea = bw * bh;
      if (bboxArea <= 0) continue;
      const fill = c.area / bboxArea;
      const areaRatio = c.area / pageArea;
      const aspect = bw / bh;

      if (bw < 30 || bh < 22) continue;
      if (areaRatio < 0.0012 || areaRatio > 0.14) continue;
      if (aspect < 0.35 || aspect > 5) continue;
      if (kind === 'light' && fill < 0.42) continue;
      if (kind === 'dark' && fill < 0.62) continue;
      // Bubbles are rarely taller than 45% of the page.
      if (bh > H * 0.5) continue;

      boxes.push({
        left: Math.round(c.minx / scale),
        top: Math.round(c.miny / scale),
        width: Math.round(bw / scale),
        height: Math.round(bh / scale),
        kind,
        score: fill * Math.min(1, areaRatio * 12)
      });
    }
  }

  // Drop boxes that mostly sit inside a bigger one, keep the outer bubble.
  boxes.sort((a, b) => b.width * b.height - a.width * a.height);
  const kept = [];
  for (const box of boxes) {
    if (kept.some((k) => iou(k, box) > 0.55)) continue;
    kept.push(box);
  }

  return kept.sort((a, b) => a.top - b.top || a.left - b.left);
}



// ===================== ocr.js =====================

const workers = new Map();

async function getWorker(lang) {
  if (workers.has(lang)) return workers.get(lang);
  const promise = Tesseract.createWorker(lang, 1, {
    cachePath: path.join(os.tmpdir(), 'tessdata'),
    logger: () => {}
  });
  workers.set(lang, promise);
  return promise;
}

function letters(text) {
  const m = String(text || '').match(/[\p{L}\p{N}]/gu);
  return m ? m.length : 0;
}

function looksLikeWords(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  const l = letters(t);
  if (l < 2) return false;
  const total = t.replace(/\s+/g, '').length || 1;
  return l / total >= 0.55;
}

function clean(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function overlapOcr(a, b) {
  const x0 = Math.max(a.x0, b.x0);
  const y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1);
  const y1 = Math.min(a.y1, b.y1);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  return inter / areaA;
}

async function cropOcr(sharp, imageBuffer, meta, box, worker, psm) {
  const pad = 5;
  const left = Math.max(0, box.left - pad);
  const top = Math.max(0, box.top - pad);
  const width = Math.min(meta.width - left, box.width + pad * 2);
  const height = Math.min(meta.height - top, box.height + pad * 2);
  if (width < 12 || height < 10) return null;

  let pipe = sharp(imageBuffer).extract({ left, top, width, height });
  const scale = Math.min(3, Math.max(1, 700 / Math.max(width, 1)));
  if (scale > 1.15) {
    pipe = pipe.resize(Math.round(width * scale), Math.round(height * scale), {
      kernel: 'lanczos3'
    });
  }
  let buf = await pipe.greyscale().normalise().png().toBuffer();
  if (box.kind === 'dark') buf = await sharp(buf).negate({ alpha: false }).png().toBuffer();

  await worker.setParameters({ tessedit_pageseg_mode: psm });
  const { data } = await worker.recognize(buf);
  const text = clean(data.text);
  const confidence = data.confidence || 0;
  if (!looksLikeWords(text) || confidence < 45) return null;
  return { text, confidence };
}

/**
 * Second pass: full-page sparse OCR. Catches speech bubbles whose white area
 * merges with the page background and therefore never becomes its own blob.
 */
async function sparsePass(sharp, imageBuffer, meta, worker) {
  await worker.setParameters({ tessedit_pageseg_mode: '11' });
  const { data } = await worker.recognize(imageBuffer);
  const lines = (data.lines || []).filter(
    (l) =>
      (l.confidence || 0) >= 70 &&
      looksLikeWords(l.text) &&
      letters(l.text) >= 4 &&
      l.bbox &&
      l.bbox.x1 > l.bbox.x0
  );

  const groups = [];
  for (const line of lines) {
    const b = line.bbox;
    const height = b.y1 - b.y0;
    const g = groups.find(
      (grp) =>
        b.y0 > grp.bbox.y0 - height * 0.6 &&
        b.y0 < grp.bbox.y1 + height * 1.1 &&
        b.x0 < grp.bbox.x1 + grp.width * 0.4 &&
        b.x1 > grp.bbox.x0 - grp.width * 0.4
    );
    if (g) {
      g.bbox.x0 = Math.min(g.bbox.x0, b.x0);
      g.bbox.y0 = Math.min(g.bbox.y0, b.y0);
      g.bbox.x1 = Math.max(g.bbox.x1, b.x1);
      g.bbox.y1 = Math.max(g.bbox.y1, b.y1);
      g.width = g.bbox.x1 - g.bbox.x0;
      g.text = g.text + ' ' + clean(line.text);
    } else {
      groups.push({
        text: clean(line.text),
        bbox: { ...b },
        width: b.x1 - b.x0,
        kind: 'light'
      });
    }
  }

  const pageArea = meta.width * meta.height;
  return groups
    .map((g) => ({
      text: clean(g.text),
      bbox: g.bbox,
      kind: g.kind,
      source: 'sparse'
    }))
    .filter((g) => {
      const w = g.bbox.x1 - g.bbox.x0;
      const h = g.bbox.y1 - g.bbox.y0;
      if (letters(g.text) < 6) return false;
      if (w < 40 || h < 14) return false;
      return (w * h) / pageArea < 0.3;
    });
}

/**
 * Returns the text bubbles found on one page, with boxes in page pixels.
 */
async function recognizeBubbles(imageBuffer, lang, sharp, meta) {
  const worker = await getWorker(lang || 'eng');
  const boxes = await detectBubbles(imageBuffer, meta);

  const found = [];
  for (const box of boxes) {
    try {
      let hit = await cropOcr(sharp, imageBuffer, meta, box, worker, '6');
      if (!hit || hit.confidence < 55) {
        const retry = await cropOcr(sharp, imageBuffer, meta, box, worker, '3');
        if (retry && (!hit || retry.confidence > hit.confidence)) hit = retry;
      }
      if (!hit) continue;
      found.push({
        text: hit.text,
        bbox: {
          x0: box.left,
          y0: box.top,
          x1: box.left + box.width,
          y1: box.top + box.height
        },
        kind: box.kind,
        source: 'blob',
        confidence: hit.confidence
      });
    } catch {
      /* skip this box */
    }
  }

  let sparse = [];
  try {
    sparse = await sparsePass(sharp, imageBuffer, meta, worker);
  } catch {
    sparse = [];
  }

  for (const g of sparse) {
    const cx = (g.bbox.x0 + g.bbox.x1) / 2;
    const cy = (g.bbox.y0 + g.bbox.y1) / 2;
    const alreadyCovered = found.some(
      (f) => cx > f.bbox.x0 && cx < f.bbox.x1 && cy > f.bbox.y0 && cy < f.bbox.y1
    );
    if (alreadyCovered) continue;

    let bbox = g.bbox;
    try {
      const grown = await expandToWhiteRegion(imageBuffer, meta, bbox);
      if (grown) bbox = grown;
    } catch {
      /* keep the tight box */
    }
    if (found.some((f) => overlapOcr(f.bbox, bbox) > 0.25)) continue;
    found.push({ ...g, bbox, confidence: 70 });
  }

  return found.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
}

async function shutdownWorkers() {
  for (const [, p] of workers) {
    try {
      const w = await p;
      await w.terminate();
    } catch {
      /* ignore */
    }
  }
  workers.clear();
}



// ===================== render.js =====================

const FONT_NAME = 'MangaArabic';
const FONT_URLS = [
  'https://raw.githubusercontent.com/google/fonts/main/ofl/notonaskharabic/NotoNaskhArabic%5Bwght%5D.ttf',
  'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/notonaskharabic/NotoNaskhArabic%5Bwght%5D.ttf'
];

let fontReady = null;

// Registers the Arabic font once: bundled copy, cached copy, download, or a
// system font as the last resort.
function ensureFont() {
  if (fontReady) return fontReady;
  fontReady = (async () => {
    const candidates = [
      path.join(__dirname, 'NotoNaskhArabic-Regular.ttf'),
      path.join(__dirname, 'NotoNaskhArabic-Regular.ttf'),
      path.join(os.tmpdir(), 'NotoNaskhArabic-Regular.ttf')
    ];
    for (const p of candidates) {
      if (!fs.existsSync(p)) continue;
      try {
        GlobalFonts.registerFromPath(p, FONT_NAME);
        return true;
      } catch (e) {
        console.error('تعذر تحميل الخط من', p, e.message);
      }
    }
    for (const url of FONT_URLS) {
      try {
        const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
        const target = path.join(os.tmpdir(), 'NotoNaskhArabic-Regular.ttf');
        fs.writeFileSync(target, Buffer.from(res.data));
        GlobalFonts.registerFromPath(target, FONT_NAME);
        return true;
      } catch (e) {
        console.error('تعذر تنزيل الخط العربي:', e.message);
      }
    }
    try {
      GlobalFonts.registerFromPath('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', FONT_NAME);
    } catch (e) {
      console.error('لا يوجد خط عربي متاح:', e.message);
    }
    return false;
  })();
  return fontReady;
}

function clampBox(bbox, meta) {
  const pad = 8;
  const x0 = Math.max(0, Math.floor(bbox.x0) - pad);
  const y0 = Math.max(0, Math.floor(bbox.y0) - pad);
  const x1 = Math.min(meta.width, Math.ceil(bbox.x1) + pad);
  const y1 = Math.min(meta.height, Math.ceil(bbox.y1) + pad);
  return {
    left: x0,
    top: y0,
    width: Math.max(24, x1 - x0),
    height: Math.max(20, y1 - y0)
  };
}

function wrapText(ctx, text, maxWidth) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? current + ' ' + word : word;
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
    // Break words that are wider than the bubble on their own.
    while (ctx.measureText(current).width > maxWidth && current.length > 1) {
      let cut = current.length - 1;
      while (cut > 1 && ctx.measureText(current.slice(0, cut)).width > maxWidth) cut--;
      lines.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

function roundedRect(ctx, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(radius, 0);
  ctx.lineTo(w - radius, 0);
  ctx.quadraticCurveTo(w, 0, w, radius);
  ctx.lineTo(w, h - radius);
  ctx.quadraticCurveTo(w, h, w - radius, h);
  ctx.lineTo(radius, h);
  ctx.quadraticCurveTo(0, h, 0, h - radius);
  ctx.lineTo(0, radius);
  ctx.quadraticCurveTo(0, 0, radius, 0);
  ctx.closePath();
}

function renderBubble(text, width, height, dark) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = dark ? '#0d0d0d' : '#ffffff';
  roundedRect(ctx, width, height, Math.min(16, Math.round(height / 3)));
  ctx.fill();

  ctx.fillStyle = dark ? '#ffffff' : '#111111';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.direction = 'rtl';

  const padX = Math.max(4, Math.round(width * 0.06));
  const maxWidth = Math.max(20, width - padX * 2);
  const maxHeight = Math.max(14, height - 8);

  let size = Math.round(Math.sqrt((maxWidth * maxHeight) / Math.max(text.length, 1)) * 1.05);
  size = Math.max(10, Math.min(30, size));

  let lines = [];
  let lineHeight = 0;
  for (let i = 0; i < 10; i++) {
    ctx.font = `${size}px ${FONT_NAME}`;
    lines = wrapText(ctx, text, maxWidth);
    lineHeight = Math.round(size * 1.22);
    if (lines.length * lineHeight <= maxHeight) break;
    if (size <= 8) break;
    size = Math.max(8, Math.round(size * 0.88));
  }

  const maxLines = Math.max(1, Math.floor(maxHeight / lineHeight));
  if (lines.length > maxLines) lines = lines.slice(0, maxLines);

  const blockHeight = lines.length * lineHeight;
  let y = Math.round(height / 2 - blockHeight / 2 + lineHeight / 2);
  for (const line of lines) {
    ctx.fillText(line, Math.round(width / 2), y);
    y += lineHeight;
  }

  return canvas.toBuffer('image/png');
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

/**
 * Translates one page: find bubbles -> translate -> white out -> draw Arabic.
 */
async function translatePage(imageBuffer, lang, counters) {
  await ensureFont();
  // Every buffer downstream (sharp raw, the OCR image, each bubble crop, the
  // canvas overlay) scales with the page size, and 19 full scans in a row is
  // what pushes the 512 MB free instance over. Bound the page first.
  imageBuffer = await sharp(imageBuffer)
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer();
  const meta = await sharp(imageBuffer).metadata();
  const bubbles = await recognizeBubbles(imageBuffer, lang, sharp, meta);
  if (!bubbles.length) return sharp(imageBuffer).jpeg({ quality: 88 }).toBuffer();

  const arabic = await mapLimit(bubbles, 5, async (bubble) => translateToArabic(bubble.text));

  const composites = [];

  for (let i = 0; i < bubbles.length; i++) {
    const bubble = bubbles[i];
    const text = arabic[i];
    if (!text) {
      if (counters) counters.skipped++;
      continue;
    }

    const box = clampBox(bubble.bbox, meta);
    const dark = bubble.kind === 'dark';
    let overlay;
    try {
      overlay = renderBubble(text, box.width, box.height, dark);
    } catch (e) {
      if (counters) counters.skipped++;
      continue;
    }

    composites.push({ input: overlay, left: box.left, top: box.top });
    if (counters) counters.translated++;
  }

  let pipeline = sharp(imageBuffer);
  if (composites.length) pipeline = pipeline.composite(composites);
  const out = await pipeline.jpeg({ quality: 88 }).toBuffer();
  // Free the OCR engine and image cache between pages: the free tier only has
  // 512 MB, and holding the worker between pages is what pushed it over.
  await shutdownWorkers().catch(() => {});
  sharp.cache(false);
  return out;
}



// ===================== pdf.js =====================

function buildPdf(imageBuffers, outputPath, title) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false, compress: true });
    const stream = fs.createWriteStream(outputPath);
    doc.pipe(stream);

    if (title) doc.info.Title = title;
    doc.info.Creator = 'Manga Saver';

    let pages = 0;
    for (const imgBuf of imageBuffers) {
      try {
        const img = doc.openImage(imgBuf);
        doc.addPage({ size: [img.width, img.height], margin: 0 });
        doc.image(img, 0, 0, { width: img.width, height: img.height });
        pages++;
      } catch (e) {
        console.error('تخطي صفحة تالفة أثناء التجميع:', e.message);
      }
    }

    if (pages === 0) {
      doc.end();
      stream.on('finish', () => reject(new Error('لم أستطع تجميع أي صفحة في الملف')));
      return;
    }

    doc.end();
    stream.on('finish', () => resolve(pages));
    stream.on('error', reject);
  });
}



// ===================== worker.js =====================



const OUTPUT_DIR = process.env.OUTPUT_DIR || path.join(__dirname, 'output');
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const MAX_CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || 2));
const MAX_PAGES = Math.max(1, Number(process.env.MAX_PAGES || 120));
const KEEP_MS = 6 * 60 * 60 * 1000;

const jobs = new Map();
const queue = [];
let activeWorkers = 0;

function publicJob(job) {
  return {
    id: job.id,
    url: job.url,
    title: job.title,
    translate: job.translate,
    ocrLang: job.ocrLang,
    status: job.status,
    stageText: job.stageText,
    progress: job.progress,
    page: job.page,
    pages: job.pages,
    downloadUrl: job.downloadUrl,
    error: job.error || null,
    warning: job.warning || null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || null
  };
}

function slugFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1] || 'chapter';
    const clean = decodeURIComponent(last)
      .replace(/\.(html?|php)$/i, '')
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return (clean || 'chapter').slice(0, 60);
  } catch {
    return 'chapter';
  }
}

async function executeJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;

  const counters = { translated: 0, skipped: 0 };

  try {
    job.status = 'scraping';
    job.stageText = 'جاري قراءة صفحة الفصل...';
    job.progress = 5;

    SOURCE_LANG = { eng: 'en', jpn: 'ja', kor: 'ko', chi_sim: 'zh-CN' }[job.ocrLang] || 'en';

    const imageUrls = await extractImageUrls(job.url);
    if (readerNote) job.warning = readerNote;
    if (imageUrls.length > MAX_PAGES) imageUrls.length = MAX_PAGES;

    const total = imageUrls.length;
    job.pages = total;
    job.progress = 12;

    const processed = [];
    for (let i = 0; i < total; i++) {
      job.page = i + 1;

      const buffer = await fetchBinary(imageUrls[i], job.url);

      if (job.translate) {
        job.status = 'translating';
        job.stageText = `جاري ترجمة صفحة ${i + 1} من ${total}...`;
        const out = await translatePage(buffer, job.ocrLang, counters);
        processed.push(out);
      } else {
        job.status = 'downloading';
        job.stageText = `جاري تنزيل صفحة ${i + 1} من ${total}...`;
        processed.push(await sharp(buffer).rotate().jpeg({ quality: 90 }).toBuffer());
      }

      job.progress = 12 + Math.floor(((i + 1) / total) * 74);
    }

    job.status = 'building';
    job.stageText = 'جاري تجميع ملف الـ PDF...';
    job.progress = 92;

    const fileName = `${slugFromUrl(job.url)}_${job.id.slice(0, 6)}.pdf`;
    const outputPath = path.join(OUTPUT_DIR, fileName);
    const pageCount = await buildPdf(processed, outputPath, job.title);

    job.pages = pageCount;
    job.status = 'completed';
    job.stageText = `اكتمل: ${pageCount} صفحة`;
    job.progress = 100;
    console.log('[translate] job done:', counters.translated, 'translated,', counters.skipped, 'skipped,', translationStats().failed, 'failed calls');
    job.downloadUrl = `/files/${fileName}`;
    job.fileName = fileName;
    job.finishedAt = Date.now();

    if (job.translate && counters.translated === 0 && counters.skipped > 0) {
      job.warning =
        'لم تُترجم أي فقاعة في هذا الفصل: خدمة الترجمة لم تستجب. الملف فيه الصفحات الأصلية.';
    } else if (job.translate && counters.skipped > counters.translated) {
      job.warning = `بعض الفقاعات لم تُترجم (${counters.skipped} من ${counters.translated +
        counters.skipped}).`;
    }
  } catch (err) {
    job.status = 'failed';
    job.stageText = 'فشل التنزيل';
    job.error = err.message;
    job.finishedAt = Date.now();
  }
}

function processQueue() {
  while (activeWorkers < MAX_CONCURRENCY && queue.length > 0) {
    const nextId = queue.shift();
    activeWorkers++;
    executeJob(nextId)
      .catch(() => {})
      .finally(() => {
        activeWorkers--;
        processQueue();
      });
  }
}

function enqueueJob(jobData) {
  jobs.set(jobData.id, jobData);
  queue.push(jobData.id);
  processQueue();
}

function createJob({ url, translate, ocrLang }) {
  const job = {
    id: uuidv4(),
    url,
    title: slugFromUrl(url),
    translate: Boolean(translate),
    ocrLang: ocrLang || 'eng',
    status: 'queued',
    stageText: 'في انتظار الدور...',
    progress: 0,
    page: 0,
    pages: 0,
    downloadUrl: null,
    createdAt: Date.now()
  };
  enqueueJob(job);
  return job;
}

function cleanupOldFiles() {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(OUTPUT_DIR)) {
      const p = path.join(OUTPUT_DIR, name);
      const st = fs.statSync(p);
      if (now - st.mtimeMs > KEEP_MS) fs.unlinkSync(p);
    }
  } catch {
    /* ignore */
  }
  // Drop finished jobs from memory after the same window.
  for (const [id, job] of jobs) {
    if (job.finishedAt && Date.now() - job.finishedAt > KEEP_MS) jobs.delete(id);
  }
}

setInterval(cleanupOldFiles, 30 * 60 * 1000).unref();
setTimeout(() => { pickProviders().catch(() => {}); }, 2000).unref();

// A sleeping free instance loses every in-memory job, and a job that only
// survives while a browser tab polls it is a trap. While any job is still
// running, ping ourselves so the instance cannot spin down mid-job.
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '').replace(/\/$/, '');
setInterval(() => {
  let active = false;
  for (const job of jobs.values()) {
    if (job.status !== 'completed' && job.status !== 'failed') { active = true; break; }
  }
  if (!active || !SELF_URL) return;
  fetch(SELF_URL + '/api/health').catch(() => {});
}, 4 * 60 * 1000).unref();



// ===================== server.js =====================


const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const API_KEY = process.env.API_KEY || '';

function authorized(req, res, next) {
  if (!API_KEY) return next();
  const key = req.get('x-api-key') || req.query.key;
  if (key === API_KEY) return next();
  return res.status(401).json({ error: 'مفتاح الدخول غير صحيح' });
}

// Finished PDFs, always as a download with a readable name.
app.use(
  '/files',
  authorized,
  express.static(OUTPUT_DIR, {
    setHeaders: (res, filePath) => {
      const name = path.basename(filePath);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.setHeader('Cache-Control', 'no-store');
    }
  })
);

app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: Date.now(), jobs: jobs.size });
});

// Diagnostic: which free translation endpoints answer from this host at all.
// Render's free tier shares egress IPs, and the public Google endpoints answer
// 429 from them, so this is checked against several alternatives at once.
app.get('/api/probe-translate', authorized, async (req, res) => {
  const text = 'hello world';
  const enc = encodeURIComponent(text);
  const get = async (url) => {
    const r = await axios.get(url, { timeout: 12000, headers: { 'User-Agent': UA }, validateStatus: () => true });
    return { status: r.status, body: typeof r.data === 'string' ? r.data.slice(0, 120) : JSON.stringify(r.data).slice(0, 120) };
  };
  const post = async (url, payload) => {
    const r = await axios.post(url, payload, { timeout: 12000, headers: { 'User-Agent': UA }, validateStatus: () => true });
    return { status: r.status, body: typeof r.data === 'string' ? r.data.slice(0, 120) : JSON.stringify(r.data).slice(0, 120) };
  };
  const tests = {
    deepl: () => viaDeepL('hello world').then((t) => ({ status: 200, body: t })),
    gtx: () => get('https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ar&dt=t&q=' + enc),
    dictChrome: () => get('https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=ar&q=' + enc),
    mymemory: () => get('https://api.mymemory.translated.net/get?q=' + enc + '&langpair=en|ar'),
    lingvaMl: () => get('https://lingva.ml/api/v1/en/ar/' + enc),
    lingvaGaruda: () => get('https://lingva.garudalinux.org/api/v1/en/ar/' + enc),
    libreAstian: () => post('https://translate.astian.org/translate', { q: text, source: 'en', target: 'ar', format: 'text' }),
    libreArgos: () => post('https://translate.argosopentech.com/translate', { q: text, source: 'en', target: 'ar', format: 'text' }),
    libreTiers: () => post('https://libretranslate.de/translate', { q: text, source: 'en', target: 'ar', format: 'text' }),
  };
  const out = {};
  for (const name of Object.keys(tests)) {
    try {
      out[name] = await tests[name]();
    } catch (e) {
      out[name] = { status: 0, body: String((e && e.message) || e).slice(0, 120) };
    }
  }
  res.json({ from: req.headers.host || '', results: out });
});

app.post('/api/jobs', authorized, (req, res) => {
  const { urls, translate = false, ocrLang = 'eng' } = req.body || {};

  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: 'يرجى إرسال رابط واحد على الأقل' });
  }

  const valid = urls
    .map((u) => String(u || '').trim())
    .filter((u) => /^https?:\/\//i.test(u));

  if (valid.length === 0) {
    return res.status(400).json({ error: 'الروابط غير صالحة، يجب أن تبدأ بـ http' });
  }
  if (valid.length > 20) {
    return res.status(400).json({ error: 'الحد الأقصى 20 رابطًا في المرة' });
  }

  const created = valid.map((url) => publicJob(createJob({ url, translate, ocrLang })));
  res.status(201).json({ jobs: created });
});

app.post('/api/jobs/status', authorized, (req, res) => {
  const { ids = [] } = req.body || {};
  const asked = Array.isArray(ids) ? ids : [];
  const found = [];
  const missing = [];
  for (const id of asked) {
    const job = jobs.get(id);
    if (job) found.push(publicJob(job));
    else missing.push(id);
  }
  // A restart or a crash empties the job table. Saying which ids are gone lets
  // the page mark them failed instead of leaving them "waiting" forever.
  res.json({ jobs: found, missing });
});

// Small landing page so the same server can be opened in any browser.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.use((err, req, res, next) => {
  console.error('خطأ غير متوقع:', err && err.message);
  res.status(500).json({ error: 'خطأ في الخادم' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`الخادم يعمل على المنفذ ${PORT}`));

process.on('unhandledRejection', (e) => console.error('unhandledRejection', e && e.message));
