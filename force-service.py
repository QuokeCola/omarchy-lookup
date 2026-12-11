#!/usr/bin/env python3
"""Force-press service for a pressure-sensing touchpad.

Reads the touchpad's raw pressure and answers one question for apps on this machine: did the press that
just started become a force press? It never looks at the screen and never acts on its own; what a force
press does is up to the app that asks (see extension/ for the Chrome client).

API, on 127.0.0.1 only, JSON in and out:
  POST /press    held open until the current press is decided  ->  {"force": true|false}
                 true is only ever sent while the finger is still down, so the caller can stop the click
  POST /press/stream   the same press as a stream of JSON lines: {"p": 0.0-1.0} while the pressure climbs from
                 the start of a firm press (0) to the force point (1), then one {"force": true|false} and the end
  POST /config   {} -> the adjustable settings: {"deep_ratio", "peek_ratio", "hold_min", "defaults", "limits"};
                 {"deep_ratio": n, ...} sets and saves them, {"reset": true} restores the defaults
  POST /pressure/stream   the pad's pressure, live, as JSON lines for a settings page: {"r": pressure as a
                 multiple of the last click's pressure, "s": "idle"|"down"|"deep"|"force"|"cancelled"}
  POST /define   {"word": "..."}  ->  {"found": true, "word", "phonetic", "definition", "translation", "lemma"}
                 from the local dictionary built by setup.sh
"""
import glob, http.server, json, os, select, sqlite3, struct, sys, threading, time

# ---- tuning ----
DEEP_RATIO = 2.2      # force press = pressure at least this many times the pressure at the click... (adjustable: /config)
DEEP_EXTRA = 150      # ...and at least this much above it (raw units, pad range 0-32767)
PEEK_RATIO = 1.25     # progress (the "p" of /press/stream) runs from this many times the click pressure (0) to the force point (1) (adjustable: /config)
DEFAULTS = {"deep_ratio": DEEP_RATIO, "peek_ratio": PEEK_RATIO, "hold_min": 0.3}
LIMITS = {"deep_ratio": (1.3, 5.0), "peek_ratio": (1.05, 3.0), "hold_min": (0.05, 1.5)}   # what /config accepts; values outside are pulled in
RATIO_GAP = 0.1       # the preview point is kept at least this far below the force point
LIVE_INTERVAL = 0.03  # seconds between lines of /pressure/stream at most
LIVE_QUIET = 1.0      # seconds without a change after which /pressure/stream sends an empty line, to notice a caller that left
LIVE_MAX = 600.0      # seconds after which /pressure/stream ends; the page asks again
PROGRESS_STEP = 0.02  # progress changes smaller than this are not sent
MOVE_MAX = 96         # finger travel since the click that rules a force press out (raw units, ~32 per mm, so ~3 mm)
PEEK_DELAY = 0.2      # seconds after the click before pressure counts: ordinary clicks spike to ~2x and are over by then
STILL_TIME = 0.15     # seconds...
STILL_MAX = 40        # ...in which the finger may travel at most this far (raw units): a drag is not a force press
HOLD_MIN = 0.3        # seconds the press must have lasted before it is reported; a hard jab is released sooner (adjustable: /config)
PORT = 47613
ALLOWED_ORIGINS = {"chrome-extension://plnfindghinpdblkpfkblkfhcdjioccd"}   # the extension's fixed id (the "key" in its manifest)
PRESS_AGE = 1.0       # seconds: a request belongs to the press that began at most this long before it
PRESS_WAIT = 5.0      # seconds a request is held open; a press not decided by then is answered "not force"
WORD_MAX = 80
# ----------------

EV_KEY, EV_ABS = 1, 3
BTN_LEFT, BTN_TOUCH, ABS_X, ABS_Y, ABS_PRESSURE = 0x110, 0x14a, 0x00, 0x01, 0x18
MULTI_FINGER = (0x14d, 0x14e, 0x14f, 0x148)   # BTN_TOOL_DOUBLETAP .. QUINTTAP
EVENT = struct.Struct("qqHHi")
DICT_PATH = os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "omarchy-lookup", "dict.sqlite")

