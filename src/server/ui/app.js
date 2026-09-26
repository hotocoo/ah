// web app. Vanilla JS; all dynamic text is escaped (model output is untrusted).
import { fx, accent, readAccent, rgba } from "/fx.js";
import { TOKEN, $, $$, esc, busy, api, num, ms, pct, gb, compact, ago, plural, clamp01, reducedMotion, html, alertBox } from "/util.js";
import { loadConsole } from "/console.js";
// ---------- shared states: table, loading, empty, error ----------
function table(cols, rows, onClick, empty = "No data yet.") {
  const head = cols.map((c) => `<th class="${c.num ? "num" : ""}" scope="col">${esc(c.label)}</th>`).join("");
  const body = rows
    .map((r, i) => `<tr data-i="${i}" class="${onClick ? "click" : ""}"${onClick ? ' tabindex="0"' : ""}>${cols.map((c) => `<td class="${c.num ? "num" : c.clip ? "clip" : ""}"${c.clip && c.get ? ` title="${esc(c.get(r))}"` : ""}>${c.html ? c.html(r) : esc(c.get(r))}</td>`).join("")}</tr>`)
    .join("");
  const el = document.createElement("div");
  el.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${cols.length}" class="empty-cell">${esc(empty)}</td></tr>`}</tbody></table>`;
  if (onClick)
    el.querySelectorAll("tbody tr[data-i]").forEach((tr) => {
      const pick = () => {
        el.querySelectorAll("tr.selected").forEach((x) => x.classList.remove("selected"));
        tr.classList.add("selected");
        onClick(rows[Number(tr.dataset.i)]);
      };
      tr.addEventListener("click", pick);
      tr.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), pick()));
    });
  return el;
}
const mount = (sel, node) => {
  const t = $(sel);
  t.replaceChildren(node);
};
const outcome = (o) => `<span class="${o === "completed" ? "ok" : o ? "bad" : "muted"}">${esc(o ?? "running")}</span>`;
// Skeletons only on first paint of a container, so background refreshes never flash.
const shimmer = (...sels) =>
  sels.forEach((s) => {
    const el = $(s);
    if (el && !el.dataset.loaded) el.innerHTML = `<div class="sk sk-line" style="width:40%"></div><div class="sk sk-block"></div><div class="sk sk-line" style="width:70%"></div>`;
  });
const loaded = (...sels) => sels.forEach((s) => $(s) && ($(s).dataset.loaded = "1"));

