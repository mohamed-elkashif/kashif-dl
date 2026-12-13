#!/usr/bin/env python3
"""
خدمة التنزيل — تحميل فيديو/صوت من ثريدز ويوتيوب وانستجرام وفيسبوك.
تعمل على أي استضافة تشغّل Python 3 + ffmpeg.

Endpoints:
  POST /info   {url, mode}      -> {token,title,thumb,duration,formats:[{id,label,size}]}
  GET  /file?token=&format=&mode= -> streams the file as attachment
  GET  /health
"""
import json, os, re, sys, time, uuid, shutil, tempfile, threading, subprocess, urllib.request, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import yt_dlp
except ImportError:
    yt_dlp = None

PORT = int(os.environ.get("PORT", "8000"))
ALLOW_ORIGIN = os.environ.get("ALLOW_ORIGIN", "*")   # يُضبط على https://mohamed-elkashif.github.io عند النشر
MAX_SECONDS = int(os.environ.get("MAX_SECONDS", "1800"))     # أقصى مدة فيديو 30 دقيقة
MAX_FILESIZE = int(os.environ.get("MAX_FILESIZE", str(300 * 1024 * 1024)))
BOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

JOBS = {}            # token -> {url, mode, formats, title, thumb, duration, ts}
JOBS_LOCK = threading.Lock()
RATE = {}            # ip -> [timestamps]
RATE_LOCK = threading.Lock()
RATE_MAX = 12        # 12 طلب في الساعة لكل IP
RATE_WINDOW = 3600


def host_of(url):
    try:
        h = urllib.parse.urlparse(url).hostname or ""
    except Exception:
        return ""
    return h.replace("www.", "").lower()


def platform(url):
    h = host_of(url)
    if h in ("threads.com", "threads.net"):
        return "threads"
    if h == "youtu.be" or h.endswith("youtube.com"):
        return "youtube"
    if h == "instagram.com" or h.endswith(".instagram.com"):
        return "instagram"
    if h in ("fb.watch", "fb.com") or h.endswith("facebook.com"):
        return "facebook"
    return None


