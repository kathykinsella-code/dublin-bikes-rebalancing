// Retest: a live question asked straight after a rehearsal answer in the same conversation.
import { readFileSync } from "node:fs";
import { SOURCES, parseCSV, computePlan, bigDataContext, planForAI, dublinParts } from "../engine.js";
const WORKER = "https://bike-rebalancing.bike-rebalancing-worker.workers.dev";
const [sheetTxt, gbfs, weather] = await Promise.all([fetch(SOURCES.sheet + `&_=${Date.now()}`).then((r) => r.text()), fetch(SOURCES.gbfs).then((r) => r.json()), fetch(SOURCES.weather).then((r) => r.json())]);
const t = dublinParts(new Date()).time;
const sheetRows = parseCSV(sheetTxt), summaryRows = parseCSV(readFileSync("data/station_summary.csv", "utf8")), thresholds = JSON.parse(readFileSync("data/thresholds.json", "utf8"));
const plan = computePlan({ sheetRows, summaryRows, thresholds, gbfs, weather, now: new Date(), fetchedAt: { sheet: t, gbfs: t, weather: t } });
const big = bigDataContext({ summaryRows, thresholds, sheetRows, hourlyRows: parseCSV(readFileSync("data/hourly_profile.csv", "utf8")), monthlyRows: parseCSV(readFileSync("data/monthly_profile.csv", "utf8")) });
const history = [
  { role: "user", content: "What should we do today?" },
  { role: "assistant", content: "REHEARSAL - not live: rehearsal cells are filled for Heuston Station (Central) (live bikes = 0) and Grangegorman Lower (Central) (max drop = 5). 60 of 60 moves: 1 Heuston Station (Central) 20; 2 Heuston Bridge (South) 1; 3 Grangegorman Lower (Central) 5; 4 Broadstone 15; 5 Mater Hospital 15; 6 Eccles Street East 4 of 10. AI can make mistakes; a person makes the final decision." },
];
const res = await fetch(`${WORKER}/ask`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://kathykinsella-code.github.io" }, body: JSON.stringify({ question: "What should we do today?", history, context: { plan: planForAI(plan), big_data: big } }) });
const d = await res.json();
console.log("rehearsal_active:", plan.rehearsal_active, "| HTTP", res.status); console.log(d.error || d.answer);
