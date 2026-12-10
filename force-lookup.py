#!/usr/bin/env python3
"""Force-press lookup: press the touchpad harder than a click to enter force-touch mode. The thing under
the pointer is worked out from the screen, without clicking or selecting anything:
  - the current primary selection, when the pointer is on it   -> translate / search the selected text
  - a link (a URL in the text, or the one a browser shows in its status bar while hovering) -> page preview
  - otherwise the word under the pointer, read with tesseract   -> dictionary entry
Go past the deep threshold and the result is printed as JSON lines for the card.

Lines on stdout:  {"type":"press", "x","y"}              any physical click (dismisses the card unless it lands on it)
                  {"type":"force", "p":0..1, "x","y"}    press is going past a click; p = progress to the deep threshold
                  {"type":"mark", "hl":box|null}         force-touch mode entered: where the word is on screen
                  {"type":"commit"}                      deep threshold reached: the card opens
                  {"type":"lookup", "kind":"word"|"text"|"link", ...}   the result; a "text" one comes twice,
                                                         first with "pending":true, then with the translation
                  {"type":"cancel"}                      press ended or was disqualified before going deep
Diagnostics go to stderr.
"""
import fcntl, glob, json, os, re, select, sqlite3, struct, subprocess, sys, threading, time
import urllib.parse

# ---- tuning ----
DEEP_RATIO = 2.2      # deep press = pressure at least this many times the pressure at the click...
PEEK_RATIO = 1.25     # the card starts to grow once pressure passes this many times the click pressure
THUNK_ENABLED = False  # second haptic click via HID mode switch: OFF, it left the button stuck and broke lookups
DEEP_EXTRA = 150      # ...and at least this much above it (raw units, pad range 0-32767)
RELEASE_THUNK_RATIO = 1.1    # after a deep press, fire the replacement release click when pressure falls to this x the click pressure
MOVE_MAX = 96         # finger travel that cancels (raw units, ~32 per mm, so ~3 mm)
PEEK_DELAY = 0.2      # seconds after the click before the card may start: ordinary clicks spike to ~2x and are over by then
HOLD_MIN = 0.3        # seconds; ordinary clicks are released faster than this
WORD_MAX = 40
TEXT_MAX = 1000       # characters of a selection that are translated / searched; longer selections are cut here
HL_HALF_W, HL_UP, HL_DOWN = 320, 26, 20   # screen strip around the pointer that is read (logical px)
HL_MAX_W = 420        # wider than this is a whole line, not a word (logical px)
OCR_LANGS = "eng"     # tesseract languages; "+chi_sim" etc. is added automatically when that data is installed
OCR_EXTRA_LANGS = ("chi_sim", "chi_tra", "jpn", "kor")
OCR_TARGET_H = 44     # text line is enlarged to about this many pixels before OCR
OCR_MIN_CONF = 30     # tesseract word confidence (0-100) below which a word is ignored
TRANSLATE_TO = "zh-CN"        # sentences are translated into this language...
TRANSLATE_BACK = "en"         # ...unless they are already mostly CJK, then into this one
TRANSLATE_URL = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t&tl=%s"
TRANSLATE_TIMEOUT = 6         # seconds
BROWSER_CLASSES = re.compile(r"chrom|brave|firefox|zen|librewolf|vivaldi|edge|browser|floorp|helium", re.I)
STATUS_H = 30         # logical px at the bottom of a browser window where the hovered link's URL is shown
STATUS_W_FRAC = 0.8   # ...and the fraction of the window width (from the left) that is read

EV_KEY, EV_ABS = 1, 3
BTN_LEFT, ABS_X, ABS_Y, ABS_PRESSURE = 0x110, 0, 1, 0x18
MULTI_FINGER = (0x14d, 0x14e, 0x14f, 0x148)   # BTN_TOOL_DOUBLETAP .. QUINTTAP
CALIBRATE = "--calibrate" in sys.argv   # log presses only, never click or look up
HERE = os.path.dirname(os.path.abspath(__file__))
DICT_PATH = os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "omarchy-force-lookup", "dict.sqlite")
EVENT = struct.Struct("qqHHi")

