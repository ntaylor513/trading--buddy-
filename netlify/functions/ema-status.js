// netlify/functions/ema-status.js
// -----------------------------------------------------------------------
// Current 4-hour EMA reading for each requested stock, for the EMA panel
// on the page. See _ema.js for the rules and the env vars it needs.
//
// Request:  GET /api/ema-status?symbols=AAPL,MSFT
// Response: { "fast": 8, "slow": 21, "results": { "AAPL": {...} } }
// A symbol with no usable data is left out of "results".
// -----------------------------------------------------------------------

const { settings, cleanSymbols, getSignals } = require("./_ema.js");

const reply = (statusCode, body, cache = "no-store") => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": cache },
  body: JSON.stringify(body),
});

exports.handler = async (event) => {
  const symbols = cleanSymbols(((event.queryStringParameters || {}).symbols || "").split(","));
  if (!symbols.length) return reply(400, { error: "pass ?symbols=AAPL,MSFT,..." });
  if (!process.env.ALPACA_KEY_ID || !process.env.ALPACA_SECRET_KEY) {
    return reply(503, { error: "not-configured", message: "EMA data isn't connected yet (missing ALPACA_KEY_ID / ALPACA_SECRET_KEY)." });
  }

  const { results, failed, error } = await getSignals(symbols);
  if (error && !Object.keys(results).length) {
    const auth = error.status === 401 || error.status === 403;
    return reply(502, {
      error: auth ? "auth" : "upstream",
      message: auth ? "Alpaca rejected the API keys." : "Could not load 4-hour price history right now.",
    });
  }
  // Bars only change twice a day, so a short shared cache is safe.
  return reply(200, { ...settings(), results, failed }, failed.length ? "no-store" : "public, max-age=300");
};
