// Δοκιμές με ψεύτικο HeroSMS / Telegram / storage. Καμία πραγματική κλήση ή αγορά.
// Εκτέλεση: node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { Bot, CHECK_TEXT, CLEAN_TEXT, parseDuration, parseLimit, parseOffer } from "../src/bot.js";

const KEY = "ot:129:168";
const ENV = { HERO_API_KEY: "k", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "555", WATCH: "ot:129:168", NO_PACING: "1" };

/** Δύο ψεύτικοι πάροχοι: SMS-Man (ρούβλια, έως 3 ανοιχτοί) και 5sim (τιμές ανά operator). */
function providerMocks() {
  const base = { calls: [], status: {}, open: 0, n: 0 };
  return {
    smsman: { ...base, calls: [], status: {}, base: "https://api.sms-man.test/stubs/handler_api.php", key: "sk", digit: "2",
      balance: 956.5, count: 25000, maxOpen: 3, charge: () => 49, prices: m => ({ ot: { cost: "49.00", count: m.count } }) },
    fivesim: { ...base, calls: [], status: {}, base: "https://api1.5sim.test/stubs/handler_api.php", key: "fk", digit: "3",
      balance: 13, plainBalance: true, count: 100, cost: 0.56,
      prices: m => ({ greece: { other: { virtual34: { cost: m.cost, count: m.count }, virtual4: { cost: 0.4, count: 0 }, virtual21: { cost: 0.62, count: 10 } } } }) },
  };
}
const PROVIDERS = JSON.stringify([
  { id: "smsman", name: "SMS-Man", base: "https://api.sms-man.test/stubs/handler_api.php", key: "sk", cur: "₽", rate: 0.0125, maxOpen: 3 },
  { id: "fivesim", name: "5sim", base: "https://api1.5sim.test/stubs/handler_api.php/", key: "fk" },
]);

function world({ offer = [0.13, 300], balance = 16.09, failAfter = null, heroDown = false, env = {}, providers = false } = {}) {
  const w = { offer, balance, failAfter, heroDown, bought: 0, sent: [], edits: [], alarms: [], clock: 1_800_000_000_000, nextId: 1 };
  if (providers) { w.provMocks = providerMocks(); env = { PROVIDERS, ...env }; }
  const store = new Map();
  w.storage = {
    get: async k => (store.has(k) ? structuredClone(store.get(k)) : undefined),
    put: async (k, v) => { store.set(k, structuredClone(v)); },
    delete: async k => { store.delete(k); },
    setAlarm: async t => { w.alarms.push(t); },
  };
  const json = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj), json: async () => obj });
  const text = (s, status = 200) => ({ ok: status < 400, status, text: async () => s });
  w.acts = []; w.otps = {}; w.v1calls = 0; w.finished = []; w.finishErr = {};
  w.fetch = async (url, init) => {
    if (url.startsWith("https://hero-sms.io/api/v1")) {
      w.v1calls++;
      assert.match(init.headers.Authorization, /^ApiKey /);
      assert.notEqual(init.method, "DELETE", "ποτέ ακύρωση (Cancel)");
      if (new URL(url).pathname.endsWith("/activations/history")) {
        // Όπως το πραγματικό: έως 2 εβδομάδες ανά αίτηση, όχι πιο παλιά από 30 ημέρες.
        const q = new URL(url).searchParams;
        // Όπως το πραγματικό: from/to σε ώρα Μόσχας (UTC+3) παρά το «Z».
        const from = Date.parse(q.get("from")) - 3 * 3600_000, to = Date.parse(q.get("to")) - 3 * 3600_000;
        assert.match(q.get("from"), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        assert.ok(to - from <= 14 * 86400_000 && from >= w.clock - 30 * 86400_000 && from < to, "έγκυρο διάστημα");
        w.histCalls = (w.histCalls || 0) + 1;
        if (w.histDown) return json({ title: "SERVER_ERROR", details: "x" }, 500);
        const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens" }).format(new Date(from));
        const [sum, total, ok] = w.heroHist?.[day] || [0, 0, 0];
        return json({ data: [], totals: { sum, successCount: ok }, meta: { page: 1, size: 1, total } });
      }
      const fin = new URL(url).pathname.match(/activations\/([^/]+)\/finish$/);
      if (fin) {
        assert.equal(init.method, "POST");
        const err = w.finishErr[fin[1]] || w.finishErr["*"];
        if (err) return json({ title: err.title, details: "x" }, err.status);
        w.finished.push(fin[1]);
        return text("", 204);
      }
      const u = new URL(url);
      const size = Number(u.searchParams.get("size")), page = Number(u.searchParams.get("page"));
      if (size > 25) return json({ title: "Unprocessable entity!", details: "size" }, 422);
      const m = u.pathname.match(/activations\/(\d+)\/otp$/);
      if (m) w.otpCalls = (w.otpCalls || 0) + 1;
      if (m && w.otpGone?.includes(m[1])) return json({ title: "NOT_FOUND", details: "x" }, 404);
      const all = m ? (w.otps[m[1]] || []) : w.acts;
      const data = all.slice((page - 1) * size, page * size);
      return json({ data, meta: { page, size, total: all.length } }); // το πραγματικό API δεν στέλνει hasMore εδώ
    }
    if (url.startsWith("https://hero-sms.io")) {
      if (w.heroDown) return text("<html>challenge</html>", 403);
      const p = new URL(url).searchParams;
      const action = p.get("action");
      if (action === "getRentServicesAndCountries") {
        const d = Number(p.get("duration"));
        w.rentCalls = (w.rentCalls || 0) + 1;
        if (![24, 72, 168, 336, 720].includes(d)) return json({ title: "BAD_DURATION", details: "x", info: {} }, 400);
        const o = d === 168 ? w.offer : w.rent?.[d];
        return json({ services: o ? { ot: { price: o[0], quantity: o[1] } } : {} });
      }
      if (action === "getPrices") {
        const o = w.act20;
        return json(o ? { 129: { ot: { cost: o[0], count: o[1], physicalCount: 1 } } } : {});
      }
      if (action === "getBalance") return text(`ACCESS_BALANCE:${w.balance}`);
      if (action === "getServicesList") return json({ status: "success", services: [{ code: "ot", name: "Any other" }] });
      if (action === "getCountries") return json({ 129: { id: 129, eng: "Greece" } });
      if (action === "getNumberV2") {
        if (w.failAfter !== null && w.bought >= w.failAfter) return json({ title: "NO_NUMBERS", details: "Numbers Gone" }, 404);
        w.bought++;
        w.v2 = (w.v2 || 0) + 1;
        if (w.act20) w.act20 = [w.act20[0], w.act20[1] - 1];
        return json({ activationId: String(5000 + w.v2), phoneNumber: `3069${String(w.v2).padStart(8, "1")}`, activationCost: w.v2Cost ?? 0.15,
          currency: 840, activationTime: new Date(w.clock).toISOString(),
          activationEndTime: new Date(w.clock + 20 * 60_000).toISOString(), subtype: 1, status: 4 });
      }
      if (action === "getRentNumber") {
        w.rentDurations = [...(w.rentDurations || []), Number(p.get("duration"))];
        if (w.failAfter !== null && w.bought >= w.failAfter) return json({ title: "NO_NUMBERS", details: "Numbers Gone" }, 404);
        w.bought++;
        if (w.offer) w.offer = [w.offer[0], w.offer[1] - 1];
        w.onBuy?.(w);
        return json({ phoneNumber: `3069${String(w.bought).padStart(8, "0")}`, activationId: w.bought, activationCost: 0.13, activationEndTime: "2026-10-27" });
      }
      throw new Error("unexpected hero action " + action);
    }
    // Ψεύτικο ιστορικό SMS-Man (control API): μόνο ανάγνωση, νεότεροι πρώτοι, σε σελίδες.
    if (url.startsWith("https://api.sms-man.test/control/")) {
      const u = new URL(url);
      assert.equal(u.pathname, "/control/get-all-requests", "μόνο ανάγνωση ιστορικού");
      assert.equal(init?.method || "GET", "GET");
      assert.equal(u.searchParams.get("token"), "sk");
      w.manCalls = (w.manCalls || 0) + 1;
      if (w.manDown) return json({ success: false, error_code: "wrong_token", error_msg: "Wrong token" });
      const rows = w.manReqs || [];
      const lim = Number(u.searchParams.get("limit")) || 20, page = Number(u.searchParams.get("page")) || 1;
      return json({ pages: Math.ceil(rows.length / lim), currency: "RUB", data: rows.slice((page - 1) * lim, page * lim) });
    }
    // Ψεύτικο βιβλίο κινήσεων 5sim (v1/user/payments με Bearer token): μόνο ανάγνωση.
    if (url.startsWith("https://5sim.test/v1/")) {
      const u = new URL(url);
      assert.equal(u.pathname, "/v1/user/payments", "μόνο ανάγνωση κινήσεων");
      assert.equal(init?.method || "GET", "GET");
      w.fiveCalls = (w.fiveCalls || 0) + 1;
      if (init.headers.Authorization !== "Bearer jwt-5") return text("", 401);
      const rows = w.fivePay || [];
      const lim = Number(u.searchParams.get("limit")), off = Number(u.searchParams.get("offset"));
      return json({ Data: rows.slice(off, off + lim), PaymentTypes: [{ Name: "charge" }, { Name: "buy" }], Total: rows.length });
    }
    // Ψεύτικοι άλλοι πάροχοι (API τύπου SMS-Activate). Μόνο αυτές οι ενέργειες επιτρέπονται: ποτέ setStatus (ακύρωση).
    const pm = w.provMocks && Object.values(w.provMocks).find(m => url.startsWith(m.base + "?"));
    if (pm) {
      const p = new URL(url).searchParams;
      const action = p.get("action");
      pm.calls.push(action);
      assert.ok(["getBalance", "getPrices", "getNumber", "getStatus"].includes(action), "μη επιτρεπτή ενέργεια: " + action);
      assert.equal(p.get("api_key"), pm.key);
      if (pm.down) return text("<html>blocked</html>", 403);
      if (action === "getBalance") return text(pm.plainBalance ? String(pm.balance) : `ACCESS_BALANCE:${pm.balance}`);
      if (action === "getPrices") return json(pm.prices(pm));
      if (action === "getNumber") {
        assert.equal(p.get("service"), "ot"); assert.equal(p.get("country"), "129");
        if (pm.maxOpen && pm.open >= pm.maxOpen) return text("NO_BALANCE");
        if (!pm.count) return text("NO_NUMBERS");
        pm.count--; pm.open++; pm.n++;
        pm.balance = Math.round((pm.balance - (pm.charge?.(pm) ?? 0)) * 10000) / 10000;
        pm.onBuy?.(pm);
        return text(`ACCESS_NUMBER:${9000 + pm.n}:3069${String(pm.n).padStart(8, pm.digit)}`);
      }
      if (action === "getStatus") return text(pm.status[p.get("id")] || "STATUS_WAIT_CODE");
    }
    if (url.startsWith("https://open.er-api.com/")) { // ψεύτικες ισοτιμίες (₽ ανά $)
      w.fxCalls = (w.fxCalls || 0) + 1;
      if (w.fxDown) return json({ result: "error", "error-type": "down" }, 500);
      return json({ result: "success", rates: { USD: 1, RUB: w.rub ?? 80 } });
    }
    const method = url.split("/").pop();
    const body = JSON.parse(init.body);
    if (method === "sendMessage") { w.sent.push(body); return json({ ok: true, result: { message_id: w.sent.length, chat: { id: 555 }, date: w.clock / 1000 } }); }
    if (method === "editMessageText") {
      if (w.editError) return json({ ok: false, description: w.editError });
      w.edits.push(body); return json({ ok: true, result: true });
    }
    if (method === "answerCallbackQuery") return json({ ok: true, result: true });
    throw new Error("unexpected telegram " + method);
  };
  w.bot = new Bot(w.storage, { ...ENV, ...env }, w.fetch, () => w.clock);
  w.press = (data, { chat = 555, age = 0 } = {}) => w.bot.handleUpdate({ update_id: w.nextId++,
    callback_query: { id: "q", data, message: { message_id: 99, chat: { id: chat }, date: w.clock / 1000 - age } } });
  w.type = (t, chat = 555) => w.bot.handleUpdate({ update_id: w.nextId++, message: { chat: { id: chat }, text: t } });
  // Τρέχει μόνο όσα alarms έχουν έρθει (το live προγραμματίζει για σε 5 δευτ.).
  w.runAlarms = async () => {
    let guard = 0;
    while (w.alarms.length && guard++ < 200) {
      w.alarms.sort((a, b) => a - b);
      if (w.alarms[0] > w.clock) break;
      w.alarms.shift();
      await w.bot.alarm();
    }
  };
  w.tick = async ms => { w.clock += ms; await w.runAlarms(); };
  w.last = () => w.sent[w.sent.length - 1];
  w.buttons = m => m.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  return w;
}