// ---------- tabs: roving focus, hash state, view transitions ----------
const loaders = {};
const TABS = $$('[role="tab"]').map((b) => b.dataset.tab);
async function openTab(name) {
  const sec = $(`#tab-${name}`);
  const fn = loaders[name];
  if (!fn) return;
  sec.querySelector(":scope > .page-alert")?.remove();
  sec.setAttribute("aria-busy", "true");
  try {
    await fn();
  } catch (err) {
    const label = $(`[role="tab"][data-tab="${name}"] .lbl`)?.textContent ?? name;
    const box = alertBox(`Could not load ${label.toLowerCase()}`, err.message, () => openTab(name));
    box.classList.add("page-alert");
    sec.querySelector(".page-head")?.after(box) ?? sec.prepend(box);
  } finally {
    sec.removeAttribute("aria-busy");
  }
}
// One indicator glides between tabs: vertical in the rail, horizontal in the mobile bar.
function moveInk() {
  const b = $('[role="tab"][aria-selected="true"]');
  const ink = $(".tab-ink");
  if (!b || !ink) return;
  ink.style.setProperty("--ink-y", `${b.offsetTop}px`);
  ink.style.height = matchMedia("(max-width: 900px)").matches ? "" : `${b.offsetHeight}px`;
  ink.style.setProperty("--ink-x", `${b.offsetLeft + 12}px`);
  ink.style.setProperty("--ink-w", `${b.offsetWidth - 24}px`);
}
addEventListener("resize", moveInk);
function select(name, { focus = false } = {}) {
  if (!TABS.includes(name)) name = "chat";
  const current = $(".tab.active");
  const next = $(`#tab-${name}`);
  const viaTransition = current !== next && document.startViewTransition && !reducedMotion();
  const swap = () => {
    $$('[role="tab"]').forEach((b) => {
      const on = b.dataset.tab === name;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    moveInk();
    $$(".tab").forEach((t) => {
      const on = t === next;
      t.classList.toggle("active", on);
      t.hidden = !on;
    });
    if (current !== next && !viaTransition) {
      next.classList.remove("entering");
      next.querySelectorAll(".cell, .kpis > *").forEach((c, i) => c.style.setProperty("--i", i));
      void next.offsetWidth;
      next.classList.add("entering");
    }
  };
  if (viaTransition) document.startViewTransition(swap);
  else swap();
  if (location.hash.slice(1) !== name) history.replaceState(null, "", `#${name}`);
  openTab(name);
}
$$('[role="tab"]').forEach((b, i, all) => {
  b.addEventListener("click", () => select(b.dataset.tab));
  b.addEventListener("keydown", (e) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (step) {
      e.preventDefault();
      select(all[(i + step + all.length) % all.length].dataset.tab, { focus: true });
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      select(all[e.key === "Home" ? 0 : all.length - 1].dataset.tab, { focus: true });
    }
  });
});
addEventListener("hashchange", () => select(location.hash.slice(1)));

// Pointer-tracked sheen on cells; one rAF-throttled listener for the whole page.
let sheenFrame = 0;
document.addEventListener("pointermove", (e) => {
  if (sheenFrame || e.pointerType !== "mouse") return;
  sheenFrame = requestAnimationFrame(() => {
    sheenFrame = 0;
    const cell = e.target.closest?.(".cell");
    if (!cell) return;
    const r = cell.getBoundingClientRect();
    cell.style.setProperty("--mx", `${e.clientX - r.left}px`);
    cell.style.setProperty("--my", `${e.clientY - r.top}px`);
  });
});

// ---------- overview ----------
function barChart(el, points) {
  if (!points.length) return (el.innerHTML = `<div class="empty"><strong>No runs recorded yet.</strong><span>Run a task in the console and it appears here within seconds.</span></div>`);
  const W = 640, H = 220, P = 28;
  const max = Math.max(...points.map((p) => p.runs), 1);
  const bw = (W - P * 2) / points.length;
  const grid = [0.25, 0.5, 0.75, 1].map((f) => `<line class="grid" x1="${P}" x2="${W - P}" y1="${H - P - (H - P * 2) * f}" y2="${H - P - (H - P * 2) * f}"/>`).join("");
  const bars = points
    .map((p, i) => {
      const h = ((H - P * 2) * p.runs) / max;
      const w = Math.max(1, Math.min(bw - 2, 44));
      return `<rect class="bar" style="--i:${i}" rx="2" x="${P + i * bw + (bw - w) / 2}" y="${H - P - h}" width="${w}" height="${h}"><title>${esc(new Date(p.bucket).toLocaleString())}: ${p.runs} runs, ${num(p.tokens)} tokens</title></rect>`;
    })
    .join("");
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Runs per hour, peak ${max}"><defs><linearGradient id="bar-gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color: var(--gold-hi)"/><stop offset="0.45" style="stop-color: var(--gold)"/><stop offset="1" style="stop-color: var(--gold-lo); stop-opacity: 0.5"/></linearGradient></defs>${grid}<line class="axis" x1="${P}" y1="${H - P}" x2="${W - P}" y2="${H - P}"/>${bars}<text x="${P}" y="${H - 8}">${esc(new Date(points[0].bucket).toLocaleString())}</text><text x="${W - P}" y="${H - 8}" text-anchor="end">${esc(new Date(points.at(-1).bucket).toLocaleString())}</text><text x="${P}" y="14">peak ${max}/h</text></svg>`;
}
function distRows(el, rows) {
  const max = Math.max(...rows.map((r) => r.d?.p95 ?? 0), 1);
  el.innerHTML =
    rows
      .map((r) => {
        const p50 = clamp01((r.d?.p50 ?? 0) / max), p95 = clamp01((r.d?.p95 ?? 0) / max);
        return `<div class="row"><div class="row-head"><span>${esc(r.label)}</span><span class="num">${esc(r.fmt(r.d?.p50))} · ${esc(r.fmt(r.d?.p95))}</span></div><div class="track"><div class="p95" style="--v:${p95}"></div><div class="fill" style="--v:${p50}"></div></div></div>`;
      })
      .join("") + `<p class="legend">Bright bar: median. Faint bar: p95. Scaled per page to the slowest p95.</p>`;
}
function countUp(el, to) {
  if (reducedMotion() || !Number.isFinite(to) || to <= 0) return (el.textContent = num(to));
  const t0 = performance.now(), dur = 900;
  const tick = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    el.textContent = num(Math.round(to * (1 - (1 - k) ** 3)));
    if (k < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
loaders.overview = async () => {
  shimmer("#chart-runs", "#latency", "#by-model", "#by-tool");
  if (!$("#kpis").dataset.loaded) $("#kpis").innerHTML = `<div class="sk" style="height:190px;border-radius:8px"></div><div class="sk" style="height:190px;border-radius:8px"></div>`;
  const [s, series, models, tools] = await Promise.all([api("/api/telemetry/summary"), api("/api/telemetry/timeseries?bucket=3600000"), api("/api/telemetry/models"), api("/api/telemetry/tools")]);
  const t = s.totals;
  const k = (v, l) => `<div class="kpi"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`;
  const rate = t.runs ? t.completed / t.runs : null;
  $("#kpis").innerHTML =
    `<div class="kpi-hero edge"><div class="l">runs completed</div><div class="v"><span id="kpi-hero-n">${num(t.completed)}</span><small> / ${esc(num(t.runs))}</small></div><div class="foot">${
      t.runs ? `<span class="tag gold">${esc(pct(rate))} completion</span><span>across ${esc(num(models.length))} model${models.length === 1 ? "" : "s"}</span>` : `<span>No runs yet.</span><button type="button" class="ghost" data-go="chat">Open console</button>`
    }</div></div>` +
    `<div class="strip">${k(compact((t.input_tokens ?? 0) + (t.output_tokens ?? 0)), "tokens")}${k(pct(t.cacheHitRate), "prompt cache hit")}${k(pct(t.toolErrorRate), "tool error rate")}${k(ms(s.ttftMs.p50), "TTFT p50")}${k(num(s.tokensPerSec.p50, 1), "decode tok/s p50")}</div>`;
  $("#kpis").querySelector("[data-go]")?.addEventListener("click", () => select("chat"));
  if (!$("#kpis").dataset.loaded) countUp($("#kpi-hero-n"), t.completed ?? 0);
  barChart($("#chart-runs"), series);
  distRows($("#latency"), [
    { label: "turn latency", d: s.turnLatencyMs, fmt: ms },
    { label: "TTFT", d: s.ttftMs, fmt: ms },
    { label: "run wall time", d: s.runWallMs, fmt: ms },
    { label: "context tokens", d: s.contextTokens, fmt: (x) => num(x) },
    { label: "turns per run", d: s.runTurns, fmt: (x) => num(x, 1) },
  ]);
  mount("#by-model", table([
    { label: "model", get: (r) => `${r.provider}/${r.model}`, clip: 1 },
    { label: "runs", get: (r) => r.runs, num: 1 },
    { label: "done", get: (r) => pct(r.completed / r.runs), num: 1 },
    { label: "avg wall", get: (r) => ms(r.avg_wall_ms), num: 1 },
    { label: "avg TTFT", get: (r) => ms(r.avg_ttft_ms), num: 1 },
    { label: "tokens", get: (r) => compact((r.input_tokens ?? 0) + (r.output_tokens ?? 0)), num: 1 },
    { label: "cost", html: (r) => (r.cost_usd ? esc(`$${num(r.cost_usd, 4)}`) : '<span class="tag gold">local</span>'), num: 1 },
  ], models, null, "No model has run yet."));
  mount("#by-tool", table([
    { label: "tool", get: (r) => r.name },
    { label: "calls", get: (r) => r.calls, num: 1 },
    { label: "errors", html: (r) => `<span class="${r.errorRate > 0.2 ? "bad" : ""}">${esc(pct(r.errorRate))}</span>`, num: 1 },
    { label: "denied", get: (r) => r.denied, num: 1 },
    { label: "p50", get: (r) => ms(r.durationMs.p50), num: 1 },
    { label: "p95", get: (r) => ms(r.durationMs.p95), num: 1 },
  ], tools, null, "No tool calls recorded."));
  loaded("#kpis", "#chart-runs", "#latency", "#by-model", "#by-tool");
};

// ---------- runs ----------
loaders.runs = async () => {
  shimmer("#runs");
  const runs = await api("/api/telemetry/runs?limit=200");
  mount("#runs", table([
    { label: "started", get: (r) => ago(r.started_at) },
    { label: "task", get: (r) => (r.bench_task_id ? `${r.bench_task_id} #${r.bench_trial}` : (r.prompt ?? "").split("\n")[0]), clip: 1 },
    { label: "outcome", html: (r) => outcome(r.outcome) },
    { label: "turns", get: (r) => r.turns, num: 1 },
    { label: "tools", get: (r) => r.tool_calls, num: 1 },
    { label: "wall", get: (r) => ms(r.wall_ms), num: 1 },
    { label: "model", get: (r) => String(r.model ?? "").split("/").pop(), clip: 1 },
  ], runs, showRun, "No runs yet. Tasks from the console land here."));
  loaded("#runs");
};
async function withDetail(sel, fn) {
  const box = $(sel);
  box.innerHTML = `<div class="sk sk-line" style="width:55%"></div><div class="sk sk-block"></div>`;
  try {
    await fn(box);
  } catch (err) {
    box.replaceChildren(alertBox("Could not load detail", err.message, () => withDetail(sel, fn)));
  }
}
function showRun(r) {
  return withDetail("#run-detail", async () => {
    const d = await api(`/api/telemetry/run/${encodeURIComponent(r.run_id)}`);
    const el = document.createElement("div");
    el.innerHTML = `<dl class="kv"><dt>run</dt><dd>${esc(r.run_id)}</dd><dt>model</dt><dd>${esc(r.provider)}/${esc(r.model)}</dd><dt>outcome</dt><dd>${outcome(r.outcome)}</dd><dt>context window</dt><dd>${num(r.context_window)}</dd><dt>tokens in/out</dt><dd>${num(r.input_tokens)} / ${num(r.output_tokens)} (cache ${num(r.cache_read_tokens)})</dd><dt>GPU util avg</dt><dd>${r.gpu_util_avg === null ? "-" : `${num(r.gpu_util_avg)}%`}</dd></dl><p class="prompt">${esc(r.prompt)}</p><h3>Turns</h3>`;
    el.append(table([
      { label: "#", get: (t) => t.turn },
      { label: "latency", get: (t) => ms(t.latency_ms), num: 1 },
      { label: "TTFT", get: (t) => ms(t.ttft_ms), num: 1 },
      { label: "in", get: (t) => num(t.input_tokens), num: 1 },
      { label: "out", get: (t) => num(t.output_tokens), num: 1 },
      { label: "prefill t/s", get: (t) => num(t.prefill_tps, 1), num: 1 },
      { label: "decode t/s", get: (t) => num(t.decode_tps ?? t.tokens_per_sec, 1), num: 1 },
      { label: "stop", get: (t) => t.stop_reason },
    ], d.turns));
    el.append(Object.assign(document.createElement("h3"), { textContent: "Tool calls" }), table([
      { label: "tool", get: (t) => t.name },
      { label: "ok", html: (t) => (t.is_error ? `<span class="bad">✗ error</span>` : `<span class="ok">✓ ok</span>`) },
      { label: "time", get: (t) => ms(t.duration_ms), num: 1 },
      { label: "input", get: (t) => (t.input ?? "").slice(0, 80), clip: 1 },
      { label: "error", html: (t) => (t.error ? `<span class="bad" title="${esc(t.error)}">${esc(t.error.split("\n")[0].slice(0, 90))}</span>` : ""), clip: 1 },
    ], d.tools, null, "This run made no tool calls."));
    mount("#run-detail", el);
  });
}

// ---------- bench ----------
loaders.bench = async () => {
  shimmer("#bench-list");
  const runs = await api("/api/bench");
  mount("#bench-list", table([
    { label: "started", get: (r) => new Date(r.started_at).toLocaleString() },
    { label: "model", get: (r) => r.model, clip: 1 },
    { label: "trials", get: (r) => r.trials, num: 1 },
  ], runs, showBench, "No benchmark runs. Try: ah bench run --model mock/scripted"));
  loaded("#bench-list");
};
function showBench(r) {
  return withDetail("#bench-detail", async () => {
    const { summary } = await api(`/api/bench/${encodeURIComponent(r.id)}`);
    if (!summary) return mount("#bench-detail", Object.assign(document.createElement("p"), { className: "empty-note", textContent: "Still running or no results." }));
    const o = summary.overall;
    const el = document.createElement("div");
    el.innerHTML = `<div class="kpi-hero edge"><div class="l">pass@1</div><div class="v">${esc(pct(o.meanPassAt1))}</div><div class="foot"><span class="tag gold">${esc(`${o.passes}/${o.trials}`)} trials</span><span>95% CI ${esc(pct(o.wilson.low))} to ${esc(pct(o.wilson.high))}</span></div></div><div class="strip" style="margin-top:14px">${[
      [pct(o.meanPassHatK), `pass^${summary.k}`],
      [`${o.solvedAny}/${summary.tasks.length}`, "solved ≥1×"],
      [num(o.meanDecodeTps, 1), "decode tok/s"],
      [ms(o.p50WallMs), "p50 wall"],
    ].map(([v, l]) => `<div class="kpi"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`).join("")}</div><h3>Tasks</h3>`;
    el.append(table([
      { label: "task", get: (t) => t.taskId, clip: 1 },
      { label: "lang", get: (t) => t.language },
      { label: "pass", html: (t) => `<span class="${t.passes === t.n ? "ok" : t.passes ? "warn" : "bad"}">${t.passes}/${t.n}</span>`, num: 1 },
      { label: "pass@1", get: (t) => pct(t.passAt1), num: 1 },
      { label: "time", get: (t) => ms(t.meanWallMs), num: 1 },
      { label: "turns", get: (t) => num(t.meanTurns, 1), num: 1 },
      { label: "failures", get: (t) => Object.entries(t.failReasons).map(([k, v]) => `${k}×${v}`).join(" ") },
    ], summary.tasks));
    mount("#bench-detail", el);
  });
}

// ---------- models ----------
let mTimer;
// Big result sets render in chunks as you scroll, so nothing is capped and nothing stalls.
const CHUNK = 250;
function lazyTable(sel, cols, rows, empty) {
  const box = $(sel);
  const cell = (c, r) => `<td class="${c.num ? "num" : c.clip ? "clip" : ""}"${c.clip && c.get ? ` title="${esc(c.get(r))}"` : ""}>${c.html ? c.html(r) : esc(c.get(r))}</td>`;
  box.innerHTML = `<table><thead><tr>${cols.map((c) => `<th class="${c.num ? "num" : ""}" scope="col">${esc(c.label)}</th>`).join("")}</tr></thead><tbody></tbody></table>`;
  const body = box.querySelector("tbody");
  if (!rows.length) return void (body.innerHTML = `<tr><td colspan="${cols.length}" class="empty-cell">${esc(empty)}</td></tr>`);
  let shown = 0;
  const sentinel = Object.assign(document.createElement("div"), { className: "lazy-sentinel" });
  const more = () => {
    body.insertAdjacentHTML("beforeend", rows.slice(shown, shown + CHUNK).map((r) => `<tr>${cols.map((c) => cell(c, r)).join("")}</tr>`).join(""));
    shown = Math.min(rows.length, shown + CHUNK);
    if (shown >= rows.length) sentinel.remove();
  };
  box.append(sentinel);
  new IntersectionObserver((es, obs) => (sentinel.isConnected ? es.some((e) => e.isIntersecting) && more() : obs.disconnect()), { root: box, rootMargin: "400px" }).observe(sentinel);
  more();
}

// Model files already on disk, and one button to serve them: no terminal needed.
async function renderLocal() {
  const d = await api("/api/local-models", undefined, true).catch(() => null);
  if (!d) return;
  const btn = (act, label, cls = "ghost") => `<button type="button" class="${cls} sm" data-local="${act}">${label}</button>`;
  $("#local-help").innerHTML = d.running
    ? `A model server is running at <code>${esc(d.running.baseURL)}</code>. Pick one of these models in Console; it loads on first use, one at a time. ${btn("stop", "Stop server")}`
    : !d.llamaServer
      ? `${plural(d.files.length, "model file")} found. To run them, install llama.cpp (macOS: <code>brew install llama.cpp</code>), then come back here.`
      : d.files.length
        ? `${plural(d.files.length, "model file")} found. Start a server to use them; nothing loads until you pick a model. ${btn("start", "Start model server", "primary")}`
        : "No model files found in the Hugging Face cache or LM Studio folders. Add a provider key below, or download a GGUF model.";
  $("#local-files").innerHTML = d.files.map((f) => `<div class="prov"><div class="prov-name"><strong>${esc(f.name.split(":").pop())}</strong><span class="meta" title="${esc(f.path)}">${esc(f.name.includes(":") ? f.name.split(":")[0] : f.path)} · ${gb(f.sizeBytes)}</span></div></div>`).join("");
}
$("#local-cell").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-local]");
  if (!b) return;
  b.disabled = true;
  b.textContent = b.dataset.local === "start" ? "Starting..." : "Stopping...";
  try {
    await api(`/api/local-models/${b.dataset.local}`, {});
  } catch (err) {
    $("#local-cell").append(alertBox("Could not change the model server", err.message));
  }
  await renderLocal();
  loaders.models();
});

