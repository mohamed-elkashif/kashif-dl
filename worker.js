/**
 * kashif-dl — خدمة صغيرة على Cloudflare Workers
 * بتنزّل فيديو من لينك ثريدز / انستجرام / فيسبوك / إكس (تويتر) — منشورات عامة.
 *
 * POST /info  {url, mode}  -> {title, thumb, formats:[{id,label,size,token}]}
 * GET  /file?token=&format=  -> ملف الفيديو نفسه
 * GET  /health
 *
 * يوتيوب غير مدعوم: استخراجه محتاج فك تشفير على السيرفر وCPU أكتر من حد الخطة المجانية.
 */

const BOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const NAV_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CDN_HOSTS = ['cdninstagram.com', 'fbcdn.net', 'fbsbx.com', 'facebook.com', 'video.twimg.com'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

function platformOf(u) {
  let h;
  try { h = new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
  if (h === 'threads.com' || h === 'threads.net') return 'threads';
  if (h === 'youtu.be' || h.endsWith('youtube.com')) return 'youtube';
  if (h === 'instagram.com' || h.endsWith('.instagram.com')) return 'instagram';
  if (h === 'fb.watch' || h === 'fb.com' || h.endsWith('facebook.com')) return 'facebook';
  if (h === 'x.com' || h === 'twitter.com' || h === 'mobile.twitter.com' || h === 'mobile.x.com') return 'twitter';
  return null;
}

/* ---------- أدوات استخراج خفيفة على الـCPU ---------- */

function sliceJsonArray(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('[', i);
  if (start < 0) return null;
  let depth = 0;
  for (let p = start; p < html.length; p++) {
    const c = html.charCodeAt(p);
    if (c === 91) depth++;
    else if (c === 93) {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, p + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function sliceJsonString(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const q = html.indexOf('"', i + marker.length);
  if (q < 0) return null;
  let out = '';
  for (let p = q + 1; p < html.length; p++) {
    const ch = html[p];
    if (ch === '\\') { out += html[p + 1] === '/' ? '/' : html[p + 1]; p++; continue; }
    if (ch === '"') break;
    out += ch;
  }
  return out || null;
}

function meta(html, prop) {
  const i = html.indexOf(`"og:${prop}"`);
  if (i < 0) return null;
  const c = html.indexOf('content="', i);
  if (c < 0) return null;
  const s = c + 9;
  const e = html.indexOf('"', s);
  return e > s ? html.slice(s, e) : null;
}

function pageTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i);
  if (!m) return '';
  return m[1]
    .replace(/&#064;/g, '@').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}

function b64url(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s) {
  const b = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function allowed(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return CDN_HOSTS.some((d) => h === d || h.endsWith('.' + d));
  } catch { return false; }
}

function humanSize(n) {
  if (!n) return '';
  const mb = n / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} ميجا` : `${Math.round(n / 1024)} كيلو`;
}

async function grab(target, ua) {
  const r = await fetch(target, {
    headers: { 'User-Agent': ua, 'Accept-Language': 'ar,en;q=0.8', 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8' },
    redirect: 'follow',
  });
  return { ok: r.ok, status: r.status, finalUrl: r.url, html: await r.text() };
}

async function infoThreads(target) {
  const { html, finalUrl, status } = await grab(target, BOT_UA);
  if (status >= 400) throw new Error('الصفحة مش متاحة (' + status + ')');
  const versions = sliceJsonArray(html, '"video_versions"') || [];
  const seen = new Set();
  const formats = [];
  for (const v of versions) {
    const u = v && v.url ? String(v.url).replace(/\\\//g, '/') : '';
    if (!u || seen.has(u)) continue;
    seen.add(u);
    const h = v.height || 0, w = v.width || 0;
    formats.push({
      id: String(formats.length),
      label: w && h ? `${w}×${h}` : 'أفضل جودة',
      size: '',
      token: b64url(u),
    });
    if (formats.length >= 3) break;
  }
  if (!formats.length) throw new Error('مفيش فيديو في المنشور ده');
  return {
    title: pageTitle(html) || 'فيديو ثريدز',
    thumb: meta(html, 'image') || '',
    duration: 0,
    formats,
    platform: 'threads',
    source: finalUrl,
  };
}

async function infoInstagram(target) {
  const { html, status } = await grab(target, BOT_UA);
  if (status >= 400) throw new Error('الصفحة مش متاحة (' + status + ')');
  const versions = sliceJsonArray(html, '"video_versions"') || [];
  const seen = new Set();
  const formats = [];
  for (const v of versions) {
    const u = v && v.url ? String(v.url).replace(/\\\//g, '/') : '';
    if (!u || seen.has(u)) continue;
    seen.add(u);
    const h = v.height || 0, w = v.width || 0;
    formats.push({
      id: String(formats.length),
      label: w && h ? `${w}×${h}` : 'أفضل جودة',
      size: '',
      token: b64url(u),
    });
    if (formats.length >= 3) break;
  }
  if (!formats.length) {
    const og = meta(html, 'video');
    if (og) formats.push({ id: '0', label: 'أفضل جودة', size: '', token: b64url(og) });
  }
  if (!formats.length) throw new Error('مفيش فيديو في المنشور ده، أو المنشور محتاج تسجيل دخول');
  let ititle = pageTitle(html);
  if (!ititle || /^instagram/i.test(ititle) || ititle === 'Login • Instagram') ititle = 'فيديو انستجرام';
  return {
    title: ititle,
    thumb: meta(html, 'image') || '',
    duration: 0,
    formats,
    platform: 'instagram',
  };
}

async function infoFacebook(target) {
  let vid = null;
  try {
    const u = new URL(target);
    const v = u.searchParams.get('v');
    if (v && /^\d+$/.test(v)) vid = v;
    const m = u.pathname.match(/\/(?:reel|videos|video)\/(\d+)/);
    if (!vid && m) vid = m[1];
  } catch { }

  let html = '';
  if (!vid) {
    const page = await grab(target, BOT_UA);
    html = page.html;
    const m = html.match(/"video_id":"(\d{6,25})"/) || html.match(/video_id=(\d{6,25})/);
    if (m) vid = m[1];
  }
  if (!vid) throw new Error('مش لاقي رقم فيديو في اللينك ده');

  const emb = await grab('https://www.facebook.com/video/embed?video_id=' + vid, BOT_UA);
  html = emb.html;
  // عنوان أحسن من صفحة الفيديو الأصلية (لو مش عندنا)
  if (!html) html = '';
  let title = pageTitle(html);
  const hd = sliceJsonString(html, '"hd_src"');
  const sd = sliceJsonString(html, '"sd_src"');
  const formats = [];
  if (hd) formats.push({ id: 'hd', label: 'أعلى جودة', size: '', token: b64url(hd) });
  if (sd && sd !== hd) formats.push({ id: 'sd', label: 'جودة أقل (أخف)', size: '', token: b64url(sd) });
  if (!formats.length) throw new Error('مفيش فيديو في اللينك ده، أو المنشور مش عام');
  if (!title || title === 'Facebook' || title === 'فيسبوك') {
    try {
      const page = await grab(target, BOT_UA);
      const t = pageTitle(page.html);
      if (t) title = t;
    } catch (e) { }
  }
  return {
    title: title || 'فيديو فيسبوك',
    thumb: meta(html, 'image') || '',
    duration: 0,
    formats,
    platform: 'facebook',
  };
}


/* ---------- إكس (تويتر): بيانات التغريدة من خدمة الـsyndication العامة ---------- */

function tweetIdOf(u) {
  const m = /(?:^|[\/]{2})(?:www\.|mobile\.)?(?:x|twitter)\.com[\/](?:[^\/]+[\/])?status(?:es)?[\/](\d{5,25})/i.exec(u || '');
  return m ? m[1] : null;
}

function twToken(id) {
  // توكن خدمة الـsyndication: ((id / 1e15) * PI) في الأساس 36 بدون الأصفار والنقطة
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

async function infoTwitter(target) {
  const id = tweetIdOf(target);
  if (!id) throw new Error('اللينك مش لينك تغريدة — انسخ اللينك اللي فيه /status/');
  const api = 'https://cdn.syndication.twimg.com/tweet-result?id=' + id + '&token=' + twToken(id) + '&lang=en';
  const r = await fetch(api, { headers: { 'User-Agent': NAV_UA, 'Accept': 'application/json' } });
  if (!r.ok) throw new Error('تويتر مردّش (' + r.status + ') — التغريدة ممكن تكون محذوفة أو الحساب مش عام');
  let j = null;
  try { j = await r.json(); } catch { throw new Error('رد تويتر مش مفهوم'); }
  const v = j && j.video;
  if (!v || !Array.isArray(v.variants)) throw new Error('مفيش فيديو في التغريدة دي');
  const seen = new Set();
  const list = [];
  for (const x of v.variants) {
    const src = x && x.src ? String(x.src) : '';
    if (!src || !/video\/mp4/i.test(x.type || '') || !/\.mp4(\?|$)/i.test(src)) continue;
    const m = /\/(\d{2,5})x(\d{2,5})\/[^\/]+\.mp4/i.exec(src);
    const w = m ? Number(m[1]) : 0;
    const h = m ? Number(m[2]) : 0;
    const key = m ? w + 'x' + h : src;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ src, w, h, short: Math.min(w || 9999, h || 9999) });
  }
  if (!list.length) throw new Error('الفيديو ده متاح بصيغة HLS بس — مش مدعوم حاليًا');
  list.sort((a, b) => (b.short - a.short) || (b.w * b.h - a.w * a.h));
  const top = list.slice(0, 4);
  const sizes = await Promise.all(top.map(async (f) => {
    try {
      const hd = await fetch(f.src, { method: 'HEAD', headers: { 'User-Agent': NAV_UA } });
      return hd.ok ? Number(hd.headers.get('content-length') || 0) : 0;
    } catch { return 0; }
  }));
  const formats = top.map((f, i) => ({
    id: String(f.short),
    label: f.w && f.h ? f.w + '×' + f.h : 'أفضل جودة',
    size: humanSize(sizes[i]),
    token: b64url(f.src),
  }));
  let text = String(j.text || '').replace(/https:\/\/t\.co\/\S+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > 90) text = text.slice(0, 90).trim() + '…';
  const handle = j.user && j.user.screen_name ? '@' + j.user.screen_name : '';
  return {
    title: (text || 'فيديو من إكس') + (handle ? ' — ' + handle : ''),
    thumb: v.poster || '',
    duration: v.durationMs ? Math.round(v.durationMs / 1000) : 0,
    formats,
    platform: 'twitter',
  };
}

async function fileResponse(token, name) {
  let target;
  try { target = unb64url(token); } catch { return json({ error: 'لينك غير صالح' }, 400); }
  if (!allowed(target)) return json({ error: 'لينك غير مسموح' }, 400);
  // روابط lookaside بتاعة فيسبوك بتشتغل بـUser-Agent بتاع الزاحف بس
  const ua = /(^|\.)fbsbx\.com$/i.test(new URL(target).hostname) ? BOT_UA : NAV_UA;
  const up = await fetch(target, {
    headers: { 'User-Agent': ua, 'Accept': '*/*' },
    redirect: 'follow',
  });
  if (!up.ok) return json({ error: 'مش قادر أجيب الملف (' + up.status + ')' }, 502);
  const headers = new Headers(CORS);
  headers.set('Content-Type', up.headers.get('content-type') || 'video/mp4');
  const len = up.headers.get('content-length');
  if (len) headers.set('Content-Length', len);
  const safe = (name || 'video').replace(/[\\/:*?"<>|\r\n]+/g, ' ').slice(0, 60) || 'video';
  const ext = (headers.get('Content-Type') || '').includes('mp4') ? '.mp4' : '';
  headers.set('Content-Disposition',
    `attachment; filename="video${ext}"; filename*=UTF-8''${encodeURIComponent(safe + ext)}`);
  return new Response(up.body, { status: 200, headers });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

      if (url.pathname === '/health') {
        return json({ ok: true, platforms: ['threads', 'instagram', 'facebook', 'twitter'], youtube: false });
      }

      if (url.pathname === '/file') {
        return await fileResponse(url.searchParams.get('token') || '', url.searchParams.get('name') || '');
      }

      if (url.pathname === '/info' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const target = String(body.url || '').trim();
        const mode = body.mode === 'audio' ? 'audio' : 'video';
        const p = platformOf(target);
        if (!p) return json({ error: 'اللينك مش من منصة مدعومة' }, 400);
        if (p === 'youtube') {
          return json({
            error: 'يوتيوب غير مدعوم حاليًا. تنزيل يوتيوب محتاج سيرفر بيفك تشفير الروابط، وده مش ممكن على الخطة المجانية.',
            unsupported: 'youtube',
          }, 400);
        }
        const data = p === 'threads' ? await infoThreads(target)
          : p === 'instagram' ? await infoInstagram(target)
          : p === 'twitter' ? await infoTwitter(target)
          : await infoFacebook(target);
        data.mode = mode;
        return json(data);
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: (e && e.message) ? String(e.message).slice(0, 200) : 'خطأ غير معروف' }, 502);
    }
  },
};