test("cron: ειδοποίηση με κουμπιά, μία φορά", async () => {
  const w = world();
  await w.bot.cron();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /Any other – Greece – 7 days/);
  assert.match(w.sent[0].text, /Ποσότητα: 300/);
  assert.deepEqual(w.buttons(w.sent[0]), [`b|${KEY}|1`, `b|${KEY}|5`, `b|${KEY}|10`, `b|${KEY}|all`, `a|${KEY}`]);
  await w.bot.cron();
  assert.equal(w.sent.length, 1, "όχι διπλή ειδοποίηση");
  w.offer = null; await w.bot.cron();
  w.offer = [0.2, 3]; await w.bot.cron();
  assert.equal(w.sent.length, 2, "ξαναστέλνει όταν ξαναεμφανιστεί");
  assert.deepEqual(w.buttons(w.last()), [`b|${KEY}|1`, `b|${KEY}|all`, `a|${KEY}`]);
});

test("αλλαγή τιμής: ειδοποίηση με παλιά → νέα, μία φορά ανά αλλαγή", async () => {
  const w = world();
  await w.bot.cron();
  assert.equal(w.sent.length, 1);
  assert.doesNotMatch(w.sent[0].text, /ΠΡΟΣΟΧΗ/, "$0.13: χωρίς προειδοποίηση");
  await w.bot.cron();
  assert.equal(w.sent.length, 1, "ίδια τιμή: τίποτα");
  w.offer = [0.2, 300]; await w.bot.cron();
  assert.equal(w.sent.length, 2);
  assert.match(w.last().text, /Αλλαγή τιμής/);
  assert.match(w.last().text, /Τιμή: \$0\.13 → \$0\.2 📈 ανέβηκε/);
  assert.deepEqual(w.buttons(w.last()), [`b|${KEY}|1`, `b|${KEY}|5`, `b|${KEY}|10`, `b|${KEY}|all`, `a|${KEY}`]);
  w.offer = [0.2, 250]; await w.bot.cron();
  assert.equal(w.sent.length, 2, "αλλαγή μόνο ποσότητας: τίποτα");
  w.offer = [0.15, 250]; await w.bot.cron();
  assert.match(w.last().text, /\$0\.2 → \$0\.15 📉 έπεσε/);
  // Χωρίς διαθέσιμους η τιμή απλώς καταγράφεται· όταν ξαναβγούν, έρχεται η κανονική ειδοποίηση.
  w.offer = [0.3, 0]; await w.bot.cron();
  assert.equal(w.sent.length, 3);
  w.offer = [0.3, 10]; await w.bot.cron();
  assert.equal(w.sent.length, 4);
  assert.match(w.last().text, /Διαθέσιμο στο HeroSMS/);
  assert.doesNotMatch(w.last().text, /Αλλαγή τιμής/);
});

test("αλλαγή τιμής: μετά το /check και την αγορά δεν ξαναστέλνει την ίδια τιμή", async () => {
  const w = world();
  await w.bot.cron();
  w.offer = [0.2, 300];
  await w.type("/check");
  const n = w.sent.length;
  await w.bot.cron();
  assert.equal(w.sent.length, n, "την τιμή την είδες ήδη στο /check");
  await w.press(`b|${KEY}|1`); await w.press(`c|${KEY}|1`); await w.runAlarms();
  const m = w.sent.length;
  await w.bot.cron();
  assert.equal(w.sent.length, m);
});

test("τιμή πάνω από $0.50: προειδοποίηση στην κορυφή", async () => {
  const w = world({ offer: [0.55, 40] });
  await w.bot.cron();
  assert.match(w.sent[0].text, /^⚠️⚠️ ΠΡΟΣΟΧΗ: ΑΚΡΙΒΗ ΤΙΜΗ – \$0\.55 ανά αριθμό \(πάνω από \$0\.50\)/);
  w.offer = [0.6, 40]; await w.bot.cron();
  assert.match(w.last().text, /^⚠️⚠️ ΠΡΟΣΟΧΗ/);
  assert.match(w.last().text, /\$0\.55 → \$0\.6/);
  w.offer = [0.5, 40]; await w.bot.cron();
  assert.doesNotMatch(w.last().text, /ΠΡΟΣΟΧΗ/, "ακριβώς $0.50: όχι");
  w.offer = [0.51, 40];
  await w.press(`b|${KEY}|5`);
  assert.match(w.last().text, /^⚠️⚠️ ΠΡΟΣΟΧΗ/, "και στην επιβεβαίωση αγοράς");
  assert.match(w.last().text, /Αγορά 5 αριθμών/);
  await w.type("/demo 0.70");
  assert.match(w.last().text, /^⚠️⚠️ ΠΡΟΣΟΧΗ: ΑΚΡΙΒΗ ΤΙΜΗ – \$0\.7 /);
  assert.match(w.last().text, /DEMO/);
  await w.type("/demo");
  assert.doesNotMatch(w.last().text, /ΠΡΟΣΟΧΗ/);
  const w2 = world({ offer: [0.4, 5], env: { PRICE_WARN: "0.30" } });
  await w2.bot.cron();
  assert.match(w2.sent[0].text, /πάνω από \$0\.30/, "όριο από τη ρύθμιση PRICE_WARN");
});

test("όλες οι διάρκειες: /all, μέσα στην ειδοποίηση και στο /check", async () => {
  const w = world({ offer: [0.975, 134] });
  w.act20 = [0.15, 8960];
  w.rent = { 72: [0.525, 134], 336: [1.5, 0] };
  await w.press("w|24"); // ειδοποίηση και για 1 ημέρα
  const before = w.sent.length;
  await w.type("/check");
  assert.equal(w.sent.length, before + 1, "ΕΝΑ μήνυμα, όχι χωριστά «Υπάρχουν διαθέσιμοι»");
  const m = w.last();
  assert.equal(m.text,
    "📊 Any other – Greece\n\n" +
    "🟢 Διαθέσιμοι τώρα\n" +
    "• 20 λεπτά — 8960 αριθμοί · $0.15\n" +
    "• 3 ημέρες — 134 αριθμοί · $0.525 ⚠️\n" +
    "• 7 ημέρες — 134 αριθμοί · $0.975 ⚠️\n\n" +
    "⚪ Χωρίς αριθμούς: 1 ημέρα, 14 ημέρες, 30 ημέρες\n\n" +
    "🔔 Ειδοποίηση για: 1 ημέρα, 7 ημέρες (/alerts)\n" +
    "⚠️ = τιμή πάνω από το όριό σου ($0.50)\n\n" +
    "👇 Πάτα μια κατηγορία για να αγοράσεις");
  assert.deepEqual(w.buttons(m), ["p|ot:129:", "p|ot:129:72", "p|ot:129:168", "o", "m"]);
  assert.equal(m.reply_markup.inline_keyboard[0][1].text, "🛒 3 ημέρες · $0.525 ⚠️");
  // Ο αυτόματος έλεγχος δεν ξαναστέλνει ό,τι είδες.
  await w.bot.cron();
  assert.equal(w.sent.length, before + 1);
  // Κατηγορία -> πόσους -> επιβεβαίωση -> αγορά 3 ημερών.
  await w.press("p|ot:129:72");
  assert.match(w.last().text, /^⚠️⚠️ ΠΡΟΣΟΧΗ.*\$0\.525[\s\S]*🛒 Any other – Greece – 3 days\nΔιαθέσιμοι: 134 αριθμοί · \$0\.525 ο καθένας\n\nΠόσους θέλεις να αγοράσεις;$/);
  assert.deepEqual(w.buttons(w.last()), ["b|ot:129:72|1", "b|ot:129:72|5", "b|ot:129:72|10", "b|ot:129:72|all", "a|ot:129:72"]);
  assert.equal(w.bought, 0, "ακόμα καμία αγορά");
  await w.press("b|ot:129:72|5");
  assert.match(w.last().text, /Αγορά 5 αριθμών\nAny other – Greece – 3 days/);
  assert.equal(w.bought, 0);
  await w.press("c|ot:129:72|5");
  await w.runAlarms();
  assert.equal(w.bought, 5);
  assert.deepEqual(w.rentDurations, [72, 72, 72, 72, 72], "αγόρασε 3 ημέρες, όχι 7");
  // Ανανέωση: αλλάζει το ίδιο μήνυμα.
  const e = w.edits.length;
  await w.press("o");
  assert.equal(w.edits.length, e + 1);
  assert.match(w.edits.at(-1).text, /^📊 Any other – Greece/);
  await w.press("al");
  assert.match(w.edits.at(-1).text, /^🔔 Ειδοποιήσεις/, "ανοίγει στο ίδιο μήνυμα");
  // Ξένα ή άκυρα κουμπιά κατηγορίας: τίποτα.
  const s = w.sent.length;
  await w.press("p|ot:1:72");
  await w.press("p|ot:129:48");
  assert.equal(w.sent.length, s);
  // Μέσα στην αυτόματη ειδοποίηση (χωρίς κουμπιά σύνοψης).
  const w1 = world({ offer: [0.3, 5] });
  w1.act20 = [0.15, 10];
  await w1.bot.cron();
  assert.match(w1.last().text, /Διαθέσιμο στο HeroSMS[\s\S]*📊 Any other – Greece\n\n🟢 Διαθέσιμοι τώρα\n• 20 λεπτά — 10 αριθμοί/);
  // Τίποτα διαθέσιμο.
  const w0 = world({ offer: null });
  await w0.type("/all");
  assert.match(w0.last().text, /🔴 Κανένας διαθέσιμος αριθμός τώρα\n\n🔔 Ειδοποίηση για: 7 ημέρες/);
  assert.deepEqual(w0.buttons(w0.last()), ["o", "m"]);
  // Σφάλμα σε μία διάρκεια δεν χαλάει τις υπόλοιπες.
  const w2 = world({ env: { OVERVIEW: "0,12,168" } });
  await w2.type("/all");
  assert.match(w2.last().text, /• 7 ημέρες — 300 αριθμοί[\s\S]*⚪ Χωρίς αριθμούς: 20 λεπτά\n\n⚠️ Δεν απάντησε: 12 ώρες \(BAD_DURATION\)/);
  // Το demo δεν κάνει τις επιπλέον κλήσεις.
  const w3 = world();
  await w3.type("/demo");
  assert.doesNotMatch(w3.last().text, /📊/);
  assert.equal(w3.rentCalls || 0, 0);
});

test("/alerts: πίνακας με ✅/⬜ και όριο ⚠️ για κάθε διάρκεια", async () => {
  const w = world();
  await w.type("/alerts");
  const m = w.last();
  assert.match(m.text, /^🔔 Ειδοποιήσεις – Any other – Greece/);
  assert.match(m.text, /⬜ 20 λεπτά · ⚠️ πάνω από \$0\.50/);
  assert.match(m.text, /✅ 7 ημέρες · ⚠️ πάνω από \$0\.50/, "αρχικά όπως το WATCH");
  assert.deepEqual(w.buttons(m), ["w|0", "l|0", "w|24", "l|24", "w|72", "l|72", "w|168", "l|168",
    "w|336", "l|336", "w|720", "l|720", "w|all", "w|none", "m"]);
});