let kindsFilled = false;
loaders.models = async () => {
  renderLocal();
  shimmer("#models");
  const q = new URLSearchParams({ q: $("#m-q").value, kind: $("#m-kind").value, ...($("#m-local").checked ? { local: "1" } : {}), ...($("#m-avail").checked ? { available: "1" } : {}), ...($("#m-tools").checked ? { tools: "1" } : {}) });
  const ms_ = await api(`/api/models?${q}`);
  // Kind filter options come from the catalog itself.
  if (!kindsFilled && !$("#m-kind").value) {
    kindsFilled = true;
    const kinds = [...new Set(ms_.flatMap((m) => m.kinds))].sort();
    $("#m-kind").innerHTML = `<option value="">any</option>${kinds.map((k) => `<option>${esc(k)}</option>`).join("")}`;
  }
  $("#m-count").textContent = `${num(ms_.length)} model${ms_.length === 1 ? "" : "s"}`;
  lazyTable("#models", [
    { label: "model", get: (m) => `${m.provider}/${m.id}`, html: (m) => `${m.local ? '<span class="tag gold">local</span> ' : m.available ? '<span class="tag ok">ready</span> ' : ""}${esc(m.provider)}/${esc(m.id)}`, clip: 1 },
    { label: "kinds", get: (m) => m.kinds.join(", ") },
    { label: "context", get: (m) => compact(m.contextWindow), num: 1 },
    { label: "tools", html: (m) => (m.toolCall ? '<span class="ok">✓ yes</span>' : '<span class="muted">no</span>') },
    { label: "reasoning", html: (m) => (m.reasoning ? '<span class="ok">✓</span>' : "") },
    { label: "in → out", get: (m) => `${m.inputModalities.join("+")} → ${m.outputModalities.join("+")}` },
    { label: "released", get: (m) => m.releaseDate ?? "" },
    { label: "size", get: (m) => gb(m.local?.sizeBytes), num: 1 },
    { label: "$ in/out per M", get: (m) => (m.cost?.input !== undefined ? `${m.cost.input} / ${m.cost.output}` : ""), num: 1 },
  ], ms_, "No models match these filters.");
  loaded("#models");
  renderProviders();
};
["#m-q", "#m-kind", "#m-local", "#m-avail", "#m-tools"].forEach((s) => $(s).addEventListener("input", () => (clearTimeout(mTimer), (mTimer = setTimeout(() => openTab("models"), 250)))));
$("#m-refresh").addEventListener("click", async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  b.textContent = "Refreshing…";
  try {
    const r = await api("/api/models/refresh", {});
    $("#m-count").textContent = `${num(r.models)} models · refreshed${r.errors.length ? ` · ${r.errors.length} source errors` : ""}`;
    await openTab("models");
  } catch (err) {
    $("#m-count").textContent = err.message;
  } finally {
    b.disabled = false;
    b.textContent = "Refresh";
  }
});