CONFIG_PATH = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "omarchy-lookup", "config.json")

def log(*a): print(*a, file=sys.stderr, flush=True)

def config():
    return {"deep_ratio": DEEP_RATIO, "peek_ratio": PEEK_RATIO, "hold_min": HOLD_MIN, "defaults": DEFAULTS, "limits": LIMITS}

def set_config(new, save=True):
    """Takes the thresholds from new (missing or unusable ones stay as they are), within LIMITS."""
    global DEEP_RATIO, PEEK_RATIO, HOLD_MIN
    v = {"deep_ratio": DEEP_RATIO, "peek_ratio": PEEK_RATIO, "hold_min": HOLD_MIN}
    if new.get("reset") is True:
        v = dict(DEFAULTS)
    for k, (lo, hi) in LIMITS.items():
        x = new.get(k)
        if isinstance(x, (int, float)) and not isinstance(x, bool) and x == x:
            v[k] = round(max(lo, min(hi, float(x))), 3)
    v["peek_ratio"] = min(v["peek_ratio"], round(v["deep_ratio"] - RATIO_GAP, 3))
    DEEP_RATIO, PEEK_RATIO, HOLD_MIN = v["deep_ratio"], v["peek_ratio"], v["hold_min"]
    if save:
        try:
            os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
            with open(CONFIG_PATH + ".tmp", "w") as f: json.dump(v, f)
            os.replace(CONFIG_PATH + ".tmp", CONFIG_PATH)
        except OSError as e:
            log("force-service: could not save %s (%s)" % (CONFIG_PATH, e))

def load_config():
    try:
        with open(CONFIG_PATH) as f: saved = json.load(f)
        if isinstance(saved, dict): set_config(saved, save=False)
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as e:
        log("force-service: ignoring %s (%s)" % (CONFIG_PATH, e))

class Live:
    """What /pressure/stream shows. Only kept up to date while somebody is watching."""
    watchers = 0
    seq = 0
    state = {"r": 0, "s": "idle"}
    changed = threading.Condition()
    detector = None
    @classmethod
    def publish(cls):
        if not cls.watchers or cls.detector is None:
            return
        state = cls.detector.snapshot()
        if state != cls.state:
            with cls.changed:
                cls.state = state; cls.seq += 1
                cls.changed.notify_all()

def find_touchpad():
    for name_file in sorted(glob.glob("/sys/class/input/event*/device/name")):
        if "Touchpad" in open(name_file).read():
            return "/dev/input/" + name_file.split("/")[4]
    sys.exit("no touchpad found")

class Press:
    """One physical press of the touchpad button."""
    current = None
    def __init__(self):
        self.t0 = time.monotonic()
        self.force = False
        self.progress = 0.0
        self.decided = threading.Event()
        self.changed = threading.Condition()
        Press.current = self
    def decide(self, force):
        if not self.decided.is_set():
            self.force = force
            self.decided.set()
            with self.changed: self.changed.notify_all()
    def set_progress(self, p):
        if abs(p - self.progress) >= PROGRESS_STEP or (p in (0.0, 1.0) and p != self.progress):
            self.progress = p
            with self.changed: self.changed.notify_all()

def open_dict():
    if os.path.exists(DICT_PATH):
        return sqlite3.connect("file:%s?mode=ro" % DICT_PATH, uri=True, check_same_thread=False)
    log("force-service: no dictionary at %s - run setup.sh; /define will find nothing" % DICT_PATH)
    return None

DB, DB_LOCK = None, threading.Lock()