def log(*a): print(*a, file=sys.stderr, flush=True)
def emit(obj): print(json.dumps(obj, ensure_ascii=False), flush=True)

class Thunk:
    """Second haptic click on demand. While the pad is pressed, switching its HID input mode to mouse and
    straight back makes the firmware fire its click again (found by experiment on the XPS 14's Sensel pad;
    no button or pointer events result). Needs access to the pad's hidraw node, see the udev rule next
    to this file; without it this does nothing."""
    INPUT_MODE_REPORT = 4
    def __init__(self):
        self.fd = self.mode = None
        try:
            for node in glob.glob("/sys/class/hidraw/hidraw*"):
                if "0018:2C2F:" in os.path.realpath(node):
                    self.fd = os.open("/dev/" + os.path.basename(node), os.O_RDWR)
                    buf = bytearray([self.INPUT_MODE_REPORT, 0])
                    fcntl.ioctl(self.fd, 0xC0004807 | (len(buf) << 16), buf)      # HIDIOCGFEATURE: current mode
                    self.mode = bytes(buf)
                    log("thunk: ready on", node, "input mode", self.mode.hex(" "))
                    return
            log("thunk: no Sensel hidraw node found")
        except OSError as e:
            self.fd = None
            log("thunk: unavailable (%s); second click disabled" % e)
    def fire(self):
        if not THUNK_ENABLED or self.fd is None or not self.mode:
            return
        try:
            for report in (bytes([self.INPUT_MODE_REPORT, 0]), self.mode):         # mouse mode, then back
                fcntl.ioctl(self.fd, 0xC0004806 | (len(report) << 16), bytearray(report))   # HIDIOCSFEATURE
        except OSError as e:
            log("thunk: failed:", e)
            try: fcntl.ioctl(self.fd, 0xC0004806 | (len(self.mode) << 16), bytearray(self.mode))
            except OSError: pass

def find_touchpad():
    for name_file in sorted(glob.glob("/sys/class/input/event*/device/name")):
        if "Touchpad" in open(name_file).read():
            return "/dev/input/" + name_file.split("/")[4]
    sys.exit("no touchpad found")

def selection():
    try:
        return subprocess.run(["wl-paste", "--primary", "--no-newline"], capture_output=True, text=True, timeout=1).stdout
    except Exception:
        return ""

def cursor():
    try:
        out = subprocess.run(["hyprctl", "cursorpos"], capture_output=True, text=True, timeout=1).stdout
        x, y = (int(float(v)) for v in out.strip().split(","))
        return x, y
    except Exception:
        return 0, 0

def grab(cx, cy):
    """Screenshot the strip around the pointer. Returns (origin_x, origin_y, logical_w, width, height, rgb bytes) or None."""
    gx, gy = max(0, cx - HL_HALF_W), max(0, cy - HL_UP)
    lw, lh = 2 * HL_HALF_W, HL_UP + HL_DOWN
    try:
        raw = subprocess.run(["grim", "-g", "%d,%d %dx%d" % (gx, gy, lw, lh), "-t", "ppm", "-"], capture_output=True, timeout=1).stdout
        magic, dims, maxval, data = raw.split(b"\n", 3)
        w, h = (int(v) for v in dims.split())
        return (gx, gy, lw, w, h, data) if magic == b"P6" and len(data) >= w * h * 3 else None
    except Exception:
        return None