let providers = [];
async function renderProviders(reload = true) {
  if (reload) providers = await api("/api/providers", undefined, true).catch(() => []);
  const q = $("#p-q").value.trim().toLowerCase();
  const list = providers.filter((p) => !q || p.name.toLowerCase().includes(q) || p.id.includes(q));
  $("#p-count").textContent = `${num(providers.filter((p) => p.configured).length)} configured · ${num(providers.length)} available`;
  $("#providers").innerHTML = list
    .map(
      (p) => `<form class="prov" data-id="${esc(p.id)}"><div class="prov-name"><strong>${esc(p.name)}</strong><span class="meta">${esc(p.id)} · ${num(p.models)} models</span></div><span class="tag ${p.active ? "ok" : p.configured ? "gold" : ""}">${p.active ? "active" : p.configured ? "key set" : "no key"}</span><label class="sr" for="k-${esc(p.id)}">${esc(p.env[0])}</label><input id="k-${esc(p.id)}" type="password" autocomplete="off" placeholder="${esc(p.env[0])}" /><button type="submit" class="ghost sm">Save</button>${p.configured ? `<button type="button" class="ghost sm" data-remove>Remove</button>` : ""}</form>`,
    )
    .join("");
}
$("#p-q").addEventListener("input", () => renderProviders(false));
$("#providers").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.closest("form");
  const key = f.querySelector("input").value.trim();
  if (!key) return;
  f.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    const r = await api("/api/credentials", { provider: f.dataset.id, key });
    f.querySelector("input").value = "";
    await renderProviders();
    $("#p-count").textContent = `${r.provider}: ${r.active ? `active, ${num(r.models)} models` : "saved"}${r.errors.length ? ` · ${r.errors[0]}` : ""}`;
    openTab("models");
  } catch (err) {
    f.append(alertBox("Could not save key", err.message));
  }
});
$("#providers").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-remove]");
  if (!b) return;
  const id = b.closest("form").dataset.id;
  await fetch("/api/credentials", { method: "DELETE", headers: { "x-ah-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify({ provider: id }) });
  renderProviders();
});

// ---------- settings ----------
function settingControl(f) {
  const id = `set-${f.key.replace(/\./g, "-")}`;
  const v = f.value;
  if (f.type === "boolean") return `<input type="checkbox" id="${id}" data-key="${esc(f.key)}" ${v ? "checked" : ""} />`;
  if (f.choices) return `<select id="${id}" data-key="${esc(f.key)}">${f.choices.map((c) => `<option ${c === v ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>`;
  if (f.models) {
    // A model ref is picked from what ah discovered; a configured ref not found now stays listed.
    const refs = (settingModels[f.models] ?? []).map((m) => `${m.provider}/${m.id}`);
    if (v && !refs.includes(v)) refs.unshift(v);
    const name = (r) => (r.includes("//") ? r.split("/").pop().replace(/\.gguf$/i, "") : r);
    return `<select id="${id}" data-key="${esc(f.key)}"><option value="">${esc(f.default || "auto")}</option>${refs.map((r) => `<option value="${esc(r)}" title="${esc(r)}" ${r === v ? "selected" : ""}>${esc(name(r))}</option>`).join("")}</select>`;
  }
  if (f.type === "list") return `<textarea id="${id}" data-key="${esc(f.key)}" rows="2" spellcheck="false">${esc((v ?? []).join("\n"))}</textarea>`;
  return `<input id="${id}" data-key="${esc(f.key)}" type="${f.type === "number" ? "number" : "text"}" value="${esc(v ?? "")}" placeholder="${esc(f.default ?? "auto")}" />`;
}
function renderSettings(d) {
  $("#set-path").textContent = d.path;
  const groups = [...new Set(d.fields.map((f) => f.group))];
  $("#settings").innerHTML = groups
    .map(
      (g) =>
        `<article class="cell"><h2>${esc(g)}</h2>${d.fields
          .filter((f) => f.group === g)
          .map(
            (f) =>
              `<div class="set-row"><label for="set-${esc(f.key.replace(/\./g, "-"))}"><strong>${esc(f.key)}</strong><span>${esc(f.help)}</span></label><div class="set-ctl">${settingControl(f)}${f.user !== null ? `<button type="button" class="ghost sm" data-reset="${esc(f.key)}" title="Back to the default (${esc(JSON.stringify(f.default))})">Reset</button>` : ""}</div></div>`,
          )
          .join("")}</article>`,
    )
    .join("");
  if (document.activeElement !== $("#set-raw")) $("#set-raw").value = d.raw;
}
const settingModels = {};
loaders.settings = async () => {
  const [cfg, chat, img] = await Promise.all([
    api("/api/config"),
    api("/api/models?available=1&kind=chat", undefined, true).catch(() => []),
    api("/api/models?available=1&kind=image-gen", undefined, true).catch(() => []),
  ]);
  settingModels.chat = chat.sort((a, b) => Number(b.local) - Number(a.local));
  settingModels["image-gen"] = img;
  renderSettings(cfg);
};
async function saveSetting(key, value, el) {
  try {
    renderSettings(await api("/api/config", { key, value }));
    $("#set-raw-msg").textContent = `Saved ${key}`;
  } catch (err) {
    el?.closest(".set-row")?.append(alertBox(`Could not save ${key}`, err.message));
  }
}
$("#settings").addEventListener("change", (e) => {
  const el = e.target.closest("[data-key]");
  if (!el) return;
  const key = el.dataset.key;
  const value = el.type === "checkbox" ? el.checked : el.tagName === "TEXTAREA" ? el.value.split("\n").map((x) => x.trim()).filter(Boolean) : el.type === "number" ? (el.value === "" ? null : Number(el.value)) : el.value.trim() || null;
  saveSetting(key, value, el);
});
$("#settings").addEventListener("click", (e) => {
  const b = e.target.closest("[data-reset]");
  if (b) saveSetting(b.dataset.reset, null, b);
});
$("#set-raw-save").addEventListener("click", async () => {
  try {
    const res = await fetch("/api/config", { method: "PUT", headers: { "x-ah-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify({ text: $("#set-raw").value }) });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    renderSettings(j);
    $("#set-raw-msg").textContent = "Saved config.json";
  } catch (err) {
    $("#set-raw-msg").textContent = err.message;
  }
});

// ---------- marketplace: live registry search, install into the user config ----------
const market = { src: "mcp", next: null, seq: 0 };
const MK_NOTES = {
  mcp: "Live from the official MCP registry (registry.modelcontextprotocol.io). Installing adds the server to ~/.ah/config.json; it runs with your permissions, so check the source first.",
  skills: "Live from skills.sh; installs download the skill folder from its GitHub repository into ~/.ah/skills. A skill's instructions and scripts run with the agent's permissions: review the source.",
};
function mcpCard(x) {
  const env = x.install?.env ?? [];
  const run = x.install ? (x.install.kind === "remote" ? x.install.config.url : [x.install.config.command, ...(x.install.config.args ?? [])].join(" ")) : "no installable package listed";
  return `<form class="mk" data-name="${esc(x.name)}" data-key="${esc(x.key)}"><div class="mk-main"><strong>${esc(x.name)}</strong><span class="meta">v${esc(x.version)}${x.repository ? ` · <a href="${esc(x.repository)}" target="_blank" rel="noopener noreferrer">source</a>` : ""}</span><p>${esc(x.description)}</p><code class="mk-run">${esc(run)}</code>${
    env.length && !x.installed ? `<div class="mk-env">${env.map((e) => `<label title="${esc(e.description)}"><span>${esc(e.name)}${e.required ? " *" : ""}</span><input name="${esc(e.name)}" type="${e.secret ? "password" : "text"}" autocomplete="off" placeholder="${esc(e.description.slice(0, 60))}" ${e.required ? "required" : ""} /></label>`).join("")}</div>` : ""
  }</div><div class="mk-act">${x.installed ? `<span class="tag ok">installed</span><button type="button" class="ghost sm" data-uninstall>Remove</button>` : x.install ? `<button type="submit" class="sm">Install</button>` : ""}</div></form>`;
}
function skillCard(x) {
  return `<form class="mk" data-source="${esc(x.source)}" data-skill="${esc(x.skillId)}"><div class="mk-main"><strong>${esc(x.name)}</strong><span class="meta"><a href="https://github.com/${esc(x.source)}" target="_blank" rel="noopener noreferrer">${esc(x.source)}</a> · ${num(x.installs)} installs</span></div><div class="mk-act">${x.installed ? `<span class="tag ok">installed</span><button type="button" class="ghost sm" data-uninstall>Remove</button>` : `<button type="submit" class="sm">Install</button>`}</div></form>`;
}
async function searchMarket(append = false) {
  const seq = ++market.seq;
  const q = $("#mk-q").value.trim();
  if (!append) $("#mk-list").innerHTML = `<div class="sk sk-block"></div>`;
  try {
    const url = market.src === "mcp" ? `/api/market/mcp?q=${encodeURIComponent(q)}${append && market.next ? `&cursor=${encodeURIComponent(market.next)}` : ""}` : `/api/market/skills?q=${encodeURIComponent(q)}`;
    const d = await api(url, undefined, true);
    if (seq !== market.seq) return;
    const items = market.src === "mcp" ? d.servers : d;
    market.next = market.src === "mcp" ? d.next : null;
    const html_ = items.map(market.src === "mcp" ? mcpCard : skillCard).join("");
    if (append) $("#mk-list").insertAdjacentHTML("beforeend", html_);
    else $("#mk-list").innerHTML = html_ || `<p class="empty-note">Nothing found.</p>`;
    $("#mk-more").hidden = !market.next;
  } catch (err) {
    $("#mk-list").replaceChildren(alertBox("Registry lookup failed", err.message, () => searchMarket()));
  }
}
let mkTimer;
$("#mk-q").addEventListener("input", () => (clearTimeout(mkTimer), (mkTimer = setTimeout(() => searchMarket(), 300))));
$("#mk-more").addEventListener("click", () => searchMarket(true));
$(".market .seg").addEventListener("click", (e) => {
  const b = e.target.closest("[data-src]");
  if (!b) return;
  market.src = b.dataset.src;
  $$(".market .seg [data-src]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
  $("#mk-note").textContent = MK_NOTES[market.src];
  searchMarket();
});
async function marketCall(method, body) {
  const res = await fetch(`/api/market/${market.src}`, { method, headers: { "x-ah-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error ?? res.statusText);
  return j;
}
$("#mk-list").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.closest("form");
  const btn = f.querySelector("button[type=submit]");
  btn.disabled = true;
  btn.textContent = "Installing…";
  try {
    if (market.src === "mcp") await marketCall("POST", { name: f.dataset.name, env: Object.fromEntries([...f.querySelectorAll(".mk-env input")].map((i) => [i.name, i.value.trim()])) });
    else await marketCall("POST", { source: f.dataset.source, skillId: f.dataset.skill });
    await searchMarket();
    loaders.ext();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "Install";
    f.append(alertBox("Install failed", err.message));
  }
});
$("#mk-list").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-uninstall]");
  if (!b) return;
  const f = b.closest("form");
  await marketCall("DELETE", market.src === "mcp" ? { key: f.dataset.key } : { skillId: f.dataset.skill }).catch((err) => f.append(alertBox("Remove failed", err.message)));
  await searchMarket();
  loaders.ext();
});

loaders.chat = loadConsole;

// ---------- studio ----------
function mediaForm(formSel, outSel, run) {
  $(formSel).addEventListener("submit", async (e) => {
    e.preventDefault();
    const out = $(outSel);
    const btn = e.submitter ?? $(`${formSel} button[type=submit]`);
    out.innerHTML = `<div class="skeleton"><span>Rendering</span></div>`;
    btn.disabled = true;
    try {
      out.replaceChildren(await run());
    } catch (err) {
      out.replaceChildren(alertBox("Generation failed", err.message, () => $(formSel).requestSubmit()));
    } finally {
      btn.disabled = false;
    }
  });
}
mediaForm("#img-form", "#img-out", async () => {
  const r = await api("/api/image", { prompt: $("#img-prompt").value });
  return html(r.images.map((im) => `<img alt="generated image" src="data:${esc(im.mediaType)};base64,${esc(im.data)}">`).join("") + `<p class="caption">${esc(r.backend)} · ${ms(r.ms)}</p>`);
});
mediaForm("#m3d-form", "#m3d-out", async () => {
  const r = await api("/api/3d", { prompt: $("#m3d-prompt").value });
  const blob = new Blob([Uint8Array.from(atob(r.glb), (c) => c.charCodeAt(0))], { type: "model/gltf-binary" });
  return html(`<img alt="3D preview" src="data:image/png;base64,${esc(r.preview)}"><p class="caption">${esc(r.model)} · ${r.scene.objects.length} parts · ${num(r.triangles)} triangles · ${ms(r.ms)} · <a download="model.glb" href="${URL.createObjectURL(blob)}">download .glb</a></p>`);
});

// ---------- memory ----------
let memTimer;
loaders.memory = async () => {
  shimmer("#memories");
  const q = $("#mem-q").value.trim();
  const d = await api(`/api/memory${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  const box = $("#memories");
  if (!d.enabled) {
    box.innerHTML = `<div class="empty"><strong>Memory is off.</strong><span>Set recall.enabled in ~/.ah/config.json or unset AH_MEMORY=0.</span></div>`;
    return loaded("#memories");
  }
  $("#mem-count").textContent = plural(d.memories.length, "memory").replace("memorys", "memories");
  box.replaceChildren(
    d.memories.length
      ? html(`<ul class="mem-list">${d.memories.map((m) => `<li class="mem k-${esc(m.kind)}"><div class="mem-head"><span class="tag ${m.kind === "lesson" ? "gold" : ""}">${esc(m.kind)}</span><span class="mem-trust" title="trust"><span class="meter"><span style="--v:${clamp01(m.trust)}"></span></span><span class="num">${esc(num(m.trust, 2))}</span></span><span class="meta">${esc(m.scope === "global" ? "all workspaces" : "this workspace")} · used ${esc(num(m.uses))}×</span><button type="button" class="ghost sm" data-del="${esc(m.id)}" aria-label="Delete memory ${esc(m.id)}">Delete</button></div><p>${esc(m.text)}</p></li>`).join("")}</ul>`)
      : html(`<div class="empty"><strong>${q ? "Nothing matches." : "No memories yet."}</strong><span>${q ? "Try fewer or different words." : "Lessons appear after runs that fixed a failure and passed a check. You can also add a note."}</span></div>`),
  );
  box.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", async () => {
      b.disabled = true;
      await fetch(`/api/memory?id=${b.dataset.del}`, { method: "DELETE", headers: { "x-ah-token": TOKEN } });
      loaders.memory();
    }),
  );
  loaded("#memories");
};
$("#mem-q").addEventListener("input", () => (clearTimeout(memTimer), (memTimer = setTimeout(() => openTab("memory"), 250))));
$("#mem-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.submitter;
  btn.disabled = true;
  try {
    await api("/api/memory", { text: $("#mem-text").value, global: $("#mem-global").checked });
    $("#mem-text").value = "";
    await loaders.memory();
  } catch (err) {
    $("#mem-form").append(alertBox("Could not save", err.message));
  } finally {
    btn.disabled = false;
  }
});

