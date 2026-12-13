// Runs the policy engine against the real Sheet, live feed and forecast (no AI). Usage: node tests/run_engine.mjs [ISO time]
import { readFileSync } from "node:fs";
import { SOURCES, parseCSV, computePlan, bigDataContext, planForAI } from "../engine.js";
const now = process.argv[2] ? new Date(process.argv[2]) : new Date();
const [sheetTxt, gbfs, weather] = await Promise.all([
  fetch(SOURCES.sheet).then((r) => r.text()), fetch(SOURCES.gbfs).then((r) => r.json()), fetch(SOURCES.weather).then((r) => r.json())]);
const sheetRows = parseCSV(sheetTxt);
const summaryRows = parseCSV(readFileSync("data/station_summary.csv", "utf8"));
const thresholds = JSON.parse(readFileSync("data/thresholds.json", "utf8"));
const plan = computePlan({ sheetRows, summaryRows, thresholds, gbfs, weather, now });
console.log(plan.asked_at, "| plan for", plan.plan_for, "| rehearsal", plan.rehearsal_active);
console.log("rain", JSON.stringify(plan.rain)); console.log("resource", plan.resource); console.log("warnings", plan.warnings);
console.table(plan.rows.map((r) => ({ id: r.station_id, name: r.name.slice(0, 22), base: r.base_level, level: r.level, bikes: r.bikes_used, cap: r.capacity, need: r.need, moves: r.moves, rank: r.priority_rank ?? "", action: r.action })));
console.log("donors", plan.donors, "| collect_ok not full:", plan.collect_ok_not_full_now);
console.log("trail for", plan.rows[0].name); plan.rows[0].trail.forEach((t) => console.log("  ", t));
const big = bigDataContext({ summaryRows, thresholds, hourlyRows: parseCSV(readFileSync("data/hourly_profile.csv", "utf8")), monthlyRows: parseCSV(readFileSync("data/monthly_profile.csv", "utf8")), sheetRows });
console.log("AI context size (chars):", JSON.stringify({ plan: planForAI(plan), big_data: big }).length);
