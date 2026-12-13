# Morning Rebalancing: decision support for Dublin Bikes vans

Live page: https://kathykinsella-code.github.io/dublin-bikes-rebalancing/

**AI can make mistakes; a person makes the final decision.**

Helps the Head of Operations of a city bike-share scheme (modelled on Dublin Bikes) decide which stations the two
rebalancing vans visit before the 08:00 weekday peak, with 60 bike moves.

## How it works
- `index.html` + `app.js`: the page. At every question it reads the operations Google Sheet (published CSV), the live
  Dublin Bikes GBFS station feed and the Open-Meteo forecast, then runs the policy engine.
- `engine.js`: applies the Decision Policy in code (levels, live-bike and rain rules, rehearsal columns, notes,
  sharing the 60 moves with tie-breaks). Every number carries its source and time. No AI in this file.
- `data/`: the **stored summary** computed once from 7,145,706 Dublin Bikes snapshots (Jul 2025 – Jun 2026) in the
  Colab notebook: `station_summary.csv` (one row per station), `thresholds.json`, `hourly_profile.csv`, `monthly_profile.csv`.
- `worker/`: Cloudflare Worker that holds the Anthropic API key as a secret and asks Claude (Haiku 5.5) to explain the
  computed plan. **No API key is stored in this repository.**
- `tests/run_engine.mjs`: runs the policy engine on live data without the AI (`node tests/run_engine.mjs`).

## Data and licences
- Dublin Bikes historical and live station data: Dublin City Council / Smart Dublin (JCDecaux feed), CC BY 4.0.
- Weather data by Open-Meteo.com, CC BY 4.0.
- Sheet: station_id, name and capacity are real; all other values are fictional.
