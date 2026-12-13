// app.js - page logic: fetch the Sheet + live sources at each question, run the policy engine, show the working,
// then ask the server-side Worker (which holds the AI key) to explain the computed plan.
import { SOURCES, parseCSV, computePlan, bigDataContext, planForAI, dublinParts } from "./engine.js";

// The Worker address (no key here; the key lives only in Cloudflare as a secret).
const WORKER_URL = "https://bike-rebalancing.bike-rebalancing-worker.workers.dev";

const PRICE_PER_M = { input: 0.10, output: 0.50 }; // Claude Haiku 5.5, USD per million tokens (checked 9 Dec 2026)
const CHIPS = [
  "What should we do today?",
  "Why is Mater Hospital at that level?",
  "Which Sheet stations have rehearsal values, and how do they change the plan?",
  "Which stations are emptiest on weekday mornings, and is it getting worse?",
  "How does rain change how often stations run empty?",
  "Should we raise the annual membership price?",
];

const $ = (id) => document.getElementById(id);
let staticData = null;
let history = [];
let busy = false;

const nowStamp = () => dublinParts(new Date()).time + ":" + String(new Date().getSeconds()).padStart(2, "0");
const pct = (x) => (x == null || Number.isNaN(x) ? "n/a" : `${(x * 100).toFixed(1)}%`);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function loadStatic() {
  if (staticData) return staticData;
  const [summary, thresholds, hourly, monthly] = await Promise.all([
    fetch(SOURCES.summary).then((r) => r.text()),
    fetch(SOURCES.thresholds).then((r) => r.json()),
    fetch(SOURCES.hourly).then((r) => r.text()),
    fetch(SOURCES.monthly).then((r) => r.text()),
  ]);
  staticData = { summaryRows: parseCSV(summary), thresholds, hourlyRows: parseCSV(hourly), monthlyRows: parseCSV(monthly) };
  return staticData;
}

