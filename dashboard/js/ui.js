// DOM helpers. All dynamic text is inserted as text nodes (never innerHTML) and
// styling uses classes or el.style so the strict CSP needs no inline styles.

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "style") Object.assign(el.style, value);
      else if (key === "dataset") Object.assign(el.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === "value") el.value = value;
      else if (key === "checked" || key === "disabled" || key === "selected" || key === "hidden") el[key] = Boolean(value);
      else el.setAttribute(key, value === true ? "" : String(value));
    }
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export function replace(el, ...children) { clear(el); return append(el, children); }

const SVG_NS = "http://www.w3.org/2000/svg";
export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === "class") el.setAttribute("class", value);
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

// ---------- Formatting ----------
export function fmtNumber(value, digits = 1) {
  if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value))) return "—";
  const n = Number(value);
  const abs = Math.abs(n);
  const d = abs >= 1000 ? 0 : abs >= 100 ? Math.min(digits, 1) : digits;
  return n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: d });
}
export function fmtInt(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return Math.round(Number(value)).toLocaleString();
}
export function fmtTime(value, { seconds = true, date = false } = {}) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const opts = { hour: "2-digit", minute: "2-digit", hour12: false };
  if (seconds) opts.second = "2-digit";
  if (date) Object.assign(opts, { month: "short", day: "numeric" });
  return d.toLocaleString(undefined, opts);
}
export function fmtDateTime(value) { return fmtTime(value, { date: true }); }
export function fmtUtc(value) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}
export function fmtAge(seconds) {
  if (seconds === null || seconds === undefined) return "never";
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export function ageOf(value) { return value ? (Date.now() - new Date(value).getTime()) / 1000 : null; }
export function fmtDuration(sec) {
  if (sec === null || sec === undefined) return "—";
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
export function titleCase(text) {
  return String(text || "").toLowerCase().replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------- Status badges (text + glyph, never colour alone) ----------
const STATE_STYLE = {
  RUNNING: ["ok", "▶"], IDLE: ["idle", "❚❚"], STOPPED: ["neutral", "■"], FAULT: ["crit", "✖"], ESTOP: ["crit", "⛔"],
  CRITICAL: ["crit", "▲"], WARNING: ["warn", "▲"], INFO: ["info", "ℹ"],
  ACTIVE: ["crit", "●"], ACKNOWLEDGED: ["warn", "✓"], RESOLVED: ["ok", "✓"],
  HEALTHY: ["ok", "✓"], DEGRADED: ["warn", "!"], UNHEALTHY: ["crit", "✖"], UNKNOWN: ["stale", "?"],
  GOOD: ["ok", "✓"], BAD: ["crit", "✖"], UNCERTAIN: ["warn", "?"],
  CURRENT: ["ok", "●"], STALE: ["stale", "◌"], UNAVAILABLE: ["neutral", "—"],
  PENDING: ["neutral", "…"], SENT: ["info", "→"], ACKNOWLEDGED_CMD: ["info", "✓"], COMPLETED: ["ok", "✓"], FAILED: ["crit", "✖"],
  TIMED_OUT: ["stale", "?"], PUBLISH_FAILED: ["crit", "✖"], PARTIAL_FAILURE: ["warn", "!"], REJECTED: ["crit", "✖"],
  DRAFT: ["neutral", "✎"], ENABLED: ["ok", "●"], PAUSED: ["warn", "❚❚"], DISABLED: ["neutral", "○"], ARCHIVED: ["neutral", "▣"],
  SUCCEEDED: ["ok", "✓"], MATCHED: ["info", "●"], SKIPPED: ["neutral", "↷"],
  PLANNED: ["info", "◷"], IN_PROGRESS: ["warn", "▶"], CANCELLED: ["neutral", "✖"],
  LOCKED: ["warn", "🔒"], UNLOCKED: ["ok", "○"], UP: ["ok", "✓"], DOWN: ["crit", "✖"],
};
const LABELS = { TIMED_OUT: "Timed out · outcome unknown", PUBLISH_FAILED: "Not sent", STALE: "Stale", UNAVAILABLE: "No data", CURRENT: "Current" };

export function badge(status, label, extraClass = "") {
  const key = String(status || "UNKNOWN").toUpperCase();
  const [tone, glyph] = STATE_STYLE[key] || ["neutral", "•"];
  return h("span", { class: `badge ${tone} ${extraClass}`.trim() },
    h("span", { class: "glyph", "aria-hidden": "true" }, glyph),
    label || LABELS[key] || titleCase(key));
}
export function toneOf(status) { return (STATE_STYLE[String(status || "").toUpperCase()] || ["neutral"])[0]; }

/** Machine state badge that says "last known" when the data is not current. */
export function stateBadge(machine) {
  if (!machine.freshness || machine.freshness.status === "UNAVAILABLE") return badge("UNAVAILABLE", "No data");
  if (machine.freshness.status !== "CURRENT") return badge("STALE", `Last known: ${titleCase(machine.state)}`);
  return badge(machine.state);
}

// ---------- Page states ----------
export function loading(text = "Loading…", rows = 3) {
  return h("div", { class: "stack", role: "status", "aria-live": "polite" },
    h("span", { class: "sr-only" }, text),
    Array.from({ length: rows }, (_, i) => h("div", { class: "skeleton", style: { height: i === 0 ? "64px" : "18px", width: i % 2 ? "70%" : "100%" } })));
}
export function emptyState(title, text, action) {
  return h("div", { class: "state" }, h("strong", null, title), text ? h("span", null, text) : null, action || null);
}
export function errorState(error, retry) {
  const unavailable = error && error.unavailable;
  return h("div", { class: "state error", role: "alert" },
    h("strong", null, unavailable ? "Data source unavailable" : "Could not load this view"),
    h("span", null, error ? error.message : "Unknown error"),
    error && error.requestId ? h("span", { class: "mono faint" }, `Request ${error.requestId}`) : null,
    retry ? h("button", { class: "btn", onclick: retry }, "Try again") : null);
}
export function deniedState(permission) {
  return h("div", { class: "state denied", role: "alert" },
    h("strong", null, "You do not have access to this view"),
    h("span", null, "Your role does not include the permission required here. Ask an administrator if you need it."),
    permission ? h("span", { class: "mono faint" }, `Requires ${permission}`) : null);
}
/** Renders the right state for an API error. */
export function failure(error, retry) {
  if (error && error.denied) return deniedState(error.details && error.details.permission);
  return errorState(error, retry);
}
export function notice(tone, text, glyph = tone === "crit" ? "✖" : tone === "warn" ? "!" : tone === "stale" ? "◌" : "ℹ") {
  return h("div", { class: `notice ${tone}`, role: tone === "crit" ? "alert" : "status" }, h("span", { class: "glyph", "aria-hidden": "true" }, glyph), h("div", null, text));
}

// ---------- Toasts ----------
let toastHost = null;
export function toast(message, tone = "info", ms = 5000) {
  if (!toastHost) {
    toastHost = h("div", { class: "toasts", role: "status", "aria-live": "polite" });
    document.body.append(toastHost);
  }
  const el = h("div", { class: `toast ${tone}` }, message);
  toastHost.append(el);
  setTimeout(() => el.remove(), ms);
}

// ---------- Modals ----------
export function modal({ title, body, actions = [], wide = false, onClose }) {
  const previous = document.activeElement;
  const dialog = h("div", { class: `modal${wide ? " wide" : ""}`, role: "dialog", "aria-modal": "true", "aria-label": title });
  const backdrop = h("div", { class: "modal-backdrop" }, dialog);
  const close = (result) => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey);
    if (previous && previous.focus) previous.focus();
    if (onClose) onClose(result);
  };
  const onKey = (event) => { if (event.key === "Escape") close(null); };
  append(dialog, [h("h2", null, title), body, h("div", { class: "actions" }, actions.map((action) => action(close)))]);
  backdrop.addEventListener("mousedown", (event) => { if (event.target === backdrop) close(null); });
  document.addEventListener("keydown", onKey);
  document.body.append(backdrop);
  const focusable = dialog.querySelector("input, select, textarea, button.primary, button");
  if (focusable) focusable.focus();
  return { close, dialog };
}

/** Confirmation that resolves to true/false. `danger` styles the confirm button. */
export function confirmDialog({ title, message, confirmLabel = "Confirm", danger = false, details }) {
  return new Promise((resolve) => {
    modal({
      title,
      body: h("div", { class: "stack" }, typeof message === "string" ? h("p", null, message) : message, details || null),
      actions: [
        (close) => h("button", { class: "btn ghost", onclick: () => close(false) }, "Cancel"),
        (close) => h("button", { class: `btn ${danger ? "danger" : "primary"}`, onclick: () => close(true) }, confirmLabel),
      ],
      onClose: (result) => resolve(Boolean(result)),
    });
  });
}

/** Form dialog: `fields` render inputs; `submit(values)` may throw an ApiError shown inline. */
export function formDialog({ title, fields, submitLabel = "Save", submit, wide = false }) {
  return new Promise((resolve) => {
    const errorBox = h("div", { class: "field-error", role: "alert" });
    const inputs = {};
    const form = h("form", { class: "stack", novalidate: true },
      fields.map((field) => {
        let input;
        if (field.type === "select") {
          input = h("select", { name: field.name, required: field.required }, field.options.map((option) => {
            const [value, label] = Array.isArray(option) ? option : [option, titleCase(option)];
            return h("option", { value, selected: String(field.value) === String(value) }, label);
          }));
        } else if (field.type === "textarea") {
          input = h("textarea", { name: field.name, placeholder: field.placeholder || "" });
          input.value = field.value || "";
        } else if (field.type === "checkbox") {
          input = h("input", { type: "checkbox", name: field.name, checked: field.value });
          inputs[field.name] = input;
          return h("label", { class: "checkbox" }, input, field.label);
        } else {
          input = h("input", { type: field.type || "text", name: field.name, value: field.value ?? "", step: field.step, min: field.min, max: field.max, placeholder: field.placeholder || "", autocomplete: field.autocomplete || "off", required: field.required });
        }
        inputs[field.name] = input;
        return h("label", { class: "field" }, field.label, input, field.help ? h("span", { class: "faint" }, field.help) : null);
      }),
      errorBox);
    let busy = false;
    const read = () => Object.fromEntries(Object.entries(inputs).map(([name, input]) => {
      const field = fields.find((f) => f.name === name);
      if (field.type === "checkbox") return [name, input.checked];
      if (field.type === "number") return [name, input.value === "" ? null : Number(input.value)];
      return [name, input.value];
    }));
    const { close } = modal({
      title,
      wide,
      body: form,
      actions: [
        (c) => h("button", { class: "btn ghost", type: "button", onclick: () => c(null) }, "Cancel"),
        () => h("button", { class: "btn primary", type: "button", onclick: () => form.requestSubmit() }, submitLabel),
      ],
      onClose: (result) => resolve(result),
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy) return;
      busy = true;
      errorBox.textContent = "";
      try {
        const result = await submit(read());
        close(result ?? true);
      } catch (error) {
        errorBox.textContent = error.message || String(error);
      } finally {
        busy = false;
      }
    });
  });
}

