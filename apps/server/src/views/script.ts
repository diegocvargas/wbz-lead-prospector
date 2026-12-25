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
  const GO = { t: "/", a: "/approvals", b: "/outbox", u: "/usage", c: "/campaigns", l: "/leads", i: "/imports", d: "/dedupe", j: "/jobs", o: "/suppressions", s: "/settings" };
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
