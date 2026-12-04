// Flow mode: an SVG node canvas over the same declarative graph.
// Drag nodes, drag from an output port to an input port to connect, click an
// edge or node and press Delete to remove it, wheel to zoom, drag the
// background to pan. Undo keeps the last 50 states.
import { h, s } from "../ui.js";
import { nodeForm } from "./forms.js";
import { clone, defaultConfig, describeNode, nodeTitle, uniqueId } from "./model.js";

const W = 190;
const H = 66;
const ALLOWED = { trigger: ["condition", "delay", "action"], condition: ["condition", "delay", "action"], delay: ["condition", "delay", "action"], action: [] };

export function flowEditor(definition, catalog, { onChange, invalidNodes }) {
  let def = definition;
  let selected = null; // { node: id } | { edge: index }
  let view = { x: 0, y: 0, k: 1 };
  const undo = [];
  const svg = s("svg", { role: "application", "aria-label": "Rule flow canvas. Use the node list to select nodes with the keyboard.", tabindex: "0" });
  const layer = s("g");
  svg.append(layer);
  const inspector = h("div", { class: "stack" });
  const nodeList = h("ul", { class: "node-list", "aria-label": "Nodes" });
  const status = h("div", { class: "faint", style: { fontSize: "12px" }, role: "status" });

  const snapshot = () => { undo.push(clone(def)); if (undo.length > 50) undo.shift(); };
  const commit = (repaintInspector = true) => { onChange(def); paint(); if (repaintInspector) paintInspector(); };

  function addNode(type, kind) {
    snapshot();
    const id = uniqueId(def, type === "trigger" ? "trigger" : type === "condition" ? "condition" : type === "delay" ? "delay" : "action");
    const box = svg.getBoundingClientRect();
    const cx = ((box.width || 800) / 2 - view.x) / view.k - W / 2;
    const cy = ((box.height || 500) / 2 - view.y) / view.k - H / 2;
    const node = { id, type, config: defaultConfig(type, kind, catalog), position: { x: Math.round(cx + (def.nodes.length % 4) * 14), y: Math.round(cy + (def.nodes.length % 4) * 14) } };
    if (kind) node.kind = kind;
    def.nodes.push(node);
    selected = { node: id };
    status.textContent = `Added ${nodeTitle(node)}.`;
    commit();
  }

  function removeSelected() {
    if (!selected) return;
    snapshot();
    if (selected.node) {
      def.nodes = def.nodes.filter((n) => n.id !== selected.node);
      def.edges = def.edges.filter((e) => e.from !== selected.node && e.to !== selected.node);
      status.textContent = "Node deleted.";
    } else if (selected.edge !== undefined) {
      def.edges.splice(selected.edge, 1);
      status.textContent = "Connection deleted.";
    }
    selected = null;
    commit();
  }

  function connect(from, to) {
    const a = def.nodes.find((n) => n.id === from);
    const b = def.nodes.find((n) => n.id === to);
    if (!a || !b || from === to) return;
    if (!ALLOWED[a.type].includes(b.type)) { status.textContent = `A ${a.type} cannot connect to a ${b.type}.`; return; }
    if (def.edges.some((e) => e.from === from && e.to === to)) return;
    snapshot();
    def.edges.push({ from, to });
    status.textContent = `Connected ${nodeTitle(a)} → ${nodeTitle(b)}.`;
    commit(false);
  }

  function fit() {
    if (!def.nodes.length) return;
    const box = svg.getBoundingClientRect();
    const xs = def.nodes.map((n) => n.position.x);
    const ys = def.nodes.map((n) => n.position.y);
    const minX = Math.min(...xs) - 40;
    const minY = Math.min(...ys) - 40;
    const maxX = Math.max(...xs) + W + 40;
    const maxY = Math.max(...ys) + H + 40;
    const k = Math.min(1.4, Math.max(0.3, Math.min((box.width || 800) / (maxX - minX), (box.height || 500) / (maxY - minY))));
    view = { k, x: -minX * k + ((box.width || 800) - (maxX - minX) * k) / 2, y: -minY * k + ((box.height || 500) - (maxY - minY) * k) / 2 };
    applyView();
  }
  const applyView = () => layer.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);

  // ---- Pointer interaction ----
  let drag = null;
  const toWorld = (event) => {
    const box = svg.getBoundingClientRect();
    return { x: (event.clientX - box.left - view.x) / view.k, y: (event.clientY - box.top - view.y) / view.k };
  };
  svg.addEventListener("pointerdown", (event) => {
    const target = event.target;
    const nodeEl = target.closest("[data-node]");
    const port = target.closest("[data-port]");
    const edgeEl = target.closest("[data-edge]");
    svg.focus();
    if (port && port.dataset.port === "out") {
      drag = { kind: "connect", from: port.dataset.owner, line: s("path", { class: "flow-edge pending" }) };
      layer.append(drag.line);
    } else if (nodeEl) {
      const node = def.nodes.find((n) => n.id === nodeEl.dataset.node);
      const p = toWorld(event);
      drag = { kind: "node", node, dx: p.x - node.position.x, dy: p.y - node.position.y, moved: false, before: clone(def) };
      selected = { node: node.id };
      paint();
      paintInspector();
    } else if (edgeEl) {
      selected = { edge: Number(edgeEl.dataset.edge) };
      paint();
      paintInspector();
      return;
    } else {
      drag = { kind: "pan", sx: event.clientX, sy: event.clientY, vx: view.x, vy: view.y };
      svg.classList.add("panning");
      if (selected) { selected = null; paint(); paintInspector(); }
    }
    svg.setPointerCapture(event.pointerId);
  });
  svg.addEventListener("pointermove", (event) => {
    if (!drag) return;
    if (drag.kind === "pan") {
      view.x = drag.vx + event.clientX - drag.sx;
      view.y = drag.vy + event.clientY - drag.sy;
      applyView();
    } else if (drag.kind === "node") {
      const p = toWorld(event);
      drag.node.position = { x: Math.round(p.x - drag.dx), y: Math.round(p.y - drag.dy) };
      drag.moved = true;
      paint();
    } else if (drag.kind === "connect") {
      const from = def.nodes.find((n) => n.id === drag.from);
      const p = toWorld(event);
      drag.line.setAttribute("d", curve(from.position.x + W, from.position.y + H / 2, p.x, p.y));
      const hover = document.elementFromPoint(event.clientX, event.clientY);
      for (const el of layer.querySelectorAll(".port.active")) el.classList.remove("active");
      const inPort = hover && hover.closest && hover.closest('[data-port="in"]');
      if (inPort) inPort.classList.add("active");
    }
  });
  const endDrag = (event) => {
    if (!drag) return;
    if (drag.kind === "connect") {
      drag.line.remove();
      const hover = document.elementFromPoint(event.clientX, event.clientY);
      const target = hover && hover.closest && (hover.closest('[data-port="in"]') || hover.closest("[data-node]"));
      if (target) connect(drag.from, target.dataset.owner || target.dataset.node);
      else paint();
    } else if (drag.kind === "node" && drag.moved) {
      undo.push(drag.before);
      onChange(def);
    }
    svg.classList.remove("panning");
    drag = null;
  };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);
  svg.addEventListener("wheel", (event) => {
    event.preventDefault();
    const box = svg.getBoundingClientRect();
    const mx = event.clientX - box.left;
    const my = event.clientY - box.top;
    const k = Math.min(2.5, Math.max(0.25, view.k * (event.deltaY < 0 ? 1.1 : 0.9)));
    view.x = mx - ((mx - view.x) / view.k) * k;
    view.y = my - ((my - view.y) / view.k) * k;
    view.k = k;
    applyView();
  }, { passive: false });
  svg.addEventListener("keydown", (event) => {
    if ((event.key === "Delete" || event.key === "Backspace") && selected) { event.preventDefault(); removeSelected(); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") { event.preventDefault(); doUndo(); }
    if (selected && selected.node && event.key.startsWith("Arrow")) {
      event.preventDefault();
      const node = def.nodes.find((n) => n.id === selected.node);
      const step = event.shiftKey ? 40 : 10;
      snapshot();
      if (event.key === "ArrowLeft") node.position.x -= step;
      if (event.key === "ArrowRight") node.position.x += step;
      if (event.key === "ArrowUp") node.position.y -= step;
      if (event.key === "ArrowDown") node.position.y += step;
      commit(false);
    }
  });

  function doUndo() {
    if (!undo.length) { status.textContent = "Nothing to undo."; return; }
    def.nodes = undo[undo.length - 1].nodes;
    def.edges = undo[undo.length - 1].edges;
    if (undo[undo.length - 1].settings) def.settings = undo[undo.length - 1].settings;
    undo.pop();
    selected = null;
    status.textContent = "Undone.";
    commit();
  }

  // ---- Rendering ----
  function curve(x1, y1, x2, y2) {
    const dx = Math.max(40, Math.abs(x2 - x1) / 2);
    return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
  }

  function paint() {
    const invalid = invalidNodes();
    layer.replaceChildren();
    def.edges.forEach((edge, index) => {
      const a = def.nodes.find((n) => n.id === edge.from);
      const b = def.nodes.find((n) => n.id === edge.to);
      if (!a || !b) return;
      const d = curve(a.position.x + W, a.position.y + H / 2, b.position.x, b.position.y + H / 2);
      const sel = selected && selected.edge === index;
      layer.append(s("g", { "data-edge": index },
        s("path", { d, class: "edge-hit" }),
        s("path", { d, class: `flow-edge${sel ? " selected" : ""}` })));
    });
    for (const node of def.nodes) {
      const sel = selected && selected.node === node.id;
      const g = s("g", { class: `flow-node${sel ? " selected" : ""}${invalid.has(node.id) ? " invalid" : ""}`, "data-node": node.id, transform: `translate(${node.position.x},${node.position.y})` },
        s("rect", { class: "body", width: W, height: H, rx: 9 }),
        s("rect", { class: `stripe ${node.type}`, width: 6, height: H, rx: 3 }),
        s("text", { class: "kind", x: 16, y: 20 }, node.type),
        s("text", { x: 16, y: 39, "font-weight": 600 }, truncate(nodeTitle(node), 24)),
        s("text", { x: 16, y: 56, class: "desc" }, truncate(describeNode(node), 28)),
        invalid.has(node.id) ? s("text", { x: W - 18, y: 20, fill: "#f87171", "font-weight": 800 }, "!") : null);
      if (node.type !== "trigger") g.append(s("circle", { class: "port", cx: 0, cy: H / 2, r: 7, "data-port": "in", "data-owner": node.id }));
      if (node.type !== "action") g.append(s("circle", { class: "port", cx: W, cy: H / 2, r: 7, "data-port": "out", "data-owner": node.id }));
      layer.append(g);
    }
    nodeList.replaceChildren(...def.nodes.map((node) => h("li", null, h("button", {
      type: "button", "aria-current": String(Boolean(selected && selected.node === node.id)),
      onclick: () => { selected = { node: node.id }; paint(); paintInspector(); svg.focus(); },
    }, `${invalid.has(node.id) ? "⚠ " : ""}${node.type}: ${nodeTitle(node)} — ${describeNode(node)}`))));
  }

  function upstreamTriggerKinds(id, seen = new Set()) {
    if (seen.has(id)) return [];
    seen.add(id);
    const node = def.nodes.find((n) => n.id === id);
    if (!node) return [];
    if (node.type === "trigger") return [node.kind];
    return def.edges.filter((e) => e.to === id).flatMap((e) => upstreamTriggerKinds(e.from, seen));
  }

  function paintInspector() {
    if (!selected) {
      inspector.replaceChildren(h("p", { class: "muted", style: { margin: 0 } }, "Select a node to edit it, or add one from the toolbar. Drag from a node's right port to another node's left port to connect them."));
      return;
    }
    if (selected.edge !== undefined) {
      const edge = def.edges[selected.edge];
      inspector.replaceChildren(h("b", null, "Connection"), h("div", { class: "muted" }, edge ? `${edge.from} → ${edge.to}` : ""),
        h("button", { class: "btn small danger", onclick: removeSelected }, "Delete connection"));
      return;
    }
    const node = def.nodes.find((n) => n.id === selected.node);
    if (!node) { inspector.replaceChildren(); return; }
    let before = clone(def);
    inspector.replaceChildren(
      h("div", { class: "row" }, h("b", null, nodeTitle(node)), h("span", { class: "mono faint" }, node.id)),
      h("label", { class: "field" }, "Label (optional)", h("input", { type: "text", maxlength: 80, value: node.label || "", oninput: (e) => { if (e.target.value) node.label = e.target.value; else delete node.label; onChange(def); paint(); } })),
      nodeForm(node, catalog, {
        triggerKinds: [...new Set(upstreamTriggerKinds(node.id))],
        onChange: (n, repaint) => {
          undo.push(before);
          before = clone(def);
          onChange(def);
          paint();
          if (repaint) paintInspector();
        },
      }),
      h("button", { class: "btn small danger", style: { alignSelf: "flex-start" }, onclick: removeSelected }, "Delete node"));
  }

  const tool = (label, title, fn) => h("button", { class: "btn small", type: "button", title, onclick: fn }, label);
  const toolbar = h("div", { class: "canvas-toolbar" },
    tool("+ Trigger", "Add a trigger", () => addNode("trigger", "telemetry")),
    tool("+ Condition", "Add a condition", () => addNode("condition")),
    tool("+ Delay", "Add a delay", () => addNode("delay")),
    tool("+ Action", "Add an action", () => addNode("action", "create_notification")),
    tool("↶ Undo", "Undo (Ctrl+Z)", doUndo),
    tool("⤢ Fit", "Fit to view", fit),
    tool("−", "Zoom out", () => { view.k = Math.max(0.25, view.k * 0.85); applyView(); }),
    tool("+", "Zoom in", () => { view.k = Math.min(2.5, view.k * 1.15); applyView(); }));

  const canvas = h("div", { class: "canvas-wrap" }, toolbar, svg);
  const element = h("div", { class: "editor-layout" },
    h("div", { class: "stack" }, canvas, status),
    h("aside", { class: "stack" },
      h("section", { class: "card" }, h("h2", null, "Inspector"), inspector),
      h("section", { class: "card" }, h("h2", null, "Nodes"), nodeList)));
  paint();
  paintInspector();
  requestAnimationFrame(fit);
  return {
    element,
    refresh: () => { paint(); },
    select: (id) => { selected = { node: id }; paint(); paintInspector(); },
    setDefinition: (next) => { def = next; selected = null; paint(); paintInspector(); requestAnimationFrame(fit); },
  };
}

function truncate(text, max) {
  const t = String(text || "");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