// ---------- extensions ----------
function renderExt(x) {
  const empty = (t, s) => `<div class="empty"><strong>${esc(t)}</strong><span>${esc(s)}</span></div>`;
  $("#ext-trust").replaceChildren(
    x.skipped.length && !x.trusted
      ? html(`<div class="alert trust"><span class="glyph" aria-hidden="true">!</span><div><strong>This workspace ships extensions that can run code.</strong><p>${esc(x.skipped.join(", "))}. They load only after you trust the workspace.</p></div><button type="button" class="ghost" id="ext-trust-btn">Trust workspace</button></div>`)
      : html(""),
  );
  $("#ext-trust-btn")?.addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    renderExt(await api("/api/extensions", {}));
  });
  $("#ext-mcp").innerHTML = x.mcp.length
    ? x.mcp.map((m) => `<div class="runtime"><div class="runtime-head"><strong>${esc(m.name)}</strong><span class="tag ${m.connected ? "ok" : m.enabled ? "bad" : ""}">${m.connected ? "connected" : m.enabled ? "failed" : "disabled"}</span></div><span class="runtime-url">${esc(m.transport)}${m.server?.name ? ` · ${esc(m.server.name)} ${esc(m.server.version ?? "")}` : ""}</span>${m.error ? `<p class="bad">${esc(m.error)}</p>` : ""}<div class="runtime-models">${m.tools.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div></div>`).join("")
    : empty("No MCP servers configured.", 'Add "mcpServers" to ~/.ah/config.json (Claude Desktop format) or a trusted .mcp.json.');
  const c = x.computer;
  $("#ext-computer").innerHTML = `<dl class="kv"><dt>mode</dt><dd><span class="tag ${c.mode === "auto" ? "bad" : c.mode === "ask" ? "gold" : ""}">${esc(c.mode)}</span></dd><dt>backend</dt><dd>${esc(c.backend ?? "none found")}</dd><dt>file and shell writes</dt><dd>${esc(x.permissionMode)}</dd><dt>completion gate</dt><dd>${x.evidenceGate ? "on" : "off"}</dd></dl><p class="help">${c.mode === "ask" ? "Every screenshot, click and keystroke waits for your approval in the console." : c.mode === "auto" ? "The agent acts on the desktop without asking." : "Desktop tools are hidden from the agent."} Change with computerUse in ~/.ah/config.json or AH_COMPUTER.</p>`;
  $("#ext-skills").innerHTML = x.skills.length
    ? `<ul class="skill-list">${x.skills.map((s) => `<li><strong>${esc(s.name)}</strong><span class="meta">${esc(s.source)}</span><p>${esc(s.description || "No description.")}</p></li>`).join("")}</ul>`
    : empty("No skills found.", "Put <name>/SKILL.md folders in ~/.ah/skills or a plugin's skills directory.");
  $("#ext-plugins").innerHTML = x.plugins.length
    ? `<ul class="skill-list">${x.plugins.map((p) => `<li><strong>${esc(p.name)}</strong><span class="meta">${esc(p.source)}</span><p>${esc(p.description ?? "")}</p></li>`).join("")}</ul>${x.errors.map((e) => `<p class="bad">${esc(e)}</p>`).join("")}`
    : empty("No plugins installed.", "A plugin is a folder in ~/.ah/plugins with a plugin.json.");
}
loaders.ext = async () => {
  if (!$("#mk-list").dataset.loaded) ($("#mk-list").dataset.loaded = "1"), searchMarket();
  shimmer("#ext-mcp", "#ext-computer", "#ext-skills", "#ext-plugins");
  renderExt(await api("/api/extensions"));
  loaded("#ext-mcp", "#ext-computer", "#ext-skills", "#ext-plugins");
};