test("/alerts: ειδοποιήσεις για όποιες διάρκειες θέλεις, ή όλες, ή καμία", async () => {
  const w = world({ offer: [0.4, 50] });
  w.act20 = [0.15, 9000];
  w.rent = { 72: [0.3, 20] };
  await w.press("w|0"); // ανοίγει τα 20 λεπτά
  assert.match(w.edits.at(-1).text, /✅ 20 λεπτά/);
  assert.match(w.edits.at(-1).text, /✅ 7 ημέρες/);
  assert.deepEqual(await w.storage.get("watch"), ["ot:129:", "ot:129:168"]);
  const before = w.sent.length;
  await w.bot.cron();
  const msgs = w.sent.slice(before);
  assert.equal(msgs.length, 2, "μία ειδοποίηση ανά διάρκεια");
  assert.match(msgs[0].text, /Any other – Greece – 20 mins\nΠοσότητα: 9000/);
  assert.deepEqual(w.buttons(msgs[0]), ["b|ot:129:|1", "b|ot:129:|5", "b|ot:129:|10", "b|ot:129:|all", "a|ot:129:"],
    "20 λεπτά: με κουμπιά αγοράς");
  assert.doesNotMatch(msgs[0].text, /📊/, "η σύνοψη μόνο στο τελευταίο");
  assert.match(msgs[1].text, /7 days[\s\S]*📊[\s\S]*20 λεπτά — 9000 αριθμοί · \$0\.15\n• 3 ημέρες — 20 αριθμοί[\s\S]*Ειδοποίηση για: 20 λεπτά, 7 ημέρες/);
  await w.bot.cron();
  assert.equal(w.sent.length, before + 2, "όχι διπλή");
  // 3 ημέρες: ήδη διαθέσιμοι -> ειδοποίηση στο επόμενο λεπτό.
  await w.press("w|72");
  await w.bot.cron();
  assert.match(w.last().text, /3 days\nΠοσότητα: 20/);
  // Καμία.
  await w.press("w|none");
  assert.deepEqual(await w.storage.get("watch"), []);
  const n = w.sent.length;
  w.offer = [0.45, 50]; await w.bot.cron();
  assert.equal(w.sent.length, n, "καμία ειδοποίηση, ούτε για αλλαγή τιμής");
  await w.type("/check");
  assert.match(w.last().text, /🔔 Ειδοποίηση για: καμία \(\/alerts\)/);
  // Όλες: ξαναέρχονται (ξεχάστηκε ότι είχαν ειδοποιήσει).
  await w.press("w|all");
  assert.equal((await w.storage.get("watch")).length, 6);
  const k = w.sent.length;
  await w.bot.cron();
  assert.equal(w.sent.length, k + 3, "20 λεπτά, 3 και 7 ημέρες έχουν διαθέσιμους");
  // Ίδιο κουμπί ξανά: το Telegram λέει «not modified» -> δεν στέλνει νέο μήνυμα.
  w.editError = "Bad Request: message is not modified";
  const s = w.sent.length;
  await w.press("w|all");
  assert.equal(w.sent.length, s);
});

test("/check με πολλές διάρκειες: ένα μήνυμα, και μετά ο cron ειδοποιεί μόνο για νέα", async () => {
  const w = world({ offer: [0.4, 50] });
  await w.press("w|24");
  await w.press("w|0");
  const before = w.sent.length;
  await w.type("/check");
  assert.equal(w.sent.length, before + 1);
  assert.doesNotMatch(w.last().text, /Υπάρχουν διαθέσιμοι!/);
  assert.match(w.last().text, /• 7 ημέρες — 50 αριθμοί · \$0\.4\n\n⚪ Χωρίς αριθμούς: 20 λεπτά, 1 ημέρα, 3 ημέρες/);
  w.rent = { 24: [0.2, 3] }; // βγήκαν 1ήμεροι
  await w.bot.cron();
  assert.equal(w.sent.length, before + 2);
  assert.match(w.last().text, /Διαθέσιμο στο HeroSMS!\nAny other – Greece – 1 day/);
});

test("όριο ⚠️ ανά διάρκεια: κουμπί, εντολή /warn, «όχι»", async () => {
  const w = world({ offer: [0.4, 50] });
  w.act20 = [0.25, 100];
  await w.press("w|0");
  await w.press("l|0");
  assert.match(w.last().text, /Όριο προειδοποίησης για 20 λεπτά \(τώρα: \$0\.50\)/);
  await w.type("abc");
  assert.match(w.last().text, /Γράψε μια τιμή/);
  await w.type("0,20");
  assert.match(w.last().text, /✅ 20 λεπτά · ⚠️ πάνω από \$0\.20/);
  assert.equal(await w.storage.get("ask"), undefined);
  const before = w.sent.length;
  await w.bot.cron();
  const [m20, m7] = w.sent.slice(before);
  assert.match(m20.text, /^⚠️⚠️ ΠΡΟΣΟΧΗ: ΑΚΡΙΒΗ ΤΙΜΗ – \$0\.25 ανά αριθμό \(πάνω από \$0\.20\)/);
  assert.doesNotMatch(m7.text, /ΠΡΟΣΟΧΗ/, "7 ημέρες $0.40 < $0.50");
  assert.match(m7.text, /20 λεπτά — 100 αριθμοί · \$0\.25 ⚠️\n• 7 ημέρες — 50 αριθμοί · \$0\.4\n/);
  assert.match(m7.text, /⚠️ = τιμή πάνω από το όριό σου \(\$0\.20\)/);
  // Με εντολή.
  await w.type("/warn 7 0.30");
  assert.match(w.last().text, /✅ 7 ημέρες · ⚠️ πάνω από \$0\.30/);
  await w.press(`b|${KEY}|5`);
  assert.match(w.last().text, /^⚠️⚠️ ΠΡΟΣΟΧΗ.*πάνω από \$0\.30/, "και στην επιβεβαίωση αγοράς");
  await w.type("/warn 7 όχι");
  assert.match(w.last().text, /✅ 7 ημέρες · χωρίς ⚠️/);
  w.offer = [5, 50]; await w.bot.cron();
  assert.doesNotMatch(w.last().text, /ΠΡΟΣΟΧΗ/, "χωρίς προειδοποίηση ακόμα και στα $5");
  await w.type("/warn όλα 0.5");
  assert.equal((w.last().text.match(/πάνω από \$0\.50/g) || []).length, 6);
  await w.type("/warn 5 0.5");
  assert.match(w.last().text, /Γράψε π\.χ\./, "5 ημέρες δεν υπάρχει");
  await w.type("/warn");
  assert.match(w.last().text, /^🔔 Ειδοποιήσεις/);
  assert.equal(w.bought, 0);
});

test("parseDuration / parseLimit", () => {
  assert.equal(parseDuration("20λ"), 0);
  assert.equal(parseDuration("20"), 0);
  assert.equal(parseDuration("20m"), 0);
  assert.equal(parseDuration("1"), 24);
  assert.equal(parseDuration("3d"), 72);
  assert.equal(parseDuration("7ημέρες"), 168);
  assert.equal(parseDuration("30"), 720);
  assert.equal(parseDuration("όλα"), "all");
  assert.equal(parseDuration("x"), null);
  assert.deepEqual(parseLimit("0.5"), { value: 0.5 });
  assert.deepEqual(parseLimit("$0,60"), { value: 0.6 });
  assert.deepEqual(parseLimit("όχι"), { value: "off" });
  assert.deepEqual(parseLimit("0"), { value: "off" });
  assert.ok(parseLimit("-1").error);
  assert.ok(parseLimit("").error);
});

test("αγορά 5: επιβεβαίωση, αγορά, ερώτηση για τους υπόλοιπους", async () => {
  const w = world();
  await w.press(`b|${KEY}|5`);
  assert.equal(w.bought, 0);
  assert.match(w.last().text, /Αγορά 5 αριθμών/);
  assert.match(w.last().text, /σύνολο ~\$0\.65/);
  assert.deepEqual(w.buttons(w.last()), [`c|${KEY}|5|0.13`, "x"]);
  assert.match(w.last().text, /🛡️ Αν η τιμή ανέβει πάνω από \$0\.13, η αγορά σταματά και σε ρωτά/);
  await w.press(`c|${KEY}|5|0.13`);
  assert.equal(w.bought, 0, "η αγορά γίνεται στο alarm");
  assert.match(w.edits.at(-1).text, /σε εξέλιξη… 0\/5/);
  await w.runAlarms();
  assert.equal(w.bought, 5);
  assert.match(w.edits.at(-1).text, /Αγοράστηκαν 5\/5/);
  assert.match(w.edits.at(-1).text, /Κόστος: \$0\.65/);
  assert.equal((w.sent.at(-2).text.match(/\+3069/g) || []).length, 5);
  assert.match(w.last().text, /Απομένουν 295/);
  assert.equal(await w.storage.get("job"), undefined);
});

test("μεγάλη αγορά σε παρτίδες των 20", async () => {
  const w = world({ balance: 100 });
  await w.press(`c|${KEY}|48`);
  await w.bot.alarm(); w.alarms.shift();
  assert.equal(w.bought, 20);
  assert.match(w.edits.at(-1).text, /20\/48/);
  assert.equal(w.alarms.length, 1, "προγραμματίζει την επόμενη παρτίδα");
  await w.runAlarms();
  assert.equal(w.bought, 48);
  assert.match(w.edits.at(-1).text, /Αγοράστηκαν 48\/48/);
});

test("αν κοπεί στη μέση, δεν ξαναγοράζει όσα ήδη πήρε", async () => {
  const w = world();
  await w.press(`c|${KEY}|30`);
  const realPut = w.storage.put;
  let puts = 0;
  w.storage.put = async (k, v) => { if (k === "job" && ++puts === 6) throw new Error("crash"); return realPut(k, v); };
  await assert.rejects(w.bot.alarm());        // κόπηκε μετά από 6 αγορές (η 6η δεν αποθηκεύτηκε)
  w.storage.put = realPut;
  await w.bot.alarm(); await w.runAlarms();     // το Cloudflare ξανατρέχει το alarm
  const job = w.edits.at(-1).text;
  assert.match(job, /Αγοράστηκαν 30\/30/);
  assert.ok(w.bought <= 31, `το πολύ 1 επιπλέον αγορά λόγω της διακοπής (έγιναν ${w.bought})`);
});

test("«Όλους» περιορίζεται από υπόλοιπο και MAX_BUY", async () => {
  let w = world({ balance: 1.0 });
  await w.press(`b|${KEY}|all`);
  assert.match(w.last().text, /Αγορά 7 αριθμών/);
  assert.match(w.last().text, /φτάνει για 7/);
  w = world({ env: { MAX_BUY: "20" } });
  await w.press(`b|${KEY}|all`);
  assert.match(w.last().text, /Αγορά 20 αριθμών/);
  w = world({ balance: 0.05 });
  await w.press(`b|${KEY}|all`);
  assert.match(w.last().text, /Δεν φτάνει το υπόλοιπο/);
});

test("Άλλος αριθμός: ρωτάει, δέχεται μόνο αριθμό", async () => {
  const w = world();
  await w.press(`a|${KEY}`);
  assert.match(w.last().text, /Πόσους/);
  assert.equal(w.last().reply_markup.force_reply, true);
  await w.type("abc");
  assert.match(w.last().text, /μόνο έναν αριθμό/);
  await w.type("3");
  assert.match(w.last().text, /Αγορά 3 αριθμών/);
  await w.type("4");
  assert.match(w.last().text, /Αγορά 3 αριθμών/, "αριθμός αργότερα αγνοείται");
});

test("εξαντλούνται στη μέση", async () => {
  const w = world({ failAfter: 2 });
  await w.press(`c|${KEY}|5`);
  await w.runAlarms();
  assert.equal(w.bought, 2);
  assert.match(w.edits.at(-1).text, /2\/5/);
  assert.match(w.edits.at(-1).text, /NO_NUMBERS/);
});

test("ασφάλεια: λήξη, ξένο chat, διπλό update, αγορά σε εξέλιξη", async () => {
  let w = world();
  await w.press(`c|${KEY}|5`, { age: 400 });
  await w.runAlarms();
  assert.equal(w.bought, 0);
  assert.match(w.edits.at(-1).text, /έληξε/);

  w = world();
  await w.press(`c|${KEY}|5`, { chat: 777 });
  await w.type("🔍 Έλεγχος τώρα", 777);
  await w.runAlarms();
  assert.equal(w.bought, 0);
  assert.equal(w.sent.length + w.edits.length, 0);

  w = world();
  const upd = { update_id: 5, callback_query: { id: "q", data: `c|${KEY}|2`, message: { message_id: 1, chat: { id: 555 }, date: w.clock / 1000 } } };
  await w.bot.handleUpdate(upd);
  await w.bot.handleUpdate(upd); // το Telegram το ξαναστέλνει
  await w.runAlarms();
  assert.equal(w.bought, 2, "δεν αγοράζει δύο φορές");

  w = world();
  await w.press(`c|${KEY}|5`);
  await w.press(`c|${KEY}|5`);
  assert.match(w.last().text, /ήδη αγορά σε εξέλιξη/);
  await w.runAlarms();
  assert.equal(w.bought, 5);
});

