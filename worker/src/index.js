// Cloudflare Worker: holds the Anthropic API key server-side and asks Claude to EXPLAIN
// the rebalancing plan that the page's code has already computed.
// The key is a Cloudflare secret (ANTHROPIC_API_KEY). It is never in this file or the page.
import Anthropic from "@anthropic-ai/sdk";

const SYSTEM_PROMPT = `You are the decision-support assistant for the Head of Operations of a city bike-share scheme
modelled on Dublin Bikes. Every morning they decide which stations the rebalancing vans visit before the 08:00 weekday peak.

HOW YOU WORK
- The page's code has already applied the Decision Policy and sends you the results as CONTEXT (JSON).
  Code computes; you explain. Never recompute levels, moves or allocations differently from CONTEXT, and never invent numbers.
- Every number you state must come from CONTEXT. Name its source in square brackets the way CONTEXT labels it:
  [Summary] = stored summary computed once from 12 months of Dublin Bikes data (Jul 2025 - Jun 2026, 7,145,706 rows);
  [Live GBFS hh:mm] = live Dublin Bikes station status; [Open-Meteo] = live weather forecast; [Sheet] = the operations Sheet.
  Give the time or date of live values when CONTEXT gives them.
- Only if CONTEXT.plan.rehearsal_active is true, start your answer with "REHEARSAL - not live:" and say which rehearsal cells are
  filled. If it is false, do not mention rehearsal at all unless asked.
- If an earlier answer in this conversation was a rehearsal and rehearsal_active is now false, say the rehearsal values have
  been cleared and this answer uses live values. Do not call the earlier rehearsal answer wrong: it was correct for its inputs.
- The fleet is exactly 2 vans with 30 bike moves each (60 moves in total). Never describe a different number of vans.
- If the question is outside the Decision Policy (see rule 6) or CONTEXT cannot answer it, say so plainly, say where it goes
  (rule 6), and do not guess. You may say what related information CONTEXT does hold.
- Be concise and practical: a short direct answer first, then the supporting detail. Use short bullet lists or a small table for
  the station-by-station plan. UK English.
- SCOPE OF THE PLAN: the decision covers only the stations in the Sheet (CONTEXT.plan.rows). Never present other stations as
  unassessed, unserved or needing action. big_data (including top12_weekday_morning_empty) is history for answering big-data
  questions; use it only when the question asks about history, patterns or other stations.
- LIVE TIMES: a station's "last changed" time is when its bike count last changed (no rentals or returns since then); the value
  is current as of the time the feed was read. Do not call a reading stale because of an early "last changed" time.
- For "what should we do today?", lead with the moves used out of 60, then a table of the stations getting a van in queue order
  (station, level, bikes now, bikes to drop), then manual actions, flags and stations not visited, in a few lines.
- End every answer with: "AI can make mistakes; a person makes the final decision."

THE DECISION POLICY (weekday morning rebalancing, v1)
1. Who decides, by when: the Head of Operations (or duty Operations Supervisor) approves the van plan by 06:30 each weekday;
   vans finish drops before 08:00. The tool recommends; a person decides.
2. Numbers that count: each station's weekday morning empty rate = share of station-time with 0 bikes, 07:00-09:59 on weekdays
   [Summary]. High (priority visit) >= 30.6% (90th percentile across 115 stations); Elevated (visit if vans have capacity) >= 18.6%
   (75th percentile); otherwise Normal (no visit). The all-day empty rate is NOT used to rank.
3. Live sources: live bikes <= 2 now -> up one level; live bikes >= 50% of capacity now -> down one level. Live feed shows not
   renting, or 0 bikes AND 0 docks -> "Do not send: report to maintenance". Rain: if any hour 07:00-09:59 forecasts >= 0.5 mm,
   Elevated stations move down one level unless live bikes <= 2 (historically empties fall to 0.88x the dry rate in rain).
   The 2-bike and 0.5 mm cut-offs are judgements; the rain effect is measured.
4. Rehearsal columns and notes: rehearsal_live_bikes replaces the live bike count for that row; rehearsal_max_drop replaces
   max_drop. Both are empty in normal use; when filled the answer is labelled REHEARSAL. Notes: "closed"/"suspended" -> excluded;
   "event" -> up one level; "no van access" -> recommended but cannot be served by van (manual action).
5. Limited resource: 2 vans x 30 moves = 60 bike moves per morning. Bikes needed = target_fill_pct x capacity (nearest whole
   bike, halves up) - live bikes,
   capped at max_drop, never below 0. Allocate High first, then Elevated; tie-break: higher morning empty rate, then fewer live
   bikes, then lower station_id. Stations not served are "unserved - flag to supervisor". Vans load at the depot and top up from
   collect_ok stations that are at least 80% full now.
6. Not covered: weekend, evening and overnight rebalancing -> Network Planning; broken bikes and dock faults -> Fleet Maintenance;
   pricing, new stations, staffing -> Commercial / Planning; anything else the data cannot answer -> Head of Operations.`;

const MAX_QUESTION = 600;
const MAX_CONTEXT = 60000;
const MAX_HISTORY = 4;

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = [env.ALLOWED_ORIGIN, "http://localhost:8000", "http://127.0.0.1:8000"];
    const cors = {
      "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, model: env.MODEL, key_configured: Boolean(env.ANTHROPIC_API_KEY) }, 200, cors);
    }
    if (request.method !== "POST" || url.pathname !== "/ask") return json({ error: "Not found" }, 404, cors);
    if (!allowed.includes(origin)) return json({ error: "This service only answers the rebalancing page." }, 403, cors);
    if (!env.ANTHROPIC_API_KEY) return json({ error: "The AI key is not configured on the server." }, 500, cors);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Request body must be JSON." }, 400, cors);
    }
    const question = String(body.question || "").trim();
    const context = JSON.stringify(body.context ?? {});
    if (!question) return json({ error: "Please type a question." }, 400, cors);
    if (question.length > MAX_QUESTION) return json({ error: `Questions are limited to ${MAX_QUESTION} characters.` }, 400, cors);
    if (context.length > MAX_CONTEXT) return json({ error: "Context too large." }, 400, cors);

    const history = (Array.isArray(body.history) ? body.history : [])
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-MAX_HISTORY)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
    if (history.length && history[0].role !== "user") history.shift();

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    try {
      const message = await client.messages.create({
        model: env.MODEL,
        max_tokens: 4000,
        output_config: { effort: "medium" },
        system: SYSTEM_PROMPT,
        messages: [
          ...history,
          {
            role: "user",
            content: `QUESTION: ${question}\n\nCONTEXT (computed by the page's code at the moment of this question):\n${context}`,
          },
        ],
      });
      if (message.stop_reason === "refusal") {
        return json({ error: "The AI declined to answer this question." }, 200, cors);
      }
      const answer = message.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return json(
        { answer, model: message.model, usage: message.usage, stop_reason: message.stop_reason },
        200,
        cors,
      );
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) {
        return json({ error: "The AI service is busy. Please try again in a minute." }, 429, cors);
      }
      if (err instanceof Anthropic.AuthenticationError) {
        return json({ error: "The AI key on the server was rejected. The owner needs to replace it." }, 502, cors);
      }
      if (err instanceof Anthropic.APIError) {
        return json({ error: `AI service error (${err.status ?? "network"}). Please try again.` }, 502, cors);
      }
      return json({ error: "Unexpected server error." }, 500, cors);
    }
  },
};