def solid_box(g, cx, cy):
    """Fallback when nothing changed on screen (the word was already selected): find the solid
    block of selection colour sitting under the pointer in one grab."""
    if not g:
        return None
    gx, gy, lw, w, h, d = g
    scale = w / lw
    px = min(w - 1, max(0, int((cx - gx) * scale)))
    py = min(h - 1, max(0, int((cy - gy) * scale)))
    def at(xx, yy):
        i = (yy * w + xx) * 3
        return d[i], d[i + 1], d[i + 2]
    # the highlight colour is the commonest colour right around the pointer (glyph pixels are the minority)
    count = {}
    for yy in range(max(0, py - 5), min(h, py + 6)):
        for xx in range(max(0, px - 5), min(w, px + 6)):
            c = at(xx, yy); count[c] = count.get(c, 0) + 1
    col = max(count, key=count.get)
    near = lambda c: abs(c[0] - col[0]) + abs(c[1] - col[1]) + abs(c[2] - col[2]) <= 24
    span = range(max(0, px - int(12 * scale)), min(w, px + int(12 * scale) + 1))   # wide enough to see past a glyph
    def row_ok(yy): return sum(near(at(xx, yy)) for xx in span) >= 0.2 * len(span)
    top = bot = py
    while top > 0 and row_ok(top - 1): top -= 1
    while bot < h - 1 and row_ok(bot + 1): bot += 1
    if top == 0 and bot == h - 1:
        return None                              # spans the whole strip: page background, not a highlight
    need = 0.2 * (bot - top + 1)
    def col_ok(xx): return sum(near(at(xx, yy)) for yy in range(top, bot + 1)) >= need
    gap = int(3 * scale)
    lo = hi = px
    xx = px
    while xx > 0 and lo - (xx - 1) <= gap:
        xx -= 1
        if col_ok(xx): lo = xx
    xx = px
    while xx < w - 1 and (xx + 1) - hi <= gap:
        xx += 1
        if col_ok(xx): hi = xx
    if lo == 0 or hi == w - 1:
        return None
    box = {"x": gx + lo / scale, "y": gy + top / scale, "w": (hi - lo + 1) / scale, "h": (bot - top + 1) / scale}
    return box if 4 <= box["w"] <= HL_MAX_W and box["h"] >= 6 else None

def word_box(g, cx, cy):
    """Outline the word under the pointer from pixels alone (no selection, no OCR): the text line is the
    band of rows with ink around the pointer, and the word is the run of inked columns around it, with
    gaps narrower than a space."""
    if not g:
        return None
    gx, gy, lw, w, h, d = g
    scale = w / lw
    px = min(w - 1, max(0, int((cx - gx) * scale)))
    py = min(h - 1, max(0, int((cy - gy) * scale)))
    x0, x1 = max(0, px - int(220 * scale)), min(w, px + int(220 * scale))
    count = {}
    for yy in range(max(0, py - 12), min(h, py + 13), 2):
        for xx in range(max(0, px - 40), min(w, px + 41), 2):
            i = (yy * w + xx) * 3
            c = (d[i], d[i + 1], d[i + 2]); count[c] = count.get(c, 0) + 1
    bg = max(count, key=count.get)
    def ink(xx, yy):
        i = (yy * w + xx) * 3
        return abs(d[i] - bg[0]) + abs(d[i + 1] - bg[1]) + abs(d[i + 2] - bg[2]) > 90
    near = range(max(0, px - int(30 * scale)), min(w, px + int(30 * scale) + 1))
    row_ink = [any(ink(xx, yy) for xx in near) for yy in range(h)]
    seed = next((py + o for o in (0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6) if 0 <= py + o < h and row_ink[py + o]), None)
    if seed is None:
        return None
    top = bot = seed
    while top > 0 and (row_ink[top - 1] or (top > 1 and row_ink[top - 2])): top -= 1
    while bot < h - 1 and (row_ink[bot + 1] or (bot < h - 2 and row_ink[bot + 2])): bot += 1
    while not row_ink[top]: top += 1
    while not row_ink[bot]: bot -= 1
    if (top == 0 and bot == h - 1) or bot - top < 5:
        return None                              # no clean text line here (image, rule, edge of strip)
    col_ink = {xx: any(ink(xx, yy) for yy in range(top, bot + 1)) for xx in range(x0, x1)}
    gap = max(3, int(0.28 * (bot - top + 1)))    # letters sit closer together than this; words do not
    inked = [xx for xx in range(x0, x1) if col_ink[xx]]
    if not inked:
        return None
    start = min(inked, key=lambda xx: abs(xx - px))
    if abs(start - px) > gap:
        return None                              # pointer is in the space between words
    lo = hi = start
    for xx in reversed([c for c in inked if c < start]):
        if lo - xx > gap: break
        lo = xx
    for xx in [c for c in inked if c > start]:
        if xx - hi > gap: break
        hi = xx
    if lo == x0 or hi == x1 - 1:
        return None
    box = {"x": gx + lo / scale, "y": gy + top / scale, "w": (hi - lo + 1) / scale, "h": (bot - top + 1) / scale}
    return box if 4 <= box["w"] <= HL_MAX_W else None