test("demo: εικονικές αγορές", async () => {
  const w = world({ offer: null });
  await w.type("/demo");
  assert.match(w.last().text, /DEMO/);
  assert.ok(w.buttons(w.last()).every(d => d.endsWith("|d")));
  await w.press(`b|${KEY}|all|d`);
  assert.match(w.last().text, /DEMO – η αγορά θα είναι εικονική/);
  await w.press(`c|${KEY}|10|d`);
  await w.runAlarms();
  assert.equal(w.bought, 0);
  assert.match(w.edits.at(-1).text, /DEMO – καμία πραγματική αγορά/);
  assert.match(w.edits.at(-1).text, /10\/10/);
  assert.match(w.last().text, /Απομένουν 290/);
});

test("Έλεγχος τώρα, /start, /balance", async () => {
  let w = world();
  await w.type(CHECK_TEXT);
  assert.match(w.last().text, /🟢 Διαθέσιμοι τώρα\n• 7 ημέρες — 300 αριθμοί/);
  await w.bot.cron();
  assert.equal(w.sent.length, 1, "ο αυτόματος έλεγχος δεν επαναλαμβάνει");
  w = world({ offer: null });
  await w.type("/check");
  assert.match(w.last().text, /🔴 Κανένας διαθέσιμος αριθμός τώρα/);
  const before = w.sent.length;
  await w.type("/start");
  assert.deepEqual(w.sent[before].reply_markup, { remove_keyboard: true }, "σβήνει το παλιό πληκτρολόγιο");
  assert.match(w.last().text, /^🤖 HeroSMS/, "και μετά το μενού");
  await w.type("/balance");
  assert.match(w.last().text, /\$16\.09/);
});