def fetch(url, ua=BOT_UA, timeout=25):
    req = urllib.request.Request(url, headers={
        "User-Agent": ua,
        "Accept-Language": "ar,en;q=0.8",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.geturl(), r.read().decode("utf-8", "ignore")


# ---------- ثريدز: قراءة الفيديو من صفحة المنشور ----------
def threads_extract(url):
    final, html = fetch(url)
    title = ""
    m = re.search(r"<title>(.*?)</title>", html, re.S)
    if m:
        title = m.group(1).strip()
    versions = []
    m = re.search(r'"video_versions":\s*(\[.*?\])\s*,\s*"', html, re.S)
    if m:
        try:
            versions = json.loads(m.group(1))
        except Exception:
            versions = []
    if not versions:
        # بعض الصفحات تحفظ الروابط مُهرَّبة
        raw = re.findall(r'"(https:(?:\\/\\/|//)[^"]+?\.mp4[^"]*)"', html)
        for r0 in raw[:4]:
            u = r0.replace("\\/", "/")
            versions.append({"url": u, "height": 0, "width": 0})
    if not versions:
        raise ValueError("مفيش فيديو في المنشور ده")
    versions.sort(key=lambda v: (v.get("height") or 0), reverse=True)
    best = versions[0]
    h = best.get("height") or 0
    w = best.get("width") or 0
    label = (f"{w}×{h}" if w and h else (f"{h}p" if h else "أفضل جودة"))
    fmts = [{"id": "best", "label": label, "size": ""}]
    thumb = ""
    m = re.search(r'"image_versions2".*?"url":"(.*?)"', html, re.S)
    if m:
        thumb = m.group(1).replace("\\/", "/")
    return {
        "title": title or "فيديو ثريدز",
        "thumb": thumb,
        "duration": 0,
        "formats": fmts,
        "direct": best["url"].replace("\\/", "/"),
        "page": final,
    }


# ---------- المنصات التانية عبر yt-dlp ----------
def ytdlp_info(url):
    opts = {
        "quiet": True, "no_warnings": True, "skip_download": True,
        "noplaylist": True, "socket_timeout": 25,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    if info.get("entries"):
        info = info["entries"][0]
    dur = info.get("duration") or 0
    if dur and dur > MAX_SECONDS:
        raise ValueError("الفيديو أطول من المسموح (%d دقيقة)" % (MAX_SECONDS // 60))

    formats, seen = [], set()
    for f in info.get("formats") or []:
        h, w = f.get("height"), f.get("width")
        if not h or f.get("vcodec") in (None, "none"):
            continue
        short = min(h, w) if w else h          # الفيديوهات العمودية: نستخدم الضلع الأقصر
        if short in seen:
            continue
        seen.add(short)
        h = short
        size = f.get("filesize") or f.get("filesize_approx")
        if not size and f.get("tbr") and info.get("duration"):
            size = int(f["tbr"] * 125 * info["duration"])
        formats.append({"id": str(h), "label": f"{h}p", "size": human(size)})
    formats.sort(key=lambda x: int(x["id"]), reverse=True)
    if not formats:
        formats = [{"id": "best", "label": "أفضل جودة متاحة", "size": ""}]

    title = info.get("title") or ""
    # فيسبوك بيحط «2.2M views · 54K reactions |» قبل العنوان
    title = re.sub(r"^[\d\.,]+[KMB]?\s*views?\s*·\s*[\d\.,]+[KMB]?\s*reactions?\s*\|\s*", "", title, flags=re.I)
    title = re.sub(r"^[\d\.,]+[KMB]?\s*مشاهدة\s*·.*?\|\s*", "", title)
    return {
        "title": title,
        "thumb": info.get("thumbnail") or "",
        "duration": dur,
        "formats": formats,
    }


def human(n):
    if not n:
        return ""
    for unit in ("بايت", "كيلو", "ميجا", "جيجا"):
        if n < 1024 or unit == "جيجا":
            return ("%d %s" % (n, unit)) if unit == "بايت" else ("%.1f %s" % (n, unit))
        n /= 1024.0
    return ""


def selector(fmt, mode):
    if mode == "audio":
        return "bestaudio/best"
    if fmt and fmt not in ("best", ""):
        h = int(re.sub(r"\D", "", fmt) or 0)
        if h:
            return (f"bv*[height<={h}][ext=mp4]+ba[ext=m4a]/b[height<={h}]/bv*[height<={h}]+ba/b")
    return "bv*[ext=mp4]+ba[ext=m4a]/b"


def download(job, fmt, mode):
    tmp = tempfile.mkdtemp(prefix="dl-")
    out = os.path.join(tmp, "out.%(ext)s")
    opts = {
        "quiet": True, "no_warnings": True, "noplaylist": True,
        "outtmpl": out, "socket_timeout": 30,
        "max_filesize": MAX_FILESIZE, "retries": 3,
        "format": selector(fmt, mode),
    }
    if mode == "audio":
        opts["postprocessors"] = [{
            "key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "192",
        }]
    else:
        opts["merge_output_format"] = "mp4"
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([job["url"]])
    files = [os.path.join(tmp, f) for f in os.listdir(tmp)]
    if not files:
        raise ValueError("التنزيل مطلّعش ملف")
    return tmp, files[0]


class Handler(BaseHTTPRequestHandler):
    server_version = "kashif-dl/1.0"

    def log_message(self, *a):
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", ALLOW_ORIGIN)
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _ip(self):
        return (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()

    def _allowed(self):
        now = time.time()
        with RATE_LOCK:
            arr = [t for t in RATE.get(self._ip(), []) if now - t < RATE_WINDOW]
            if len(arr) >= RATE_MAX:
                RATE[self._ip()] = arr
                return False
            arr.append(now)
            RATE[self._ip()] = arr
        return True

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == "/health":
            return self._json(200, {"ok": True, "ytdlp": bool(yt_dlp)})
        if u.path == "/file":
            return self.do_file(urllib.parse.parse_qs(u.query))
        return self._json(404, {"error": "not found"})

    def do_file(self, q):
        token = (q.get("token") or [""])[0]
        fmt = (q.get("format") or ["best"])[0]
        mode = (q.get("mode") or ["video"])[0]
        job = JOBS.get(token)
        if not job:
            return self._json(404, {"error": "اللينك انتهت صلاحيته — اطلبه تاني"})
        if not self._allowed():
            return self._json(429, {"error": "كترت الطلبات — استنى شوية"})
        tmp = None
        try:
            if job.get("direct") and mode == "audio":   # ثريدز: ننزّل ونحوّل لـMP3
                tmp = tempfile.mkdtemp(prefix="dl-")
                src = os.path.join(tmp, "in.mp4")
                dst = os.path.join(tmp, "out.mp3")
                req = urllib.request.Request(job["direct"], headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=60) as r, open(src, "wb") as f:
                    shutil.copyfileobj(r, f, 256 * 1024)
                subprocess.run(["ffmpeg", "-y", "-i", src, "-vn", "-b:a", "192k", dst],
                               check=True, capture_output=True, timeout=180)
                name = safe_name(job.get("title") or "audio") + ".mp3"
                size = os.path.getsize(dst)
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(size))
                self.send_header("Content-Disposition", 'attachment; filename="%s"; filename*=UTF-8\'\'%s'
                                 % (urllib.parse.quote(name), urllib.parse.quote(name)))
                self._cors()
                self.end_headers()
                with open(dst, "rb") as f:
                    shutil.copyfileobj(f, self.wfile, 256 * 1024)
                return
            if job.get("direct"):          # ثريدز: نمرّر الملف من عندنا
                name = safe_name(job.get("title") or "video") + ".mp4"
                req = urllib.request.Request(job["direct"], headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=40) as r:
                    total = r.headers.get("Content-Length")
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    if total:
                        self.send_header("Content-Length", total)
                    self.send_header("Content-Disposition", 'attachment; filename="%s"; filename*=UTF-8\'\'%s'
                                     % (urllib.parse.quote(name), urllib.parse.quote(name)))
                    self._cors()
                    self.end_headers()
                    shutil.copyfileobj(r, self.wfile, 256 * 1024)
                return
            tmp, path = download(job, fmt, mode)
            name = safe_name(job.get("title") or "video") + (".mp3" if mode == "audio" else ".mp4")
            size = os.path.getsize(path)
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg" if mode == "audio" else "video/mp4")
            self.send_header("Content-Length", str(size))
            self.send_header("Content-Disposition", 'attachment; filename="%s"; filename*=UTF-8\'\'%s'
                             % (urllib.parse.quote(name), urllib.parse.quote(name)))
            self._cors()
            self.end_headers()
            with open(path, "rb") as f:
                shutil.copyfileobj(f, self.wfile, 256 * 1024)
        except Exception as e:
            try:
                self._json(500, {"error": str(e)[:300]})
            except Exception:
                pass
        finally:
            if tmp:
                shutil.rmtree(tmp, ignore_errors=True)

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        if u.path != "/info":
            return self._json(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            data = json.loads(self.rfile.read(min(n, 8192)) or b"{}")
        except Exception:
            return self._json(400, {"error": "طلب غير صالح"})
        url = (data.get("url") or "").strip()
        mode = data.get("mode") or "video"
        p = platform(url)
        if not p:
            return self._json(400, {"error": "اللينك مش من منصة مدعومة"})
        if not self._allowed():
            return self._json(429, {"error": "كترت الطلبات — استنى شوية"})
        try:
            if p == "threads":
                info = threads_extract(url)
            else:
                if not yt_dlp:
                    return self._json(500, {"error": "الأداة مش متسطّبة على السيرفر"})
                info = ytdlp_info(url)
        except Exception as e:
            return self._json(502, {"error": clean_err(e)})
        token = uuid.uuid4().hex
        job = {
            "url": url, "mode": mode, "formats": info["formats"],
            "title": info.get("title"), "thumb": info.get("thumb"),
            "duration": info.get("duration") or 0, "direct": info.get("direct"),
            "ts": time.time(),
        }
        JOBS[token] = job
        if len(JOBS) > 500:
            for k in sorted(JOBS, key=lambda k: JOBS[k]["ts"])[:200]:
                JOBS.pop(k, None)
        if mode == "audio":
            info["formats"] = [{"id": "mp3", "label": "MP3 · 192k", "size": ""}]
        return self._json(200, {
            "token": token, "title": info.get("title") or "بدون عنوان",
            "thumb": info.get("thumb") or "", "duration": info.get("duration") or 0,
            "formats": info["formats"], "platform": p,
        })


def clean_err(e):
    s = str(e)
    s = re.sub(r"\x1b\[[0-9;]*m", "", s)
    s = re.sub(r"^ERROR:\s*", "", s)
    if "Unsupported URL" in s:
        return "اللينك ده مش مدعوم"
    if "Private" in s or "login" in s.lower():
        return "المحتوى ده محتاج تسجيل دخول أو مش عام"
    if "Video unavailable" in s or "not available" in s:
        return "الفيديو مش متاح"
    return s[:220]


def safe_name(t):
    t = re.sub(r"[\\/:*?\"<>|\n\r\t]+", " ", t).strip()
    return (t[:60] or "video")


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("listening on", PORT, "yt-dlp:", bool(yt_dlp), flush=True)
    srv.serve_forever()
