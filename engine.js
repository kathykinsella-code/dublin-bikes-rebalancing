// engine.js - applies the Decision Policy in code (no AI). Runs in the browser and in Node (for testing).
// Code computes; the AI only explains what this file produces.

export const POLICY_VERSION = "v1 (9 Dec 2026)";
export const MOVES_TOTAL = 60;          // Rule 5: 2 vans x 30 bike moves
export const LOW_BIKES = 2;             // Rule 3: live bikes at or below this -> up one level (judgement)
export const HIGH_STOCK_SHARE = 0.5;    // Rule 3: live bikes at or above 50% of capacity -> down one level
export const RAIN_MM = 0.5;             // Rule 3: rainy if any hour 07:00-09:59 forecasts >= 0.5 mm (judgement)
export const DONOR_FULL_SHARE = 0.8;    // Rule 5: collect only from collect_ok stations at least 80% full

export const SOURCES = {
  sheet:
    "https://docs.google.com/spreadsheets/d/e/2PACX-1vR1R06lWxJq1eiCiQYfkMcDE-lBrDFXRa0PfjJjemmiHcGeexdePtRxEPUi5pSTYuzM7gdW05J06nDF/pub?output=csv",
  gbfs: "https://api.cyclocity.fr/contracts/dublin/gbfs/station_status.json",
  weather:
    "https://api.open-meteo.com/v1/forecast?latitude=53.3498&longitude=-6.2603&hourly=precipitation,temperature_2m&timezone=Europe%2FDublin&forecast_days=5",
  summary: "data/station_summary.csv",
  thresholds: "data/thresholds.json",
  hourly: "data/hourly_profile.csv",
  monthly: "data/monthly_profile.csv",
};

const LEVELS = ["normal", "elevated", "high"];
const up = (l) => LEVELS[Math.min(2, LEVELS.indexOf(l) + 1)];
const down = (l) => LEVELS[Math.max(0, LEVELS.indexOf(l) - 1)];
const pct = (x) => (x == null || Number.isNaN(x) ? "n/a" : `${(x * 100).toFixed(1)}%`);
const num = (v, dflt = null) => {
  const n = Number(String(v ?? "").trim());
  return String(v ?? "").trim() === "" || Number.isNaN(n) ? dflt : n;
};
const intOrNull = (v) => {
  const n = num(v);
  return n == null ? null : Math.round(n);
};

// ---------- CSV ----------
export function parseCSV(text) {
  text = String(text).replace(/^﻿/, "");
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const header = (rows.shift() || []).map((h) => h.trim());
  return rows
    .filter((r) => r.some((v) => v.trim() !== ""))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

// ---------- Time (Europe/Dublin) ----------
export function dublinParts(date) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekday: p.weekday, time: `${p.hour}:${p.minute}` };
}
export const dublinTime = (epochSeconds) => (epochSeconds ? dublinParts(new Date(epochSeconds * 1000)).time : "n/a");

// The morning the plan is for: today if it is a weekday before 10:00, otherwise the next weekday.
export function targetMorning(now) {
  const p = dublinParts(now);
  const weekend = ["Sat", "Sun"];
  if (!weekend.includes(p.weekday) && p.hour < 10) return { date: p.date, weekday: p.weekday, same_day: true, now: p };
  for (let i = 1; i <= 4; i++) {
    const q = dublinParts(new Date(now.getTime() + i * 86400000));
    if (!weekend.includes(q.weekday)) return { date: q.date, weekday: q.weekday, same_day: false, now: p };
  }
}

// ---------- Weather ----------
export function morningRain(weather, date) {
  const hours = [];
  const t = weather?.hourly?.time || [];
  t.forEach((ts, i) => {
    if (ts.startsWith(`${date}T`)) {
      const h = Number(ts.slice(11, 13));
      if (h >= 7 && h <= 9) hours.push({ hour: ts.slice(11, 16), mm: weather.hourly.precipitation[i], temp_c: weather.hourly.temperature_2m?.[i] });
    }
  });
  const max = hours.length ? Math.max(...hours.map((h) => h.mm ?? 0)) : null;
  return { date, hours, max_mm: max, rainy: max != null && max >= RAIN_MM, available: hours.length === 3 };
}

