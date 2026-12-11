// The two choices on the extension's options page, shared by that page, the card and the background script.
// Stored in chrome.storage.local as "lang", "search", "searchUrl", "trigger" and "holdMs".
globalThis.ForceLookupSettings = (() => {
  const LANG = "zh-CN";                // language used when none has been chosen
  const SEARCH = "google";             // search engine used when none has been chosen
  // codes as Google Translate takes them
  const LANGS = [
    ["zh-CN", "Chinese (Simplified)"], ["zh-TW", "Chinese (Traditional)"], ["en", "English"], ["ja", "Japanese"], ["ko", "Korean"],
    ["es", "Spanish"], ["fr", "French"], ["de", "German"], ["it", "Italian"], ["pt", "Portuguese"], ["ru", "Russian"],
    ["ar", "Arabic"], ["hi", "Hindi"], ["id", "Indonesian"], ["vi", "Vietnamese"], ["th", "Thai"], ["tr", "Turkish"],
    ["nl", "Dutch"], ["pl", "Polish"], ["uk", "Ukrainian"]
  ];
  // %s is replaced by the text looked up
  const ENGINES = {
    google: ["Google", "https://www.google.com/search?q=%s"],
    bing: ["Bing", "https://www.bing.com/search?q=%s"],
    duckduckgo: ["DuckDuckGo", "https://duckduckgo.com/?q=%s"],
    brave: ["Brave Search", "https://search.brave.com/search?q=%s"],
    baidu: ["Baidu", "https://www.baidu.com/s?wd=%s"]
  };
  const PORT = 47613;                  // force-service.py; chrome.storage.local "port" overrides it
  async function serviceUrl(path) {
    let v = {};
    try { v = await chrome.storage.local.get("port"); } catch (e) { /* storage not available */ }
    return "http://127.0.0.1:" + (v.port || PORT) + path;
  }
  const TRIGGER = "force";             // what opens the card when none has been chosen: "force", "hold" or "both"
  const TRIGGERS = [["force", "Force press (pressure-sensing touchpad)"], ["hold", "Long press (hold the click; any touchpad or mouse)"], ["both", "Either"]];
  const HOLD_MS = 600;                 // long press: how long the click is held, when no time has been chosen
  const HOLD_RANGE = [300, 1500];      // ms: the times that can be chosen
  const validUrl = u => typeof u === "string" && /^https?:\/\/[^\s]+$/.test(u) && u.includes("%s");
  // what is stored, with anything missing or unusable replaced by the defaults above
  async function read() {
    let v = {};
    try { v = await chrome.storage.local.get(["lang", "search", "searchUrl", "trigger", "holdMs"]); } catch (e) { /* storage not available */ }
    const lang = LANGS.some(l => l[0] === v.lang) ? v.lang : LANG;
    const custom = v.search === "custom" && validUrl(v.searchUrl);
    const search = custom ? "custom" : ENGINES[v.search] ? v.search : SEARCH;
    const trigger = TRIGGERS.some(t => t[0] === v.trigger) ? v.trigger : TRIGGER;
    const holdMs = Number.isFinite(v.holdMs) ? Math.max(HOLD_RANGE[0], Math.min(HOLD_RANGE[1], v.holdMs)) : HOLD_MS;
    return { trigger, holdMs, lang, search, searchUrl: custom ? v.searchUrl : ENGINES[search][1], custom: typeof v.searchUrl === "string" ? v.searchUrl : "" };
  }
  return { LANG, SEARCH, LANGS, ENGINES, TRIGGER, TRIGGERS, HOLD_MS, HOLD_RANGE, PORT, serviceUrl, validUrl, read };
})();
