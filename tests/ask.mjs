// Sends one question through the live Worker exactly as the page does.
// Usage (from the repository folder): node tests/ask.mjs "question"
import { readFileSync } from "node:fs";
import { SOURCES, parseCSV, computePlan, bigDataContext, planForAI, dublinParts } from "../engine.js";

const WORKER = "https://bike-rebalancing.bike-rebalancing-worker.workers.dev";
const q = process.argv[2] || "What should we do today?";

const [sheetTxt, gbfs, weather] = await Promise.all([
  fetch(SOURCES.sheet + `&_=${Date.now()}`).then((r) => r.text()),
  fetch(SOURCES.gbfs).then((r) => r.json()),
  fetch(SOURCES.weather).then((r) => r.json()),
]);
const t = dublinParts(new Date()).time;
const sheetRows = parseCSV(sheetTxt);
const summaryRows = parseCSV(readFileSync("data/station_summary.csv", "utf8"));
const thresholds = JSON.parse(readFileSync("data/thresholds.json", "utf8"));
const plan = computePlan({ sheetRows, summaryRows, thresholds, gbfs, weather, now: new Date(), fetchedAt: { sheet: t, gbfs: t, weather: t } });
const big = bigDataContext({
  summaryRows, thresholds, sheetRows,
  hourlyRows: parseCSV(readFileSync("data/hourly_profile.csv", "utf8")),
  monthlyRows: parseCSV(readFileSync("data/monthly_profile.csv", "utf8")),
});

const start = Date.now();
const res = await fetch(`${WORKER}/ask`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: "https://kathykinsella-code.github.io" },
  body: JSON.stringify({ question: q, history: [], context: { plan: planForAI(plan), big_data: big } }),
});
const d = await res.json();
const u = d.usage || {};
const cost = ((u.input_tokens || 0) * 0.1 + (u.output_tokens || 0) * 0.5) / 1e6;
console.log(`Q: ${q}`);
console.log(`HTTP ${res.status} in ${((Date.now() - start) / 1000).toFixed(1)}s | ${d.model} | in ${u.input_tokens} out ${u.output_tokens} | ~$${cost.toFixed(4)}`);
console.log(d.error ? `ERROR: ${d.error}` : d.answer);