// ---------- system ----------
const gauge = (label, value, f) => `<div class="gauge"><div class="ctx-head"><span>${esc(label)}</span><span class="num">${esc(value)}</span></div><div class="meter${f > 0.85 ? " hot" : ""}"><span style="--v:${clamp01(f)}"></span></div></div>`;
loaders.system = async () => {
  shimmer("#runtimes", "#hardware");
  const d = await api("/api/doctor");
  $("#runtimes").innerHTML = d.runtimes.length
    ? d.runtimes.map((r) => `<div class="runtime"><div class="runtime-head"><strong>${esc(r.key)}</strong><span class="tag gold">${esc(r.product ?? r.kind)} ${esc(r.version ?? "")}</span>${r.product ? `<span class="tag">${esc(r.kind)} API</span>` : ""}</div><span class="runtime-url">${esc(r.baseURL)}</span><div class="runtime-models">${r.models.length ? r.models.map((m) => `<span class="tag">${esc(m)}</span>`).join("") : '<span class="muted">no models loaded</span>'}</div></div>`).join("")
    : `<div class="empty"><strong>No local runtimes discovered.</strong><span>Start Ollama, llama.cpp, LM Studio or vLLM and reopen this tab.</span></div>`;
  const h = d.hardware;
  const used = h.memTotalBytes && h.memFreeBytes !== undefined ? h.memTotalBytes - h.memFreeBytes : 0;
  $("#hardware").innerHTML =
    gauge("GPU utilisation", h.gpuUtilPct === null || h.gpuUtilPct === undefined ? "-" : `${h.gpuUtilPct}%`, (h.gpuUtilPct ?? 0) / 100) +
    gauge("memory in use", `${gb(used)} / ${gb(h.memTotalBytes)}`, h.memTotalBytes ? used / h.memTotalBytes : 0) +
    `<dl class="kv"><dt>GPU</dt><dd>${esc(h.gpuName ?? "-")}</dd><dt>GPU allocated</dt><dd>${gb(h.gpuAllocBytes)}</dd><dt>CPU threads</dt><dd>${esc(h.cpuCount)}</dd><dt>load (1m)</dt><dd>${num(h.load1, 2)}</dd><dt>workspace</dt><dd>${esc(d.root)}</dd><dt>catalog</dt><dd>${num(d.catalogSize)} models</dd></dl>`;
  loaded("#runtimes", "#hardware");
};