// ---------- The Decision Policy, applied to every Sheet row ----------
export function computePlan({ sheetRows, summaryRows, thresholds, gbfs, weather, now = new Date(), fetchedAt = {} }) {
  const tm = targetMorning(now);
  const summary = Object.fromEntries(summaryRows.map((r) => [String(r.station_id), r]));
  const live = Object.fromEntries((gbfs?.data?.stations || []).map((s) => [String(s.station_id), s]));
  const rain = weather ? morningRain(weather, tm.date) : { date: tm.date, hours: [], max_mm: null, rainy: false, available: false };
  const HI = thresholds.band_p90.am_peak;
  const EL = thresholds.band_p75.am_peak;
  const warnings = [];
  if (!gbfs) warnings.push("Live Dublin Bikes feed could not be read: live-bike rules not applied.");
  if (!rain.available) warnings.push("Rain forecast for 07:00-09:59 not available: rain rule not applied.");
  if (!tm.same_day) warnings.push(`It is now ${tm.now.weekday} ${tm.now.time}; the plan is for the next weekday morning (${tm.weekday} ${tm.date}), using live bike counts from now.`);

  const rows = sheetRows.map((r) => {
    const sid = String(r.station_id).trim();
    const s = summary[sid];
    const l = live[sid];
    const cap = num(r.capacity, 0);
    const targetPct = num(r.target_fill_pct, 50);
    const target = Math.round((targetPct / 100) * cap);
    const rehBikes = intOrNull(r.rehearsal_live_bikes);
    const rehDrop = intOrNull(r.rehearsal_max_drop);
    const maxDrop = rehDrop ?? num(r.max_drop, 0);
    const notes = (r.notes || "").toLowerCase();
    const trail = [];
    const out = {
      station_id: sid, name: r.name, capacity: cap, zone: r.zone, notes: r.notes || "",
      target_fill_pct: targetPct, target_bikes: target, max_drop_used: maxDrop,
      max_drop_source: rehDrop != null ? "REHEARSAL (Sheet rehearsal_max_drop)" : "Sheet max_drop",
      collect_ok: (r.collect_ok || "").toLowerCase() === "yes",
      rehearsal: { live_bikes: rehBikes, max_drop: rehDrop },
      live: l ? { bikes: l.num_bikes_available, docks: l.num_docks_available, is_renting: l.is_renting, reported_at: dublinTime(l.last_reported) } : null,
      trail, moves: 0,
    };
    if (!s) {
      Object.assign(out, { status: "unknown", level: null, base_level: null, need: null, action: "Cannot assess: station not in stored summary" });
      trail.push("Station ID not found in the stored summary.");
      return out;
    }
    const am = num(s.empty_wd_am_peak);
    out.am_empty_rate = am;
    out.allday_empty_rate = num(s.empty_rate);
    let level = am >= HI ? "high" : am >= EL ? "elevated" : "normal";
    out.base_level = level;
    trail.push(`Rule 2: weekday 07:00-09:59 empty rate ${pct(am)} [Summary] vs High >= ${pct(HI)}, Elevated >= ${pct(EL)} -> ${level}.`);

    const bikes = rehBikes ?? (l ? l.num_bikes_available : null);
    out.bikes_used = bikes;
    out.bikes_source = rehBikes != null ? "REHEARSAL (Sheet rehearsal_live_bikes)" : l ? `Live GBFS read ${fetchedAt.gbfs || "now"}, station last changed ${dublinTime(l.last_reported)}` : "none";

    if (/\b(closed|suspended)\b/.test(notes)) {
      trail.push(`Rule 4: notes say "${r.notes}" -> excluded.`);
      return Object.assign(out, { status: "excluded", level, need: 0, action: "Excluded (notes)" });
    }
    if (l && (l.is_renting === false || l.is_installed === false || (l.num_bikes_available === 0 && l.num_docks_available === 0))) {
      trail.push(`Rule 3: live feed shows ${l.num_bikes_available} bikes and ${l.num_docks_available} docks, renting=${l.is_renting} [Live GBFS ${dublinTime(l.last_reported)}] -> out of service.`);
      return Object.assign(out, { status: "out_of_service", level, need: 0, action: "Do not send: report to maintenance" });
    }
    if (bikes == null) {
      trail.push("No live reading for this station: level from history only; check manually.");
      return Object.assign(out, { status: "no_live", level, need: null, action: "Check manually: no live reading" });
    }

    if (bikes <= LOW_BIKES) {
      const nl = up(level);
      trail.push(`Rule 3: ${bikes} bikes now [${out.bikes_source}] is ${LOW_BIKES} or fewer -> up one level (${level} -> ${nl}).`);
      level = nl;
    } else if (bikes >= HIGH_STOCK_SHARE * cap) {
      const nl = down(level);
      trail.push(`Rule 3: ${bikes} bikes now [${out.bikes_source}] is at least 50% of capacity ${cap} -> down one level (${level} -> ${nl}).`);
      level = nl;
    } else {
      trail.push(`Rule 3: ${bikes} bikes now [${out.bikes_source}] -> no live adjustment.`);
    }

    if (rain.available) {
      if (rain.rainy && level === "elevated" && bikes > LOW_BIKES) {
        trail.push(`Rule 3 (rain): ${rain.max_mm} mm/h forecast 07:00-09:59 [Open-Meteo] >= ${RAIN_MM} mm and station is Elevated -> down one level (elevated -> normal).`);
        level = "normal";
      } else if (rain.rainy) {
        trail.push(`Rule 3 (rain): rain forecast (${rain.max_mm} mm/h) [Open-Meteo], but rule only lowers Elevated stations with more than ${LOW_BIKES} bikes -> no change.`);
      } else {
        trail.push(`Rule 3 (rain): max ${rain.max_mm} mm/h forecast 07:00-09:59 [Open-Meteo] is below ${RAIN_MM} mm -> no change.`);
      }
    }

    if (/\bevent\b/.test(notes)) {
      const nl = up(level);
      trail.push(`Rule 4: notes mention an event -> up one level (${level} -> ${nl}).`);
      level = nl;
    }
    const noVan = /no van access/.test(notes);
    if (noVan) trail.push(`Rule 4: notes say "${r.notes}" -> cannot be served by van.`);

    const need = Math.max(0, Math.min(target - bikes, maxDrop));
    trail.push(`Rule 5: bikes needed = target ${target} (${targetPct}% of ${cap}) - ${bikes} now, capped at max_drop ${maxDrop} [${out.max_drop_source}] -> ${need}.`);
    return Object.assign(out, { status: "ok", level, need, can_serve: !noVan });
  });

  // Rule 5: share the 60 moves. High first, then Elevated; tie-break: higher morning empty rate, fewer live bikes, lower station_id.
  const candidates = rows
    .filter((r) => r.status === "ok" && r.level !== "normal" && r.need > 0 && r.can_serve)
    .sort((a, b) =>
      LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level) ||
      b.am_empty_rate - a.am_empty_rate ||
      a.bikes_used - b.bikes_used ||
      Number(a.station_id) - Number(b.station_id));
  let left = MOVES_TOTAL;
  candidates.forEach((r, i) => {
    r.priority_rank = i + 1;
    r.moves = Math.min(r.need, left);
    left -= r.moves;
  });

  for (const r of rows) {
    if (r.status !== "ok") continue;
    const label = r.level === "high" ? "Priority visit" : "Visit";
    if (r.level === "normal") r.action = "No visit";
    else if (!r.can_serve) r.action = "Manual action: no van access (notes)";
    else if (r.need === 0) r.action = "No drop needed now (at or above target)";
    else if (r.moves === r.need) r.action = `${label}: drop ${r.moves}`;
    else if (r.moves > 0) r.action = `Partly served: drop ${r.moves} of ${r.need}; flag the rest to supervisor`;
    else r.action = "Unserved: flag to supervisor";
    if (r.priority_rank) r.trail.push(`Rule 5: queue position ${r.priority_rank}; allocated ${r.moves} of ${r.need} bikes.`);
  }

  const donors = rows
    .filter((r) => r.status === "ok" && r.collect_ok && r.bikes_used >= DONOR_FULL_SHARE * r.capacity)
    .map((r) => ({ station_id: r.station_id, name: r.name, bikes_now: r.bikes_used, capacity: r.capacity, spare_to_collect: r.bikes_used - r.target_bikes }));
  const collectOkNotFull = rows.filter((r) => r.status === "ok" && r.collect_ok && !donors.find((d) => d.station_id === r.station_id))
    .map((r) => `${r.name} (${r.bikes_used}/${r.capacity})`);

  const used = MOVES_TOTAL - left;
  const demand = candidates.reduce((a, r) => a + r.need, 0);
  if (demand > MOVES_TOTAL) warnings.push(`Demand (${demand} bikes) exceeds the ${MOVES_TOTAL} moves available: lower-priority stations are flagged to the supervisor.`);

  const rehearsalRows = rows.filter((r) => r.rehearsal.live_bikes != null || r.rehearsal.max_drop != null)
    .map((r) => ({ station_id: r.station_id, name: r.name, ...r.rehearsal }));

  return {
    policy_version: POLICY_VERSION,
    asked_at: `${tm.now.weekday} ${tm.now.date} ${tm.now.time} (Dublin)`,
    plan_for: `${tm.weekday} ${tm.date}, vans finish before 08:00`,
    rehearsal_active: rehearsalRows.length > 0,
    rehearsal_rows: rehearsalRows,
    thresholds: { high_min: HI, elevated_min: EL, source: "[Summary] 90th / 75th percentile of weekday 07:00-09:59 empty rate across 115 stations" },
    rain,
    resource: { moves_total: MOVES_TOTAL, moves_used: used, moves_left: left, demand_bikes: demand },
    donors, collect_ok_not_full_now: collectOkNotFull,
    sources: {
      sheet: { url: SOURCES.sheet, fetched_at: fetchedAt.sheet || null },
      live_gbfs: { url: SOURCES.gbfs, feed_updated: gbfs?.last_updated ? dublinTime(gbfs.last_updated) : null, fetched_at: fetchedAt.gbfs || null },
      weather: { url: "https://api.open-meteo.com (forecast, Dublin)", fetched_at: fetchedAt.weather || null },
      summary: "data/station_summary.csv (computed once from 7,145,706 rows, Jul 2025 - Jun 2026)",
    },
    warnings,
    rows,
  };
}

