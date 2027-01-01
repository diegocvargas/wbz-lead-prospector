/**
 * The only script on the dashboard, served from /assets/app.js (no inline
 * scripts, so the CSP stays strict). Progressive enhancement only: every page
 * works without it.
 */
export const APP_JS = `(() => {
  "use strict";
  const typing = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

  // Filters submit when a select changes.
  document.querySelectorAll("form[data-autosubmit] select").forEach((s) =>
    s.addEventListener("change", () => s.form && s.form.requestSubmit()),
  );

  // Dangerous actions: <form data-confirm="Are you sure?">.
  document.querySelectorAll("form[data-confirm]").forEach((f) =>
    f.addEventListener("submit", (e) => {
      if (!window.confirm(f.dataset.confirm)) e.preventDefault();
    }),
  );

  // The assistant's answer appears as it is written. Without this the form posts and the page reloads.
  document.querySelectorAll("form[data-stream]").forEach((f) =>
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (f.dataset.sent) return;
      f.dataset.sent = "1";
      const body = new FormData(f);
      const button = f.querySelector("button");
      const label = button.textContent;
      button.disabled = true;
      button.textContent = button.dataset.busy;
      let list = f.parentElement.querySelector("ol.chat");
      if (!list) {
        list = document.createElement("ol");
        list.className = "chat";
        f.before(list);
      }
      const line = (cls, text) => {
        const li = document.createElement("li");
        li.className = cls;
        const div = document.createElement("div");
        div.className = "text";
        div.textContent = text;
        li.append(div);
        list.append(li);
        return div;
      };
      line("user", body.get("question"));
      const answer = line("assistant", "…");
      answer.setAttribute("aria-live", "polite");
      answer.setAttribute("aria-busy", "true");
      let text = "";
      const fail = (message) => {
        answer.textContent = message;
        answer.className = "text flash error";
        answer.setAttribute("aria-busy", "false");
        delete f.dataset.sent;
        button.disabled = false;
        button.textContent = label;
      };
      try {
        const res = await fetch(f.dataset.stream, { method: "POST", body });
        if (res.status === 403) return fail("Not available here. In the demo, nothing is sent.");
        if (!res.ok || !(res.headers.get("content-type") || "").startsWith("text/event-stream")) throw new Error();
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += value;
          const events = buffer.split("\\n\\n");
          buffer = events.pop();
          for (const block of events) {
            const name = (/^event: (.*)$/m.exec(block) || [])[1];
            const data = JSON.parse((/^data: (.*)$/m.exec(block) || [])[1] || "{}");
            if (name === "text") answer.textContent = text += data.delta;
            if (name === "reset") { text = ""; answer.textContent = "…"; }
            if (name === "failed") return fail(data.error);
            if (name === "done") { window.location.href = data.url; return; }
          }
        }
        throw new Error();
      } catch {
        fail("The connection was lost. The answer may be under Recent chats.");
      }
    }),
  );

  // Live parts: <div id="x" data-live="10"> is read again every 10 seconds while the tab is visible.
  document.querySelectorAll("[data-live][id]").forEach((el) => {
    const timer = setInterval(async () => {
      if (document.hidden) return;
      try {
        const res = await fetch(window.location.href);
        const html = new DOMParser().parseFromString(await res.text(), "text/html");
        const fresh = res.ok && html.getElementById(el.id);
        if (!fresh) return clearInterval(timer);
        if (fresh.innerHTML !== el.innerHTML) el.replaceChildren(...fresh.childNodes);
      } catch { /* offline: try again later */ }
    }, el.dataset.live * 1000);
  });

  // A form submits once: its buttons are disabled after the first submit (double-click guard).
  document.querySelectorAll('form[method="post"]').forEach((f) =>
    f.addEventListener("submit", (e) => {
      if (e.defaultPrevented) return;
      if (f.dataset.sent) { e.preventDefault(); return; }
      f.dataset.sent = "1";
      setTimeout(() => f.querySelectorAll("button").forEach((b) => {
        b.disabled = true;
        if (b.dataset.busy) b.textContent = b.dataset.busy;
      }), 0);
    }),
  );

  // Copy buttons: <button data-copy="id of a textarea" hidden>. Shown only here, because they need this script.
  document.querySelectorAll("[data-copy]").forEach((b) => {
    const from = document.getElementById(b.dataset.copy);
    if (!from) return;
    b.hidden = false;
    b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(from.value); } catch { from.select(); document.execCommand("copy"); }
      const label = b.textContent;
      b.textContent = "Copied";
      setTimeout(() => (b.textContent = label), 1500);
    });
  });

  // Page shortcuts: an element with data-key="x" reacts to x. Buttons and links are pressed,
  // a text box gets the focus, a <summary> opens and focuses its first field.
  const press = (el) => {
    if (typing(el)) return el.focus();
    if (el.tagName !== "SUMMARY") return el.click();
    el.parentElement.open = true;
    const field = el.parentElement.querySelector("input:not([type=hidden]):not([type=checkbox]), textarea");
    if (field) field.focus();
  };

  // Shortcuts: "/" focuses search; "g" then a letter goes to a section, except on pages that use G themselves. Never while typing.
  const GO = { t: "/", a: "/approvals", b: "/outbox", m: "/metrics", p: "/progress", u: "/usage", w: "/conversations", h: "/calls", c: "/campaigns", l: "/leads", i: "/imports", d: "/dedupe", j: "/jobs", o: "/suppressions", s: "/settings" };
  let pendingG = 0;
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && typing(document.activeElement)) return document.activeElement.blur();
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || typing(document.activeElement)) return;
    const own = /^[a-z]$/i.test(e.key) && document.querySelector('[data-key="' + e.key.toLowerCase() + '"]');
    if (own) { e.preventDefault(); return press(own); }
    if (e.key === "/") {
      const q = document.querySelector('input[type="search"]');
      if (q) { e.preventDefault(); q.focus(); }
      return;
    }
    if (e.key === "g") { pendingG = Date.now(); return; }
    if (pendingG && Date.now() - pendingG < 1500 && GO[e.key]) { window.location.href = GO[e.key]; }
    pendingG = 0;
  });
})();
`;
