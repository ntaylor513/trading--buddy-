// netlify/functions/check-ema-cron.js
// -----------------------------------------------------------------------
// Sends the 4-hour EMA crossover alerts by phone push and email. Runs
// every 10 minutes on weekday afternoons but only does work in the two
// hours after a 4-hour bar completes (about 1:46pm and 4:16pm ET).
//
// Subscribers are the same push devices and confirmed emails the price
// alerts use; "emaSymbols" on each record lists the stocks to watch.
// What has already been sent is kept in its own store ("ema-alert-state")
// so it can't collide with check-alerts-cron.js writing those records.
//
// See _ema.js for the signal rules and the ALPACA_* env vars.
// Netlify only runs scheduled functions on the live (published) deploy.
// -----------------------------------------------------------------------

const { schedule } = require("@netlify/functions");
const webpush = require("web-push");
const { getAlertStore } = require("./_blobs.js");
const { sendEmail } = require("./_resend.js");
const { settings, cleanSymbols, getSignals, freshBarId } = require("./_ema.js");

const done = (body) => ({ statusCode: 200, body });

function message(ticker, r) {
  const { fast, slow } = settings();
  const bullish = r.signal === "bullish";
  return {
    title: `${ticker}: ${bullish ? "bullish" : "bearish"} 4h EMA cross`,
    body: `EMA ${fast} crossed ${bullish ? "above" : "below"} EMA ${slow} with volume ${r.volumeRatio.toFixed(1)}x average. 4h close $${r.close.toFixed(2)}.`,
  };
}

async function loadAll(store, keep) {
  const { blobs } = await store.list();
  const recs = await Promise.all(blobs.map(async (b) => ({ key: b.key, rec: await store.get(b.key, { type: "json" }) })));
  return recs.filter(({ rec }) => rec && keep(rec) && cleanSymbols(rec.emaSymbols).length);
}

async function run(now = Date.now()) {
  if (!process.env.ALPACA_KEY_ID || !process.env.ALPACA_SECRET_KEY) {
    console.warn("ema cron: missing ALPACA_KEY_ID / ALPACA_SECRET_KEY, skipped");
    return done("missing config, skipped");
  }
  const barId = freshBarId(now);
  if (!barId) return done("no newly completed 4h bar");

  const vapidPublic = process.env.PUSH_VAPID_PUBLIC_KEY;
  const vapidPrivate = process.env.PUSH_VAPID_PRIVATE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const resendFrom = process.env.RESEND_FROM_EMAIL || "Trading Buddy <onboarding@resend.dev>";
  const pushReady = Boolean(vapidPublic && vapidPrivate);
  if (pushReady) {
    webpush.setVapidDetails(process.env.PUSH_VAPID_SUBJECT || "mailto:admin@example.com", vapidPublic, vapidPrivate);
  }

  const pushStore = getAlertStore("push-subscriptions");
  const emailStore = getAlertStore("email-subscribers");
  const stateStore = getAlertStore("ema-alert-state");

  const [devices, emails] = await Promise.all([
    pushReady ? loadAll(pushStore, (r) => r.subscription) : [],
    resendKey ? loadAll(emailStore, (r) => r.confirmed) : [],
  ]);
  const targets = [
    ...devices.map((d) => ({ ...d, id: `push-${d.key}`, isPush: true })),
    ...emails.map((e) => ({ ...e, id: `email-${e.key}`, isPush: false })),
  ];
  if (!targets.length) return done("nobody watching EMAs");

  const all = [...new Set(targets.flatMap((t) => cleanSymbols(t.rec.emaSymbols)))];
  const results = {};
  for (let i = 0; i < all.length; i += 25) {
    Object.assign(results, (await getSignals(all.slice(i, i + 25), now)).results);
  }

  let sent = 0;
  await Promise.all(targets.map(async ({ key, id, rec, isPush }) => {
    const hits = cleanSymbols(rec.emaSymbols).filter((s) => results[s] && results[s].barId === barId && results[s].signal);
    if (!hits.length) return;
    const saved = await stateStore.get(id, { type: "json" });
    const already = saved && saved.barId === barId ? saved.tickers : [];
    const sentNow = [];
    for (const ticker of hits.filter((s) => !already.includes(s))) {
      const m = message(ticker, results[ticker]);
      try {
        if (isPush) {
          await webpush.sendNotification(rec.subscription, JSON.stringify({ ...m, tag: `ema-${ticker}`, url: "/" }));
        } else {
          await sendEmail({
            apiKey: resendKey, from: resendFrom, to: rec.email, subject: m.title,
            text: `${m.body}\n\nThis is a signal to go look at the chart, not a recommendation to buy or sell.\n\nTo stop these, turn off EMA alerts in Trading Buddy.\n\n— Trading Buddy`,
          });
        }
        sentNow.push(ticker);
        sent++;
      } catch (err) {
        if (isPush && (err.statusCode === 404 || err.statusCode === 410)) {
          await pushStore.delete(key); // the browser unsubscribed
          await stateStore.delete(id);
          return;
        }
        console.error(`ema cron: send failed for ${ticker}`, err.message); // retried next run
      }
    }
    if (sentNow.length) await stateStore.setJSON(id, { barId, tickers: [...already, ...sentNow] });
  }));

  return done(`${barId}: checked ${all.length} tickers, sent ${sent}`);
}

// 17:00-22:59 UTC covers both closes in summer and winter time.
exports.handler = schedule("*/10 17-22 * * 1-5", () => run());
exports.run = run; // for tests
