// The lookup card. Runs as an extension page inside a frame the content script places next to the pointer.
(() => {
  const DICT_MAX_H = 440;                    // dictionary card: the height past which it scrolls
  const DICT_PAD = 24;                       // #dict top + bottom padding in card.css
  const WEB_W = 760, WEB_H = 560;            // card with a web page in it; the content script shrinks it to fit the window
  const LOAD_DELAY = 350;                    // ms: a web page starts loading this long after the card began to open or resize
                                             // (the content script's resize takes 300), so loading does not fight the animation
  const FADE_OUT = 120;                      // ms: a shown web page fades away before the card leaves it (#page transition in card.css)
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const WORD_RE = /^\p{L}[\p{L}\p{M}'’\-]*$/u;

  let data = {};
  try { data = JSON.parse(decodeURIComponent(location.hash.slice(1))); } catch (e) { /* opened by hand */ }
  const CARD_W = Math.max(200, Math.min(380, Number(data.w) || 380));   // dictionary card width, as the content script will place it
  const text = String(data.text || "").trim();
  const link = /^https?:\/\//.test(data.url || "") ? data.url : "";
  const isWord = WORD_RE.test(text) && text.length <= 40;
  const $ = id => document.getElementById(id);
  const say = msg => parent.postMessage(Object.assign({ forceLookup: true }, msg), "*");

  const tabs = [];
  if (link) tabs.push(["link", "Preview"]);
  if (text) tabs.push(["dict", isWord ? "Dictionary" : "Translate"], ["search", "Search"]);
  if (!tabs.length) { say({ type: "close" }); return; }

  let host = "";
  try { host = new URL(link).hostname; } catch (e) { /* no link */ }
  $("title").textContent = link ? host : text;
  $("title").classList.toggle("small", !!link || !isWord);

  let tab = "", want = "", me = null, lastTried = "", dictLoaded = false;
  let lang = ForceLookupSettings.LANG, searchUrl = ForceLookupSettings.ENGINES[ForceLookupSettings.SEARCH][1];   // until the options are read

  // While the press is still on its way to the force point the card is only a preview of itself: nothing
  // is sent to the network (translation, web pages) until the content script says the press went deep.
  let commit;
  const committed = new Promise(done => { commit = done; });
  if (data.committed) commit();
  addEventListener("message", e => { if (e.source === parent && e.data && e.data.forceLookup === true && e.data.type === "commit") commit(); });

  function size() {
    const grip = Math.round($("titlerow").getBoundingClientRect().bottom);    // the strip the content script lets the card be dragged by
    if (tab === "dict") say({ type: "size", grip, w: CARD_W, h: Math.min(DICT_MAX_H, document.querySelector("header").offsetHeight + $("inner").offsetHeight + DICT_PAD + 2) });
    else say({ type: "size", grip, w: WEB_W, h: WEB_H });
  }

  let loadTimer = 0;

  function waitFor(url) {                    // placeholder now, the page itself a moment later
    clearTimeout(loadTimer);
    $("failed").hidden = true;
    $("page").classList.add("pending");
    $("loading").hidden = false;
    $("open").href = url;
  }

  function load(url) {
    waitFor(url);
    lastTried = url;
    $("page").src = url;
  }

  $("page").addEventListener("load", () => {
    if (tab === "dict" || !lastTried || $("page").getAttribute("src") === "about:blank") return;
    $("page").classList.remove("pending");
    $("loading").hidden = true;
  });

  function show(name) {
    want = name;
    for (const b of $("tabs").children) b.classList.toggle("current", b.dataset.tab === name);
    // leaving a web page that is showing: it fades away first, then the card changes
    if (tab && tab !== "dict" && tab !== name && !calm && !$("page").classList.contains("pending")) {
      clearTimeout(loadTimer);
      $("page").classList.add("pending");
      setTimeout(() => { if (want === name) swap(name); }, FADE_OUT);
    } else swap(name);
  }

  function swap(name) {
    tab = name;
    const web = name !== "dict";
    document.body.classList.toggle("web", web);
    $("card").style.width = web ? "" : CARD_W + "px";      // fixed, so the text can be measured before the frame has a size
    $("dict").hidden = web; $("web").hidden = !web; $("open").hidden = !web;
    if (web) {
      const url = name === "link" ? link : searchUrl.replace("%s", () => encodeURIComponent(text));
      waitFor(url);
      $("page").src = "about:blank";
      committed.then(() => { if (tab === name) loadTimer = setTimeout(() => { if (tab === name) load(url); }, LOAD_DELAY); });
    }
    else { clearTimeout(loadTimer); $("page").src = "about:blank"; if (!dictLoaded) { dictLoaded = true; loadDict(); } }
    size();
  }

  function set(id, value) { $(id).textContent = value || ""; $(id).hidden = !value; }

  function ask(msg) {
    return new Promise(done => {
      try { chrome.runtime.sendMessage(msg, v => { void chrome.runtime.lastError; done(v || {}); }); } catch (e) { done({}); }
    });
  }

  async function loadDict() {
    if (isWord) {
      set("main", "…"); size();
      const d = await ask({ type: "define", word: text });
      if (d.found) {
        $("phonetic").textContent = d.phonetic ? "/" + d.phonetic + "/" : "";
        set("note", d.lemma && d.lemma.toLowerCase() !== text.toLowerCase() ? "form of " + d.lemma : "");
        // The offline dictionary has Chinese (Simplified) translations and English definitions. Another language
        // is fetched, and shown above the English definition; if that fails the definition stands alone.
        let main = lang === "zh-CN" ? d.translation : "";
        if (lang !== "zh-CN" && lang !== "en") {
          set("main", "Translating…"); set("more", d.definition); $("rule").hidden = $("more").hidden; size();
          await committed;
          main = (await ask({ type: "translate", text })).text || "";
        }
        set("main", main || d.definition || d.translation);
        set("more", main ? d.definition : "");
        $("rule").hidden = $("more").hidden;
        return size();
      }
    } else {
      set("note", text);
    }
    set("main", "Translating…"); size();
    await committed;
    const t = await ask({ type: "translate", text });
    set("main", t.text || (isWord ? "No dictionary entry, and the translation failed (offline?)." : "Translation failed (offline?)."));
    size();
  }

  for (const [name, label] of tabs) {
    const b = document.createElement("button");
    b.dataset.tab = name; b.textContent = label;
    b.addEventListener("click", () => { if (want !== name) show(name); });
    $("tabs").appendChild(b);
  }

  $("open").addEventListener("click", e => {
    e.preventDefault();
    window.open($("open").href, "_blank", "noopener");
    say({ type: "close" });
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape") say({ type: "close" }); });

  // a link clicked inside the page was blocked because the site forbids framing: load it from here instead
  ask({ type: "whoami" }).then(v => { me = v; });
  chrome.runtime.onMessage.addListener(m => {
    if (!m || m.type !== "blocked" || !me || m.tabId !== me.tabId || m.frameId !== me.frameId || tab === "dict") return;
    if (m.url === lastTried) { $("failed").hidden = false; $("loading").hidden = true; $("open").href = m.url; }
    else load(m.url);
  });

  addEventListener("resize", size);
  new ResizeObserver(() => { if (tab === "dict") size(); }).observe($("inner"));    // late layout changes (fonts, long entries)
  ForceLookupSettings.read().then(v => { lang = v.lang; searchUrl = v.searchUrl; }).finally(() => show(tabs[0][0]));
})();