test("μενού: λίγα κουμπιά, όλα μέσα από υπομενού, πλοήγηση στο ίδιο μήνυμα", async () => {
  const w = world({ offer: [0.4, 50] });
  makeActs(w, 3);
  await w.type("/menu");
  const m = w.last();
  assert.match(m.text, /^🤖 HeroSMS – Any other – Greece\n\n💰 Υπόλοιπο: \$16\.09\n🔔 Ειδοποίηση για: 7 ημέρες\n\nΤι θέλεις να κάνεις;$/);
  assert.deepEqual(w.buttons(m), ["o", "n", "al", "hi", "h"]);
  // Οι αριθμοί μου: ίδιο μήνυμα.
  await w.press("n");
  const nm = w.edits.at(-1);
  assert.match(nm.text, /^📱 Οι αριθμοί μου/);
  assert.deepEqual(w.buttons(nm), ["r|list", "r|clean", "r|scan", "fc", "m"]);
  // Complete χωρίς λίστα: ζητά πρώτα λίστα.
  await w.press("fc");
  assert.match(w.last().text, /δες πρώτα τη λίστα/);
  assert.deepEqual(w.buttons(w.last()), ["r|list", "r|clean"]);
  // Καθαρή λίστα από κουμπί.
  await w.press("r|clean");
  await w.runAlarms();
  assert.equal(w.last().text, "6900000000\n6900000001\n6900000002");
  // Complete από κουμπί -> γράφεις θέσεις -> ίδια σύνοψη και κωδικός με το /complete.
  await w.press("fc");
  assert.match(w.last().text, /Γράψε τις θέσεις από τη λίστα .* \(3 αριθμοί\)/);
  assert.deepEqual(w.last().reply_markup, { force_reply: true });
  await w.type("2-3");
  const summary = w.sent.filter(x => /COMPLETE ACTIVATION/.test(x.text)).at(-1);
  assert.match(summary.text, /Σύνολο: 2 αριθμοί/);
  assert.match(summary.text, /Πρώτος: #2 6900000001/);
  assert.match(w.last().text, /\/confirm \d{4}/);
  assert.deepEqual(w.finished, [], "τίποτα χωρίς τον κωδικό");
  await w.press("xf");
  // Λάθος γραφή θέσεων: απορρίπτεται, χωρίς αλλαγή.
  await w.press("fc");
  await w.type("1 2");
  assert.match(w.last().text, /Μη έγκυρη μορφή/);
  // Πίσω στο μενού, βοήθεια, SMS.
  await w.press("m");
  assert.match(w.edits.at(-1).text, /^🤖 HeroSMS/);
  await w.press("h");
  assert.match(w.last().text, /^❓ Βοήθεια[\s\S]*μόνο 4 εντολές/);
  await w.press("r|scan");
  await w.runAlarms();
  assert.match(w.last().text, /PREDICT2WIN/);
  await w.press("r|bogus");
  assert.equal(w.bought, 0);
});

test("20 λεπτά: αγορά με επιβεβαίωση και live SMS στο Telegram", async () => {
  const w = world({ offer: null });
  w.act20 = [0.15, 100];
  await w.type("/check");
  await w.press("p|ot:129:");
  assert.match(w.last().text, /🛒 Any other – Greece – 20 mins\nΔιαθέσιμοι: 100 αριθμοί · \$0\.15/);
  await w.press("b|ot:129:|5");
  assert.match(w.last().text, /Αγορά 5 αριθμών\nAny other – Greece – 20 mins\nΤιμή: ~\$0\.15 \/ αριθμό → σύνολο ~\$0\.75/);
  await w.press("x");
  await w.press("a|ot:129:");
  await w.type("2");
  assert.match(w.last().text, /Αγορά 2 αριθμών/);
  assert.equal(w.bought, 0, "καμία αγορά πριν την επιβεβαίωση");
  await w.press("c|ot:129:|2");
  await w.runAlarms();
  assert.equal(w.bought, 2);
  assert.equal(w.v2, 2, "αγορά με getNumberV2");
  assert.equal(w.rentDurations, undefined, "όχι ενοικίαση");
  const liveMsg = w.sent.find(x => /^📲 Live/.test(x.text));
  assert.ok(liveMsg, "ξεκίνησε live αναμονή");
  let live = w.edits.filter(e => e.message_id === w.sent.indexOf(liveMsg) + 1).at(-1);
  assert.match(live.text, /αναμονή SMS \(2\/2 ανοιχτοί\)[\s\S]*1\. 6911111111 — ⏳ περιμένει…\n2\. 6911111112 — ⏳ περιμένει…/);
  assert.deepEqual(w.buttons(live), [`ls|${w.sent.indexOf(liveMsg) + 1}`]);
  // Έρχεται SMS στον πρώτο: νέο μήνυμα + ενημέρωση του live.
  w.otps["5001"] = [{ id: "s1", smsCode: "482913", smsText: "Your PREDICT2WIN code is 482913", receivedAt: new Date(w.clock + 3000).toISOString(), phoneFrom: "PREDICT2WIN" }];
  const n0 = w.sent.length;
  await w.tick(5000);
  assert.equal(w.sent.length, n0 + 1);
  assert.match(w.last().text, /^📩 SMS στο 6911111111\n🔑 Κωδικός: 482913\nαπό: PREDICT2WIN · .*\n\nYour PREDICT2WIN code is 482913$/);
  live = w.edits.at(-1);
  assert.match(live.text, /1\. 6911111111 — ✅ 482913 · ⏳\n2\. 6911111112 — ⏳ περιμένει…/);
  // Ίδιο SMS ξανά: δεν ξαναστέλνεται.
  await w.tick(5000);
  assert.equal(w.sent.length, n0 + 1);
  // Δεύτερο SMS στον ίδιο αριθμό: έρχεται κι αυτό.
  w.otps["5001"].push({ id: "s2", smsCode: "777111", smsText: "code 777111", receivedAt: new Date(w.clock).toISOString(), phoneFrom: "X" });
  await w.tick(5000);
  assert.match(w.last().text, /🔑 Κωδικός: 777111/);
  // Λήγουν: τέλος αναμονής, χωρίς άλλο ρώτημα.
  await w.tick(21 * 60_000);
  live = w.edits.at(-1);
  assert.match(live.text, /^📲 Τέλος αναμονής SMS \(1\/2 έλαβαν\)[\s\S]*1\. 6911111111 — ✅ 482913, 777111\n2\. 6911111112 — ⌛ έληξε/);
  assert.equal(live.reply_markup, undefined);
  assert.equal(await w.storage.get("live"), undefined);
  const calls = w.otpCalls;
  await w.tick(60_000);
  assert.equal(w.otpCalls, calls, "σταμάτησε να ρωτά");
});

test("live: «Σταμάτα», αριθμός που τελείωσε, και μαζί με άλλη δουλειά", async () => {
  const w = world({ offer: null });
  w.act20 = [0.15, 100];
  await w.press("b|ot:129:|3");
  await w.press("c|ot:129:|3");
  await w.runAlarms();
  const live0 = await w.storage.get("live");
  assert.equal(live0.items.length, 3);
  // Ο τρίτος τελείωσε στο HeroSMS (404).
  w.otpGone = ["5003"];
  await w.tick(5000);
  assert.match(w.edits.at(-1).text, /3\. 6911111113 — 🔚 τελείωσε/);
  // Στο μενού φαίνεται ότι υπάρχει live.
  await w.type("/menu");
  assert.match(w.last().text, /📲 Live: 2 αριθμοί 20 λεπτών περιμένουν SMS/);
  // Μια λίστα ενώ τρέχει το live: γίνονται και τα δύο.
  makeActs(w, 2);
  w.acts.push({ id: 5001, phone: 306911111111, subtype: 1, createdAt: new Date(w.clock - 60_000).toISOString(),
    expiredAt: new Date(w.clock + 600_000).toISOString(), otpLast: null, otpTotalCount: 0 });
  await w.type("/list");
  await w.runAlarms();
  assert.match(w.last().text, /Ενεργοί αριθμοί: 2[\s\S]*\(\+1 αριθμοί 20 λεπτών δεν μπαίνουν στη λίστα\)/);
  // Σταμάτα: μόνο το bot σταματά να ρωτά (ποτέ ακύρωση στο HeroSMS).
  const batch = Object.keys((await w.storage.get("live")).batches)[0];
  await w.press(`ls|${batch}`);
  assert.match(w.edits.at(-1).text, /— ⏹ σταμάτησε η αναμονή/);
  assert.equal(await w.storage.get("live"), undefined);
});

test("σφάλματα HeroSMS: μία ειδοποίηση όταν χαλάσει, μία όταν διορθωθεί", async () => {
  const w = world({ heroDown: true });
  for (let i = 0; i < 8; i++) await w.bot.cron();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /αποτυγχάνει/);
  assert.match(w.sent[0].text, /HTTP_403 \(σελίδα HTML/);
  w.heroDown = false; w.offer = null;
  await w.bot.cron();
  assert.match(w.last().text, /λειτουργεί ξανά/);
  await w.bot.cron();
  assert.equal(w.sent.length, 2);
});

// ------------------------------------------------------------ /list και /scan

/** n ενεργοί αριθμοί, ο πρώτος ο νεότερος (όπως τους δίνει το API). */
function makeActs(w, n) {
  const base = Date.UTC(2026, 9, 21, 18, 0, 0);
  w.clock = Date.UTC(2026, 9, 21, 19, 0, 0);
  for (let i = 0; i < n; i++) {
    const created = new Date(base - i * 60_000);
    w.acts.push({ id: 1000 + n - i, status: 4, phone: 306900000000 + i, service: "ot", country: 129,
      createdAt: created.toISOString(), expiredAt: new Date(created.getTime() + 7 * 86400_000).toISOString(),
      otpLast: null, otpTotalCount: 0 });
  }
}
const sms = (from, text, at, code = null) => ({ id: "s" + Math.random(), phoneFrom: from, smsText: text, smsCode: code, receivedAt: at, type: "sms", service: "ot" });

test("/list: όλες οι σελίδες, νεότερος → παλαιότερος, χωρίς ληγμένους", async () => {
  const w = world();
  w.clock = Date.UTC(2026, 9, 21, 19, 0, 0);
  makeActs(w, 60);
  w.acts[5].expiredAt = "2026-10-20T00:00:00.000000Z"; // ληγμένος
  w.acts[2].otpTotalCount = 2;
  await w.type("/list");
  assert.match(w.sent[0].text, /Διαβάζω/);
  await w.runAlarms();
  const out = w.sent.slice(1).map(m => m.text).join("\n");
  assert.match(out, /Ενεργοί αριθμοί: 59/);
  const phones = [...out.matchAll(/\+(\d+)/g)].map(m => m[1]);
  assert.equal(phones.length, 59);
  assert.equal(phones[0], "306900000000", "πρώτος ο νεότερος");
  assert.equal(phones.at(-1), "306900000059", "τελευταίος ο παλαιότερος");
  assert.ok(!phones.includes("306900000005"), "χωρίς τον ληγμένο");
  assert.match(out, /\+306900000002 · 21\/10 20:58 → 28\/10 19:58 · 📩 2/, "ώρα Ελλάδας (UTC+3, χειμερινή UTC+2 μετά τις 25/10)");
  assert.equal(await w.storage.get("report"), undefined);
});

test("/list: πολλοί αριθμοί -> πολλά βήματα και πολλά μηνύματα", async () => {
  const w = world();
  w.clock = Date.UTC(2026, 9, 21, 19, 0, 0);
  makeActs(w, 1000); // 40 σελίδες > 35 κλήσεις ανά βήμα
  await w.type("/list");
  await w.bot.alarm(); w.alarms.shift();
  assert.equal(w.v1calls, 35, "σταματά στο όριο ανά βήμα");
  await w.runAlarms();
  assert.equal(w.v1calls, 40);
  const msgs = w.sent.slice(1);
  assert.ok(msgs.length > 5 && msgs.every(m => m.text.length <= 4096), "χωρίζεται σε μηνύματα ≤ 4096");
  assert.equal([...msgs.map(m => m.text).join("\n").matchAll(/\+\d+/g)].length, 1000);
});

test("/scan: βρίσκει PREDICT2WIN σε τελευταίο SMS και σε παλαιότερα", async () => {
  const w = world();
  w.clock = Date.UTC(2026, 9, 21, 19, 0, 0);
  makeActs(w, 30);
  const set = (i, last, all) => { w.acts[i].otpLast = last; w.acts[i].otpTotalCount = all ? all.length : 1; if (all) w.otps[w.acts[i].id] = all; };
  set(1, sms("PREDICT2WIN", "Your code 1111", "2026-10-21T18:10:00Z", "1111"));
  set(3, sms("Frog", "frog msg", "2026-10-21T18:20:00Z"));
  set(4, sms("Frog", "frog", "2026-10-21T18:30:00Z"),            // τελευταίο Frog, παλαιότερο PREDICT2WIN
    [sms("Predict2Win", "Welcome to Predict2Win", "2026-10-21T18:25:00Z"), sms("Frog", "frog", "2026-10-21T18:30:00Z")]);
  set(7, sms("NOVA", "x", "2026-10-21T18:05:00Z"));
  set(8, sms("PREDICT2WIN", "code 2222", "2026-10-21T18:40:00Z", "2222"),
    [sms("PREDICT2WIN", "code 0000", "2026-10-21T18:01:00Z", "0000"), sms("PREDICT2WIN", "code 2222", "2026-10-21T18:40:00Z", "2222")]);
  await w.type("/scan");
  assert.match(w.sent[0].text, /Σαρώνω.*PREDICT2WIN/);
  await w.runAlarms();
  const out = w.last().text;
  assert.match(out, /SMS από «PREDICT2WIN»: 3 αριθμοί/);
  assert.match(out, /5 με SMS/);
  const order = [...out.matchAll(/\+(\d+)/g)].map(m => m[1]);
  assert.deepEqual(order, ["306900000008", "306900000004", "306900000001"], "νεότερο SMS πρώτα");
  assert.match(out, /\+306900000008 · 2 SMS\n🕒 21\/10 21:40\n🔑 Κωδικός: 2222\ncode 2222\n\n🕒 21\/10 21:01\n🔑 Κωδικός: 0000\ncode 0000/,
    "όλα τα SMS του αποστολέα, ολόκληρα, νεότερο πρώτο");
  assert.match(out, /\+306900000004\n🕒 21\/10 21:25\nWelcome to Predict2Win/);
  assert.ok(!/frog/.test(out), "όχι μηνύματα άλλων αποστολέων");
  assert.equal(w.v1calls, 2 + 2, "2 σελίδες + 2 αριθμοί με πολλά SMS");
});

test("/scan: άλλος αποστολέας και κανένα αποτέλεσμα", async () => {
  const w = world();
  makeActs(w, 3);
  w.acts[0].otpLast = sms("Frog", "hi", "2026-10-21T18:10:00Z"); w.acts[0].otpTotalCount = 1;
  await w.type("/scan frog");
  await w.runAlarms();
  assert.match(w.last().text, /«frog»: 1 αριθμοί/);
  await w.type("/scan");
  await w.runAlarms();
  assert.match(w.last().text, /Κανένας αριθμός δεν έχει λάβει SMS από «PREDICT2WIN»/);
});

test("/list και /scan: σφάλμα, διπλή εντολή, συνύπαρξη με αγορά", async () => {
  let w = world({ heroDown: true });
  makeActs(w, 3);
  const realFetch = w.fetch;
  w.bot.fetch = async (url, init) => url.includes("/api/v1") ? { ok: false, status: 403, text: async () => "<html>" } : realFetch(url, init);
  await w.type("/list");
  await w.runAlarms();
  assert.match(w.last().text, /Σφάλμα στο \/list: HTTP_403/);
  assert.equal(await w.storage.get("report"), undefined);

  w = world();
  makeActs(w, 3);
  await w.type("/list");
  await w.type("/scan");
  assert.match(w.last().text, /ήδη λίστα\/σάρωση/);

  w = world();
  makeActs(w, 3);
  await w.press(`c|${KEY}|5`);
  await w.type("/list");
  await w.runAlarms();
  assert.equal(w.bought, 5);
  assert.ok(w.sent.some(m => /Ενεργοί αριθμοί: 3/.test(m.text)));
  assert.equal(await w.storage.get("job"), undefined);
  assert.equal(await w.storage.get("report"), undefined);
});

test("Καθαρή λίστα: μόνο 69xxxxxxxx, νεότερος → παλαιότερος, χωρίς τίποτα άλλο", async () => {
  const w = world();
  makeActs(w, 600); // > 1 μήνυμα
  w.acts[3].expiredAt = "2026-10-20T00:00:00.000000Z";
  const s0 = w.sent.length;
  await w.type("/start");
  assert.deepEqual(w.sent[s0].reply_markup, { remove_keyboard: true }, "σβήνει το παλιό πληκτρολόγιο κάτω από το πεδίο γραφής");
  const before = w.sent.length;
  await w.type(CLEAN_TEXT);
  assert.equal(w.sent.length, before, "κανένα μήνυμα «περίμενε»");
  await w.runAlarms();
  const msgs = w.sent.slice(before).map(m => m.text);
  assert.ok(msgs.length >= 2 && msgs.every(m => m.length <= 4096));
  const lines = msgs.join("\n").split("\n");
  assert.equal(lines.length, 599);
  assert.ok(lines.every(l => /^69\d{8}$/.test(l)), "μόνο αριθμοί 69xxxxxxxx");
  assert.equal(lines[0], "6900000000");
  assert.equal(lines.at(-1), "6900000599");
  assert.ok(!lines.includes("6900000003"), "χωρίς τον ληγμένο");
  await w.type("/clean");
  await w.runAlarms();
  assert.equal(w.last().text.split("\n").at(-1), "6900000599");
});

// ------------------------------------------------------------ /complete

import { parsePositions } from "../src/bot.js";

/** /list -> snapshot. Επιστρέφει τον κωδικό του /complete. */
async function listThenComplete(w, spec) {
  await w.type("/clean");
  await w.runAlarms();
  await w.type(`/complete ${spec}`);
  const p = await w.storage.get("finPending");
  return p?.code;
}
const idAt = (w, pos) => String(w.acts[pos - 1].id); // θέση στη λίστα (1 = νεότερος)

test("parsePositions: αυστηρή μορφή", () => {
  assert.deepEqual(parsePositions("350-400", 500).positions.length, 51);
  assert.deepEqual(parsePositions("1-3,7, 10-12", 20).positions, [1, 2, 3, 7, 10, 11, 12]);
  assert.deepEqual(parsePositions("5,5,4-6", 9).positions, [4, 5, 6]);
  assert.deepEqual(parsePositions("350–400", 500).positions.length, 51, "δέχεται και en dash");
  assert.deepEqual(parsePositions(" 350 - 400 , 410 ", 500).positions.length, 52, "κενά γύρω από - και ,");
  for (const bad of ["", "abc", "350-", "-5", "1-2-3", "5;6", "1.5", "350 400", "1 2", "1-3 7", "0", "0-3"]) {
    assert.ok(parsePositions(bad, 500).error, `απορρίπτεται: «${bad}»`);
  }
  assert.match(parsePositions("400-350", 500).error, /μεγαλύτερη/);
  assert.match(parsePositions("490-501", 500).error, /501 δεν υπάρχει/);
});

test("/complete 350-400: σύνοψη, κωδικός, ολοκληρώνει ακριβώς τις 51 θέσεις", async () => {
  const w = world();
  makeActs(w, 500);
  const code = await listThenComplete(w, "350-400");
  assert.ok(code >= 1000 && code <= 9999);
  assert.equal(w.finished.length, 0, "τίποτα πριν την επιβεβαίωση");
  const summary = w.sent.filter(m => /COMPLETE ACTIVATION/.test(m.text)).map(m => m.text).join("\n");
  assert.match(summary, /ΜΗ ΑΝΑΣΤΡΕΨΙΜΟ/);
  assert.match(summary, /Σύνολο: 51 αριθμοί/);
  assert.match(summary, /Πρώτος: #350 6900000349/);
  assert.match(summary, /Τελευταίος: #400 6900000399/);
  const all = w.sent.map(m => m.text).join("\n");
  assert.equal([...all.matchAll(/^#\d+ 69/gm)].length, 51, "όλοι οι 51 στη λίστα");
  assert.match(w.last().text, new RegExp(`/confirm ${code}`));
  assert.deepEqual(w.buttons(w.last()), ["xf"]);
  await w.type(`/confirm ${code}`);
  await w.runAlarms();
  const expected = Array.from({ length: 51 }, (_, i) => idAt(w, 350 + i));
  assert.deepEqual(w.finished, expected, "ακριβώς οι θέσεις 350..400, μία φορά η καθεμία");
  assert.match(w.edits.at(-1).text, /✅ Complete activation: 51\/51/);
  assert.equal(await w.storage.get("fin"), undefined);
  assert.equal(await w.storage.get("snapshot"), undefined, "χρειάζεται νέο /list");
  await w.type(`/confirm ${code}`);
  assert.match(w.last().text, /Δεν υπάρχει εκκρεμές/);
  await w.type("/complete 1-2");
  assert.match(w.last().text, /Γράψε πρώτα \/list/);
  await w.runAlarms();
  assert.equal(w.finished.length, 51, "τίποτα παραπάνω");
});

test("/complete: νέα αγορά μετά το /list δεν μετακινεί τις θέσεις", async () => {
  const w = world();
  makeActs(w, 20);
  await w.type("/list"); await w.runAlarms();
  const want = [idAt(w, 3), idAt(w, 4)];
  w.acts.unshift({ ...w.acts[0], id: 99999, phone: 306999999999, createdAt: "2026-10-21T18:59:00.000Z" }); // νέος, πρώτος πλέον
  await w.type("/complete 3-4");
  const { code } = await w.storage.get("finPending");
  await w.type(`/confirm ${code}`);
  await w.runAlarms();
  assert.deepEqual(w.finished, want);
});

test("/complete: λάθος/ληγμένος κωδικός, ακύρωση, παλιά λίστα, θέσεις εκτός, ξένο chat", async () => {
  let w = world(); makeActs(w, 10);
  let code = await listThenComplete(w, "1-3");
  await w.type(`/confirm ${code === 9999 ? 1000 : code + 1}`);
  assert.match(w.last().text, /Λάθος κωδικός/);
  await w.type(`/confirm ${code}`);
  assert.match(w.last().text, /Δεν υπάρχει εκκρεμές/, "μετά από λάθος κωδικό ακυρώνεται");
  await w.runAlarms();
  assert.equal(w.finished.length, 0);

  w = world(); makeActs(w, 10);
  code = await listThenComplete(w, "1-3");
  w.clock += 6 * 60_000;
  await w.type(`/confirm ${code}`);
  assert.match(w.last().text, /έληξε/);
  await w.runAlarms();
  assert.equal(w.finished.length, 0);

  w = world(); makeActs(w, 10);
  code = await listThenComplete(w, "1-3");
  await w.press("xf");
  assert.match(w.edits.at(-1).text, /Ακυρώθηκε/);
  await w.type(`/confirm ${code}`);
  await w.runAlarms();
  assert.equal(w.finished.length, 0);

  w = world(); makeActs(w, 10);
  await w.type("/complete 1-3");
  assert.match(w.last().text, /Γράψε πρώτα \/list/, "χωρίς λίστα");
  await w.type("/list"); await w.runAlarms();
  w.clock += 61 * 60_000;
  await w.type("/complete 1-3");
  assert.match(w.last().text, /Γράψε πρώτα \/list/, "παλιά λίστα");

  w = world(); makeActs(w, 10);
  await w.type("/list"); await w.runAlarms();
  await w.type("/complete 5-11");
  assert.match(w.last().text, /11 δεν υπάρχει/);
  await w.type("/complete 350 400");
  assert.match(w.last().text, /Μη έγκυρη μορφή/);
  await w.type("/complete");
  assert.match(w.last().text, /Γράψε τις θέσεις/);
  assert.equal(await w.storage.get("finPending"), undefined);

  w = world(); makeActs(w, 10);
  code = await listThenComplete(w, "1-3");
  await w.type(`/confirm ${code}`, 777); // ξένο chat
  await w.runAlarms();
  assert.equal(w.finished.length, 0);
});

test("/complete: σφάλμα ενός αριθμού -> συνεχίζει, γενικό σφάλμα -> σταματά", async () => {
  let w = world(); makeActs(w, 10);
  w.finishErr[idAt(w, 2)] = { status: 409, title: "NEW_OTP_RECEIVED" };
  let code = await listThenComplete(w, "1-4");
  await w.type(`/confirm ${code}`);
  await w.runAlarms();
  assert.deepEqual(w.finished, [idAt(w, 1), idAt(w, 3), idAt(w, 4)]);
  assert.match(w.edits.at(-1).text, /3\/4 ολοκληρώθηκαν/);
  assert.match(w.last().text, /❌ #2 6900000001 – NEW_OTP_RECEIVED/);

  w = world(); makeActs(w, 10);
  code = await listThenComplete(w, "1-5");
  await w.type(`/confirm ${code}`);
  const realFinished = w.finished;
  w.bot.fetch = async (url, init) => {
    if (url.includes("/finish") && realFinished.length === 2) return { ok: false, status: 503, text: async () => "<html>down</html>" };
    return w.fetch(url, init);
  };
  await w.runAlarms();
  assert.equal(w.finished.length, 2);
  assert.match(w.edits.at(-1).text, /2\/5 ολοκληρώθηκαν/);
  assert.match(w.edits.at(-1).text, /Σταμάτησε: HTTP_503/);
  assert.match(w.last().text, /⏸ #3 .* δεν έγινε/);
});

test("/complete: πολλοί αριθμοί σε βήματα, διπλό update δεν ξανατρέχει", async () => {
  const w = world(); makeActs(w, 120);
  await w.type("/list"); await w.runAlarms();
  await w.type("/complete 1-100");
  const { code } = await w.storage.get("finPending");
  const upd = { update_id: 777, message: { chat: { id: 555 }, text: `/confirm ${code}` } };
  await w.bot.handleUpdate(upd);
  await w.bot.handleUpdate(upd);
  await w.bot.alarm(); w.alarms.shift();
  assert.equal(w.finished.length, 35, "όριο ανά βήμα");
  await w.runAlarms();
  assert.equal(w.finished.length, 100);
  assert.equal(new Set(w.finished).size, 100, "καμία διπλή ολοκλήρωση");
});


test("/scan: ολόκληρο μεγάλο μήνυμα, με αλλαγές γραμμής και χωρίς HTML entities", async () => {
  const w = world();
  makeActs(w, 2);
  const long = "ΣYΓXAPHTHPIA! &#10;EIΣAI ENAΣ AΠO TOYΣ MEΓAΛOYΣ NIKHTEΣ TOY ΠPOBΛEΠEIΣ &#38; KEPΔIZEIΣ AΠO TO ΠAME ΣTOIXHMA KAI KEPΔIΣEΣ 1 Public Voucher AΞIAΣ 50€! &#10;EΠIKOINΩNHΣE ME TO TMHMA ΔΩPΩN THΣ ALLWYN ΣTO 210 9525255, KAΘHMEPINA 11:00 ME 15:00, EΩΣ 23/10/2026.";
  w.acts[0].otpLast = { ...sms("PREDICT2WIN", null, "2026-10-21T11:30:00Z"), smsCode: long }; // όπως το HeroSMS: όλο το μήνυμα στο code
  w.acts[0].otpTotalCount = 1;
  await w.type("/scan");
  await w.runAlarms();
  const out = w.last().text;
  assert.ok(out.includes("ΣYΓXAPHTHPIA!\nEIΣAI ENAΣ"), "αλλαγή γραμμής αντί για &#10;");
  assert.ok(out.includes("ΠPOBΛEΠEIΣ & KEPΔIZEIΣ"), "& αντί για &#38;");
  assert.ok(out.includes("EΩΣ 23/10/2026."), "ολόκληρο, ως το τέλος");
  assert.ok(!out.includes("…") && !out.includes("&#"), "χωρίς κόψιμο και entities");
  assert.ok(!out.includes("🔑"), "όχι «κωδικός» όταν το code είναι όλο το μήνυμα");
});

// ------------------------------------------------------------ πολλοί πάροχοι

test("parseOffer: μορφές όλων των παρόχων", () => {
  assert.deepEqual(parseOffer({ 129: { ot: { cost: 0.15, count: 8229, physicalCount: 1 } } }, "ot", 129), [0.15, 8229]);
  assert.deepEqual(parseOffer({ ot: { cost: "49.00", count: 25000 } }, "ot", 129), [49, 25000]); // SMS-Man
  assert.deepEqual(parseOffer({ greece: { other: { a: { cost: 0.56, count: 5 }, b: { cost: 0.4, count: 0 }, c: { cost: 0.62, count: 10 } } } }, "ot", 129),
    [0.56, 15], "5sim: η φθηνότερη με αριθμούς, ποσότητα = άθροισμα");
  assert.deepEqual(parseOffer({ x: { cost: 0.3, count: 0 } }, "ot", 129), [0.3, 0], "χωρίς αριθμούς: τιμή, ποσότητα 0");
  assert.equal(parseOffer({}, "ot", 129), null);
  assert.equal(parseOffer({ 129: {} }, "ot", 129), null);
  assert.equal(parseOffer({ greece: { other: {} }, italy: { other: {} } }, "ot", 129), null, "ασαφές: πολλές χώρες");
  assert.equal(parseOffer("NO_NUMBERS", "ot", 129), null);
});

test("πάροχοι: /check ανά πάροχο, κουμπιά για όλους, ₽ με μετατροπή σε $", async () => {
  const w = world({ offer: [0.4, 50], providers: true });
  w.act20 = [0.15, 100];
  await w.type("/check");
  const m = w.last();
  assert.match(m.text, /🟢 Διαθέσιμοι τώρα\nHeroSMS\n• 20 λεπτά — 100 αριθμοί · \$0\.15\n• 7 ημέρες — 50 αριθμοί · \$0\.4\nSMS-Man\n• 20 λεπτά — 25000 αριθμοί · \$0\.61\d? ⚠️\n5sim\n• 20 λεπτά — 110 αριθμοί · \$0\.56 ⚠️/);
  assert.match(m.text, /⚪ Χωρίς αριθμούς: HeroSMS: 1 ημέρα, 3 ημέρες, 14 ημέρες, 30 ημέρες\n/);
  assert.match(m.text, /🔔 Ειδοποίηση για: HeroSMS · 7 ημέρες/);
  assert.deepEqual(w.buttons(m), ["p|ot:129:", "p|ot:129:168", "p|smsman/ot:129:", "p|fivesim/ot:129:", "o", "cmp", "m"]);
  assert.equal(w.provMocks.smsman.calls.filter(a => a !== "getPrices").length, 0, "μόνο ανάγνωση τιμών");
});

test("πάροχοι: 📈 Σύγκριση τιμών – φθηνότερος πρώτος σε κάθε κατηγορία", async () => {
  const w = world({ offer: [0.4, 50], providers: true });
  w.act20 = [0.15, 100];
  await w.type("/menu");
  assert.ok(w.buttons(w.last()).includes("cmp"), "κουμπί στο αρχικό μενού");
  await w.press("cmp");
  const c = w.edits.at(-1);
  assert.match(c.text, /^📈 Σύγκριση τιμών – Any other – Greece/);
  assert.match(c.text, /⏱ 20 λεπτά\n🥇 HeroSMS — \$0\.15 · 100 αριθμοί\n🥈 5sim — \$0\.56 · 110 αριθμοί ⚠️\n🥉 SMS-Man — \$0\.61\d? · 25000 αριθμοί ⚠️/);
  assert.doesNotMatch(c.text, /₽/, "όλα σε $");
  assert.match(c.text, /⏱ 7 ημέρες \(μόνο HeroSMS\)\n🥇 HeroSMS — \$0\.4 · 50 αριθμοί/);
  assert.match(c.text, /\n\n⚪ Χωρίς αριθμούς: 1 ημέρα, 3 ημέρες, 14 ημέρες, 30 ημέρες\n\n/);
  assert.doesNotMatch(c.text, /⏱ 1 ημέρα/);
  // Πάροχος που δεν απαντά: φαίνεται στην κατηγορία του.
  w.provMocks.smsman.down = true;
  await w.press("cmp");
  assert.match(w.edits.at(-1).text, /🥈 5sim[^\n]*\n⚠️ Δεν απάντησε: SMS-Man \(HTTP_403\)/);
  w.provMocks.smsman.down = false;
  assert.deepEqual(w.buttons(c), ["p|ot:129:", "p|ot:129:168", "cmp", "o", "m"]);
  // Φθηνότερο γίνεται το 5sim: αλλάζει η σειρά.
  w.provMocks.fivesim.cost = 0.1;
  await w.press("cmp");
  assert.match(w.edits.at(-1).text, /⏱ 20 λεπτά\n🥇 5sim — \$0\.1 · 110 αριθμοί\n🥈 HeroSMS/);
  assert.equal(w.buttons(w.edits.at(-1))[0], "p|fivesim/ot:129:");
  assert.equal(w.bought, 0);
});

test("πάροχοι: αγορά από SMS-Man (όριο 3 ανοιχτών) και live κωδικός με getStatus, ποτέ ακύρωση", async () => {
  const w = world({ offer: null, providers: true });
  const sm = w.provMocks.smsman;
  await w.press("p|smsman/ot:129:");
  assert.match(w.last().text, /^⚠️⚠️ ΠΡΟΣΟΧΗ: ΑΚΡΙΒΗ ΤΙΜΗ – \$0\.61\d? ανά αριθμό \(πάνω από \$0\.50\)/);
  assert.match(w.last().text, /🛒 SMS-Man · Any other – Greece – 20 mins\nΔιαθέσιμοι: 25000 αριθμοί · \$0\.61\d? ο καθένας/);
  await w.press("b|smsman/ot:129:|5");
  const prep = w.last().text;
  assert.match(prep, /Αγορά 3 αριθμών/);
  assert.match(prep, /Τιμή: ~\$0\.61\d? \/ αριθμό → σύνολο ~\$1\.84\nΤα ποσά του SMS-Man μετατρέπονται σε \$ με τη σημερινή ισοτιμία/);
  assert.match(prep, /Υπόλοιπο SMS-Man: \$11\.96\n/);
  assert.doesNotMatch(prep, /₽/);
  assert.match(prep, /Το SMS-Man επιτρέπει έως 3 ανοιχτούς αριθμούς/);
  assert.deepEqual(w.buttons(w.last()), ["c|smsman/ot:129:|3|49", "x"]);
  assert.equal(sm.calls.includes("getNumber"), false, "καμία αγορά πριν την επιβεβαίωση");
  await w.press("c|smsman/ot:129:|3|49");
  await w.runAlarms();
  assert.equal(sm.open, 3);
  assert.equal(w.bought, 0, "τίποτα από το HeroSMS");
  assert.ok(w.sent.some(x => /Αγοράστηκαν 3\/3\nSMS-Man · Any other – Greece – 20 mins/.test(x.text) ) ||
    w.edits.some(x => /Αγοράστηκαν 3\/3\nSMS-Man/.test(x.text)));
  const live0 = await w.storage.get("live");
  assert.deepEqual(live0.items.map(i => [i.id, i.prov]), [["9001", "smsman"], ["9002", "smsman"], ["9003", "smsman"]]);
  // Κωδικός στον πρώτο, ο δεύτερος ακυρώθηκε από τον πάροχο.
  sm.status["9001"] = "STATUS_OK:482913";
  sm.status["9002"] = "STATUS_CANCEL";
  const n0 = w.sent.length;
  await w.tick(5000);
  assert.equal(w.sent.length, n0 + 1);
  assert.match(w.last().text, /^📩 SMS στο 6922222221 \(SMS-Man\)\n🔑 Κωδικός: 482913\n\d\d\/\d\d \d\d:\d\d$/);
  assert.match(w.edits.at(-1).text, /1\. 6922222221 — ✅ 482913 · ⏳\n2\. 6922222222 — 🔚 τελείωσε\n3\. 6922222223 — ⏳ περιμένει…/);
  await w.tick(5000);
  assert.equal(w.sent.length, n0 + 1, "ίδιος κωδικός: δεν ξαναστέλνεται");
  sm.status["9001"] = "STATUS_WAIT_RETRY:555000";
  await w.tick(5000);
  assert.match(w.last().text, /🔑 Κωδικός: 555000/);
  // Τέταρτος ενώ είναι ανοιχτοί 3: ο πάροχος λέει NO_BALANCE, το bot εξηγεί.
  await w.press("b|smsman/ot:129:|1");
  await w.press("c|smsman/ot:129:|1|49");
  await w.runAlarms();
  assert.ok(w.edits.some(x => /Σταμάτησε: NO_BALANCE \(ή γέμισαν οι 3 ανοιχτοί αριθμοί που επιτρέπει το SMS-Man\)/.test(x.text)));
  await w.tick(21 * 60_000);
  assert.equal(await w.storage.get("live"), undefined, "λήγουν μετά από 20 λεπτά");
  for (const m of Object.values(w.provMocks)) assert.ok(!m.calls.includes("setStatus"), "ποτέ setStatus");
});

test("πάροχοι: ειδοποιήσεις, αλλαγή τιμής, όρια ⚠️ και υπόλοιπα", async () => {
  const w = world({ offer: null, providers: true });
  const fs = w.provMocks.fivesim;
  await w.type("/alerts");
  const panel = w.last();
  assert.match(panel.text, /⬜ 5sim · 20 λεπτά · ⚠️ πάνω από \$0\.50/);
  assert.ok(w.buttons(panel).includes("w|fivesim/ot:129:") && w.buttons(panel).includes("l|smsman/ot:129:"));
  await w.press("w|fivesim/ot:129:");
  assert.match(w.edits.at(-1).text, /✅ 5sim · 20 λεπτά/);
  await w.bot.cron();
  assert.match(w.last().text, /🔔 Διαθέσιμο στο 5sim!\n5sim · Any other – Greece – 20 mins\nΠοσότητα: 110 αριθμοί\nΤιμή: \$0\.56\nhttps:\/\/5sim\.test/);
  assert.match(w.last().text, /^⚠️⚠️ ΠΡΟΣΟΧΗ: ΑΚΡΙΒΗ ΤΙΜΗ – \$0\.56/);
  assert.ok(w.buttons(w.last()).includes("b|fivesim/ot:129:|all"));
  const n = w.sent.length;
  await w.bot.cron();
  assert.equal(w.sent.length, n, "ίδια τιμή: τίποτα");
  fs.cost = 0.45;
  await w.bot.cron();
  assert.match(w.last().text, /💲 Αλλαγή τιμής στο 5sim!\n[\s\S]*Τιμή: \$0\.56 → \$0\.45 📉 έπεσε/);
  assert.doesNotMatch(w.last().text, /ΠΡΟΣΟΧΗ/, "κάτω από το όριο");
  // Όριο για SMS-Man σε $ (οι τιμές του σε ₽ μετατρέπονται).
  await w.press("l|smsman/ot:129:");
  assert.match(w.last().text, /Όριο προειδοποίησης για SMS-Man · 20 λεπτά[\s\S]*μετατρέπονται σε \$ με τη σημερινή ισοτιμία/);
  await w.type("0.70");
  assert.match(w.last().text, /SMS-Man · 20 λεπτά · ⚠️ πάνω από \$0\.70/);
  await w.press("p|smsman/ot:129:");
  assert.doesNotMatch(w.last().text, /ΠΡΟΣΟΧΗ/, "$0.61 < $0.70");
  await w.type("/warn fivesim όχι");
  assert.match(w.last().text, /5sim · 20 λεπτά · χωρίς ⚠️/);
  // Υπόλοιπα όλων σε $ και σύνολο (956.50₽ / 80 = $11.96).
  await w.type("/balance");
  assert.equal(w.last().text, "💰 Υπόλοιπα\n• HeroSMS: $16.09\n• SMS-Man: $11.96\n• 5sim: $13.00\n💵 Σύνολο: $41.05");
  await w.type("/menu");
  assert.match(w.last().text, /^🤖 Αριθμοί SMS – Any other – Greece\n\n💰 Υπόλοιπα:\n• HeroSMS: \$16\.09\n• SMS-Man: \$11\.96\n• 5sim: \$13\.00\n💵 Σύνολο: \$41\.05\n/);
  // Ένας πάροχος εκτός λειτουργίας δεν κρύβει τους άλλους· το σύνολο λέει ποιος λείπει.
  w.provMocks.smsman.down = true;
  await w.type("/balance");
  assert.equal(w.last().text, "💰 Υπόλοιπα\n• HeroSMS: $16.09\n• SMS-Man: — (HTTP_403)\n• 5sim: $13.00\n💵 Σύνολο: $29.09 (χωρίς SMS-Man)");
  // Ο έλεγχος συνεχίζει για τους άλλους όταν ένας πάροχος πέφτει.
  await w.press("w|smsman/ot:129:");
  fs.cost = 0.3;
  await w.bot.cron();
  assert.match(w.last().text, /Αλλαγή τιμής στο 5sim/);
  assert.equal(await w.storage.get("errorStreak"), 1);
});

test("πάροχοι: σημερινή ισοτιμία για τα ρούβλια, μία φορά ανά 12 ώρες, με εφεδρεία", async () => {
  const w = world({ offer: null, providers: true });
  w.rub = 100; // 1$ = 100₽ -> 49₽ = $0.49 (κάτω από το όριο $0.50)
  await w.type("/check");
  assert.match(w.last().text, /SMS-Man\n• 20 λεπτά — 25000 αριθμοί · \$0\.49\n/);
  await w.type("/balance");
  assert.match(w.last().text, /• SMS-Man: \$9\.57\n/); // 956.50 / 100
  await w.bot.cron();
  assert.equal(w.fxCalls, 1, "η ισοτιμία δεν ζητιέται σε κάθε μήνυμα");
  // Μετά από 12 ώρες ανανεώνεται.
  w.clock += 12 * 3600_000; w.rub = 50;
  await w.type("/check");
  assert.equal(w.fxCalls, 2);
  assert.match(w.last().text, /SMS-Man\n• 20 λεπτά — 25000 αριθμοί · \$0\.98 ⚠️/);
  // Η υπηρεσία ισοτιμιών πέφτει: κρατά την τελευταία, ξαναδοκιμάζει μετά από 1 ώρα.
  w.clock += 12 * 3600_000; w.fxDown = true;
  await w.type("/check");
  assert.match(w.last().text, /· \$0\.98 ⚠️/);
  await w.type("/check");
  assert.equal(w.fxCalls, 3, "όχι νέα προσπάθεια πριν περάσει 1 ώρα");
  // Χωρίς καμία ισοτιμία ποτέ: χρησιμοποιεί τη «rate» των ρυθμίσεων (0.0125).
  const w2 = world({ offer: null, providers: true });
  w2.fxDown = true;
  await w2.type("/check");
  assert.match(w2.last().text, /SMS-Man\n• 20 λεπτά — 25000 αριθμοί · \$0\.61\d? ⚠️/);
});

// ------------------------------------------------------------ στάση αγοράς όταν ανεβαίνει η τιμή

test("αγορά: η τιμή ανεβαίνει στη μέση -> σταματά, ρωτά, συνεχίζει μόνο με νέα επιβεβαίωση", async () => {
  const w = world({ offer: [0.4, 100], balance: 100 });
  await w.press(`b|${KEY}|30`);
  assert.deepEqual(w.buttons(w.last()), [`c|${KEY}|30|0.4`, "x"]);
  w.onBuy = x => { if (x.bought === 7) x.offer = [0.45, x.offer[1]]; }; // ανεβαίνει μετά τον 7ο
  await w.press(`c|${KEY}|30|0.4`);
  await w.runAlarms();
  assert.equal(w.bought, 10, "ο έλεγχος πριν από τον 11ο βλέπει την αύξηση");
  assert.match(w.edits.at(-1).text, /Αγοράστηκαν 10\/30[\s\S]*Σταμάτησε: η τιμή ανέβηκε: \$0\.4 → \$0\.45/);
  const ask = w.last();
  assert.match(ask.text, /^💲 Η αγορά σταμάτησε: η τιμή ανέβηκε από \$0\.4 σε \$0\.45 ανά αριθμό\.\nΑγοράστηκαν 10\/30 · Any other – Greece – 7 days\n\nΘέλεις να συνεχίσεις τους υπόλοιπους 20 στη νέα τιμή;/);
  assert.deepEqual(w.buttons(ask), [`b|${KEY}|20`, "x"]);
  assert.equal(await w.storage.get("job"), undefined);
  // Συνέχεια: νέα σύνοψη με τη νέα τιμή, τίποτα πριν την επιβεβαίωση.
  w.onBuy = null;
  await w.press(`b|${KEY}|20`);
  assert.match(w.last().text, /Αγορά 20 αριθμών[\s\S]*Τιμή: ~\$0\.45 \/ αριθμό → σύνολο ~\$9\.00/);
  assert.equal(w.bought, 10);
  await w.press(`c|${KEY}|20|0.45`);
  await w.runAlarms();
  assert.equal(w.bought, 30);
  assert.match(w.edits.at(-1).text, /Αγοράστηκαν 20\/20/);
});

test("αγορά: η τιμή πέφτει -> συνεχίζει κανονικά· ίδια τιμή -> κανένα πρόβλημα", async () => {
  const w = world({ offer: [0.4, 100], balance: 100 });
  w.onBuy = x => { if (x.bought === 3) x.offer = [0.3, x.offer[1]]; };
  await w.press(`c|${KEY}|12|0.4`);
  await w.runAlarms();
  assert.equal(w.bought, 12);
  assert.doesNotMatch(w.edits.at(-1).text, /Σταμάτησε/);
});

test("αγορά: ο πάροχος χρεώνει πάνω από την τιμή -> κρατά τον αριθμό και σταματά (20 λεπτά)", async () => {
  const w = world({ offer: null });
  w.act20 = [0.15, 100];
  await w.press("c|ot:129:|10|0.15");
  w.v2Cost = 0.15;
  const orig = w.fetch;
  await w.runAlarms(); // όλα στα 0.15
  assert.equal(w.v2, 10);
  w.v2Cost = 0.19;
  await w.press("c|ot:129:|10|0.15");
  await w.runAlarms();
  assert.equal(w.v2, 11, "σταματά αμέσως μετά τον ακριβό αριθμό");
  assert.match(w.sent.filter(m => /💲 Η αγορά σταμάτησε/.test(m.text)).at(-1).text, /από \$0\.15 σε \$0\.19/);
  assert.ok(orig);
});

test("αγορά: δεν μπορεί να ελεγχθεί η τιμή -> σταματά και ρωτά (άλλος πάροχος)", async () => {
  const w = world({ offer: null, providers: true });
  const fs = w.provMocks.fivesim;
  await w.press("c|fivesim/ot:129:|8|0.56");
  // Μετά τους πρώτους 5 ο πάροχος πέφτει πριν από τον έλεγχο.
  fs.onBuy = m => { if (m.n === 5) m.down = true; };
  await w.runAlarms();
  assert.equal(fs.n, 5);
  assert.match(w.last().text, /^⚠️ Η αγορά σταμάτησε: δεν μπόρεσα να ελέγξω την τιμή \(HTTP_403/);
  assert.deepEqual(w.buttons(w.last()), ["b|fivesim/ot:129:|3", "x"]);
  // Η τιμή του 5sim ανεβαίνει: σταματά πριν αγοράσει ακριβά.
  fs.down = false; fs.onBuy = null; fs.cost = 0.7;
  await w.press("c|fivesim/ot:129:|3|0.56");
  await w.runAlarms();
  assert.equal(fs.n, 5, "κανένας αριθμός στην ακριβότερη τιμή");
  assert.match(w.last().text, /από \$0\.56 σε \$0\.62 ανά αριθμό/);
  for (const m of Object.values(w.provMocks)) assert.ok(!m.calls.includes("setStatus"));
});

// ------------------------------------------------------------ 📒 ιστορικό εξόδων

/** Γραμμή ιστορικού SMS-Man όπως τη δίνει ο πάροχος (ώρα Μόσχας, μία χρέωση ανά SMS). */
function manRow(id, created, smsCosts = []) {
  return { request_id: id, country_id: 222, application_id: 480, number: "306900000000", cost: "49.0000", status: smsCosts.length ? 1 : 4,
    created, updated: created, sms: smsCosts.map(() => "1234"), message: [], smsCosts: smsCosts.map(c => ({ cost: c })), pool: "regular" };
}

test("ιστορικό: HeroSMS και SMS-Man από τους παρόχους, 5sim από τις αγορές του bot, σύνολα", async () => {
  const w = world({ offer: null, providers: true }); // ρολόι: 15/01/2027 10:00 ώρα Ελλάδας
  w.heroHist = { "2027-01-15": [1.2, 8, 3], "2027-01-10": [106.69, 6784, 404], "2026-12-20": [5, 10, 2] };
  // SMS-Man (νεότεροι πρώτοι): 15/01 δύο με SMS (49 + 2×49) κι ένας χωρίς· 11/01 00:30 Μόσχας = 10/01 23:30 Ελλάδας.
  w.manReqs = [
    manRow(5, "2027-01-15 10:30:00", ["49.0000"]), manRow(4, "2027-01-15 10:20:00"),
    manRow(3, "2027-01-15 10:10:00", ["49.0000", "49.0000"]), manRow(2, "2027-01-11 00:30:00", ["49.0000"]),
    manRow(1, "2027-01-02 12:00:00"),
  ];
  // Αγορά από το SMS-Man μέσα από το bot: δεν μετριέται ξεχωριστά (θα φανεί στο ιστορικό του παρόχου).
  await w.press("c|smsman/ot:129:|3|49");
  await w.runAlarms();
  assert.equal(w.provMocks.smsman.n, 3);
  assert.equal((await w.storage.get("spend"))?.smsman, undefined);
  await w.type("/menu");
  assert.ok(w.buttons(w.last()).includes("hi"), "κουμπί στο μενού");
  await w.press("hi");
  assert.match(w.edits.at(-1).text, /^⏳ Διαβάζω το ιστορικό εξόδων/);
  await w.runAlarms();
  assert.equal(w.histCalls, 30, "μία αίτηση ανά ημέρα, 30 ημέρες");
  assert.equal(w.manCalls, 1, "μία σελίδα SMS-Man");
  const h = w.edits.at(-1);
  // SMS-Man: 147₽ + 49₽ = 196₽ × 0.0125 = $2.45 → σύνολο 112.89 + 2.45
  assert.match(h.text, /^📒 Ιστορικό εξόδων\n💵 Σύνολο εξόδων: \$115\.34\n\n/);
  assert.match(h.text, /🦸 HeroSMS — σύνολο \$112\.89 \(20\/12\/26 – 15\/01\)\n• 15\/01: \$1\.20 · 8 αριθμοί \(3 με SMS\)\n• 10\/01: \$106\.69 · 6784 αριθμοί \(404 με SMS\)\n• 20\/12\/26: \$5\.00 · 10 αριθμοί \(2 με SMS\)\n\n/);
  assert.match(h.text, /🏪 SMS-Man — σύνολο \$2\.45 \(10\/01 – 15\/01\)\n• 15\/01: \$1\.84 · 3 αριθμοί \(2 με SMS\)\n• 10\/01: \$0\.61 · 1 αριθμός \(1 με SMS\)\n\n/);
  assert.doesNotMatch(h.text, /02\/01/, "ημέρα χωρίς χρέωση δεν φαίνεται");
  assert.match(h.text, /🏪 5sim — σύνολο \$0\.00\n• Καμία αγορά από το bot \(καταγραφή από 15\/01\)/);
  assert.match(h.text, /SMS-Man: όλο το ιστορικό από τον ίδιο τον πάροχο/);
  assert.match(h.text, /\n5sim: δεν δίνουν ιστορικό στο API/);
  assert.doesNotMatch(h.text, /₽/);
  assert.deepEqual(w.buttons(h), ["hi", "m"]);
  // Δεύτερη φορά: HeroSMS μόνο τις 2 τελευταίες ημέρες, SMS-Man μόνο την πρώτη σελίδα.
  await w.press("hi");
  await w.runAlarms();
  assert.equal(w.histCalls, 32);
  assert.equal(w.manCalls, 2);
  // Μετά από 40 ημέρες οι παλιές ημέρες μένουν, και ένας νέος αριθμός SMS-Man προστίθεται.
  w.clock += 40 * 86400_000;
  w.heroHist = {};
  w.manReqs = [manRow(6, "2027-02-24 09:00:00", ["49.0000"]), ...w.manReqs];
  await w.type("/history");
  await w.runAlarms();
  const t = w.edits.at(-1).text;
  assert.match(t, /HeroSMS — σύνολο \$112\.89[\s\S]*• 10\/01: \$106\.69/);
  assert.match(t, /SMS-Man — σύνολο \$3\.06 \(10\/01 – 24\/02\)\n• 24\/02: \$0\.61 · 1 αριθμός \(1 με SMS\)\n• 15\/01: \$1\.84/);
  assert.equal(w.bought, 0);
});

test("ιστορικό: SMS-Man σε πολλές σελίδες, και σφάλμα του δεν σβήνει τα αποθηκευμένα", async () => {
  const w = world({ offer: null, providers: true });
  // 250 αριθμοί σε 3 σελίδες των 100, όλοι 14/01 (Ελλάδα), ο καθένας με ένα SMS 40₽.
  w.manReqs = Array.from({ length: 250 }, (_, i) => manRow(1000 - i, "2027-01-14 12:00:00", ["40.0000"]));
  await w.type("/history");
  await w.runAlarms();
  assert.equal(w.manCalls, 3);
  assert.match(w.edits.at(-1).text, /SMS-Man — σύνολο \$125\.00 \(14\/01 – 14\/01\)\n• 14\/01: \$125\.00 · 250 αριθμοί \(250 με SMS\)/);
  w.manDown = true;
  w.clock += 86400_000;
  await w.type("/history");
  await w.runAlarms();
  const t = w.edits.at(-1).text;
  assert.match(t, /SMS-Man — σύνολο \$125\.00[\s\S]*⚠️ Δεν διαβάστηκε το ιστορικό του τώρα: wrong_token/);
  assert.equal(await w.storage.get("hist"), undefined);
});

test("ιστορικό: σφάλμα του HeroSMS φαίνεται, χωρίς να χαθούν τα υπόλοιπα", async () => {
  const w = world({ offer: null });
  w.histDown = true;
  await w.type("/history");
  await w.runAlarms();
  const t = w.edits.at(-1).text;
  assert.match(t, /^📒 Ιστορικό εξόδων\n💵 Σύνολο εξόδων: \$0\.00/);
  assert.match(t, /⚠️ Δεν διαβάστηκαν όλες οι ημέρες: SERVER_ERROR/);
  assert.equal(w.histCalls, 1, "σταματά στο πρώτο σφάλμα");
  assert.equal(await w.storage.get("hist"), undefined);
});

test("ιστορικό: αθόρυβη αποθήκευση μία φορά τη μέρα από τον αυτόματο έλεγχο", async () => {
  const w = world({ offer: null });
  w.heroHist = { "2027-01-15": [2.5, 10, 4] };
  await w.bot.cron();
  await w.runAlarms();
  assert.equal(w.sent.length, 0, "κανένα μήνυμα");
  assert.equal(w.histCalls, 30);
  assert.deepEqual((await w.storage.get("heroDays"))["2027-01-15"], { usd: 2.5, n: 10, ok: 4 });
  await w.bot.cron(); await w.runAlarms();
  assert.equal(w.histCalls, 30, "όχι ξανά την ίδια μέρα");
  w.clock += 86400_000;
  await w.bot.cron(); await w.runAlarms();
  assert.equal(w.histCalls, 32, "την επόμενη μέρα μόνο οι 2 τελευταίες ημέρες");
  assert.equal(w.sent.length, 0);
});

test("ιστορικό: 5sim με token (αγορές και καταθέσεις) και εισαγωγή από τις σελίδες λογαριασμού", async () => {
  const P = JSON.parse(PROVIDERS);
  P[1].token = "jwt-5";
  P.push({ id: "svn", name: "SMS-Verification", base: "https://sv.test/stubs/handler_api", key: "vk" });
  const w = world({ offer: null, providers: true, env: { PROVIDERS: JSON.stringify(P) } });
  // Νεότερα πρώτα, όπως το πραγματικό. 31/12 22:30 UTC = 01/01 00:30 Ελλάδας.
  w.fivePay = [
    { ID: 4, TypeName: "buy", ProviderName: "other", Amount: -0.6, Balance: 13.38, CreatedAt: "2027-01-14T11:15:58.5Z" },
    { ID: 3, TypeName: "buy", ProviderName: "other", Amount: -0.6, Balance: 13.98, CreatedAt: "2027-01-14T11:05:30.2Z" },
    { ID: 2, TypeName: "charge", ProviderName: "crypto4", Amount: 15.18, Balance: 14.58, CreatedAt: "2027-01-14T10:55:48Z" },
    { ID: 1, TypeName: "buy", ProviderName: "other", Amount: -0.6, Balance: 0, CreatedAt: "2026-12-31T22:30:00Z" },
  ];
  const res = await w.bot.importHistory({ providers: {
    hero: { days: { "2026-10-20": { usd: 40, n: 100, ok: 90 } }, deps: { "2026-11-13": 163.2795, "2027-01-02": 10, "κακό": 5 } },
    svn: { days: { "2026-11-26": { usd: 57.04, n: 241, ok: 63 }, "2023-06-10": { usd: 6.33, n: 108, ok: 96 } }, deps: { "2023-06-10": 25 } },
    smsman: { deps: { "2027-01-05": 19.95 } },
    bogus: { deps: { "2027-01-01": 1 } },
  } });
  assert.deepEqual(res, { ok: true, imported: { hero: { deps: 2, days: 1 }, svn: { deps: 1, days: 2 }, smsman: { deps: 1, days: 0 } } });
  await w.type("/history");
  await w.runAlarms();
  assert.equal(w.fiveCalls, 1);
  const t = w.edits.at(-1).text;
  assert.match(t, /^📒 Ιστορικό εξόδων\n💵 Σύνολο εξόδων: \$105\.17\n💳 Σύνολο καταθέσεων: \$233\.41\n\n/);
  assert.match(t, /🦸 HeroSMS — σύνολο \$40\.00 \(20\/10\/26 – 20\/10\/26\)\n• 20\/10\/26: \$40\.00 · 100 αριθμοί \(90 με SMS\)\n💳 Καταθέσεις — σύνολο \$173\.28\n• 02\/01: \$10\.00\n• 13\/11\/26: \$163\.28\n\n/);
  assert.match(t, /🏪 SMS-Man — σύνολο \$0\.00\n• Καμία χρέωση στο ιστορικό του\n💳 Καταθέσεις — σύνολο \$19\.95\n• 05\/01: \$19\.95\n\n/);
  assert.match(t, /🏪 5sim — σύνολο \$1\.80 \(01\/01 – 14\/01\)\n• 14\/01: \$1\.20 · 2 αριθμοί\n• 01\/01: \$0\.60 · 1 αριθμός\n💳 Καταθέσεις — σύνολο \$15\.18\n• 14\/01: \$15\.18\n\n/);
  assert.match(t, /🏪 SMS-Verification — σύνολο \$63\.37 \(10\/06\/23 – 26\/11\/26\)\n• 26\/11\/26: \$57\.04 · 241 αριθμοί \(63 με SMS\)\n• 10\/06\/23: \$6\.33 · 108 αριθμοί \(96 με SMS\)\n💳 Καταθέσεις — σύνολο \$25\.00\n• 10\/06\/23: \$25\.00\n\n/);
  assert.match(t, /5sim: όλο το βιβλίο κινήσεων/);
  assert.match(t, /HeroSMS, SMS-Man, SMS-Verification: καταθέσεις\/αγορές από τη σελίδα λογαριασμού σου \(ενημέρωση 15\/01\)/);
  assert.doesNotMatch(t, /δεν δίνουν ιστορικό στο API/);
  // Ληγμένο token: φαίνεται, τα αποθηκευμένα μένουν.
  P[1].token = "old";
  const w2 = world({ offer: null, providers: true, env: { PROVIDERS: JSON.stringify(P) } });
  await w2.type("/history");
  await w2.runAlarms();
  assert.match(w2.edits.at(-1).text, /5sim — σύνολο \$0\.00[\s\S]*⚠️ Δεν διαβάστηκε το ιστορικό του τώρα: 5SIM_TOKEN/);
});