def line_band(g, cx, cy):
    """Rows of the text line under the pointer in a grab: (top, bottom, background colour) or None."""
    if not g:
        return None
    gx, gy, lw, w, h, d = g
    scale = w / lw
    px = min(w - 1, max(0, int((cx - gx) * scale)))
    py = min(h - 1, max(0, int((cy - gy) * scale)))
    count = {}
    for yy in range(max(0, py - 12), min(h, py + 13), 2):
        for xx in range(max(0, px - 40), min(w, px + 41), 2):
            i = (yy * w + xx) * 3
            c = (d[i], d[i + 1], d[i + 2]); count[c] = count.get(c, 0) + 1
    bg = max(count, key=count.get)
    def ink(xx, yy):
        i = (yy * w + xx) * 3
        return abs(d[i] - bg[0]) + abs(d[i + 1] - bg[1]) + abs(d[i + 2] - bg[2]) > 90
    near = range(max(0, px - int(30 * scale)), min(w, px + int(30 * scale) + 1))
    row_ink = [any(ink(xx, yy) for xx in near) for yy in range(h)]
    seed = next((py + o for o in (0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6) if 0 <= py + o < h and row_ink[py + o]), None)
    if seed is None:
        return None
    top = bot = seed
    while top > 0 and (row_ink[top - 1] or (top > 1 and row_ink[top - 2])): top -= 1
    while bot < h - 1 and (row_ink[bot + 1] or (bot < h - 2 and row_ink[bot + 2])): bot += 1
    while not row_ink[top]: top += 1
    while not row_ink[bot]: bot -= 1
    if (top == 0 and bot == h - 1) or bot - top < 5:
        return None
    return top, bot, bg

def tesseract(w, h, gray, psm):
    """OCR a grayscale image. Returns [(text, left, top, width, height)] in image pixels."""
    try:
        out = subprocess.run(["tesseract", "-", "-", "--psm", str(psm), "-l", OCR_LANGS, "tsv"],
                             input=b"P5\n%d %d\n255\n" % (w, h) + gray, capture_output=True, timeout=4).stdout.decode("utf-8", "replace")
    except Exception as e:
        log("ocr: failed:", e)
        return []
    words = []
    for row in out.splitlines()[1:]:
        f = row.split("\t")
        if len(f) >= 12 and f[0] == "5" and f[11].strip():
            try:
                if float(f[10]) >= OCR_MIN_CONF:
                    words.append((f[11].strip(), int(f[6]), int(f[7]), int(f[8]), int(f[9])))
            except ValueError:
                pass
    return words