// ---------- live hardware ----------
const gpuHist = [];
function drawSpark() {
  const c = $("#gpu-spark");
  if (!c || !c.clientWidth) return;
  const dpr = Math.min(devicePixelRatio || 1, 2), W = c.clientWidth, H = c.clientHeight;
  if (c.width !== Math.round(W * dpr)) (c.width = Math.round(W * dpr)), (c.height = Math.round(H * dpr));
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  if (gpuHist.length < 2) return;
  const N = 60, step = W / (N - 1), off = N - gpuHist.length;
  const pts = gpuHist.map((v, i) => [(off + i) * step, H - 3 - (H - 6) * clamp01(v / 100)]);
  const fill = g.createLinearGradient(0, 0, 0, H);
  fill.addColorStop(0, rgba(accent.gold, 0.35));
  fill.addColorStop(1, rgba(accent.gold, 0));
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.lineTo(pts.at(-1)[0], H);
  g.lineTo(pts[0][0], H);
  g.fillStyle = fill;
  g.fill();
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.strokeStyle = rgba(accent.hi, 0.9);
  g.lineWidth = 1.5;
  g.shadowColor = rgba(accent.hi, 0.8);
  g.shadowBlur = 6;
  g.stroke();
  g.shadowBlur = 0;
  const [lx, ly] = pts.at(-1);
  g.fillStyle = rgba(accent.hi, 1);
  g.beginPath();
  g.arc(lx - 2, ly, 2.5, 0, Math.PI * 2);
  g.fill();
}
addEventListener("resize", drawSpark);
async function pollHw() {
  const box = $(".hw");
  try {
    const h = await api("/api/hardware", undefined, true);
    box.classList.remove("offline");
    $("#hw-pill").textContent = `GPU ${h.gpuUtilPct ?? "-"}% · ${gb(h.gpuAllocBytes)} · ${num(h.load1, 1)}`;
    $(".hw").title = `GPU ${h.gpuUtilPct ?? "-"}% utilised · ${gb(h.gpuAllocBytes)} allocated · load ${num(h.load1, 2)} (1m)`;
    $("#hw-meter").style.setProperty("--v", clamp01((h.gpuUtilPct ?? 0) / 100));
    gpuHist.push(h.gpuUtilPct ?? 0);
    if (gpuHist.length > 60) gpuHist.shift();
    $("#gpu-now").textContent = h.gpuUtilPct === null || h.gpuUtilPct === undefined ? "-" : `${h.gpuUtilPct}%`;
    drawSpark();
  } catch {
    box.classList.add("offline");
    $("#hw-pill").textContent = "offline";
    $("#hw-meter").style.setProperty("--v", 0);
  }
}
// Appearance: theme, accent, wallpaper (System tab). Applied before first paint of data.
const THEMES = [["system", "System"], ["light", "Light"], ["dark", "Dark"]];
// Accent presets: hues only; lightness and chroma come from the theme's accent formula.
const SWATCHES = [["#3b6ff5", "Cobalt"], ["#0f9d7a", "Teal"], ["#c2410c", "Rust"], ["#b45309", "Amber"], ["#be185d", "Rose"], ["#525252", "Graphite"]];
let wallUrl = null;
const STYLES = [["photoreal", "Photoreal"], ["flat", "Flat"]];
let dailyTried = false;
async function fetchDaily() {
  dailyTried = true;
  const ap = await api("/api/wallpaper/daily", {}, true);
  if (wallUrl) URL.revokeObjectURL(wallUrl);
  wallUrl = null;
  return applyAppearance(ap);
}
async function applyAppearance(ap) {
  const r = document.documentElement;
  r.dataset.style = ap.style ?? "photoreal";
  const c = ap.credit;
  $("#photo-credit").innerHTML = c && ap.hasWallpaper ? `<a href="${esc(c.url)}" target="_blank" rel="noopener noreferrer">${esc(c.title)}</a> · ${esc(c.artist)}${c.license ? ` · ${esc(c.license)}` : ""}` : "";
  // Photoreal without a photo: look one up once (Wikimedia featured picture); offline keeps the gradient.
  if (r.dataset.style === "photoreal" && !ap.hasWallpaper && !dailyTried) fetchDaily().catch(() => {});
  if (ap.theme === "system") delete r.dataset.theme;
  else r.dataset.theme = ap.theme;
  if (ap.accent) r.style.setProperty("--accent-base", ap.accent);
  else r.style.removeProperty("--accent-base");
  r.style.setProperty("--wall-opacity", ap.wallpaper.opacity);
  r.style.setProperty("--wall-blur", `${ap.wallpaper.blur}px`);
  r.style.setProperty("--wall-dim", ap.wallpaper.dim);
  if (ap.hasWallpaper && ap.wallpaper.enabled) {
    if (!wallUrl) {
      // Fetched with the token and shown from a blob: URL, so the image route stays authenticated.
      const res = await fetch("/api/wallpaper", { headers: { "x-ah-token": TOKEN } });
      if (res.ok) wallUrl = URL.createObjectURL(await res.blob());
    }
    if (wallUrl) r.style.setProperty("--wall", `url("${wallUrl}")`);
    r.dataset.wallpaper = "";
  } else {
    delete r.dataset.wallpaper;
    r.style.removeProperty("--wall");
  }
  readAccent();
  drawSpark();
  renderAppearance(ap);
}
function renderAppearance(ap) {
  $("#styles").innerHTML = STYLES.map(([k, l]) => `<button type="button" role="radio" data-style="${k}" aria-checked="${k === (ap.style ?? "photoreal")}">${l}</button>`).join("");
  $("#themes").innerHTML = THEMES.map(([k, l]) => `<button type="button" role="radio" data-theme="${k}" aria-checked="${k === ap.theme}">${l}</button>`).join("");
  $("#swatches").innerHTML = SWATCHES.map(([c, l]) => `<button type="button" role="radio" class="swatch" data-accent="${c}" aria-checked="${c === ap.accent}" aria-label="${l}" title="${l}" style="--sw:${c}"></button>`).join("");
  $("#ap-accent").value = ap.accent ?? rgbHex(accent.gold);
  for (const k of ["opacity", "blur", "dim"]) {
    $(`#ap-${k}`).value = ap.wallpaper[k];
    $(`#ap-${k}-v`).textContent = k === "blur" ? `${ap.wallpaper[k]}px` : `${Math.round(ap.wallpaper[k] * 100)}%`;
  }
  $("#ap-preview").textContent = ap.hasWallpaper ? "" : "No wallpaper";
  $("#ap-preview").style.setProperty("--wall", ap.hasWallpaper && wallUrl ? `url("${wallUrl}")` : "none");
  $("#ap-remove").disabled = !ap.hasWallpaper;
}
const rgbHex = (c) => `#${c.map((x) => x.toString(16).padStart(2, "0")).join("")}`;
const saveAppearance = async (patch) => applyAppearance(await api("/api/appearance", patch, true)).catch((e) => ($("#ap-msg").textContent = e.message));
$("#styles").addEventListener("click", (e) => {
  const b = e.target.closest("[data-style]");
  if (b) saveAppearance({ style: b.dataset.style });
});
$("#ap-daily").addEventListener("click", async (e) => {
  e.currentTarget.disabled = true;
  await fetchDaily().catch((err) => ($("#ap-msg").textContent = err.message));
  e.currentTarget.disabled = false;
  loaders.system?.();
});
$("#themes").addEventListener("click", (e) => {
  const b = e.target.closest("[data-theme]");
  if (b) saveAppearance({ theme: b.dataset.theme });
});
$("#swatches").addEventListener("click", (e) => {
  const b = e.target.closest("[data-accent]");
  if (b) saveAppearance({ accent: b.dataset.accent });
});
$("#ap-accent").addEventListener("change", (e) => saveAppearance({ accent: e.target.value }));
$("#ap-accent-reset").addEventListener("click", () => saveAppearance({ accent: null }));
for (const k of ["opacity", "blur", "dim"]) {
  const el = $(`#ap-${k}`);
  // Live preview while dragging, persisted on release.
  el.addEventListener("input", () => document.documentElement.style.setProperty(`--wall-${k}`, k === "blur" ? `${el.value}px` : el.value));
  el.addEventListener("change", () => saveAppearance({ wallpaper: { [k]: Number(el.value) } }));
}
$("#ap-file").addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  $("#ap-msg").textContent = "Uploading...";
  const res = await fetch("/api/wallpaper", { method: "POST", headers: { "x-ah-token": TOKEN }, body: f });
  const j = await res.json().catch(() => ({ error: `${res.status}` }));
  $("#ap-msg").textContent = res.ok ? "" : j.error;
  e.target.value = "";
  if (!res.ok) return;
  if (wallUrl) URL.revokeObjectURL(wallUrl);
  wallUrl = null;
  applyAppearance(j);
});
$("#ap-remove").addEventListener("click", async () => {
  const res = await fetch("/api/wallpaper", { method: "DELETE", headers: { "x-ah-token": TOKEN } });
  if (wallUrl) URL.revokeObjectURL(wallUrl);
  wallUrl = null;
  if (res.ok) applyAppearance(await res.json());
});
await api("/api/appearance", undefined, true).then(applyAppearance).catch(() => {});

