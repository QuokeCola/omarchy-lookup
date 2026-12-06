#!/usr/bin/env python3
"""Force-press lookup: press the touchpad harder than a click to enter force-touch mode; the word
under the pointer is outlined from screen pixels straight away. Go past the deep threshold and, on
release, the word is double-click-selected, looked up offline, and printed as one JSON line.
(Selecting while the finger is still down was tried and does not work reliably.)

Lines on stdout:  {"type":"press"}                      any physical click (dismisses the card)
                  {"type":"force", "p":0..1, "x","y"}    press is going past a click; p = progress to the deep threshold
                  {"type":"mark", "hl":box|null}         force-touch mode entered: where the word is on screen
                  {"type":"commit"}                      deep threshold reached: lookup will run on release
                  {"type":"lookup", "word":..., ...}     a finished lookup
                  {"type":"cancel"}                      press ended or was disqualified before going deep
Diagnostics go to stderr.
"""
import fcntl, glob, json, os, re, select, sqlite3, struct, subprocess, sys, time

# ---- tuning ----
DEEP_RATIO = 2.2      # deep press = pressure at least this many times the pressure at the click...
PEEK_RATIO = 1.25     # the card starts to grow once pressure passes this many times the click pressure
THUNK_ENABLED = False  # second haptic click via HID mode switch: OFF, it left the button stuck and broke lookups
DEEP_EXTRA = 150      # ...and at least this much above it (raw units, pad range 0-32767)
RELEASE_THUNK_RATIO = 1.1    # after a deep press, fire the replacement release click when pressure falls to this x the click pressure
MOVE_MAX = 96         # finger travel that cancels (raw units, ~32 per mm, so ~3 mm)
HOLD_MIN = 0.3        # seconds; ordinary clicks are released faster than this
HOLD_MAX = 2.0        # seconds; a longer press is a drag or a rest, not a lookup
MULTICLICK_GAP = 0.55 # seconds after the physical press before our double-click, so it is not read as a triple click
SELECT_WAIT = 0.15    # seconds for the app to publish its selection
WORD_MAX = 40
HL_HALF_W, HL_UP, HL_DOWN = 320, 26, 20   # screen strip around the pointer compared before/after selecting (logical px)
HL_DIFF = 28          # per-channel change that counts as "this pixel became selected"
HL_GAP = 8            # px of unchanged columns allowed inside one word's highlight
HL_MAX_W = 420        # wider than this is a whole line, not a word (logical px)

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

def highlight_box(a, b, cx):
    """Where did the selection highlight appear? Compares two grabs; returns a logical-pixel box or None."""
    if not a or not b or a[3:5] != b[3:5]:
        return None
    gx, gy, lw, w, h, da = a
    db_ = b[5]
    scale = w / lw
    cols, rows = [False] * w, [False] * h
    for yy in range(h):
        ra, rb = da[yy * w * 3:(yy + 1) * w * 3], db_[yy * w * 3:(yy + 1) * w * 3]
        if ra == rb:
            continue
        for xx in range(w):
            i = xx * 3
            if abs(ra[i] - rb[i]) > HL_DIFF or abs(ra[i + 1] - rb[i + 1]) > HL_DIFF or abs(ra[i + 2] - rb[i + 2]) > HL_DIFF:
                cols[xx] = rows[yy] = True
    if not any(cols):
        return None
    # the run of changed columns nearest the pointer, bridging small gaps between letters
    px = min(w - 1, max(0, int((cx - gx) * scale)))
    changed = [i for i, c in enumerate(cols) if c]
    seed = min(changed, key=lambda i: abs(i - px))
    if abs(seed - px) > 40 * scale:
        return None
    gap = HL_GAP * scale
    lo = hi = seed
    for i in reversed([c for c in changed if c < seed]):
        if lo - i > gap: break
        lo = i
    for i in [c for c in changed if c > seed]:
        if i - hi > gap: break
        hi = i
    ys = [i for i, r in enumerate(rows) if r]
    box = {"x": gx + lo / scale, "y": gy + ys[0] / scale, "w": (hi - lo + 1) / scale, "h": (ys[-1] - ys[0] + 1) / scale}
    return box if 4 <= box["w"] <= HL_MAX_W and box["h"] >= 6 else None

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

