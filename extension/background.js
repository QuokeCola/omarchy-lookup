importScripts("settings.js");        // the language chosen on the options page

// Talks to the force-press service on this machine, fetches translations, and lets the card show web pages.
const DEFAULT_PORT = 47613;          // force-service.py; chrome.storage.local "port" overrides it
const PRESS_TIMEOUT = 6000;          // ms; the service answers within 5 s
const DEFINE_TIMEOUT = 2000;         // ms
const TRANSLATE_TIMEOUT = 6000;      // ms
const TRANSLATE_BACK = "en";         // text already in the chosen language is translated into this one instead
const TEXT_MAX = 1000;               // characters sent for translation

async function service(path, body, ms) {
  const { port } = await chrome.storage.local.get("port");
  const r = await fetch(`http://127.0.0.1:${port || DEFAULT_PORT}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms)
  });
  if (!r.ok) throw new Error("service answered " + r.status);
  return r.json();
}

async function google(text, to) {
  const url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t&tl=" + to + "&q=" + encodeURIComponent(text);
  const r = await fetch(url, { signal: AbortSignal.timeout(TRANSLATE_TIMEOUT), credentials: "omit" });
  if (!r.ok) throw new Error("translate answered " + r.status);
  const data = await r.json();
  const out = (data[0] || []).map(seg => (seg && typeof seg[0] === "string" ? seg[0] : "")).join("");
  if (!out) throw new Error("empty translation");
  return { out, from: typeof data[2] === "string" ? data[2].toLowerCase() : "" };
}

// Into the language chosen on the options page. Text Google finds to be in that language already is
// translated into English instead (asked a second time); English text with English chosen comes back as it is.
async function translate(text) {
  text = String(text || "").slice(0, TEXT_MAX);
  const { lang } = await ForceLookupSettings.read();
  const first = await google(text, lang);
  if (lang !== TRANSLATE_BACK && first.from === lang.toLowerCase()) return (await google(text, TRANSLATE_BACK)).out;
  return first.out;
}

// One press, followed live: the page opens a port, the service's stream of {"p": progress} lines and the final
// {"force": ...} are passed on as they arrive.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "press" || !port.sender || port.sender.id !== chrome.runtime.id) return;
  const gone = new AbortController();
  let open = true, decided = false;
  const send = m => { if (open) { try { port.postMessage(m); } catch (e) { open = false; } } };
  port.onDisconnect.addListener(() => { open = false; gone.abort(); });
  (async () => {
    try {
      const { port: p } = await chrome.storage.local.get("port");
      const r = await fetch(`http://127.0.0.1:${p || DEFAULT_PORT}/press/stream`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
        signal: AbortSignal.any([gone.signal, AbortSignal.timeout(PRESS_TIMEOUT)])
      });
      if (!r.ok) throw new Error("service answered " + r.status);
      const reader = r.body.getReader(), text = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += text.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
          if (typeof m.p === "number") send({ p: m.p });
          else if ("force" in m) { decided = true; send({ force: !!m.force }); }
        }
      }
    } catch (e) { /* service not running, or the page went away */ }
    if (!decided) send({ force: false });
    if (open) { try { port.disconnect(); } catch (e) { /* already closed */ } }
  })();
});

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m || sender.id !== chrome.runtime.id) return;
  if (m.type === "press") {
    service("/press", {}, PRESS_TIMEOUT).then(v => reply({ force: !!(v && v.force) }), () => reply({ force: false }));
    return true;
  }
  if (m.type === "define") {
    service("/define", { word: String(m.word || "") }, DEFINE_TIMEOUT).then(v => reply(v && v.found ? v : { found: false }), () => reply({ found: false, offline: true }));
    return true;
  }
  if (m.type === "translate") {
    translate(m.text).then(text => reply({ text }), () => reply({ error: true }));
    return true;
  }
  if (m.type === "whoami") {
    reply({ tabId: sender.tab ? sender.tab.id : -1, frameId: sender.frameId });
  }
});

// Pages the card itself loads into its frame may be shown even if they forbid framing. The rule only matches
// requests started by this extension's own page (the card), never frames a web page creates.
const FRAME_RULE = {
  id: 1, priority: 1,
  action: { type: "modifyHeaders", responseHeaders: [
    { header: "x-frame-options", operation: "remove" },
    { header: "content-security-policy", operation: "remove" }
  ] },
  condition: { initiatorDomains: [chrome.runtime.id], resourceTypes: ["sub_frame"] }
};
const installRule = () => chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [FRAME_RULE.id], addRules: [FRAME_RULE] });
chrome.runtime.onInstalled.addListener(installRule);
chrome.runtime.onStartup.addListener(installRule);

// The toolbar button opens the options.
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

// A link clicked inside the card's page is started by that page, not by the card, so a site that forbids
// framing blocks it. Tell the card, which loads the address itself. Every card hears this; only the one that
// is the blocked frame's parent (same tab, same frame id) acts on it.
chrome.webNavigation.onErrorOccurred.addListener(d => {
  if (d.frameId === 0 || d.parentFrameId <= 0 || !/BLOCKED_BY_RESPONSE/.test(d.error || "") || !/^https?:/.test(d.url)) return;
  chrome.runtime.sendMessage({ type: "blocked", tabId: d.tabId, frameId: d.parentFrameId, url: d.url }).catch(() => {});
});