// Read the Sheet and both live sources NOW (no caching), recording when each was read.
async function fetchLive() {
  const fetchedAt = {};
  const bust = `&_=${Date.now()}`;
  const [sheet, gbfs, weather] = await Promise.allSettled([
    fetch(SOURCES.sheet + bust, { cache: "no-store" }).then((r) => { if (!r.ok) throw new Error(r.status); return r.text(); }),
    fetch(SOURCES.gbfs, { cache: "no-store" }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
    fetch(SOURCES.weather, { cache: "no-store" }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
  ]);
  if (sheet.status !== "fulfilled") throw new Error("Could not read the operations Sheet. Please try again.");
  fetchedAt.sheet = fetchedAt.gbfs = fetchedAt.weather = nowStamp();
  return {
    sheetRows: parseCSV(sheet.value),
    gbfs: gbfs.status === "fulfilled" ? gbfs.value : null,
    weather: weather.status === "fulfilled" ? weather.value : null,
    fetchedAt,
  };
}

async function buildPlan() {
  const s = await loadStatic();
  const live = await fetchLive();
  const plan = computePlan({ ...s, ...live, now: new Date() });
  const big = bigDataContext({ ...s, sheetRows: live.sheetRows });
  return { plan, big };
}

// ---------- Rendering ----------
const lvl = (l) => (l ? `<span class="lvl ${l}">${esc(l)}</span>` : "&ndash;");

function renderPlan(plan) {
  $("planTime").textContent = `· read at ${plan.asked_at} · plan for ${plan.plan_for}`;
  const b = [];
  if (plan.rehearsal_active) {
    b.push(`<div class="banner reh">REHEARSAL &ndash; not live. Rehearsal cells filled in the Sheet: ${plan.rehearsal_rows
      .map((r) => `${esc(r.name)} (${r.live_bikes != null ? `live bikes = ${r.live_bikes}` : ""}${r.live_bikes != null && r.max_drop != null ? ", " : ""}${r.max_drop != null ? `max drop = ${r.max_drop}` : ""})`).join("; ")}</div>`);
  }
  plan.warnings.forEach((w) => b.push(`<div class="banner">${esc(w)}</div>`));
  $("banners").innerHTML = b.join("");

  const rain = plan.rain;
  const rainTxt = rain.available ? `${rain.hours.map((h) => `${h.hour} ${h.mm} mm`).join(" · ")}` : "not available";
  $("stats").innerHTML = [
    ["Bike moves", `${plan.resource.moves_used} of ${plan.resource.moves_total}`, `Demand ${plan.resource.demand_bikes} bikes · Rule 5 (2 vans × 30)`],
    ["Rain 07:00–09:59", rain.available ? (rain.rainy ? "Rain: rule applies" : "Dry: no change") : "n/a", `${esc(rainTxt)} · Open-Meteo, read ${esc(plan.sources.weather.fetched_at)}`],
    ["Live bikes feed", plan.sources.live_gbfs.feed_updated ? `updated ${plan.sources.live_gbfs.feed_updated}` : "unavailable", `Dublin Bikes GBFS, read ${esc(plan.sources.live_gbfs.fetched_at)}`],
    ["Collect from", plan.donors.length ? plan.donors.map((d) => `${esc(d.name)} (+${d.spare_to_collect})`).join(", ") : "Depot only", plan.donors.length ? "collect_ok stations ≥ 80% full" : `No collect_ok station ≥ 80% full now: ${esc(plan.collect_ok_not_full_now.join(", "))}`],
  ].map(([k, v, s]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`).join("");

  const head = `<thead><tr><th>Station</th><th>History level<span class="src">weekday 07–10 empty rate</span></th><th>Bikes now</th><th>Final level</th><th>Need → moves</th><th>Action</th></tr></thead>`;
  const body = plan.rows.map((r) => `<tr>
    <td><strong>${esc(r.name)}</strong><span class="src">id ${esc(r.station_id)} · cap ${r.capacity} · ${esc(r.zone || "")}${r.notes ? ` · notes: “${esc(r.notes)}”` : ""}</span></td>
    <td>${lvl(r.base_level)} ${pct(r.am_empty_rate)}<span class="src">[Summary]</span></td>
    <td>${r.bikes_used ?? "&ndash;"} / ${r.capacity}<span class="src">[${esc(r.bikes_source || "none")}]</span></td>
    <td>${lvl(r.level)}</td>
    <td>${r.need ?? "&ndash;"} → ${r.moves}${r.priority_rank ? ` <span class="src">queue #${r.priority_rank}</span>` : ""}<span class="src">target ${r.target_bikes}, max ${r.max_drop_used} [${esc(r.max_drop_source)}]</span></td>
    <td>${esc(r.action)}<details><summary>why</summary><ol>${r.trail.map((t) => `<li>${esc(t)}</li>`).join("")}</ol></details></td>
  </tr>`).join("");
  $("planTable").innerHTML = head + `<tbody>${body}</tbody>`;
}

// Small, safe Markdown renderer for the AI's answer (escapes first, then adds basic formatting).
function md(text) {
  const lines = esc(text).split(/\r?\n/);
  const out = [];
  let list = null;
  let table = [];
  const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const flushList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const flushTable = () => {
    if (!table.length) return;
    const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
    const clean = table.filter((r) => !/^\|?[\s:|-]+\|?$/.test(r)); // drop the |---|---| separator row
    out.push("<table>" + clean.map((r, i) => `<tr>${cells(r).map((c) => (i === 0 ? `<th>${c}</th>` : `<td>${c}</td>`)).join("")}</tr>`).join("") + "</table>");
    table = [];
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^\s*\|.*\|\s*$/.test(line)) { flushList(); table.push(line.trim()); continue; }
    flushTable();
    let m;
    if ((m = line.match(/^\s*[-*]\s+(.*)/))) { if (list !== "ul") { flushList(); out.push("<ul>"); list = "ul"; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== "ol") { flushList(); out.push("<ol>"); list = "ol"; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = line.match(/^#{1,4}\s+(.*)/))) { flushList(); out.push(`<p><strong>${inline(m[1])}</strong></p>`); }
    else if (line.trim() === "") { flushList(); }
    else { flushList(); out.push(`<p>${inline(line)}</p>`); }
  }
  flushList(); flushTable();
  return out.join("");
}

function setBusy(on, msg = "") {
  busy = on;
  ["askBtn", "refreshBtn", "newBtn"].forEach((id) => ($(id).disabled = on));
  document.querySelectorAll("#chips button").forEach((b) => (b.disabled = on));
  if (on) $("answerBox").innerHTML = `<p class="meta"><span class="spinner"></span>${esc(msg)}</p>`;
}

async function refresh() {
  if (busy) return;
  setBusy(true, "Reading the Sheet and live sources…");
  try {
    const { plan } = await buildPlan();
    renderPlan(plan);
    $("answerBox").innerHTML = "";
  } catch (e) {
    $("answerBox").innerHTML = `<div class="banner">${esc(e.message)}</div>`;
  } finally { setBusy(false); }
}

async function ask(question) {
  question = question.trim();
  if (!question || busy) return;
  setBusy(true, "Reading the Sheet and live sources, applying the policy…");
  try {
    const { plan, big } = await buildPlan();
    renderPlan(plan);
    setBusy(true, "Asking the AI to explain the computed plan…");
    const res = await fetch(`${WORKER_URL}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, history, context: { plan: planForAI(plan), big_data: big } }),
    });
    const data = await res.json().catch(() => ({ error: `Server returned ${res.status}` }));
    if (!res.ok || data.error) throw new Error(data.error || `Server returned ${res.status}`);
    history.push({ role: "user", content: question }, { role: "assistant", content: data.answer });
    history = history.slice(-4);
    const u = data.usage || {};
    const cost = ((u.input_tokens || 0) * PRICE_PER_M.input + (u.output_tokens || 0) * PRICE_PER_M.output) / 1e6;
    $("answerBox").innerHTML = `<p class="meta"><strong>Q:</strong> ${esc(question)}</p>${md(data.answer)}
      <p class="meta">Answered by ${esc(data.model)} at ${esc(plan.asked_at)} · ${u.input_tokens ?? "?"} input + ${u.output_tokens ?? "?"} output tokens (≈ $${cost.toFixed(4)}) · ${history.length / 2} question(s) in this conversation</p>`;
  } catch (e) {
    $("answerBox").innerHTML = `<div class="banner">The AI could not answer: ${esc(e.message)}. The plan table below is still computed from live data.</div>`;
  } finally { setBusy(false); }
}

$("askForm").addEventListener("submit", (e) => { e.preventDefault(); ask($("q").value); });
$("refreshBtn").addEventListener("click", refresh);
$("newBtn").addEventListener("click", () => {
  if (history.length && !confirm("Start a new conversation? Earlier questions will be forgotten.")) return;
  history = []; $("answerBox").innerHTML = '<p class="meta">New conversation started.</p>';
});
$("chips").innerHTML = CHIPS.map((c) => `<button type="button">${esc(c)}</button>`).join("");
document.querySelectorAll("#chips button").forEach((b) => b.addEventListener("click", () => { $("q").value = b.textContent; ask(b.textContent); }));
refresh();