// Command palette (Cmd/Ctrl+K): pages and actions, filtered by substring, keyboard-driven.
const commands = () => [
  ...$$('[role="tab"][data-tab]').map((t) => ({ label: `Go to ${t.textContent.trim()}`, hint: "page", run: () => select(t.dataset.tab, { focus: true }) })),
  { label: "New session", hint: "console", run: () => (select("chat"), $("#chat-new").click(), $("#chat-input").focus()) },
  { label: "Focus task input", hint: "console", run: () => (select("chat"), $("#chat-input").focus()) },
  ...THEMES.map(([k, l]) => ({ label: `Theme: ${l}`, hint: "appearance", run: () => saveAppearance({ theme: k }) })),
  ...SWATCHES.map(([c, l]) => ({ label: `Accent: ${l}`, hint: "appearance", run: () => saveAppearance({ accent: c }) })),
];
let cmdSel = 0;
function renderCmdk() {
  const q = $("#cmdk-q").value.trim().toLowerCase();
  const list = commands().filter((c) => !q || c.label.toLowerCase().includes(q));
  cmdSel = Math.min(cmdSel, Math.max(0, list.length - 1));
  $("#cmdk-list").innerHTML = list.length
    ? list.map((c, i) => `<li role="option" id="cmdk-${i}" data-i="${i}" aria-selected="${i === cmdSel}"><span>${esc(c.label)}</span><span class="cmdk-hint">${esc(c.hint)}</span></li>`).join("")
    : `<li class="cmdk-empty">No matching command</li>`;
  $("#cmdk-q").setAttribute("aria-activedescendant", list.length ? `cmdk-${cmdSel}` : "");
  return list;
}
function openCmdk() {
  $("#cmdk-q").value = "";
  cmdSel = 0;
  renderCmdk();
  $("#cmdk").showModal();
  $("#cmdk-q").focus();
}
function runCmd(i) {
  const c = renderCmdk()[i];
  $("#cmdk").close();
  c?.run();
}
addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("#cmdk").open ? $("#cmdk").close() : openCmdk();
  }
});
$("#cmdk-open").addEventListener("click", openCmdk);
$("#cmdk-q").addEventListener("input", () => ((cmdSel = 0), renderCmdk()));
$("#cmdk-q").addEventListener("keydown", (e) => {
  const n = renderCmdk().length;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    cmdSel = n ? (cmdSel + (e.key === "ArrowDown" ? 1 : n - 1)) % n : 0;
    renderCmdk();
    $(`#cmdk-${cmdSel}`)?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter") {
    e.preventDefault();
    runCmd(cmdSel);
  }
});
$("#cmdk-list").addEventListener("click", (e) => {
  const li = e.target.closest("[data-i]");
  if (li) runCmd(Number(li.dataset.i));
});
$("#cmdk").addEventListener("click", (e) => e.target === $("#cmdk") && $("#cmdk").close());

fx.init();
pollHw();
setInterval(pollHw, 2000);
select(location.hash.slice(1) || "chat");
