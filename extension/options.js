// The settings page: what the card looks up with, and how hard a force press is. Saved as soon as changed.
(async () => {
  const S = ForceLookupSettings, $ = id => document.getElementById(id);
  const SCALE = 5;                     // the meter runs from 0 to this many times the click's pressure
  const SEND_DELAY = 120;              // ms a slider rests before its value is sent to the service
  const RETRY = 1500;                  // ms before the live pressure is asked for again after it stopped
  const SERVICE_TIMEOUT = 2000;        // ms
  const GAP = 0.1;                     // the preview point stays this far below the force click (as the service keeps it)

  // ---- lookup ----
  for (const [code, name] of S.LANGS) $("lang").add(new Option(name, code));
  for (const [key, [name]] of Object.entries(S.ENGINES)) $("search").add(new Option(name, key));
  $("search").add(new Option("Other…", "custom"));
  for (const [key, name] of S.TRIGGERS) $("trigger").add(new Option(name, key));
  $("hold").min = S.HOLD_RANGE[0] / 1000; $("hold").max = S.HOLD_RANGE[1] / 1000;

  const now = await S.read();
  let stored = {};
  try { stored = await chrome.storage.local.get("search"); } catch (e) { /* storage not available */ }
  $("lang").value = now.lang;
  $("search").value = stored.search === "custom" ? "custom" : now.search;   // "Other" stays chosen while its address is still being typed
  $("custom").value = now.custom;
  $("trigger").value = now.trigger;
  $("hold").value = now.holdMs / 1000;

  const secs = v => Number(v).toFixed(2) + " s";
  let timer = 0;
  function saved() {
    $("saved").classList.add("on");
    clearTimeout(timer); timer = setTimeout(() => $("saved").classList.remove("on"), 1500);
  }
  function look() {
    const custom = $("search").value === "custom";
    $("custom").hidden = $("customhint").hidden = !custom;
    $("bad").hidden = !custom || !$("custom").value || S.validUrl($("custom").value.trim());
    $("forcepart").classList.toggle("unused", $("trigger").value === "hold");
    $("holdpart").classList.toggle("unused", $("trigger").value === "force");
    $("holdv").textContent = secs($("hold").value);
  }
  async function save() {
    look();
    await chrome.storage.local.set({ lang: $("lang").value, search: $("search").value, searchUrl: $("custom").value.trim(),
      trigger: $("trigger").value, holdMs: Math.round(+$("hold").value * 1000) });
    saved();
  }
  $("lang").addEventListener("change", save);
  $("search").addEventListener("change", save);
  $("custom").addEventListener("input", save);
  $("trigger").addEventListener("change", save);
  $("hold").addEventListener("input", save);
  look();

  // ---- force press: the thresholds live in the service ----
  async function service(path, body) {
    const r = await fetch(await S.serviceUrl(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(SERVICE_TIMEOUT) });
    if (!r.ok) throw new Error("service answered " + r.status);
    return r.json();
  }
  const at = ratio => Math.max(0, Math.min(100, ratio / SCALE * 100)) + "%";
  const times = v => "× " + Number(v).toFixed(2);
  function showRatios() {
    $("deepv").textContent = times($("deep").value); $("peekv").textContent = times($("peek").value); $("delayv").textContent = secs($("delay").value);
    $("tclick").style.left = at(1); $("tpeek").style.left = at($("peek").value); $("tdeep").style.left = at($("deep").value);
  }
  function take(c) {                                              // what the service says it is using now
    $("deep").value = c.deep_ratio; $("peek").value = c.peek_ratio; $("delay").value = c.hold_min;
    showRatios();
  }
  function reachable(yes) { $("off").hidden = yes; $("force").style.display = yes ? "" : "none"; }

  let sendTimer = 0;
  function changed(e) {
    // the preview point gives way to the force click, and the other way round
    if (e.target === $("deep") && +$("peek").value > +$("deep").value - GAP) $("peek").value = +$("deep").value - GAP;
    if (e.target === $("peek") && +$("peek").value > +$("deep").value - GAP) $("deep").value = +$("peek").value + GAP;
    showRatios();
    clearTimeout(sendTimer);
    sendTimer = setTimeout(async () => {
      try { await service("/config", { deep_ratio: +$("deep").value, peek_ratio: +$("peek").value, hold_min: +$("delay").value }); saved(); } catch (err) { reachable(false); }
    }, SEND_DELAY);
  }
  $("deep").addEventListener("input", changed);
  $("peek").addEventListener("input", changed);
  $("delay").addEventListener("input", changed);
  $("reset").addEventListener("click", async () => {
    try { take(await service("/config", { reset: true })); saved(); } catch (err) { reachable(false); }
  });

  // ---- the meter: the pad's pressure, live, while this page is in view ----
  let stop = null, count = 0, wasForce = false;
  function show(m) {
    if (typeof m.r !== "number") return;                          // an empty line: the service checking we are still here
    const peek = +$("peek").value, force = m.s === "force", deep = force || m.s === "deep";
    $("fill").style.width = at(m.r);
    $("try").className = force ? "force" : deep ? "deep" : m.s === "down" && m.r >= peek ? "peek" : "";
    $("state").textContent = force ? "Force click!" : m.s === "deep" ? "Deep enough: hold…" : m.s === "cancelled" ? "Not a force press (moved, or more fingers)"
      : m.s === "down" ? "Pressing: " + times(m.r) : "Press the touchpad to try";
    if (force && !wasForce) $("count").textContent = ++count + (count === 1 ? " force click" : " force clicks");
    wasForce = force;
  }
  async function watch() {
    if (stop || document.hidden) return;
    const mine = stop = new AbortController();
    try {
      take(await service("/config", {}));
      reachable(true);
      const r = await fetch(await S.serviceUrl("/pressure/stream"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: mine.signal });
      if (!r.ok) throw new Error("service answered " + r.status);
      const reader = r.body.getReader(), text = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += text.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { show(JSON.parse(line)); } catch (e) { /* a broken line */ } }
      }
    } catch (e) { if (!mine.signal.aborted) reachable(false); }
    if (stop === mine) { stop = null; setTimeout(watch, RETRY); }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (stop) { stop.abort(); stop = null; } } else watch();
  });
  watch();
})();