// ---------- Misc ----------
export function card(title, ...children) {
  return h("section", { class: "card" }, title ? h("h2", null, title) : null, ...children);
}
export function cardHeader(title, ...right) {
  return h("div", { class: "card-header" }, h("h2", null, title), h("span", { class: "spacer" }), ...right);
}
export function table(columns, rows, { rowClass, empty = "No records.", caption } = {}) {
  if (!rows.length) return emptyState(empty);
  return h("div", { class: "table-wrap" },
    h("table", null,
      caption ? h("caption", { class: "sr-only" }, caption) : null,
      h("thead", null, h("tr", null, columns.map((col) => h("th", { class: col.num ? "num" : null, scope: "col" }, col.label)))),
      h("tbody", null, rows.map((row) => h("tr", { class: rowClass ? rowClass(row) : null },
        columns.map((col) => h("td", { class: col.num ? "num" : col.class || null }, col.render ? col.render(row) : row[col.key] ?? "—")))))));
}
export function segmented(options, value, onChange, label) {
  const group = h("div", { class: "segmented", role: "group", "aria-label": label || "" });
  for (const [key, text] of options) {
    group.append(h("button", { type: "button", "aria-pressed": String(key === value), onclick: () => {
      for (const button of group.children) button.setAttribute("aria-pressed", "false");
      group.querySelector(`[data-key="${key}"]`).setAttribute("aria-pressed", "true");
      onChange(key);
    }, dataset: { key } }, text));
  }
  return group;
}
export function select(options, value, onChange, attrs = {}) {
  const el = h("select", { ...attrs, onchange: (event) => onChange(event.target.value) },
    options.map((option) => {
      const [key, label] = Array.isArray(option) ? option : [option, option];
      return h("option", { value: key, selected: String(key) === String(value) }, label);
    }));
  return el;
}
/** Repeats `fn` every `ms` while the page is mounted; returns a cancel function. */
export function every(ms, fn) {
  const id = setInterval(() => { if (!document.hidden) fn(); }, ms);
  return () => clearInterval(id);
}
export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
export function isoLocalInput(date) {
  const d = new Date(date);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