def mark_box(cx, cy):
    """Where the word under the pointer is, for the marker shown on entering force-touch mode."""
    g = grab(cx, cy)
    box = word_box(g, cx, cy) or solid_box(g, cx, cy)    # second case: the word is already selected
    log("mark:", box)
    return box

def lookup(db, word):
    row = db.execute("select word, phonetic, definition, translation, exchange from dict where word = ?", (word.lower(),)).fetchone()
    if not row and word.lower().endswith("'s"):
        return lookup(db, word[:-2])
    if not row:
        return None
    lemma = next((p[2:] for p in (row[4] or "").split("/") if p.startswith("0:")), "")
    return {"word": row[0], "phonetic": row[1] or "", "definition": row[2] or "", "translation": row[3] or "", "lemma": lemma}

def do_lookup(db, pressed_at):
    """After release: select the word with a double-click, look it up, emit the result."""
    time.sleep(max(0.05, MULTICLICK_GAP - (time.monotonic() - pressed_at)))
    subprocess.run(["wl-copy", "--primary", "--clear"], capture_output=True, timeout=1)   # so a stale selection cannot pass for a new one
    x, y = cursor()
    shot_before = grab(x, y)
    subprocess.run(["ydotool", "click", "--repeat", "2", "--next-delay", "40", "0xC0"], capture_output=True)
    time.sleep(SELECT_WAIT)
    text = selection()
    m = re.search(r"[A-Za-z][A-Za-z'\-]*", text[:200])
    if not m:
        log("lookup: nothing selectable here")
        emit({"type": "lookup", "found": False, "word": "", "x": x, "y": y})
        return
    shot_after = grab(x, y)
    box = highlight_box(shot_before, shot_after, x) or solid_box(shot_after, x, y)
    log("highlight:", box)
    word = m.group(0).strip("'-")[:WORD_MAX]
    hit = lookup(db, word)
    log("lookup:", repr(word), "found" if hit else "not in dictionary")
    emit({"type": "lookup", "found": bool(hit), "x": x, "y": y, "hl": box, **(hit or {"word": word})})

def main():
    db = sqlite3.connect(":memory:")
    db.execute("create table dict (word text primary key, phonetic text, definition text, translation text, exchange text)")
    if os.path.exists(DICT_PATH):
        db = sqlite3.connect("file:%s?mode=ro" % DICT_PATH, uri=True)
    else:
        log("force-lookup: no dictionary at %s - run setup.sh; every lookup will come back empty" % DICT_PATH)
    path = find_touchpad()
    fd = os.open(path, os.O_RDONLY)
    thunk = Thunk()
    log("force-lookup: reading", path)
    pressure = x = y = 0
    fingers_extra = set()
    down = thunked = False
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
                        if peeking: emit({"type": "cancel"})
                    elif pressure >= thresh:
                        if not deep:
                            if not peeking:
                                px, py = cursor()
                                if not CALIBRATE:
                                    emit({"type": "mark", "hl": mark_box(px, py)})
                            peeking = deep = True
                            if not CALIBRATE: thunk.fire(); thunked = True  # the second click, as the card opens
                            emit({"type": "force", "p": 1.0, "x": px, "y": py})
                            emit({"type": "commit"})
                    elif pressure > start and not deep:
                        if not peeking:
                            px, py = cursor(); peeking = True
                            if not CALIBRATE:
                                emit({"type": "mark", "hl": mark_box(px, py)})   # force-touch mode: mark the word now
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
                    emit({"type": "press"})
                elif code == BTN_LEFT and val == 0 and down:
                    down = False
                    held = time.monotonic() - t0
                    log("press: click at %d, peak %d (%.1fx), held %.2fs, %s" % (
                        p_click, peak, peak / max(p_click, 1), held,
                        "cancelled" if cancelled else "DEEP" if deep else "normal"))
                    if deep and not cancelled and HOLD_MIN <= held <= HOLD_MAX and not CALIBRATE:
                        do_lookup(db, t0)
                    elif peeking and not cancelled:
                        emit({"type": "cancel"})

if __name__ == "__main__":
    main()
