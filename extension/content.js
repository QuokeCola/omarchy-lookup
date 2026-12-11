// Force press on a word, a selection or a link: ask the force-press service whether this press went deep and,
// if it did, open the lookup card next to the pointer, keep the press from clicking, and keep the selection.
(() => {
  const TEXT_MAX = 1000;        // characters of a selection or link text that are looked up
  const WORD_MAX = 40;          // longer "words" are not looked up
  const SWAY_W = 15, SWAY_Z = 0.8;     // the dragged card's inertia: natural frequency (rad/s) and damping ratio (under 1: a slight overshoot)
  const SVG_MAX = 5000;         // pages with more SVG text elements than this skip the SVG search
  const SVG_TEXT_MAX = 2000;    // SVG text nodes longer than this are skipped
  const SCAN = 200;             // characters each side of the pointer searched for the word's edges
  const GAP = 22, EDGE = 8;     // px: card to the looked-up text, card to window edge
  const CARD_W = 380;           // px: dictionary card width (narrower in a narrow window)
  const POP_IN = 180, POP_OUT = 120;   // ms: the card popping up, and fading away
  const POP_FROM = 0.92;               // it grows from this scale, out of the pointer, when there was no build-up to follow
  const PEEK_FROM = 0.5, PEEK_TO = 0.9;   // while the pressure climbs the card grows from this scale to this one...
  const PEEK_FADE = 0.25;              // ...and from this opacity to solid
  const HOLD_PEEK = 0.4;               // long press: the card starts to show after this share of the hold time
  const HOLD_MOVE = 8;                 // px: a long press ends when the pointer travels further than this (a drag, a selection)
  const HOLD_STEP = 30;                // ms between steps of the long press's growing card
  const FOLLOW = 70;                   // ms: smoothing between pressure updates
  const POP_EASE = "cubic-bezier(0.34, 1.45, 0.64, 1)";   // the pop at the force point overshoots a little
  const RESIZE = 300;                  // ms: the card changing size (entry arrives, switching to a web page)
  const BLUR = 12;                     // px: how much the page under the card is blurred
  const EASE = "cubic-bezier(0.8, 0, 0.2, 1)";
  const TINT = "rgba(26, 29, 33, 0.66)";       // the glass: the card, the stripe and the box over the text are one element of it
  // One shape of glass: the box over the looked-up text, the card, and a stripe between them, joined the way
  // blurring the three and taking a threshold would join them. It is the zero line of
  //   smin(box(text), box(card), stripe)   with   smin(a, b) = min(a, b) - max(SMOOTH - |a - b|, 0)^2 / (4 SMOOTH)
  // where box() and stripe() are distances to a rounded box and to a curve of some thickness.
  const STRIPE = 1.25;                   // px: half the stripe's thickness
  const SMOOTH = 10;                   // px: how far the three flow into each other
  const BEND = 0.5;                    // 0 to 1: how long the stripe keeps going straight out of the text before turning to the card's centre
  const TURN = 70;                     // px either side of the diagonal over which the stripe turns from the text's side to its top or bottom
  const STRIPE_STEPS = 48;             // fewest straight pieces the stripe's curve is cut into
  const STRIPE_PIECE = 4;              // px: about how long each piece is, so a long stripe gets more of them
  const STRIPE_STEPS_MAX = 1200;       // and the most pieces
  const GRID = 1;                      // px: spacing of the points the outline is worked out on (finer than the stripe is thick)
  const CURVE = 8;                     // px: how far along a long straight side the rounding of an outline point reaches
  const SLACK = 0.03;                  // px: how far an outline point may lie off a straight run and still be dropped
  const CELLS_MAX = 6000000;           // more grid points than this (a rectangle bigger than about 3000 x 2000 px) and the spacing is widened
  const BLOCK = 8;                     // grid points per side of the blocks used to skip everything far from the stripe
  const SEAM = 2;                      // px the outline outside the card reaches under the card's edge, so the two overlap in the one cut-out
  const SHADOW = "0 8px 30px rgba(0, 0, 0, 0.45)";   // the card's shadow
  const RADIUS = 14;                   // px: the card's corners
  const NECK_RECTS = 60;               // boxes of the looked-up text considered
  const PILL_X = 6, PILL_Y = 3, PILL_R = 8;    // the glass over the looked-up text: padding and corner radius
  const FIT_SIZE = 100;                // px: font size the copy of the text is measured at
  const FIT_MIN = 0.8, FIT_MAX = 1.25; // the copy may be squeezed or stretched this much to match; beyond that the text is left as it is
  const RIM = "rgba(255, 255, 255, 0.5)";      // the 1 px light edge round the whole shape
  const SVG_NS = "http://www.w3.org/2000/svg";
  const SEGS_MAX = 300;                // pieces (words, punctuation) of text that are covered and written again; more keeps its marker
  const LINES_MAX = 12;                // lines of text that are covered; more keeps its marker
  const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const MARK = "force-lookup-mark";
  const ORIGIN = new URL(chrome.runtime.getURL("")).origin;

  let seq = 0;            // which press we are in
  let released = 0;       // last press whose button came back up
  let swallow = 0;        // press whose click must not happen
  let saved = null;       // selection to put back after that press
  let card = null;        // { host, frame, grip, neck: { low, top }, range, marked, anchor, goal, vel, held, then, x, y, left, top, w, h, peek, p, shown, moved, from }
  let live = null;        // the port following the current press

  const inRect = (r, x, y, slack = 2) => x >= r.left - slack && x <= r.right + slack && y >= r.top - slack && y <= r.bottom + slack;

  function selectionAt(e) {
    const el = e.target;
    if (el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && typeof el.selectionStart === "number")) && el.selectionStart !== el.selectionEnd) {
      const text = el.value.substring(el.selectionStart, el.selectionEnd);
      if (el.type === "password" || !text.trim()) return null;
      return { text, restore: { el, start: el.selectionStart, end: el.selectionEnd, dir: el.selectionDirection } };
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = sel.toString();
    if (!text.trim()) return null;
    const ranges = [];
    let hit = false;
    for (let i = 0; i < sel.rangeCount; i++) {
      const r = sel.getRangeAt(i);
      ranges.push(r.cloneRange());
      hit = hit || Array.from(r.getClientRects()).some(q => inRect(q, e.clientX, e.clientY));
    }
    return hit ? { text, restore: { ranges } } : null;       // null: the selection is somewhere else on the page
  }

  const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

  // the word of one text node that the pointer is really on; `at` narrows the search to around that offset
  function wordIn(node, x, y, at) {
    const from = at == null ? 0 : Math.max(0, at - SCAN);
    const piece = at == null ? node.data : node.data.slice(from, at + SCAN);
    for (const s of segmenter.segment(piece)) {
      const a = from + s.index, b = a + s.segment.length;
      if (!s.isWordLike || s.segment.length > WORD_MAX || (at != null && (b < at || a > at))) continue;
      const r = document.createRange();
      r.setStart(node, a); r.setEnd(node, b);
      // the caret snaps to the nearest text, so check the pointer is really on this word
      if (Array.from(r.getClientRects()).some(q => inRect(q, x, y))) return { text: s.segment, range: r };
    }
    return null;
  }

  // Text drawn as SVG under layers that take the pointer (Google Slides): the caret lookup sees only the top
  // layer, so look for SVG text whose box is under the pointer, whatever lies over it.
  function svgWordAt(x, y) {
    const texts = document.querySelectorAll("svg text");
    if (texts.length > SVG_MAX) return null;
    for (const el of texts) {
      if (!inRect(el.getBoundingClientRect(), x, y, 0)) continue;
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (node.data.length > SVG_TEXT_MAX) continue;
        const word = wordIn(node, x, y);
        if (word) return word;
      }
    }
    return null;
  }

  function wordAt(e) {
    if (!segmenter) return null;
    const pos = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
    const word = pos && pos.startContainer.nodeType === Node.TEXT_NODE ? wordIn(pos.startContainer, e.clientX, e.clientY, pos.startOffset) : null;
    return word || svgWordAt(e.clientX, e.clientY);
  }

  function linkAt(e) {
    const a = e.target && e.target.closest ? e.target.closest("a[href], area[href]") : null;
    if (!a || !/^https?:$/.test(a.protocol)) return null;
    const range = document.createRange();
    range.selectNodeContents(a);
    return { url: a.href, text: (a.innerText || "").replace(/\s+/g, " ").trim(), range };
  }

  function mark(range) {
    try {
      if (range && window.Highlight && CSS.highlights) CSS.highlights.set(MARK, new Highlight(range));
    } catch (err) { /* no marker on this page */ }
  }
  function unmark() {
    try { if (CSS.highlights) CSS.highlights.delete(MARK); } catch (err) { /* nothing to clear */ }
  }

  // keeps a card of this size wholly inside the window
  const inside = (left, top, w, h) => [Math.max(EDGE, Math.min(left, window.innerWidth - w - EDGE)), Math.max(EDGE, Math.min(top, window.innerHeight - h - EDGE))];

  // what the card animates; its position only glides when it is not being dragged
  const motion = glide => calm ? "none" : `opacity ${POP_IN}ms ease-out, transform ${POP_IN}ms ${POP_EASE}, width ${RESIZE}ms ${EASE}, height ${RESIZE}ms ${EASE}`
    + (glide ? `, left ${RESIZE}ms ${EASE}, top ${RESIZE}ms ${EASE}` : "");

  function place(w, h) {
    if (!card) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    w = Math.min(w, vw - 2 * EDGE); h = Math.min(h, vh - 2 * EDGE);
    let left, top;
    if (card.moved) [left, top] = inside(card.left, card.top, w, h);     // dragged somewhere: it stays there
    else {
      // on one side of the looked-up text, its middle level with the text: below, else above, right, left
      const a = anchorAll(), ax = (a.left + a.right) / 2, ay = (a.top + a.bottom) / 2;
      if (a.bottom + GAP + h <= vh - EDGE) [left, top] = inside(ax - w / 2, a.bottom + GAP, w, h);
      else if (a.top - GAP - h >= EDGE) [left, top] = inside(ax - w / 2, a.top - GAP - h, w, h);
      else if (a.right + GAP + w <= vw - EDGE) [left, top] = inside(a.right + GAP, ay - h / 2, w, h);
      else if (a.left - GAP - w >= EDGE) [left, top] = inside(a.left - GAP - w, ay - h / 2, w, h);
      else [left, top] = inside(ax - w / 2, vh, w, h);            // no side has room: along the bottom, over the text
    }
    Object.assign(card, { left, top, w, h });
    const st = card.host.style;
    // The frame jumps to its new size at once and only the box around it glides there: resizing the frame
    // itself on every step would lay its page out again each time, which is what made this stutter.
    Object.assign(card.frame.style, { width: w + "px", height: h + "px" });
    Object.assign(st, { left: left + "px", top: top + "px", width: w + "px", height: h + "px" });
    if (card.shown) return;
    card.shown = true;                                            // first size: it may now be seen
    st.transformOrigin = (card.x - left) + "px " + (card.y - top) + "px";    // it grows out of the pointer
    void card.host.offsetWidth;                                   // let the starting state take effect before any transition
    if (card.peek) follow(); else pop();
  }

  // the card follows the pressure: bigger and more solid the harder the press
  function follow() {
    if (!card || !card.shown || !card.peek) return;
    const p = card.p, st = card.host.style;
    st.transition = `opacity ${FOLLOW}ms linear, transform ${FOLLOW}ms linear`;
    st.opacity = p <= 0 ? "0" : String(Math.min(1, PEEK_FADE + (1 - PEEK_FADE) * p));
    st.transform = `scale(${PEEK_FROM + (PEEK_TO - PEEK_FROM) * p})`;
  }

  // the press went deep (or there was no build-up to follow): the card pops to full size and stays
  function pop() {
    if (!card) return;
    card.peek = false;
    try { card.frame.contentWindow.postMessage({ forceLookup: true, type: "commit" }, ORIGIN); } catch (err) { /* not loaded yet: sent again with its first size */ }
    if (!card.shown) return;
    const st = card.host.style;
    if (!calm) st.transition = motion(true);
    Object.assign(st, { opacity: "1", transform: "scale(1)", pointerEvents: "auto" });
    if (!card.popped) card.popped = performance.now();          // the stripe and the glass over the text grow from now
    fadeNeck(card.neck, "1", POP_IN);
  }

  const layer = () => {                      // a see-through sheet over the page that takes no pointer events
    const host = document.createElement("div");
    host.style.cssText = "all: initial; position: fixed; inset: 0; width: 100vw; height: 100vh; margin: 0; padding: 0; border: 0;"
      + " overflow: hidden; background: transparent; pointer-events: none; z-index: 2147483646;";
    const root = host.attachShadow({ mode: "closed" });
    (document.body || document.documentElement).appendChild(host);
    try { host.popover = "manual"; host.showPopover(); } catch (err) { /* stays an ordinary fixed box */ }
    return [host, root];
  };

  // Under the card's content: all of the glass, as one element (the card, the stripe, and the box over the
  // looked-up text), so there is no join to show between them. The card's own box only holds its content.
  function makeLow() {
    const [host, root] = layer();
    const goo = document.createElement("div");
    goo.style.cssText = `position: absolute; display: none; opacity: 0; background: ${TINT}; backdrop-filter: blur(${BLUR}px) saturate(1.4); -webkit-backdrop-filter: blur(${BLUR}px) saturate(1.4);`;
    // The card's shadow is cast from here, beneath the glass: cast by the card's own box it fell across the
    // stripe and cut the card off from it.
    const shade = document.createElement("div");
    shade.style.cssText = `position: absolute; opacity: 0; border-radius: ${RADIUS}px; box-shadow: ${SHADOW};`;
    root.appendChild(shade); root.appendChild(goo);
    return { host, goo, shade, seen: "" };
  }

  // Over the card: the looked-up text written again on its glass, piece by piece (words and punctuation),
  // each piece laid exactly over the original in the page's own font.
  function makeTop(target) {
    const [host, root] = layer();
    const words = document.createElement("div");
    words.style.cssText = "position: absolute; left: 0; top: 0; opacity: 0; margin: 0; padding: 0; color: #fff; white-space: pre; line-height: normal;";
    // the thin light edge round the whole shape: its outline drawn 2 px wide with everything inside the
    // shape masked away, which leaves the 1 px outside it and nothing where the pieces meet
    const el = (name, attrs, into) => { const n = document.createElementNS(SVG_NS, name); for (const k in attrs) n.setAttribute(k, attrs[k]); return into.appendChild(n); };
    const rim = document.createElementNS(SVG_NS, "svg");
    rim.style.cssText = "position: absolute; display: block; overflow: hidden; opacity: 0;";
    const mask = el("mask", { id: "outside", maskUnits: "userSpaceOnUse" }, rim);
    const sheet = el("rect", { fill: "#fff" }, mask);
    const hole = el("path", { fill: "#000" }, mask);
    const edge = el("path", { fill: "none", stroke: RIM, "stroke-width": 2, mask: "url(#outside)" }, rim);
    root.appendChild(rim); root.appendChild(words);
    const top = { host, rim, mask, sheet, hole, edge, words, segs: null, lines: null, at: null, shift: "", key: null };
    try { top.segs = pieces(target.ranges); if (top.segs && !measure(top)) top.segs = null; } catch (err) { top.segs = null; }
    if (!top.segs) words.textContent = "";                        // no copy: the text keeps its marker and gets the stripe only
    return top;
  }

  // the looked-up text cut into the pieces that are copied; null when there is too much of it
  function pieces(ranges) {
    if (!ranges || !segmenter) return null;
    const segs = [];
    let chars = 0;
    for (const r of ranges) {
      const within = r.commonAncestorContainer.nodeType === Node.TEXT_NODE ? r.commonAncestorContainer.parentNode : r.commonAncestorContainer;
      const walk = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (!r.intersectsNode(node)) continue;
        const a = node === r.startContainer ? r.startOffset : 0, b = node === r.endContainer ? r.endOffset : node.data.length;
        if (b <= a || !node.parentElement) continue;
        for (const g of segmenter.segment(node.data.slice(a, b))) {
          if (!g.segment.trim()) continue;
          if ((chars += g.segment.length) > TEXT_MAX || segs.length >= SEGS_MAX) return null;
          const range = document.createRange();
          range.setStart(node, a + g.index); range.setEnd(node, a + g.index + g.segment.length);
          segs.push({ range, text: g.segment, from: node.parentElement, el: null, ink: null, fit: null, box: null });
        }
      }
    }
    return segs.length ? segs : null;
  }

  // Where every piece is now: places its copy over it and works out the boxes of glass, one per line of text.
  // False when the text cannot be copied faithfully (a piece broken over two lines, a font that does not
  // match, too many lines): then it keeps its marker.
  function measure(top) {
    const live = [];
    for (const g of top.segs) {
      const boxes = Array.from(g.range.getClientRects()).filter(q => q.width && q.height);
      g.box = boxes[0] || null;
      if (boxes.length > 1) return false;
      if (!g.box) { if (g.el) g.el.style.display = "none"; continue; }       // not drawn by the page (hidden text)
      if (!g.el) {
        const cs = getComputedStyle(g.from), size = parseFloat(cs.fontSize) || 16, gap = parseFloat(cs.letterSpacing) || 0;
        g.el = document.createElement("div");
        g.el.style.cssText = `position: absolute; left: 0; top: 0; transform-origin: 0 0; font-size: ${FIT_SIZE}px;`;
        Object.assign(g.el.style, { fontFamily: cs.fontFamily, fontWeight: cs.fontWeight, fontStyle: cs.fontStyle, fontStretch: cs.fontStretch,
          fontVariant: cs.fontVariant, fontFeatureSettings: cs.fontFeatureSettings, fontKerning: cs.fontKerning, textTransform: cs.textTransform, letterSpacing: gap / size + "em" });
        g.ink = g.el.appendChild(document.createElement("span"));
        g.ink.textContent = g.text;
        top.words.appendChild(g.el);
      }
      g.el.style.display = "block";
      live.push(g);
    }
    if (!live.length) return false;
    for (const g of live) if (!g.fit) {                           // measured once, at a known size
      const a = g.el.getBoundingClientRect(), b = g.ink.getBoundingClientRect();
      g.fit = { w: b.width, h: b.height, dy: b.top - a.top };
    }
    const lines = [];
    for (const g of live) {
      const q = g.box, scale = g.fit.h ? q.height / g.fit.h : 0, squeeze = scale && g.fit.w ? q.width / (g.fit.w * scale) : 0;
      if (squeeze < FIT_MIN || squeeze > FIT_MAX) return false;
      Object.assign(g.el.style, { left: q.left + "px", top: q.top - g.fit.dy * scale + "px", fontSize: FIT_SIZE * scale + "px", transform: `scaleX(${squeeze})` });
      const on = lines.find(L => Math.min(L.bottom, q.bottom) - Math.max(L.top, q.top) > 0.5 * Math.min(L.bottom - L.top, q.height));
      if (on) { on.left = Math.min(on.left, q.left); on.right = Math.max(on.right, q.right); on.top = Math.min(on.top, q.top); on.bottom = Math.max(on.bottom, q.bottom); }
      else lines.push({ left: q.left, right: q.right, top: q.top, bottom: q.bottom });
    }
    if (lines.length > LINES_MAX) return false;
    top.lines = lines.map(L => ({ left: L.left - PILL_X, right: L.right + PILL_X, top: L.top - PILL_Y, bottom: L.bottom + PILL_Y }));
    const a = live[0].box, b = live[live.length - 1].box;
    top.ends = [live[0], live[live.length - 1]];
    top.at = [a.left, a.top, a.width, b.left, b.top];
    top.words.style.transform = top.shift = "";
    return true;
  }

  // The boxes of glass over the text as they are this frame. Only the first and last piece are looked at:
  // if both have moved the same way the page has scrolled and everything is shifted; otherwise the text was
  // laid out again and everything is measured afresh. Null when there is no copy to show.
  function track(top) {
    if (!top.segs) return null;
    const a = top.ends[0].range.getClientRects()[0], b = top.ends[1].range.getClientRects()[0];
    if (!a || !b) return null;
    let dx = a.left - top.at[0], dy = a.top - top.at[1];
    if (Math.abs(a.width - top.at[2]) > 0.25 || Math.abs(b.left - top.at[3] - dx) > 0.5 || Math.abs(b.top - top.at[4] - dy) > 0.5) {
      if (!measure(top)) return null;
      dx = dy = 0;
    }
    const shift = dx || dy ? `translate(${dx}px, ${dy}px)` : "";
    if (shift !== top.shift) top.words.style.transform = top.shift = shift;
    return top.lines.map(L => ({ left: L.left + dx, right: L.right + dx, top: L.top + dy, bottom: L.bottom + dy }));
  }

  const around = boxes => boxes.reduce((a, q) => ({ left: Math.min(a.left, q.left), right: Math.max(a.right, q.right), top: Math.min(a.top, q.top), bottom: Math.max(a.bottom, q.bottom) }));

  // The looked-up text as one box when it sits on one line, else the line of it nearest the card.
  function anchorBox(c) {
    const a = card.anchor;
    if (!a.ranges) return { left: a.x, right: a.x, top: a.y, bottom: a.y, single: false };
    const cx = c.left + c.width / 2, cy = c.top + c.height / 2;
    let best = null, near = Infinity, n = 0, l = Infinity, t = Infinity, r = -Infinity, b = -Infinity, tall = 0;
    for (const range of a.ranges) for (const q of range.getClientRects()) {
      if (!q.width && !q.height) continue;
      if (++n > NECK_RECTS) break;
      l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); tall = Math.max(tall, q.height);
      const far = Math.hypot((q.left + q.right) / 2 - cx, (q.top + q.bottom) / 2 - cy);
      if (far < near) { near = far; best = q; }
    }
    if (!best) return null;
    if (n <= NECK_RECTS && b - t <= tall * 1.5) return { left: l, right: r, top: t, bottom: b, single: true, all: { left: l, right: r, top: t, bottom: b } };
    return { left: best.left, right: best.right, top: best.top, bottom: best.bottom, single: false, all: { left: l, right: r, top: t, bottom: b } };
  }

  // all of the looked-up text (with room for its glass), or the pointer: what the card is placed beside
  function anchorAll() {
    let a = null;
    try {
      const lines = track(card.neck.top);
      if (lines) return around(lines);
      a = anchorBox({ left: card.x, top: card.y, width: 0, height: 0 });
    } catch (err) { /* the text has left the page */ }
    a = a && a.all;
    return a ? { left: a.left - PILL_X, right: a.right + PILL_X, top: a.top - PILL_Y, bottom: a.bottom + PILL_Y } : { left: card.x, right: card.x, top: card.y, bottom: card.y };
  }

  const roundBox = (x, y, cx, cy, hx, hy, r) => {               // distance to a box with rounded corners; negative inside
    const qx = Math.abs(x - cx) - hx + r, qy = Math.abs(y - cy) - hy + r;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  };
  const smin = (a, b) => { const h = Math.max(SMOOTH - Math.abs(a - b), 0); return Math.min(a, b) - h * h / (4 * SMOOTH); };
  let field = new Float32Array(0);

  // The outline of the glass outside the card: the zero line of the equation above, found on a grid and joined
  // into closed outlines. c: the card; pills: the boxes over the text, if any; line: the stripe's curve as points.
  function outline(c, pills, line, grown) {
    const pad = STRIPE + SMOOTH + 2 * GRID;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const [x, y] of line) { l = Math.min(l, x); t = Math.min(t, y); r = Math.max(r, x); b = Math.max(b, y); }
    for (const q of pills) { l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); }
    l = Math.max(l - pad, -GRID); t = Math.max(t - pad, -GRID); r = Math.min(r + pad, window.innerWidth + GRID); b = Math.min(b + pad, window.innerHeight + GRID);
    if (r - l < GRID || b - t < GRID) return null;
    let g = GRID;
    while (((r - l) / g + 3) * ((b - t) / g + 3) > CELLS_MAX) g++;
    const W = Math.ceil((r - l) / g) + 3, H = Math.ceil((b - t) / g) + 3, ox = l - g, oy = t - g;
    if (field.length < W * H) field = new Float32Array(W * H);
    const f = field, S = BLOCK * g, BW = Math.ceil(W / BLOCK), BH = Math.ceil(H / BLOCK), reach = S * 0.75;   // a block's half diagonal, and a bit
    // Which pieces of the stripe pass near each block of grid points: only those are measured there. A piece
    // further than M from a block cannot change the outline inside it.
    const lo = new Int32Array(BW * BH).fill(line.length), hi = new Int32Array(BW * BH), M = STRIPE + SMOOTH + 3 + g;
    for (let i = 1; i < line.length; i++) {
      const p = line[i - 1], q = line[i];
      const i0 = Math.max(0, Math.floor((Math.min(p[0], q[0]) - M - ox) / S)), i1 = Math.min(BW - 1, Math.floor((Math.max(p[0], q[0]) + M - ox) / S));
      const j0 = Math.max(0, Math.floor((Math.min(p[1], q[1]) - M - oy) / S)), j1 = Math.min(BH - 1, Math.floor((Math.max(p[1], q[1]) + M - oy) / S));
      for (let j = j0; j <= j1; j++) for (let k = i0; k <= i1; k++) { const bn = j * BW + k; if (i < lo[bn]) lo[bn] = i; if (i > hi[bn]) hi[bn] = i; }
    }
    const stripe = (x, y, from, to) => {                          // Infinity where no piece is near
      let best = Infinity;
      for (let i = from; i <= to; i++) {
        const ax = line[i - 1][0], ay = line[i - 1][1], dx = line[i][0] - ax, dy = line[i][1] - ay;
        const k = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, (x - ax - k * dx) ** 2 + (y - ay - k * dy) ** 2);
      }
      return Math.sqrt(best) - STRIPE * grown;
    };
    const ccx = (c.left + c.right) / 2, ccy = (c.top + c.bottom) / 2, chx = c.width / 2, chy = c.height / 2, cr = Math.min(RADIUS, chx, chy);
    // the boxes over the text, flowing into each other; they grow out of their middles when the card pops
    const ps = pills.map(q => { const hx = (q.right - q.left) / 2, hy = (q.bottom - q.top) / 2; return [(q.left + q.right) / 2, (q.top + q.bottom) / 2, hx, hy, Math.min(PILL_R, hx, hy), (1 - grown) * Math.min(hx, hy)]; });
    const text = (x, y) => { let d = Infinity; for (const q of ps) d = smin(d, roundBox(x, y, q[0], q[1], q[2], q[3], q[4]) + q[5]); return d; };
    // Only blocks near the stripe or the text's boxes are worked out, point by point (or all at once when a
    // block is deep inside a box). The rest of the grid is never visited, so a long stripe costs its own
    // length and not the area of the rectangle round it.
    const done = new Uint8Array(BW * BH), need = new Uint8Array(BW * BH), march = new Uint8Array(BW * BH);
    for (let bj = 0; bj < BH; bj++) for (let bi = 0; bi < BW; bi++) {
      const bn = bj * BW + bi, near = text(ox + (bi + 0.5) * S, oy + (bj + 0.5) * S);
      if (hi[bn] < lo[bn] && near - reach > SMOOTH) continue;                    // far from the stripe and the text's boxes: nothing here
      const deep = near + reach < -SMOOTH, iE = Math.min(W, (bi + 1) * BLOCK), jE = Math.min(H, (bj + 1) * BLOCK);
      done[bn] = 1;
      for (let j = bj * BLOCK; j < jE; j++) for (let i = bi * BLOCK; i < iE; i++) {
        const n = j * W + i;
        if (!i || !j || i === W - 1 || j === H - 1) { f[n] = 1; continue; }      // outside all round: every outline closes
        if (deep) { f[n] = -1; continue; }
        const x = ox + i * g, y = oy + j * g, dc = roundBox(x, y, ccx, ccy, chx, chy, cr);
        f[n] = Math.max(smin(smin(stripe(x, y, lo[bn], hi[bn]), dc), text(x, y)), -dc - SEAM);     // all flowing together; only what is outside the card
      }
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const j = bj + dj, i = bi + di;
        if (i < 0 || j < 0 || i >= BW || j >= BH) continue;
        need[j * BW + i] = 1;
        if (di <= 0 && dj <= 0) march[j * BW + i] = 1;
      }
    }
    for (let bj = 0; bj < BH; bj++) for (let bi = 0; bi < BW; bi++) {            // untouched neighbours of those blocks: outside
      if (!need[bj * BW + bi] || done[bj * BW + bi]) continue;
      const iE = Math.min(W, (bi + 1) * BLOCK), jE = Math.min(H, (bj + 1) * BLOCK);
      for (let j = bj * BLOCK; j < jE; j++) f.fill(1, j * W + bi * BLOCK, j * W + iE);
    }
    // where the zero line crosses each grid edge, and which crossings each square joins
    const next = new Map();
    const join = (a, b) => { for (const [p, q] of [[a, b], [b, a]]) { const v = next.get(p); if (v) v.push(q); else next.set(p, [q]); } };
    for (let bj = 0; bj < BH; bj++) for (let bi = 0; bi < BW; bi++) {
      if (!march[bj * BW + bi]) continue;
      const iE = Math.min(W - 1, (bi + 1) * BLOCK), jE = Math.min(H - 1, (bj + 1) * BLOCK);
      for (let j = bj * BLOCK; j < jE; j++) for (let i = bi * BLOCK; i < iE; i++) {
        const n = j * W + i, k = (f[n] < 0 ? 8 : 0) | (f[n + 1] < 0 ? 4 : 0) | (f[n + W + 1] < 0 ? 2 : 0) | (f[n + W] < 0 ? 1 : 0);
        if (!k || k === 15) continue;
        const T = 2 * n, B = 2 * (n + W), L = 2 * n + 1, R = 2 * (n + 1) + 1;
        if (k === 1 || k === 14) join(L, B);
        else if (k === 2 || k === 13) join(B, R);
        else if (k === 3 || k === 12) join(L, R);
        else if (k === 4 || k === 11) join(T, R);
        else if (k === 6 || k === 9) join(T, B);
        else if (k === 7 || k === 8) join(T, L);
        else if (k === 5) { join(T, R); join(L, B); }
        else { join(T, L); join(B, R); }
      }
    }
    const at = key => {
      const n = key >> 1, i = n % W, j = (n / W) | 0, a = f[n], b = f[key & 1 ? n + W : n + 1], k = a / (a - b);
      return key & 1 ? [ox + i * g, oy + (j + k) * g] : [ox + (i + k) * g, oy + j * g];
    };
    const seen = new Set(), polys = [];
    for (const start of next.keys()) {
      if (seen.has(start)) continue;
      const poly = [];
      let ref = null;
      for (let cur = start, prev = -1; cur !== undefined && !seen.has(cur);) {
        seen.add(cur);
        const p = at(cur), m = poly.length;
        // Points on a straight run are dropped: a point goes when it lies within SLACK px of the line the run
        // set off along (from its first point through its second), so a run can never bend away unnoticed.
        const A = m > 1 ? poly[m - 2] : null;
        if (A && Math.abs((ref[0] - A[0]) * (p[1] - A[1]) - (ref[1] - A[1]) * (p[0] - A[0])) < SLACK * Math.hypot(ref[0] - A[0], ref[1] - A[1])) poly[m - 1] = p;
        else { poly.push(p); ref = p; }
        const v = next.get(cur), to = v[0] !== prev ? v[0] : v[1];
        prev = cur; cur = to;
      }
      if (poly.length > 2) polys.push(poly);
    }
    return { polys, left: ox, top: oy, width: (W - 1) * g, height: (H - 1) * g };
  }

  // Redrawn every frame while the card is open, so the shape follows the page scrolling, the card being
  // dragged and the card changing size; the outline is only worked out again when something has moved.
  function draw(neck) {
    if (!card || card.neck !== neck) return;                      // the card has gone: the loop ends
    requestAnimationFrame(() => draw(neck));
    if (!card.shown) return;
    sway(performance.now());
    const { low, top } = neck;
    let c, pills = [], line = null, glass = false;
    try {
      c = card.host.getBoundingClientRect();
      const seen = getComputedStyle(card.host).opacity;           // the glass and the shadow show as much as the card does
      if (seen !== low.seen) low.shade.style.opacity = low.goo.style.opacity = top.rim.style.opacity = low.seen = seen;
      const lines = card.peek ? null : track(top);                // glass over the text and a copy of it, when it can be copied
      const box = card.peek ? null : lines ? around(lines) : anchorBox(c);
      if (box) {
        const gy = Math.max(c.top - box.bottom, box.top - c.bottom), gx = Math.max(c.left - box.right, box.left - c.right);
        if (gy > 0 || gx > 0) {
          // From the centre of the text's box to the centre of the card (from the text's facing edge when the
          // text keeps its marker and has no box). There is one such curve setting off up or down and one
          // setting off sideways; which is used turns gradually from one to the other as the card passes the
          // diagonal, so the stripe never jumps.
          // the centre of the text, moved onto the nearest line's box when the lines leave it bare (ragged lines)
          let sx = (box.left + box.right) / 2, sy = (box.top + box.bottom) / 2;
          if (lines) {
            const on = lines.reduce((a, q) => Math.max(q.top - sy, sy - q.bottom) < Math.max(a.top - sy, sy - a.bottom) ? q : a);
            if (sy < on.top || sy > on.bottom) sy = (on.top + on.bottom) / 2;
            sx = on.right - on.left > 2 * PILL_R ? Math.max(on.left + PILL_R, Math.min(sx, on.right - PILL_R)) : (on.left + on.right) / 2;
          }
          // the stripe is worked out as short straight pieces, about STRIPE_PIECE px each, so a long one stays smooth
          const steps = Math.max(STRIPE_STEPS, Math.min(STRIPE_STEPS_MAX, Math.ceil((Math.abs((c.left + c.right) / 2 - sx) + Math.abs((c.top + c.bottom) / 2 - sy)) / STRIPE_PIECE)));
          const curve = down => {                                 // u runs along the facing sides, v across the gap
            const u1 = down ? (c.left + c.right) / 2 : (c.top + c.bottom) / 2, v1 = down ? (c.top + c.bottom) / 2 : (c.left + c.right) / 2;
            const lo = down ? box.top : box.left, hi = down ? box.bottom : box.right;
            const u0 = lines ? (down ? sx : sy) : down ? (box.left + box.right) / 2 : (box.top + box.bottom) / 2;
            const v0 = lines ? (down ? sy : sx) : v1 > (lo + hi) / 2 ? hi : lo, va = v0 + BEND * (v1 - v0), pts = [];
            for (let i = 0; i <= steps; i++) {
              const s = i / steps, q = 1 - s;
              const u = q * q * (q + 3 * s) * u0 + s * s * (s + 3 * q) * u1, v = q * q * q * v0 + 3 * q * q * s * va + s * s * (s + 3 * q) * v1;
              pts.push(down ? [u, v] : [v, u]);
            }
            return pts;
          };
          const lean = Math.max(0, Math.min(1, 0.5 + (gy - gx) / (2 * TURN))), k = lean * lean * (3 - 2 * lean);
          const down = k > 0 ? curve(true) : null, side = k < 1 ? curve(false) : null;
          line = !side ? down : !down ? side : down.map((p, i) => [p[0] * k + side[i][0] * (1 - k), p[1] * k + side[i][1] * (1 - k)]);
          if (lines) { pills = lines; glass = true; }
        }                                                         // card over the text: no stripe
      }
    } catch (err) { /* the text has left the page */ }
    if (!c) return;
    // the yellow marker is under the glass only when the glass is not there
    if (card.range && !card.peek && glass === card.marked) { card.marked = !glass; if (glass) unmark(); else mark(card.range); }
    if (glass !== top.shown) { top.shown = glass; top.words.style.visibility = glass ? "visible" : "hidden"; }
    const n = v => v.toFixed(1);
    const since = card.popped ? (performance.now() - card.popped) / POP_IN : 0, grown = calm || since >= 1 ? 1 : 1 - (1 - since) ** 3;
    const key = [c.left, c.top, c.width, c.height].map(n) + "|" + grown.toFixed(3) + "|" + (line ? [line[0], line[line.length - 1]].flat().map(n) + "|" + pills.map(q => [q.left, q.top, q.right, q.bottom].map(n)) : "");
    if (key === top.key) return;
    top.key = key;
    Object.assign(low.shade.style, { left: c.left + "px", top: c.top + "px", width: c.width + "px", height: c.height + "px" });
    let shape = null;
    try { shape = line && grown > 0 && outline(c, pills, line, grown); } catch (err) { /* no stripe this frame */ }
    // One piece of glass, cut to one outline: the card's own box and whatever of the shape lies outside it.
    const l = Math.floor(Math.min(c.left, shape ? shape.left : Infinity)), t = Math.floor(Math.min(c.top, shape ? shape.top : Infinity));
    const r = Math.ceil(Math.max(c.right, shape ? shape.left + shape.width : -Infinity)), b = Math.ceil(Math.max(c.bottom, shape ? shape.top + shape.height : -Infinity));
    const round = Math.min(RADIUS, c.width / 2, c.height / 2), x = c.left - l, y = c.top - t;
    let d = `M${n(x + round)} ${n(y)}h${n(c.width - 2 * round)}a${round} ${round} 0 0 1 ${round} ${round}v${n(c.height - 2 * round)}a${round} ${round} 0 0 1 ${-round} ${round}h${n(-(c.width - 2 * round))}a${round} ${round} 0 0 1 ${-round} ${-round}v${n(-(c.height - 2 * round))}a${round} ${round} 0 0 1 ${round} ${-round}Z`;
    // The outline's points are joined by curves, not straight lines: each point becomes the control point of a
    // quadratic that starts and ends part-way along its two sides (half-way on short sides, CURVE px on long ones).
    const m = v => v.toFixed(2);
    const curved = poly => {
      const k = poly.length;
      if (k < 3) return "M" + poly.map(q => n(q[0] - l) + " " + n(q[1] - t)).join("L") + "Z";
      let out = "";
      for (let i = 0; i < k; i++) {
        const p = poly[(i + k - 1) % k], v = poly[i], q = poly[(i + 1) % k];
        const a = Math.hypot(p[0] - v[0], p[1] - v[1]), e = Math.hypot(q[0] - v[0], q[1] - v[1]);
        const u = a > 2 * CURVE ? CURVE / a : 0.5, w = e > 2 * CURVE ? CURVE / e : 0.5;
        out += (i ? "L" : "M") + m(v[0] + (p[0] - v[0]) * u - l) + " " + m(v[1] + (p[1] - v[1]) * u - t)
          + "Q" + m(v[0] - l) + " " + m(v[1] - t) + " " + m(v[0] + (q[0] - v[0]) * w - l) + " " + m(v[1] + (q[1] - v[1]) * w - t);
      }
      return out + "Z";
    };
    if (shape) d += shape.polys.map(curved).join("");
    Object.assign(low.goo.style, { display: "block", left: l + "px", top: t + "px", width: r - l + "px", height: b - t + "px", clipPath: `path("${d}")` });
    // the edge: the same outline, on a sheet 2 px bigger all round
    Object.assign(top.rim.style, { left: l - 2 + "px", top: t - 2 + "px", width: r - l + 4 + "px", height: b - t + 4 + "px" });
    top.rim.setAttribute("viewBox", `-2 -2 ${r - l + 4} ${b - t + 4}`);
    for (const m of [top.mask, top.sheet]) for (const [k, v] of [["x", -2], ["y", -2], ["width", r - l + 4], ["height", b - t + 4]]) m.setAttribute(k, v);
    top.hole.setAttribute("d", d); top.edge.setAttribute("d", d);
  }

  // the copy of the text appears with the pop and goes with the card
  function fadeNeck(neck, to, ms) {
    for (const el of [neck.top.words]) Object.assign(el.style, { transition: calm ? "none" : `opacity ${ms}ms ease-out`, opacity: to });
  }

  // The dragged card does not sit under the pointer rigidly: it follows it through a second-order low-pass
  // filter (a damped spring), x'' = SWAY_W^2 (goal - x) - 2 SWAY_Z SWAY_W x', so it has a little inertia.
  function sway(now) {
    const c = card, dt = Math.min(0.05, (now - (c.then || now)) / 1000);
    c.then = now;
    if (!c.goal) return;
    c.goal = inside(c.goal[0], c.goal[1], c.w, c.h);              // the card may have changed size meanwhile
    const pos = [c.left, c.top], vel = c.vel || (c.vel = [0, 0]);
    for (let left = dt; left > 1e-6; left -= 0.004) {
      const h = Math.min(0.004, left);
      for (const i of [0, 1]) { vel[i] += (SWAY_W * SWAY_W * (c.goal[i] - pos[i]) - 2 * SWAY_Z * SWAY_W * vel[i]) * h; pos[i] += vel[i] * h; }
    }
    const kept = inside(pos[0], pos[1], c.w, c.h);                // it does not swing out of the window
    for (const i of [0, 1]) if (kept[i] !== pos[i]) { pos[i] = kept[i]; vel[i] = 0; }
    const still = !c.held && Math.hypot(c.goal[0] - pos[0], c.goal[1] - pos[1]) < 0.3 && Math.hypot(vel[0], vel[1]) < 8;
    [c.left, c.top] = still || calm ? c.goal : pos;
    Object.assign(c.host.style, { left: c.left + "px", top: c.top + "px" });
    if (still || (calm && !c.held)) { c.goal = null; c.vel = null; c.host.style.transition = motion(true); }
  }

  // dragging the card by its top strip
  function grab(e) {
    if (e.button !== 0 || !card || card.peek || !card.shown) return;
    const c = card, grip = c.grip, id = e.pointerId, sx = e.clientX, sy = e.clientY, from = c.goal ? c.goal.slice() : [c.left, c.top], rest = grip.style.height;
    e.preventDefault();
    try { grip.setPointerCapture(id); } catch (err) { /* the window listeners below still follow the pointer */ }
    c.host.style.transition = motion(false);
    c.goal = from.slice(); c.held = true;                         // from here sway() moves the card after the pointer
    // While dragging, the strip covers the whole card and the frame takes no pointer events, so the moves
    // reach this page and not the card's frame, which would swallow them.
    Object.assign(grip.style, { cursor: "grabbing", height: "100%" });
    c.frame.style.pointerEvents = "none";
    const move = m => {
      if (m.pointerId !== id) return;
      c.goal = inside(from[0] + m.clientX - sx, from[1] + m.clientY - sy, c.w, c.h);
      c.moved = true;
    };
    const drop = m => {
      if (m.pointerId !== id) return;
      for (const t of ["pointermove", "pointerup", "pointercancel"]) window.removeEventListener(t, t === "pointermove" ? move : drop, true);
      Object.assign(grip.style, { cursor: "grab", height: rest });
      c.frame.style.pointerEvents = "";
      c.held = false;                                             // sway() lets it settle, then hands its position back to the transitions
    };
    for (const t of ["pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, t === "pointermove" ? move : drop, true);
  }

  function closeCard(now) {
    unmark();
    if (!card) return;
    const host = card.host, neck = card.neck, shrink = card.peek ? PEEK_FROM : 0.97;     // let go early: back into the pointer
    const clear = () => { host.remove(); neck.low.host.remove(); neck.top.host.remove(); };
    card = null;
    if (now || calm) return clear();
    Object.assign(host.style, { transition: `opacity ${POP_OUT}ms ease-out, transform ${POP_OUT}ms ease-out`, opacity: "0", transform: `scale(${shrink})`, pointerEvents: "none" });
    fadeNeck(neck, "0", POP_OUT);
    for (const el of [neck.low.shade, neck.low.goo, neck.top.rim]) Object.assign(el.style, { transition: `opacity ${POP_OUT}ms ease-out`, opacity: "0" });
    setTimeout(clear, POP_OUT + 30);
  }

  function openCard(target, x, y, peek) {
    closeCard(true);
    const low = makeLow();                                       // first, so the card lies over it
    // invisible until the card reports its size
    const host = document.createElement("div");
    host.style.cssText = `all: initial; position: fixed; inset: auto; margin: 0; padding: 0; border: 0; overflow: hidden; border-radius: ${RADIUS}px;`
      + " background: transparent; z-index: 2147483647; opacity: 0; pointer-events: none; left: 0;"
      + (calm ? "" : ` transform: scale(${peek ? PEEK_FROM : POP_FROM});`)
      + " top: 0; width: 380px; height: 120px;"
      + " color-scheme: light;";
    const frame = document.createElement("iframe");
    frame.style.cssText = "display: block; border: 0; width: 380px; height: 120px; max-width: none; max-height: none; background: transparent; color-scheme: light;";
    frame.src = chrome.runtime.getURL("card.html") + "#" + encodeURIComponent(JSON.stringify({
      text: target.text, url: target.url || "", w: Math.min(CARD_W, window.innerWidth - 2 * EDGE), committed: !peek }));
    // the strip the card is dragged by lies over the card's title; the card says how tall that is
    const grip = document.createElement("div");
    grip.style.cssText = "position: absolute; left: 0; top: 0; right: 0; height: 0; cursor: grab; touch-action: none;";
    grip.addEventListener("pointerdown", grab);
    const root = host.attachShadow({ mode: "closed" });
    root.appendChild(frame); root.appendChild(grip);
    (document.body || document.documentElement).appendChild(host);
    try { host.popover = "manual"; host.showPopover(); } catch (err) { /* stays an ordinary fixed box */ }
    const neck = { low, top: makeTop(target) };                  // last, so the text's copy lies over everything
    card = { host, frame, grip, neck, range: target.range || null, marked: true, anchor: target.ranges ? { ranges: target.ranges } : { x, y }, x, y, peek: !!peek, p: 0, shown: false, moved: false };
    mark(target.range);
    draw(neck);
  }

  window.addEventListener("message", e => {
    if (!card || e.source !== card.frame.contentWindow || e.origin !== ORIGIN || !e.data || e.data.forceLookup !== true) return;
    if (e.data.type === "size") {
      card.grip.style.height = Math.max(0, Math.min(Number(e.data.grip) || 0, 80)) + "px";
      place(Number(e.data.w) || 380, Number(e.data.h) || 120);
      if (!card.peek) { try { card.frame.contentWindow.postMessage({ forceLookup: true, type: "commit" }, ORIGIN); } catch (err) { /* frame gone */ } }
    }
    else if (e.data.type === "close") closeCard(false);
  });

  window.addEventListener("keydown", e => { if (e.key === "Escape" && card) closeCard(false); }, true);
  window.addEventListener("pagehide", () => closeCard(true));

  // What opens the card, as chosen on the settings page: a force press (asked of the service), a long press
  // (timed here, so it needs no service and no special touchpad), or either.
  let trigger = ForceLookupSettings.TRIGGER, holdMs = ForceLookupSettings.HOLD_MS, holdTimer = 0, holdAt = null;
  const readSettings = () => ForceLookupSettings.read().then(v => { trigger = v.trigger; holdMs = v.holdMs; });
  readSettings();
  try { chrome.storage.onChanged.addListener(readSettings); } catch (err) { /* extension reloaded under this page */ }
  const endHold = () => { clearInterval(holdTimer); holdTimer = 0; holdAt = null; };
  window.addEventListener("mousemove", e => {
    if (holdAt && Math.hypot(e.clientX - holdAt.x, e.clientY - holdAt.y) > HOLD_MOVE) holdAt.moved();
  }, true);

  window.addEventListener("mousedown", e => {
    if (!e.isTrusted) return;
    const onCard = card && e.composedPath().includes(card.host);
    if (card && !onCard) closeCard(false);                                  // a press anywhere else closes the card
    if (e.button !== 0 || onCard) return;                                   // a press on the card looks nothing up
    const mine = ++seq;
    saved = null; swallow = 0;
    endHold();
    if (live) { try { live.disconnect(); } catch (err) { /* already closed */ } live = null; }
    let target = null, restore = { clear: true };
    try {
      const sel = selectionAt(e), link = sel ? null : linkAt(e), word = sel || link ? null : wordAt(e);
      if (sel) { target = { text: sel.text.slice(0, TEXT_MAX), ranges: sel.restore.ranges }; restore = sel.restore; }
      else if (link) target = { text: link.text.slice(0, TEXT_MAX), url: link.url, range: link.range, ranges: [link.range] };
      else if (word) target = { text: word.text, range: word.range, ranges: [word.range] };
    } catch (err) { /* odd page: nothing to look up */ }
    if (!target) return;                                                    // nothing here: the service is not even asked
    const x = e.clientX, y = e.clientY;
    // Each way of triggering reports how far along it is (0 to 1) and then yes or no. The card follows whichever
    // is further along, opens for good at the first yes, and goes away when none is left that could say yes.
    const useForce = trigger !== "hold", useHold = trigger !== "force";
    let done = false, pForce = 0, pHold = 0, forceOn = useForce, holdOn = useHold;
    const letGo = () => { if (card && card.peek) closeCard(false); };
    const grow = () => {
      if (done || mine !== seq || calm || released === mine) return;
      const p = Math.max(pForce, pHold);
      if (!card) { if (p <= 0) return; openCard(target, x, y, true); }
      if (card.peek) { card.p = p; follow(); }
    };
    const yes = () => {
      if (done || mine !== seq) return;
      done = true; endHold();
      if (released !== mine) {                                              // no click, keep the selection, open for good
        swallow = mine; saved = restore;
        if (card && card.peek) pop(); else openCard(target, x, y, false);
      } else letGo();                                                       // already let go
    };
    const no = which => {
      if (done || mine !== seq) return;
      if (which === "force") { forceOn = false; pForce = 0; } else { holdOn = false; pHold = 0; endHold(); }
      if (forceOn || holdOn) return grow();                                 // the other way may still say yes
      done = true; letGo();                                                 // an ordinary click
    };
    if (useForce) {
      let port;
      try { port = chrome.runtime.connect({ name: "press" }); } catch (err) { port = null; }     // extension reloaded under this page
      if (!port) { forceOn = false; if (!useHold) return; }
      else {
        live = port;
        port.onMessage.addListener(m => {
          if (typeof m.p === "number") { if (forceOn) { pForce = m.p; grow(); } }                 // the pressure is climbing
          else if ("force" in m) { if (m.force) yes(); else no("force"); }
        });
        port.onDisconnect.addListener(() => { void chrome.runtime.lastError; no("force"); });
      }
    }
    if (useHold) {
      const t0 = performance.now(), from = holdMs * HOLD_PEEK;
      holdAt = { x, y, moved: () => no("hold") };
      holdTimer = setInterval(() => {
        if (done || mine !== seq || released === mine) return endHold();
        const t = performance.now() - t0;
        if (t >= holdMs) return yes();
        pHold = Math.max(0, (t - from) / (holdMs - from)); grow();
      }, HOLD_STEP);
    }
  }, true);

  function putBack() {
    const s = saved; saved = null;
    if (!s) return;
    try {
      if (s.el) { s.el.setSelectionRange(s.start, s.end, s.dir); return; }
      const sel = window.getSelection();
      sel.removeAllRanges();
      if (s.ranges) for (const r of s.ranges) sel.addRange(r);
    } catch (err) { /* the page changed meanwhile */ }
  }

  window.addEventListener("mouseup", e => {
    if (e.button !== 0) return;
    released = seq;
    endHold();
    if (card && card.peek) closeCard(false);         // let go before the force point
    if (!swallow || swallow !== seq) return;
    setTimeout(() => { putBack(); swallow = 0; }, 0);    // after the browser has collapsed the selection and sent the click
  }, true);

  window.addEventListener("click", e => {
    if (e.button !== 0 || !e.isTrusted || !swallow || swallow !== seq) return;   // only the click of the force press itself
    swallow = 0;
    e.preventDefault();                             // no navigation
    e.stopImmediatePropagation();                   // and no click handlers on the page
    setTimeout(putBack, 0);
  }, true);

  window.addEventListener("dragstart", e => { if (swallow && swallow === seq) e.preventDefault(); }, true);   // the pressed link is not dragged off
})();
