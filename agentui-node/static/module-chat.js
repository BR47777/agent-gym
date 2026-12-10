/* BAZAI PARADISE · shared module chat — a ChatGPT-style assistant dock that can
 * be mounted on any workspace page.
 *
 * Every module page owns its own keys, documents and APIs. This engine adds the
 * same interactive chat surface to each page, and each page supplies a small
 * config (its greeting, the keys/documents it needs, the suggested prompts, and
 * a `send()` handler that talks to that page's own endpoints). That keeps one
 * widget for all modules and keeps the Python and Node static assets identical.
 *
 *   window.BazaiChat.mount({
 *     module: "console",
 *     title: "Nine-Brain Console",
 *     subtitle: "Plan → reason → act → critic → judge → evolve",
 *     greet: "…",
 *     prompts: ["…", "…"],
 *     requirements: [ { id: "openai", label: "OpenAI API key" }, … ],
 *     send: async (text, api) => { … return "assistant reply"; },
 *   });
 */
(function () {
  "use strict";
  if (window.BazaiChat) return;

  var CSS = [
    "#bzc,#bzc *{box-sizing:border-box}",
    "#bzc{position:fixed;right:22px;bottom:22px;z-index:60;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif}",
    "#bzc *{font-family:inherit}",
    "#bzc .fab{display:flex;align-items:center;gap:9px;padding:12px 18px;border:1px solid var(--border,#263041);",
    "border-radius:999px;background:linear-gradient(90deg,var(--accent,#4f8cff),var(--accent-2,#a25cff));color:#fff;",
    "font-size:13.5px;font-weight:700;cursor:pointer;box-shadow:0 14px 34px rgba(0,0,0,.45);letter-spacing:.2px}",
    "#bzc .fab .ico{font-size:15px}",
    "#bzc .fab .dot{width:9px;height:9px;border-radius:50%;background:#f1c40f;box-shadow:0 0 0 0 rgba(241,196,15,.6)}",
    "#bzc .fab .dot.ok{background:#2ecc71}",
    "#bzc .panel{position:absolute;right:0;bottom:64px;width:372px;max-width:calc(100vw - 32px);height:min(660px,calc(100vh - 120px));",
    "display:none;flex-direction:column;background:var(--panel,#141a24);border:1px solid var(--border,#263041);",
    "border-radius:16px;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.55);animation:bzcrise .18s ease both}",
    "#bzc.open .panel{display:flex}",
    "@keyframes bzcrise{from{opacity:0;transform:translateY(10px)}to{opacity:1}}",
    "#bzc .head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--border,#263041);",
    "background:linear-gradient(180deg,rgba(79,140,255,.12),transparent)}",
    "#bzc .head .t{font-size:13.5px;font-weight:750;color:var(--text,#e8eef7);line-height:1.2}",
    "#bzc .head .s{font-size:11px;color:var(--muted,#93a2b8)}",
    "#bzc .head .sp{flex:1}",
    "#bzc .x{border:0;background:transparent;color:var(--muted,#93a2b8);font-size:17px;cursor:pointer;line-height:1;padding:4px}",
    "#bzc .x:hover{color:var(--text,#e8eef7)}",
    "#bzc .reqs{padding:10px 14px;border-bottom:1px solid var(--border,#263041);display:none;flex-wrap:wrap;gap:6px;background:rgba(241,196,15,.06)}",
    "#bzc .reqs.show{display:flex}",
    "#bzc .reqs .lbl{flex:0 0 100%;font-size:11px;color:var(--muted,#93a2b8);margin-bottom:1px}",
    "#bzc .chip{border:1px solid var(--border,#263041);background:var(--panel-2,#1b2432);color:var(--text,#e8eef7);",
    "font-size:11.5px;padding:5px 10px;border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}",
    "#bzc .chip:hover{border-color:var(--accent,#4f8cff)}",
    "#bzc .chip .st{width:7px;height:7px;border-radius:50%;background:#f1c40f}",
    "#bzc .chip.ok{border-color:rgba(46,204,113,.5)} #bzc .chip.ok .st{background:#2ecc71}",
    "#bzc .log{flex:1;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:10px}",
    "#bzc .m{max-width:88%;font-size:13px;line-height:1.5;padding:9px 12px;border-radius:13px;word-break:break-word;white-space:pre-wrap}",
    "#bzc .m.a{align-self:flex-start;background:var(--panel-2,#1b2432);color:var(--text,#e8eef7);border:1px solid var(--border,#263041);border-bottom-left-radius:4px}",
    "#bzc .m.u{align-self:flex-end;background:linear-gradient(90deg,var(--accent,#4f8cff),var(--accent-2,#a25cff));color:#fff;border-bottom-right-radius:4px}",
    "#bzc .m.t{align-self:flex-start;color:var(--muted,#93a2b8);font-size:11.5px;padding:2px 4px;font-family:ui-monospace,Menlo,Consolas,monospace}",
    "#bzc .m.err{border-color:var(--bad,#e74c3c);color:#ff9a8e}",
    "#bzc .m h4{margin:2px 0 5px;font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--accent-3,#24d3a5)}",
    "#bzc .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:6px;margin-top:7px}",
    "#bzc .kpi{background:var(--panel,#141a24);border:1px solid var(--border,#263041);border-radius:8px;padding:6px 8px}",
    "#bzc .kpi .k{font-size:9.5px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted,#93a2b8)}",
    "#bzc .kpi .v{font-size:13px;font-weight:700;margin-top:2px}",
    "#bzc .dots{align-self:flex-start;display:inline-flex;gap:4px;padding:11px 13px;background:var(--panel-2,#1b2432);",
    "border:1px solid var(--border,#263041);border-radius:13px;border-bottom-left-radius:4px}",
    "#bzc .dots i{width:6px;height:6px;border-radius:50%;background:var(--muted,#93a2b8);animation:bzcb 1s infinite}",
    "#bzc .dots i:nth-child(2){animation-delay:.15s} #bzc .dots i:nth-child(3){animation-delay:.3s}",
    "@keyframes bzcb{0%,60%,100%{opacity:.3;transform:translateY(0)}30%{opacity:1;transform:translateY(-3px)}}",
    "#bzc .sugg{display:flex;flex-wrap:wrap;gap:6px;padding:0 14px 10px}",
    "#bzc .sugg .chip{color:var(--muted,#93a2b8)}",
    "#bzc .foot{display:flex;gap:8px;padding:10px 12px;border-top:1px solid var(--border,#263041);background:var(--panel,#141a24)}",
    "#bzc .foot textarea{flex:1;resize:none;min-height:40px;max-height:120px;background:var(--panel-2,#1b2432);color:var(--text,#e8eef7);",
    "border:1px solid var(--border,#263041);border-radius:10px;padding:9px 11px;font-size:13px;font-family:inherit}",
    "#bzc .foot textarea:focus{outline:none;border-color:var(--accent,#4f8cff);box-shadow:0 0 0 3px rgba(79,140,255,.18)}",
    "#bzc .foot button{border:0;border-radius:10px;padding:0 15px;background:linear-gradient(90deg,var(--accent,#4f8cff),var(--accent-2,#a25cff));",
    "color:#fff;font-weight:700;font-size:13px;cursor:pointer}",
    "#bzc .foot button:disabled{opacity:.45;cursor:not-allowed}",
    "@media (max-width:520px){#bzc{right:14px;bottom:14px}#bzc .panel{bottom:60px}}",
    "@media (prefers-reduced-motion:reduce){#bzc .panel,#bzc .dots i{animation:none}}",
  ].join("");

  var MODULES = {};

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c];
    });
  }

  // Minimal markdown: "### h" -> <h4>, **bold** -> <b>, blank-line paragraphs.
  function md(text) {
    var lines = String(text == null ? "" : text).split(/\r?\n/);
    var out = "";
    var buf = [];
    function flush() {
      if (!buf.length) return;
      out += "<span>" + buf.join("\n").replace(/\*\*(.+?)\*\*/g, "<b>$1</b>") + "</span>";
      buf = [];
    }
    lines.forEach(function (line) {
      if (/^#{1,6}\s+/.test(line)) {
        flush();
        out += "<h4>" + esc(line.replace(/^#{1,6}\s+/, "")) + "</h4>";
      } else {
        buf.push(esc(line));
      }
    });
    flush();
    return out;
  }

  function valueOf(id, kind) {
    var el = document.getElementById(id);
    if (!el) return true; // unknown field — never block on it
    if (kind === "file" || el.type === "file") return !!(el.files && el.files.length);
    if (el.type === "checkbox") return !!el.checked;
    return String(el.value == null ? "" : el.value).trim().length > 0;
  }

  function mount(config) {
    var cfg = config || {};
    var id = cfg.module || ("m" + Object.keys(MODULES).length);
    if (MODULES[id]) return MODULES[id];

    if (!document.getElementById("bzc-style")) {
      var st = document.createElement("style");
      st.id = "bzc-style";
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    if (!document.getElementById("bzc-host")) {
      var host = document.createElement("div");
      host.id = "bzc-host";
      document.body.appendChild(host);
    }
    var hostEl = document.getElementById("bzc-host");
    var root = document.createElement("div");
    root.id = "bzc";
    root.innerHTML =
      '<div class="panel" role="dialog" aria-label="' + esc(cfg.title || "Assistant") + '">' +
        '<div class="head">' +
          '<span class="ico" style="font-size:15px">✦</span>' +
          '<div><div class="t">' + esc(cfg.title || "Assistant") + '</div>' +
          '<div class="s">' + esc(cfg.subtitle || "Interactive workspace assistant") + '</div></div>' +
          '<span class="sp"></span><button class="x" title="Close">✕</button>' +
        '</div>' +
        '<div class="reqs"><span class="lbl"></span></div>' +
        '<div class="log" aria-live="polite"></div>' +
        '<div class="sugg"></div>' +
        '<div class="foot"><textarea rows="1" placeholder="Message ' + esc(cfg.title || "the assistant") + '…"></textarea>' +
        '<button type="button">Send</button></div>' +
      '</div>' +
      '<button class="fab" type="button"><span class="ico">💬</span><span class="lbl">' +
      esc(cfg.fab || "Assistant") + '</span><span class="dot"></span></button>';
    hostEl.appendChild(root);
    MODULES[id] = root;

    var panel = root.querySelector(".panel");
    var log = root.querySelector(".log");
    var reqs = root.querySelector(".reqs");
    var sugg = root.querySelector(".sugg");
    var ta = root.querySelector("textarea");
    var sendBtn = root.querySelector(".foot button");
    var fab = root.querySelector(".fab");
    var dot = fab.querySelector(".dot");
    var greeted = false;

    function atBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < 60; }
    function scroll() { log.scrollTop = log.scrollHeight; }

    function bubble(kind, htmlOrText, isHtml) {
      var stick = atBottom();
      var el = document.createElement("div");
      el.className = "m " + kind;
      if (isHtml) el.innerHTML = htmlOrText; else el.textContent = htmlOrText;
      log.appendChild(el);
      if (stick) scroll();
      return el;
    }
    function say(text) { return bubble("a", md(text), true); }
    function trace(text) { return bubble("t", text); }
    function err(text) { return bubble("a err", esc(text), true); }

    var typingEl = null;
    function thinking(on) {
      if (on && !typingEl) {
        typingEl = document.createElement("div");
        typingEl.className = "dots";
        typingEl.innerHTML = "<i></i><i></i><i></i>";
        log.appendChild(typingEl);
        scroll();
      } else if (!on && typingEl) { typingEl.remove(); typingEl = null; }
    }

    // ---- required keys / documents ----------------------------------------
    function missing() {
      return (cfg.requirements || []).filter(function (r) {
        if (r.when && !r.when()) return false;
        if (typeof r.check === "function") { try { return !r.check(); } catch (e) { return true; } }
        return !valueOf(r.id, r.kind);
      });
    }
    function renderReqs() {
      var miss = missing();
      dot.className = "dot" + (miss.length ? "" : " ok");
      if (!miss.length) { reqs.classList.remove("show"); reqs.innerHTML = ""; return miss; }
      reqs.classList.add("show");
      reqs.innerHTML = '<span class="lbl">' + esc(cfg.needLabel || "This module still needs:") + "</span>";
      miss.forEach(function (r) {
        var chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip";
        chip.innerHTML = '<span class="st"></span>' + esc(r.label || r.id);
        chip.onclick = function () {
          var el = document.getElementById(r.id);
          if (!el) return;
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          settingsHint(r, el);
          try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
        };
        reqs.appendChild(chip);
      });
      return miss;
    }
    function settingsHint(r, el) {
      el.style.transition = "box-shadow .2s ease";
      el.style.boxShadow = "0 0 0 3px rgba(241,196,15,.55)";
      setTimeout(function () { el.style.boxShadow = ""; }, 1600);
      if (document.activeElement !== root) return;
    }

    // ---- prompts ----------------------------------------------------------
    (cfg.prompts || []).forEach(function (p) {
      var chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.textContent = p;
      chip.onclick = function () { ta.value = p; ta.focus(); send(); };
      sugg.appendChild(chip);
    });

    // ---- open / close -----------------------------------------------------
    function open() {
      root.classList.add("open");
      if (!greeted) {
        greeted = true;
        renderReqs();
        if (cfg.greet) say(cfg.greet);
      }
      setTimeout(function () { ta.focus(); }, 40);
    }
    function close() { root.classList.remove("open"); }
    fab.onclick = function () { root.classList.contains("open") ? close() : open(); };
    root.querySelector(".x").onclick = close;

    // ---- send -------------------------------------------------------------
    async function send() {
      var text = ta.value.trim();
      if (!text) return;
      var miss = renderReqs();
      bubble("u", text);
      ta.value = "";
      ta.style.height = "";
      if (miss.length) {
        err("To run this module I first need: " + miss.map(function (r) { return r.label || r.id; }).join(", ") +
          ". Use the chips above to fill them in — they're the same fields on this page.");
        return;
      }
      sendBtn.disabled = true;
      thinking(true);
      var api = { say: function (t) { thinking(false); say(t); }, trace: function (t) { thinking(false); trace(t); }, error: function (t) { thinking(false); err(t); } };
      try {
        var out = await cfg.send(text, api);
        thinking(false);
        if (typeof out === "string" && out.trim()) say(out);
        else if (out && typeof out === "object" && out.text) {
          if (out.html) bubble("a", out.html, true); else say(out.text);
        }
      } catch (e) {
        thinking(false);
        err(String((e && e.message) || e));
      } finally {
        sendBtn.disabled = false;
        renderReqs();
        scroll();
      }
    }
    sendBtn.onclick = send;
    ta.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    });
    ta.addEventListener("input", function () {
      ta.style.height = "auto";
      ta.style.height = Math.min(120, ta.scrollHeight) + "px";
    });

    // Keep the readiness chips in sync with the page's own fields.
    document.addEventListener("input", renderReqs, true);
    document.addEventListener("change", renderReqs, true);
    setInterval(function () { if (root.classList.contains("open")) renderReqs(); }, 1500);

    renderReqs();
    if (cfg.autoOpen) open();

    MODULES[id].__chat = { say: say, trace: trace, error: err, open: open, thinking: thinking };
    return MODULES[id];
  }

  window.BazaiChat = { mount: mount, ctrl: function (id) { return MODULES[id] && MODULES[id].__chat; } };
})();