// ---------- Big-data context for the AI (from the stored summary only; no raw rows) ----------
export function bigDataContext({ summaryRows, thresholds, hourlyRows, monthlyRows, sheetRows }) {
  const r4 = (x) => Math.round(num(x) * 10000) / 10000;
  const byAm = [...summaryRows].sort((a, b) => num(b.empty_wd_am_peak) - num(a.empty_wd_am_peak));
  const sheetIds = new Set(sheetRows.map((r) => String(r.station_id).trim()));
  const pick = (s) => ({
    station_id: s.station_id, name: s.name, capacity: num(s.capacity),
    weekday_am_empty: r4(s.empty_wd_am_peak), allday_empty: r4(s.empty_rate), weekend_empty: r4(s.empty_weekend),
    weekday_pm_peak_empty: r4(s.empty_wd_pm_peak), weekday_evening_empty: r4(s.empty_wd_evening),
    empty_dry: r4(s.empty_dry), empty_rainy: r4(s.empty_rainy), weekday_am_full: r4(s.full_wd_am_peak),
    empty_first3_months: r4(s.empty_first3), empty_last3_months: r4(s.empty_last3), trend_change: r4(s.trend_change),
  });
  return {
    source: "[Summary] stored summary computed once in the Colab notebook from 7,145,706 Dublin Bikes snapshots, 1 Jul 2025 - 30 Jun 2026 (no data 25 Jan - 5 Feb 2026 in source). Rates are shares of station-time.",
    city: { empty_rate: r4(thresholds.city_empty_rate), full_rate: r4(thresholds.city_full_rate), stations: thresholds.stations, rain_ratio_median: r4(thresholds.rain_ratio_median) },
    definitions: {
      empty_rate: "share of station-hours with 0 bikes (time-weighted)",
      trend_change: "ALL-DAY empty rate (not just mornings) Apr-Jun 2026 minus Jul-Sep 2025 (positive = getting worse); empty_first3_months / empty_last3_months are the all-day rates for those periods",
      rain: "rainy hour = >= 0.5 mm; rain_ratio = median across hour bands and day types of rainy/dry empty rate (controlled comparison)",
      empty_dry_and_empty_rainy: "per-station ALL-DAY empty rate in dry vs rainy hours (all hours, all days, NOT weekday mornings, and NOT controlled for hour or season); use city.rain_ratio_median for the controlled effect",
      weekday_am_empty: "per-station empty rate on weekdays 07:00-09:59 (the policy metric)",
    },
    findings: [
      "Out-of-service artefact: York Street West reported 0 bikes AND 0 docks in 20,038 snapshots (Jul-Nov 2025) while flagged renting. Raw ranking put it 1st (53% empty); after removing out-of-service snapshots it is 54th (8.3%).",
      "Morning vs all-day: only 4 of the 12 emptiest stations all-day are among the 12 emptiest on weekday mornings, so the policy ranks on weekday 07:00-09:59.",
      "Rain lowers empties: within the same hour band and day type, rainy hours have 0.88x the empty rate of dry hours; 89 of 115 stations are less empty in rain.",
      "Seasonal: highest empty rate October 2025 (11.5%), lowest December 2025-January 2026 (8.9%).",
      "Morning-empty stations cluster in the north inner city, Heuston and Grangegorman; morning-full stations are south-east (Benson St, James St East, Molesworth St).",
    ],
    top12_weekday_morning_empty: byAm.slice(0, 12).map(pick),
    sheet_stations: summaryRows.filter((s) => sheetIds.has(String(s.station_id))).map(pick),
    weekday_hourly_empty: hourlyRows.filter((h) => h.is_weekend === "False").map((h) => ({ hour: Number(h.hour), empty: r4(h.empty_rate), full: r4(h.full_rate) })),
    weekend_hourly_empty: hourlyRows.filter((h) => h.is_weekend === "True").map((h) => ({ hour: Number(h.hour), empty: r4(h.empty_rate) })),
    monthly_empty: monthlyRows.map((m) => ({ month: m.month, empty: r4(m.empty_rate), station_hours: num(m.station_hours) })),
  };
}

// Slim version of the plan for the AI (keeps the request small).
export function planForAI(plan) {
  return {
    ...plan,
    rows: plan.rows.map((r) => ({
      station_id: r.station_id, name: r.name, capacity: r.capacity, notes: r.notes,
      status: r.status, base_level: r.base_level, level: r.level, action: r.action,
      am_empty_rate: r.am_empty_rate, bikes_used: r.bikes_used, bikes_source: r.bikes_source,
      live: r.live, need: r.need, moves: r.moves, priority_rank: r.priority_rank ?? null,
      target_bikes: r.target_bikes, max_drop_used: r.max_drop_used, max_drop_source: r.max_drop_source,
      collect_ok: r.collect_ok, rehearsal: r.rehearsal, trail: r.trail,
    })),
  };
}