def define(word):
    if DB is None or not word:
        return None
    with DB_LOCK:
        row = DB.execute("select word, phonetic, definition, translation, exchange from dict where word = ?", (word.lower(),)).fetchone()
    if not row and word.lower().endswith(("'s", "’s")):
        return define(word[:-2])
    if not row:
        return None
    lemma = next((p[2:] for p in (row[4] or "").split("/") if p.startswith("0:")), "")
    return {"found": True, "word": row[0], "phonetic": row[1] or "", "definition": row[2] or "", "translation": row[3] or "", "lemma": lemma}

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def answer(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        # A browser always sends Origin with a POST and a page cannot fake it, so web pages are refused here;
        # a request without Origin can only come from a program already running on this machine.
        origin = self.headers.get("Origin")
        if origin is not None and origin not in ALLOWED_ORIGINS:
            return self.answer(403, {"error": "origin not allowed"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n)) if 0 < n <= 4096 else {}
        except Exception:
            body = {}
        if self.path == "/press":
            press = Press.current
            if press is None or time.monotonic() - press.t0 > PRESS_AGE:
                return self.answer(200, {"force": False})     # a click from a mouse, or a press that is long over
            press.decided.wait(PRESS_WAIT)
            return self.answer(200, {"force": press.decided.is_set() and press.force})
        if self.path == "/press/stream":
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()                                # no length: the body ends when the connection closes
            def line(obj):
                self.wfile.write((json.dumps(obj) + "\n").encode()); self.wfile.flush()
            press = Press.current
            try:
                if press is None or time.monotonic() - press.t0 > PRESS_AGE:
                    return line({"force": False})
                end, sent = time.monotonic() + PRESS_WAIT, 0.0
                while not press.decided.is_set() and time.monotonic() < end:
                    with press.changed:
                        if press.progress == sent and not press.decided.is_set():
                            press.changed.wait(0.25)
                    if press.progress != sent and not press.decided.is_set():
                        sent = press.progress
                        line({"p": round(sent, 2)})
                line({"force": press.decided.is_set() and press.force})
            except OSError:
                pass                                          # the caller went away
            return
        if self.path == "/config":
            if isinstance(body, dict) and body:
                set_config(body)
                log("config: force at %.2fx, preview from %.2fx, after %.2fs" % (DEEP_RATIO, PEEK_RATIO, HOLD_MIN))
            return self.answer(200, config())
        if self.path == "/pressure/stream":
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            with Live.changed: Live.watchers += 1
            try:
                end, sent = time.monotonic() + LIVE_MAX, -1
                if Live.detector is not None:
                    with Live.changed: Live.state = Live.detector.snapshot(); Live.seq += 1
                while time.monotonic() < end:
                    with Live.changed:
                        if Live.seq == sent: Live.changed.wait(LIVE_QUIET)
                        fresh, state, seq = Live.seq != sent, Live.state, Live.seq
                    self.wfile.write((json.dumps(state if fresh else {}) + "\n").encode()); self.wfile.flush()
                    sent = seq
                    time.sleep(LIVE_INTERVAL)
            except OSError:
                pass                                          # the caller went away
            finally:
                with Live.changed: Live.watchers -= 1
            return
        if self.path == "/define":
            word = body.get("word") if isinstance(body, dict) else None
            hit = define(word[:WORD_MAX]) if isinstance(word, str) else None
            return self.answer(200, hit or {"found": False})
        self.answer(404, {"error": "unknown path"})

def serve():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()

class Detector:
    """Turns the touchpad's raw events into one decision per press. feed() takes each event, tick() is called
    while a deep press waits out HOLD_MIN; both take the current time so recorded presses can be replayed."""
    def __init__(self):
        self.pressure = self.x = self.y = 0
        self.fingers_extra = set()
        self.down = self.deep = self.cancelled = self.touch = False
        self.press = None
        self.p_click = self.peak = self.x0 = self.y0 = 0
        self.t0 = 0.0
        self.trail = []
    def snapshot(self):
        """For /pressure/stream: the pressure as a multiple of the last click's, and how far the press has got."""
        r = round(self.pressure / self.p_click, 2) if self.touch and self.p_click > 0 else 0
        s = ("idle" if not self.down else "force" if self.press.force else "cancelled" if self.cancelled
             else "deep" if self.deep else "down")
        return {"r": r, "s": s}
    def waiting(self):
        return self.down and self.deep and not self.press.decided.is_set()
    def tick(self, now):
        if self.waiting() and now - self.t0 >= HOLD_MIN:
            self.press.decide(True)
    def feed(self, typ, code, val, now):
        if typ == EV_ABS:
            if code == ABS_PRESSURE: self.pressure = val
            elif code == ABS_X: self.x = val
            elif code == ABS_Y: self.y = val
            if self.down and not self.cancelled and not self.deep:
                trail = self.trail
                trail.append((now, self.x, self.y))
                while trail[0][0] < now - STILL_TIME: trail.pop(0)
                moving = (max(p[1] for p in trail) - min(p[1] for p in trail) > STILL_MAX
                          or max(p[2] for p in trail) - min(p[2] for p in trail) > STILL_MAX)
                self.peak = max(self.peak, self.pressure)
                start = self.p_click * PEEK_RATIO
                thresh = max(self.p_click * DEEP_RATIO, self.p_click + DEEP_EXTRA)
                if abs(self.x - self.x0) > MOVE_MAX or abs(self.y - self.y0) > MOVE_MAX or self.fingers_extra:
                    self.cancelled = True
                    self.press.decide(False)
                elif now - self.t0 < PEEK_DELAY or moving:
                    pass                                        # still the click itself, or the finger is travelling (a drag)
                elif self.pressure >= thresh:
                    self.deep = True
                    self.press.set_progress(1.0)
                else:
                    self.press.set_progress(max(0.0, min(1.0, (self.pressure - start) / (thresh - start))))
            self.tick(now)
        elif typ == EV_KEY:
            if code == BTN_TOUCH:
                self.touch = bool(val)                           # only for /pressure/stream
            elif code in MULTI_FINGER:
                self.fingers_extra.add(code) if val else self.fingers_extra.discard(code)
            elif code == BTN_LEFT and val == 1:
                if self.press: self.press.decide(False)
                self.down, self.deep, self.cancelled = True, False, bool(self.fingers_extra)
                self.p_click = self.peak = self.pressure; self.x0, self.y0 = self.x, self.y; self.t0 = now
                self.trail = [(now, self.x, self.y)]
                self.press = Press()
                if self.cancelled: self.press.decide(False)
            elif code == BTN_LEFT and val == 0 and self.down:
                self.down = False
                self.press.decide(False)                         # no-op if it was already reported as a force press
                log("press: click at %d, peak %d (%.1fx), held %.2fs, %s" % (
                    self.p_click, self.peak, self.peak / max(self.p_click, 1), now - self.t0,
                    "FORCE" if self.press.force else "cancelled" if self.cancelled else "normal"))

def main():
    global DB
    DB = open_dict()
    load_config()
    path = find_touchpad()
    fd = os.open(path, os.O_RDONLY)
    try:
        serve()
    except OSError as e:
        sys.exit("force-service: port %d not available (%s)" % (PORT, e))
    log("force-service: reading %s, answering on 127.0.0.1:%d" % (path, PORT))
    det = Live.detector = Detector()
    while True:
        ready, _, _ = select.select([fd], [], [], 0.02 if det.waiting() else None)
        if not ready:
            det.tick(time.monotonic())
            Live.publish()
            continue
        data = os.read(fd, EVENT.size * 64)
        now = time.monotonic()
        for off in range(0, len(data) - EVENT.size + 1, EVENT.size):
            _, _, typ, code, val = EVENT.unpack_from(data, off)
            det.feed(typ, code, val, now)
        Live.publish()

if __name__ == "__main__":
    main()