def to_gray(g, top, bot, bg):
    """Rows top..bot of a grab as dark-on-light grayscale, enlarged and padded for tesseract.
    Returns (width, height, bytes, enlargement, padding)."""
    gx, gy, lw, w, h, d = g
    dark = bg[0] * 299 + bg[1] * 587 + bg[2] * 114 < 128000
    k = max(1, min(4, round(OCR_TARGET_H / (bot - top + 1))))
    pad = 12
    lut_r = [v * 299 for v in range(256)]; lut_g = [v * 587 for v in range(256)]; lut_b = [v * 114 for v in range(256)]
    rows = []
    for yy in range(top, bot + 1):
        r = d[yy * w * 3:(yy + 1) * w * 3]
        line = bytes((lut_r[r[i]] + lut_g[r[i + 1]] + lut_b[r[i + 2]]) // 1000 for i in range(0, w * 3, 3))
        if dark:
            line = bytes(255 - v for v in line)
        if k > 1:
            line = b"".join(bytes((v,)) * k for v in line)
        rows.append(line)
    bgv = max(set(rows[len(rows) // 2]), key=rows[len(rows) // 2].count)
    W = w * k + 2 * pad
    blank = bytes((bgv,)) * W
    side = bytes((bgv,)) * pad
    body = b"".join((side + line + side) * k for line in rows)
    return W, (bot - top + 1) * k + 2 * pad, blank * pad + body + blank * pad, k, pad

WORD_RE = re.compile(r"[A-Za-z][A-Za-z'’\-]*")
URL_RE = re.compile(r"(?:https?:/+|www\.)[^\s<>\"'|]+", re.I)

def clean_url(text):
    """A URL found in text, as something that can be opened, or None."""
    if "…" in text or "..." in text:
        return None                               # shortened for display: opening it would go somewhere else
    m = URL_RE.search(text)
    if not m:
        return None
    u = re.sub(r"^(https?):/+", lambda s: s.group(1).lower() + "://", m.group(0).rstrip(".,;:!?)]}>'\""), flags=re.I)
    if not u.lower().startswith("http"):
        u = "https://" + u
    host = urllib.parse.urlsplit(u).hostname or ""
    return u if re.fullmatch(r"[a-z0-9\-]+(\.[a-z0-9\-]+)+", host, re.I) else None

def read_line(g, cx, cy):
    """OCR the text line under the pointer. Returns (tokens, index of the token under the pointer or None);
    a token is (text, box in logical px)."""
    band = line_band(g, cx, cy)
    if not band:
        return [], None
    top, bot, bg = band
    gx, gy, lw, w, h, d = g
    scale = w / lw
    t2, b2 = max(0, top - 2), min(h - 1, bot + 2)
    W, H, gray, k, pad = to_gray(g, t2, b2, bg)
    toks = []
    for text, l, t, ww, hh in tesseract(W, H, gray, 7):
        toks.append((text, {"x": gx + (l - pad) / k / scale, "y": gy + top / scale, "w": ww / k / scale, "h": (bot - top + 1) / scale}))
    slack = 0.25 * (bot - top + 1) / scale
    at = next((i for i, (_, b) in enumerate(toks) if b["x"] - slack <= cx <= b["x"] + b["w"] + slack), None)
    return toks, at

def word_in_token(tok, cx):
    """The dictionary word inside an OCR token ("plot(x)," -> plot), nearest the pointer. Returns
    ([candidates, most complete first], box) or None: "well-known" is tried whole, then the part under
    the pointer; "plotData" likewise."""
    text, box = tok
    pos = (cx - box["x"]) / max(box["w"], 1) * len(text)
    def nearest(pattern, lo=0, hi=None):
        ms = list(re.compile(pattern).finditer(text, lo, len(text) if hi is None else hi))
        return min(ms, key=lambda m: 0 if m.start() <= pos <= m.end() else min(abs(pos - m.start()), abs(pos - m.end()))) if ms else None
    m = nearest(WORD_RE.pattern)
    if not m:
        return None
    cands = [m.group(0).strip("'’-")[:WORD_MAX]]
    part = nearest(r"[A-Za-z'’]+", m.start(), m.end())
    if part:
        cands.append(part.group(0).strip("'’"))
        hump = nearest(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])", part.start(), part.end())
        if hump: cands.append(hump.group(0))
    cands = [c for i, c in enumerate(cands) if c and c not in cands[:i]]
    cw = box["w"] / len(text)                     # characters are assumed equally wide inside the token
    return cands, {**box, "x": box["x"] + m.start() * cw, "w": (m.end() - m.start()) * cw}

def norm(s):
    return re.sub(r"[\W_]+", "", s.lower())

def selection_is_here(sel, toks, at):
    """Is the primary selection the text the pointer is on? The selection outlives its highlight (and belongs to
    whichever app selected last), so it only counts when it contains the word under the pointer together with
    a neighbouring word on the same line - or is exactly that word."""
    if not sel or at is None:
        return False
    s, w = norm(sel), norm(toks[at][0])
    if not w or w not in s:
        return False
    if s == w:
        return True
    prev = norm(toks[at - 1][0]) if at > 0 else ""
    nxt = norm(toks[at + 1][0]) if at + 1 < len(toks) else ""
    if (prev and prev + w in s) or (nxt and w + nxt in s):
        return True
    return not prev and not nxt and len(w) >= 4   # the only word on its line: nothing more to compare

def browser_link():
    """The URL a browser shows at the bottom of its window while the pointer is on a link, or None."""
    try:
        win = json.loads(subprocess.run(["hyprctl", "activewindow", "-j"], capture_output=True, text=True, timeout=1).stdout)
        if not BROWSER_CLASSES.search(win.get("class", "")):
            return None
        (wx, wy), (ww, wh) = win["at"], win["size"]
        lw, lh = int(ww * STATUS_W_FRAC), STATUS_H
        raw = subprocess.run(["grim", "-g", "%d,%d %dx%d" % (wx, wy + wh - lh, lw, lh), "-t", "ppm", "-"], capture_output=True, timeout=1).stdout
        magic, dims, maxval, data = raw.split(b"\n", 3)
        w, h = (int(v) for v in dims.split())
        if magic != b"P6" or len(data) < w * h * 3:
            return None
        # the status bubble sits in the bottom-left corner: its colour is the background there
        i = ((h - 4) * w + 3) * 3
        W, H, gray, k, pad = to_gray((wx, wy, lw, w, h, data), 0, h - 1, (data[i], data[i + 1], data[i + 2]))
        text = " ".join(t for t, *_ in tesseract(W, H, gray, 7))
        url = clean_url(text)
        log("browser status bar:", "link found" if url else "no link")
        return url
    except Exception as e:
        log("browser status bar: failed:", e)
        return None

def find_target(cx, cy, on_mark):
    """What the pointer is on. Returns a dict with kind = "link" | "text" | "word" | "none"."""
    g = grab(cx, cy)
    quick = word_box(g, cx, cy) or solid_box(g, cx, cy)
    on_mark(quick)                                # rough outline at once, refined after OCR
    toks, at = read_line(g, cx, cy)
    sel = selection().strip()
    here = selection_is_here(sel, toks, at)
    # screen and selection contents stay out of the log, apart from the one word pressed on
    log("ocr: %d words, pointer on %r | selection of %d chars %s" % (len(toks), toks[at][0] if at is not None else None, len(sel), "is here" if here else "is elsewhere"))
    url = (here and clean_url(sel)) or (at is not None and clean_url(toks[at][0])) or browser_link()
    if url:
        return {"kind": "link", "url": url, "hl": toks[at][1] if at is not None else quick}
    if here and not (WORD_RE.fullmatch(sel) and len(sel) <= WORD_MAX):
        on_mark(None)                             # the selection is already highlighted by its app
        return {"kind": "text", "text": sel[:TEXT_MAX], "hl": None}
    hit = word_in_token(toks[at], cx) if at is not None else None
    if hit:
        on_mark(hit[1])
        return {"kind": "word", "text": hit[0][0], "words": hit[0], "hl": hit[1]}
    return {"kind": "none", "hl": quick}

def translate(text):
    """Sentence translation (online). Returns (translation, error)."""
    cjk = sum(1 for c in text if "぀" <= c <= "鿿" or "가" <= c <= "힣")
    to = TRANSLATE_BACK if cjk > 0.3 * len(text) else TRANSLATE_TO
    try:
        # curl, not urllib: the endpoint answers Python's TLS client with 429
        raw = subprocess.run(["curl", "-sS", "--fail", "-m", str(TRANSLATE_TIMEOUT), "--max-filesize", "1000000", "--get",
                              "--data-urlencode", "q@-", TRANSLATE_URL % to], input=text.encode(), capture_output=True, timeout=TRANSLATE_TIMEOUT + 2)
        if raw.returncode:
            raise RuntimeError(raw.stderr.decode("utf-8", "replace").strip())
        data = json.loads(raw.stdout)
        out = "".join(seg[0] for seg in data[0] if seg and isinstance(seg[0], str))
        return (out, "") if out else ("", "No translation came back.")
    except Exception as e:
        log("translate: failed:", e)
        return "", "Translation failed (offline?)."

def lookup(db, word):
    row = db.execute("select word, phonetic, definition, translation, exchange from dict where word = ?", (word.lower(),)).fetchone()
    if not row and word.lower().endswith(("'s", "’s")):
        return lookup(db, word[:-2])
    if not row:
        return None
    lemma = next((p[2:] for p in (row[4] or "").split("/") if p.startswith("0:")), "")
    return {"word": row[0], "phonetic": row[1] or "", "definition": row[2] or "", "translation": row[3] or "", "lemma": lemma}

class Job:
    """One force press: finding the target runs beside the pressure tracking; the result is sent once the
    press has gone deep and the target is known, whichever comes last."""
    current = None
    lock = threading.Lock()
    def __init__(self, db, x, y):
        self.db, self.x, self.y = db, x, y
        self.target = None
        self.deep = False
        Job.current = self
        threading.Thread(target=self.run, daemon=True).start()
    def live(self): return Job.current is self
    def send(self, obj):
        with Job.lock:
            if self.live(): emit(obj)
    def run(self):
        try:
            target = find_target(self.x, self.y, lambda box: self.send({"type": "mark", "hl": box}))
        except Exception as e:
            log("target: failed:", e)
            target = {"kind": "none", "hl": None}
        with Job.lock:
            self.target = target
            go = self.deep
        if go: self.finish()
    def commit(self):
        with Job.lock:
            self.deep = True
            go = self.target is not None
        if go: threading.Thread(target=self.finish, daemon=True).start()
    def finish(self):
        t = self.target
        base = {"type": "lookup", "x": self.x, "y": self.y, "hl": t.get("hl"), "kind": t["kind"], "query": t.get("text", "")}
        if t["kind"] == "link":
            self.send({**base, "found": True, "word": t["url"], "url": t["url"], "query": t["url"]})
        elif t["kind"] == "text":
            self.send({**base, "found": True, "word": t["text"], "pending": True})
            out, err = translate(t["text"])
            self.send({**base, "found": bool(out), "word": t["text"], "translation": out, "error": err})
        elif t["kind"] == "word":
            with Job.lock:
                hit = next((h for h in (lookup(self.db, w) for w in t["words"]) if h), None)
            log("lookup:", t["words"], "found" if hit else "not in dictionary")
            self.send({**base, "found": bool(hit), **(hit or {"word": t["text"]})})
        else:
            log("lookup: nothing readable here")
            self.send({**base, "kind": "word", "found": False, "word": ""})

def main():
    global OCR_LANGS
    try:
        have = subprocess.run(["tesseract", "--list-langs"], capture_output=True, text=True, timeout=3).stdout.split()
        OCR_LANGS = "+".join([OCR_LANGS] + [l for l in OCR_EXTRA_LANGS if l in have])
    except Exception as e:
        log("force-lookup: tesseract not usable (%s) - only selections can be looked up" % e)
    db = sqlite3.connect(":memory:", check_same_thread=False)
    db.execute("create table dict (word text primary key, phonetic text, definition text, translation text, exchange text)")
    if os.path.exists(DICT_PATH):
        db = sqlite3.connect("file:%s?mode=ro" % DICT_PATH, uri=True, check_same_thread=False)
    else:
        log("force-lookup: no dictionary at %s - run setup.sh; every lookup will come back empty" % DICT_PATH)
    path = find_touchpad()
    fd = os.open(path, os.O_RDONLY)
    thunk = Thunk()
    log("force-lookup: reading", path, "| ocr languages:", OCR_LANGS)
    pressure = x = y = 0
    fingers_extra = set()
    down = thunked = False
    job = None
    def drop():
        nonlocal job
        with Job.lock: Job.current = None
        job = None
    def peek():
        nonlocal job
        px, py = cursor()
        if not CALIBRATE: job = Job(db, px, py)   # force-touch mode: find and mark the word now
        return px, py
    while True:
        select.select([fd], [], [])
        data = os.read(fd, EVENT.size * 64)
        for off in range(0, len(data) - EVENT.size + 1, EVENT.size):
            _, _, typ, code, val = EVENT.unpack_from(data, off)
            if typ == EV_ABS:
                if code == ABS_PRESSURE: pressure = val
                elif code == ABS_X: x = val
                elif code == ABS_Y: y = val
                if down and thunked and pressure <= p_click * RELEASE_THUNK_RATIO:
                    thunked = False; thunk.fire()                          # the firmware drops its own release click after a second click
                if down and not cancelled:
                    peak = max(peak, pressure)
                    start = p_click * PEEK_RATIO
                    thresh = max(p_click * DEEP_RATIO, p_click + DEEP_EXTRA)
                    if abs(x - x0) > MOVE_MAX or abs(y - y0) > MOVE_MAX or fingers_extra:
                        cancelled = True
                        if peeking and not deep: drop(); emit({"type": "cancel"})
                    elif time.monotonic() - t0 < PEEK_DELAY:
                        pass                                    # still the click itself
                    elif pressure >= thresh:
                        if not deep:
                            if not peeking:
                                px, py = peek()
                            peeking = deep = True
                            if not CALIBRATE: thunk.fire(); thunked = True  # the second click, as the card opens
                            emit({"type": "force", "p": 1.0, "x": px, "y": py})
                            emit({"type": "commit"})
                            if job: job.commit()
                    elif pressure > start and not deep:
                        if not peeking:
                            px, py = peek(); peeking = True
                        prog = round((pressure - start) / (thresh - start), 2)
                        if abs(prog - sent) >= 0.02:
                            sent = prog
                            emit({"type": "force", "p": prog, "x": px, "y": py})
            elif typ == EV_KEY:
                if code in MULTI_FINGER:
                    fingers_extra.add(code) if val else fingers_extra.discard(code)
                elif code == BTN_LEFT and val == 1:
                    down, deep, cancelled = True, False, bool(fingers_extra)
                    thunked = False
                    peeking, sent = False, -1.0
                    p_click = peak = pressure; x0, y0 = x, y; t0 = time.monotonic()
                    cx, cy = cursor()
                    emit({"type": "press", "x": cx, "y": cy})
                elif code == BTN_LEFT and val == 0 and down:
                    down = False
                    held = time.monotonic() - t0
                    log("press: click at %d, peak %d (%.1fx), held %.2fs, %s" % (
                        p_click, peak, peak / max(p_click, 1), held,
                        "cancelled" if cancelled and not deep else "DEEP" if deep else "normal"))
                    if (deep and held < HOLD_MIN) or (peeking and not deep and not cancelled):
                        drop(); emit({"type": "cancel"})     # a hard jab, or let go before going deep

if __name__ == "__main__":
    main()
