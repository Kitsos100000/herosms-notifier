// Λογική του bot: έλεγχος διαθεσιμότητας HeroSMS, ειδοποιήσεις και αγορές από το Telegram.
// Δεν εξαρτάται από το Cloudflare (παίρνει storage/env/fetch απ' έξω), ώστε να δοκιμάζεται σε Node.

// Διεύθυνση του HeroSMS: ρύθμιση HERO_BASE στο wrangler.toml (το hero-sms.com έπαψε να υπάρχει, 10/2026).
const DEFAULT_HERO_BASE = "https://hero-sms.io";
const PAGE_SIZE = 25;         // μέγιστο που δέχεται το /activations
const STEP_BUDGET = 35;       // κλήσεις HeroSMS ανά εκτέλεση για /list και /scan (όριο δωρεάν πλάνου: 50)
const DEFAULT_SENDER = "PREDICT2WIN";
const HERO_GAP_MS = 300;      // ελάχιστη απόσταση ανάμεσα σε αιτήσεις HeroSMS (να μη μοιάζουμε με επίθεση)
const SNAPSHOT_TTL = 60 * 60; // δευτ.: πόσο ισχύει η λίστα του /list ή /clean για το /complete
const FIN_CODE_TTL = 5 * 60;  // δευτ.: πόσο ισχύει ο κωδικός /confirm
export const CHECK_TEXT = "🔍 Έλεγχος τώρα";
export const CLEAN_TEXT = "📋 Καθαρή λίστα";
// Χωρίς κουμπιά κάτω από το πεδίο γραφής: όλα γίνονται από το Menu του bot (setMyCommands).
// Τα κείμενα των παλιών κουμπιών γίνονται ακόμα δεκτά, αν σταλούν.
const NO_KEYBOARD = { remove_keyboard: true };
const CONFIRM_TTL = 5 * 60;   // δευτ.: το κουμπί «Επιβεβαίωση» λήγει μετά από 5 λεπτά
const ASK_TTL = 30 * 60;      // δευτ.: πόσο περιμένει να γράψεις ποσότητα
const BATCH = 20;             // αγορές ανά εκτέλεση (το δωρεάν πλάνο επιτρέπει 50 εξωτερικές κλήσεις)
const ERROR_ALERT_AFTER = 5;  // συνεχόμενα αποτυχημένα λεπτά πριν σε ειδοποιήσει
export const DEMO_OFFER = [0.13, 300];
// Διάρκειες για τη σύνοψη «όλες οι διάρκειες» (ώρες· 0 = ενεργοποίηση 20 λεπτών). Ρύθμιση OVERVIEW.
// Το HeroSMS δέχεται για ενοικίαση μόνο 24, 72, 168, 336, 720 (έλεγχος 12/2026).
const DEFAULT_OVERVIEW = "0,24,72,168,336,720";
const DEFAULT_PRICE_WARN = 0.5;
const LIVE_EVERY_MS = 5000;   // live SMS 20 λεπτών: κάθε πόσο ρωτά το HeroSMS
const LIVE_BUDGET = 30;       // κλήσεις ανά γύρο live (μαζί με τα μηνύματα Telegram), κάτω από το όριο 50
const PRICE_CHECK_EVERY = 5;  // κατά την αγορά: έλεγχος τιμής πριν από κάθε 5 αριθμούς
const PRICE_EPS = 1e-9;
const HIST_DAYS = 30;         // όσες ημέρες δίνει το HeroSMS στο ιστορικό του
const HERO_HISTORY_TZ_MS = 3 * 3600_000; // το φίλτρο ημερομηνιών του ιστορικού HeroSMS είναι σε ώρα Μόσχας
const HIST_SHOW = 45;        // ημέρες ανά πάροχο στο μήνυμα (οι παλαιότερες συνοψίζονται)
const PROV_TZ_MS = 3 * 3600_000; // SMS-Man: οι ημερομηνίες του ιστορικού του είναι σε ώρα Μόσχας (UTC+3)
const PROV_PAGE = 100;        // SMS-Man: αριθμοί ανά σελίδα ιστορικού
const PROV_RESYNC_MS = 2 * 86400_000; // ξαναδιαβάζει τις 2 τελευταίες ημέρες (αλλάζουν ακόμα)
const SHORT_MS = 20 * 60 * 1000; // διάρκεια αριθμού 20 λεπτών στους άλλους παρόχους
const UA = { "User-Agent": "herosms-notifier/1.0" };
// Ισοτιμίες για να φαίνονται όλα σε $ (π.χ. SMS-Man σε ρούβλια). Δωρεάν, χωρίς κλειδί, ενημερώνεται μία φορά τη μέρα.
const FX_URL = "https://open.er-api.com/v6/latest/USD";
const FX_TTL = 12 * 60 * 60 * 1000;
const FX_RETRY = 60 * 60 * 1000;
const CUR_CODES = { "₽": "RUB", "€": "EUR", "£": "GBP", "₴": "UAH", "₸": "KZT" };

export class HeroError extends Error {
  constructor(title, details = "") {
    super(`${title} ${details}`.trim());
    this.title = title;
  }
}

export class Bot {
  constructor(storage, env, fetchFn = (...a) => fetch(...a), now = () => Date.now()) {
    this.storage = storage;
    this.env = env;
    this.fetch = fetchFn;
    this.now = now;
  }

  // ------------------------------------------------------------ HeroSMS

  heroBase() {
    return String(this.env.HERO_BASE || DEFAULT_HERO_BASE).replace(/\/+$/, "");
  }

  /** Περιμένει ώστε δύο αιτήσεις προς τον ίδιο πάροχο να απέχουν τουλάχιστον HERO_GAP_MS. */
  async pace(id = "hero") {
    this.lastCall ||= {};
    const wait = (this.lastCall[id] || 0) + HERO_GAP_MS - Date.now();
    if (wait > 0 && !this.env.NO_PACING) await new Promise(res => setTimeout(res, wait));
    this.lastCall[id] = Date.now();
  }

  hero(action, params = {}) {
    return this.api({ id: "hero", base: `${this.heroBase()}/stubs/handler_api.php`, key: this.env.HERO_API_KEY }, action, params);
  }

  /** Κλήση στο κοινό API τύπου SMS-Activate (HeroSMS και όλοι οι άλλοι πάροχοι). */
  async api(p, action, params = {}) {
    await this.pace(p.id);
    const q = new URLSearchParams({ action, api_key: p.key, ...params });
    const r = await this.fetch(`${p.base}?${q}`, { headers: UA });
    const body = (await r.text()).trim();
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      if (body.startsWith("<")) throw new HeroError(`HTTP_${r.status}`, htmlHint(body, r));
      if (!r.ok || /^(BAD_|NO_|ERROR|WRONG_|BANNED|ACCOUNT_)/.test(body)) throw new HeroError(body.slice(0, 100) || `HTTP_${r.status}`);
      return body; // π.χ. "ACCESS_BALANCE:16.09", "ACCESS_NUMBER:1:3069…", "STATUS_OK:1234"
    }
    if (data && typeof data === "object" && "title" in data && "details" in data) {
      throw new HeroError(data.title, data.details);
    }
    if (!r.ok) throw new HeroError(`HTTP_${r.status}`);
    return data;
  }

  // ------------------------------------------------------------ πάροχοι
  // Το HeroSMS είναι ο βασικός (κλειδιά χωρίς πρόθεμα, π.χ. "ot:129:168").
  // Οι άλλοι έρχονται από το secret PROVIDERS (JSON) και έχουν κλειδιά "id/ot:129:" (μόνο 20 λεπτά).

  providers() {
    if (this._providers) return this._providers;
    let list;
    try { list = JSON.parse(this.env.PROVIDERS || "[]"); } catch { list = []; }
    this._providers = (Array.isArray(list) ? list : [])
      .filter(p => p && /^[a-z0-9]{1,12}$/i.test(String(p.id)) && p.id !== "hero" && p.base && p.key && p.enabled !== false)
      .map(p => {
        const cur = p.cur ?? "$";
        return {
          id: String(p.id), name: String(p.name || p.id), base: String(p.base).replace(/\/+$/, ""), key: String(p.key),
          cur, rate: Number(p.rate) > 0 ? Number(p.rate) : cur === "$" ? 1 : null,
          code: cur === "$" ? "USD" : String(p.code || CUR_CODES[cur] || "").toUpperCase() || null,
          service: p.service ?? null, country: p.country ?? null,
          maxOpen: Number(p.maxOpen) > 0 ? Number(p.maxOpen) : null, site: p.site || siteOf(p.base),
          // Δικό του ιστορικό στο API: SMS-Man (control/get-all-requests με το ίδιο κλειδί),
          // 5sim (user/payments με το ξεχωριστό κλειδί «token»: αγορές και καταθέσεις).
          token: p.token ? String(p.token) : null,
          history: p.history ?? (/(^|\.)sms-man\./i.test(hostOf(p.base)) ? "smsman"
            : p.token && /(^|\.)5sim\./i.test(hostOf(p.base)) ? "5sim" : null),
        };
      });
    return this._providers;
  }

  provider(id) {
    return id ? this.providers().find(p => p.id === id) || null : null;
  }

  provName(id) {
    return id ? (this.provider(id)?.name || id) : "HeroSMS";
  }

  multi() {
    return this.providers().length > 0;
  }

  /** Ο πάροχος ενός κλειδιού (σφάλμα αν δεν υπάρχει πια στις ρυθμίσεις). */
  providerOf(prov) {
    const p = this.provider(prov);
    if (!p) throw new HeroError("UNKNOWN_PROVIDER", prov);
    return p;
  }

  /** $ ανά μονάδα του νομίσματος του παρόχου: σημερινή ισοτιμία (loadFx), αλλιώς η «rate» των ρυθμίσεων. */
  rateOf(p) {
    if (!p || p.cur === "$") return 1;
    return this.fxCache?.rates?.[p.code] || p.rate || null;
  }

  /** Φέρνει τις ισοτιμίες (μία φορά ανά FX_TTL), μόνο αν κάποιος πάροχος δεν είναι σε $. Σφάλμα: κρατά τις παλιές. */
  async loadFx() {
    const codes = [...new Set(this.providers().filter(p => p.cur !== "$" && p.code).map(p => p.code))];
    if (!codes.length) return;
    let fx = this.fxCache || (await this.storage.get("fx")) || { at: 0, tried: 0, rates: {} };
    const fresh = this.now() - fx.at < FX_TTL && codes.every(c => fx.rates[c]);
    if (!fresh && this.now() - (fx.tried || 0) >= FX_RETRY) {
      fx = { ...fx, tried: this.now() };
      try {
        const r = await this.fetch(FX_URL, { headers: UA });
        const d = await r.json();
        if (d?.result !== "success") throw new Error("FX " + (d?.["error-type"] || r.status));
        const rates = {};
        for (const c of codes) if (Number(d.rates?.[c]) > 0) rates[c] = 1 / Number(d.rates[c]);
        fx = { at: this.now(), tried: this.now(), rates: { ...fx.rates, ...rates } };
      } catch (e) {
        console.log("ισοτιμίες:", e.message);
      }
      await this.storage.put("fx", fx);
    }
    this.fxCache = fx;
  }

  /** Ποσό σε $ (τα άλλα νομίσματα μετατρέπονται). Κείμενο με 2 δεκαδικά (υπόλοιπο/σύνολο) μένει με 2 δεκαδικά. */
  money(prov, x) {
    const p = prov ? this.provider(prov) : null;
    const rate = this.rateOf(p);
    if (!p || p.cur === "$" || !rate) {
      const v = typeof x === "string" ? x : String(Number(x));
      return !p || p.cur === "$" ? `$${v}` : `${v}${p.cur}`; // χωρίς ισοτιμία: όπως το δίνει ο πάροχος
    }
    const u = Number(x) * rate;
    return `$${typeof x === "string" ? fix2(u) : round3(u)}`;
  }

  /** Τιμή σε $ για σύγκριση/προειδοποίηση (null αν δεν ξέρουμε την ισοτιμία). */
  usdOf(key, price) {
    const { prov } = Bot.parseKey(key);
    if (!prov) return Number(price);
    const rate = this.rateOf(this.provider(prov));
    return rate ? Number(price) * rate : null;
  }

  /** «$0.15» – πάντα σε $ */
  priceStr(key, price) {
    const { prov } = Bot.parseKey(key);
    return prov ? this.money(prov, price) : `$${price}`;
  }

  /** Διεύθυνση του παρόχου για το μήνυμα ειδοποίησης. */
  siteFor(key) {
    const { prov } = Bot.parseKey(key);
    return prov ? (this.provider(prov)?.site || "") : this.heroBase();
  }

  /** [τιμή, ποσότητα] ή null, για οποιοδήποτε κλειδί/πάροχο. */
  async offerFor(key) {
    const { prov, service, country, hours } = Bot.parseKey(key);
    if (!prov) return this.getOffer(service, country, hours);
    const p = this.providerOf(prov);
    if (hours) throw new HeroError("NO_RENT", p.name);
    const s = p.service || service, c = p.country || country;
    return parseOffer(await this.api(p, "getPrices", { service: s, country: c }), s, c);
  }

  /** Υπόλοιπο στο νόμισμα του παρόχου. */
  async balanceFor(prov) {
    if (!prov) return this.getBalance();
    const d = await this.api(this.providerOf(prov), "getBalance");
    const n = Number(String(d).replace(/^ACCESS_BALANCE:/, ""));
    if (!Number.isFinite(n)) throw new HeroError("UNEXPECTED_RESPONSE", String(d).slice(0, 60));
    return n;
  }

  /** Αγορά ενός αριθμού. Άλλοι πάροχοι: getNumber (20 λεπτά). Ποτέ ακύρωση. */
  async buyFor(key) {
    const { prov, service, country, hours } = Bot.parseKey(key);
    if (!prov) return this.buyOne(service, country, hours);
    const p = this.providerOf(prov);
    if (hours) throw new HeroError("NO_RENT", p.name);
    let d;
    try {
      d = await this.api(p, "getNumber", { service: p.service || service, country: p.country || country });
    } catch (e) {
      if (p.maxOpen && /NO_BALANCE/.test(e.message)) {
        e.message += ` (ή γέμισαν οι ${p.maxOpen} ανοιχτοί αριθμοί που επιτρέπει το ${p.name})`;
      }
      throw e;
    }
    const m = /^ACCESS_NUMBER:([^:]+):\+?(\d+)/.exec(String(d));
    if (!m) throw new HeroError("UNEXPECTED_RESPONSE", String(typeof d === "string" ? d : JSON.stringify(d)).slice(0, 80));
    return { number: m[2], id: m[1], cost: null, end: new Date(this.now() + SHORT_MS).toISOString(), prov };
  }

  /** Νέο API του HeroSMS (/api/v1): λίστα αριθμών, SMS, ολοκλήρωση. Τα σφάλματα έχουν .status (HTTP). */
  async heroV1(path, params = {}, method = "GET") {
    await this.pace();
    const q = new URLSearchParams(params);
    const r = await this.fetch(`${this.heroBase()}/api/v1${path}${String(q) ? `?${q}` : ""}`, {
      method,
      headers: { Authorization: `ApiKey ${this.env.HERO_API_KEY}`, "User-Agent": "herosms-notifier/1.0" },
    });
    const body = (await r.text()).trim();
    if (r.ok && !body) return null; // π.χ. 204 No Content
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      const e = new HeroError(`HTTP_${r.status}`, body.startsWith("<") ? htmlHint(body, r) : body.slice(0, 100));
      e.status = r.ok ? 502 : r.status; // απάντηση που δεν καταλαβαίνουμε: γενικό σφάλμα
      throw e;
    }
    if (!r.ok) {
      const e = new HeroError(data?.title || `HTTP_${r.status}`, data?.details || "");
      e.status = r.status;
      throw e;
    }
    return data;
  }

  /** [τιμή, ποσότητα] ή null. hours=null: ενεργοποίηση 20 λεπτών, αλλιώς ενοικίαση. */
  async getOffer(service, country, hours) {
    if (hours) {
      const data = await this.hero("getRentServicesAndCountries", { country, duration: hours });
      const e = data?.services?.[service];
      return e ? [Number(e.price), Number(e.quantity)] : null;
    }
    const data = await this.hero("getPrices", { service, country });
    const e = data?.[String(country)]?.[service];
    return e ? [Number(e.cost), Number(e.count)] : null;
  }

  async getBalance() {
    return Number(String(await this.hero("getBalance")).split(":")[1]);
  }

  async buyRent(service, country, hours) {
    const d = await this.hero("getRentNumber", { service, country, duration: hours });
    if (d?.phone) return { number: d.phone.number, id: d.phone.id, cost: null, end: d.phone.endDate };
    return { number: d.phoneNumber, id: d.activationId, cost: d.activationCost, end: d.activationEndTime };
  }

  /** Αριθμός 20 λεπτών (ενεργοποίηση, όχι ενοικίαση). Ποτέ ακύρωση: μόνο αγορά. */
  async buyActivation(service, country) {
    const d = await this.hero("getNumberV2", { service, country });
    if (!d || typeof d !== "object" || !d.activationId || !d.phoneNumber) {
      throw new HeroError("UNEXPECTED_RESPONSE", String(typeof d === "string" ? d : JSON.stringify(d)).slice(0, 80));
    }
    return { number: d.phoneNumber, id: d.activationId, cost: d.activationCost ?? null, end: d.activationEndTime };
  }

  /** Αγορά ενός αριθμού της κατηγορίας: ενοικίαση (ώρες) ή 20 λεπτά (hours=null). */
  buyOne(service, country, hours) {
    return hours ? this.buyRent(service, country, hours) : this.buyActivation(service, country);
  }

  // ------------------------------------------------------------ βοηθητικά

  watchList() {
    return String(this.env.WATCH || "").split(",").map(s => s.trim()).filter(Boolean).map(item => {
      const { prov, service, country, hours } = Bot.parseKey(item.replace(/\s+/g, ""));
      return Bot.keyFor(service, country, hours, prov);
    });
  }

  /** 'ot:129:168' -> HeroSMS 7 ημέρες· 'smsman/ot:129:' -> SMS-Man 20 λεπτά */
  static parseKey(key) {
    const s = String(key);
    const slash = s.indexOf("/");
    const [service, country, hours] = s.slice(slash + 1).split(":");
    return { prov: slash > 0 ? s.slice(0, slash) : null, service, country: Number(country), hours: hours ? Number(hours) : null };
  }

  /** ('ot', 129, 0) -> 'ot:129:' (20 λεπτά), ('ot', 129, 168) -> 'ot:129:168', (…, 'smsman') -> 'smsman/ot:129:' */
  static keyFor(service, country, hours, prov = null) {
    return `${prov ? `${prov}/` : ""}${service}:${Number(country)}:${hours ? Number(hours) : ""}`;
  }

  /** Υπηρεσία/χώρα αναφοράς: το πρώτο του WATCH στο HeroSMS (π.χ. Any other – Greece – 7 days). */
  baseKey() {
    return this.watchList().find(k => !Bot.parseKey(k).prov) || "ot:129:168";
  }

  /** Ποιες κατηγορίες στέλνουν ειδοποίηση: όπως τις όρισες στο /alerts, αλλιώς το WATCH. */
  async watchKeys() {
    const saved = await this.storage.get("watch");
    return Array.isArray(saved) ? saved : this.watchList();
  }

  /**
   * Όλες οι κατηγορίες: οι διάρκειες του HeroSMS και τα 20 λεπτά κάθε άλλου παρόχου.
   * name: όνομα για κείμενα (π.χ. «7 ημέρες» ή, με πολλούς παρόχους, «HeroSMS · 7 ημέρες»).
   */
  categoryKeys() {
    const { service, country } = Bot.parseKey(this.baseKey());
    const multi = this.multi();
    const cats = [
      ...this.overviewHours().map(h => ({ prov: null, hours: h, key: Bot.keyFor(service, country, h) })),
      ...this.providers().map(p => ({ prov: p.id, hours: 0, key: Bot.keyFor(service, country, 0, p.id) })),
    ];
    return cats.map(c => ({ ...c, pname: this.provName(c.prov), name: multi ? `${this.provName(c.prov)} · ${periodGr(c.hours)}` : periodGr(c.hours) }));
  }

  /** Κατηγορία από κουμπί: το κλειδί της ή (παλιά κουμπιά) οι ώρες στο HeroSMS. */
  findCategory(arg) {
    const cats = this.categoryKeys();
    return cats.find(c => c.key === arg) || cats.find(c => !c.prov && String(c.hours) === String(arg)) || null;
  }

  /** 'ot:129:168' -> 'Any other – Greece – 7 days' (τα ονόματα κρατιούνται στη μνήμη του bot) */
  async label(key) {
    const { prov } = Bot.parseKey(key);
    if (prov) {
      const k = Bot.parseKey(key);
      return `${this.provName(prov)} · ${await this.label(Bot.keyFor(k.service, k.country, k.hours))}`;
    }
    const labels = (await this.storage.get("labels")) || {};
    if (labels[key]) return labels[key];
    const { service, country, hours } = Bot.parseKey(key);
    let svc = service, cty = String(country);
    try {
      const s = await this.hero("getServicesList");
      svc = (s.services || []).find(x => x.code === service)?.name || svc;
      const c = await this.hero("getCountries");
      cty = c?.[String(country)]?.eng || cty;
    } catch {
      return `${svc} – ${cty} – ${period(hours)}`; // χωρίς αποθήκευση: θα ξαναδοκιμάσει
    }
    labels[key] = `${svc} – ${cty} – ${period(hours)}`;
    await this.storage.put("labels", labels);
    return labels[key];
  }

  available(offer) {
    const max = this.env.MAX_PRICE ? Number(this.env.MAX_PRICE) : null;
    return !!offer && offer[1] > 0 && (max === null || offer[0] <= max);
  }

  // ------------------------------------------------------------ Telegram

  async tg(method, params) {
    const r = await this.fetch(`https://api.telegram.org/bot${this.env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = await r.json();
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
    return data.result;
  }

  send(text, buttons = null, extra = {}) {
    const params = { chat_id: this.env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true, ...extra };
    if (buttons) params.reply_markup = { inline_keyboard: buttons };
    return this.tg("sendMessage", params);
  }

  async edit(msg, text, buttons = null) {
    const params = { chat_id: msg.chat.id, message_id: msg.message_id, text, disable_web_page_preview: true };
    if (buttons) params.reply_markup = { inline_keyboard: buttons };
    try {
      await this.tg("editMessageText", params);
    } catch (e) {
      if (/message is not modified/i.test(e.message)) return; // ίδιο κείμενο: τίποτα να αλλάξει
      await this.send(text, buttons); // π.χ. πολύ παλιό μήνυμα: στέλνει νέο
    }
  }

  static buyButtons(key, qty, demo) {
    const d = demo ? "|d" : "";
    const row = [1, 5, 10].filter(n => n < qty).map(n => ({ text: `🛒 ${n}`, callback_data: `b|${key}|${n}${d}` }));
    return [row, [{ text: `🛒 Όλους (${qty})`, callback_data: `b|${key}|all${d}` }],
      [{ text: "✏️ Άλλος αριθμός…", callback_data: `a|${key}${d}` }]];
  }

  /** Το προεπιλεγμένο όριο προειδοποίησης (ρύθμιση PRICE_WARN). */
  priceWarnLimit() {
    const v = Number(this.env.PRICE_WARN);
    return this.env.PRICE_WARN && v > 0 ? v : DEFAULT_PRICE_WARN;
  }

  /** Όρια ανά κατηγορία, όπως τα όρισες από το Telegram: { key: αριθμός | "off" } */
  async warnMap() {
    return (await this.storage.get("warn")) || {};
  }

  /** Το όριο μιας κατηγορίας· null = χωρίς προειδοποίηση. */
  warnLimit(key, warn) {
    const v = warn?.[key];
    if (v === "off") return null;
    return Number(v) > 0 ? Number(v) : this.priceWarnLimit();
  }

  /** Γραμμή προειδοποίησης για την κορυφή του μηνύματος, όταν η τιμή ανά αριθμό ξεπερνά το όριο. */
  priceWarning(price, limit, key = "") {
    return this.isExpensive(key, price, limit)
      ? `⚠️⚠️ ΠΡΟΣΟΧΗ: ΑΚΡΙΒΗ ΤΙΜΗ – ${this.priceStr(key, price)} ανά αριθμό (πάνω από $${usd(limit)}) ⚠️⚠️\n\n`
      : "";
  }

  /** Τα όρια είναι πάντα σε $: η τιμή άλλου νομίσματος μετατρέπεται με την ισοτιμία του παρόχου. */
  isExpensive(key, price, limit) {
    if (limit == null || price == null) return false;
    const u = this.usdOf(key, price);
    return u != null && u > limit;
  }

  /** Θυμάται την τελευταία τιμή που είδε, ώστε ο αυτόματος έλεγχος να καταλαβαίνει την αλλαγή. */
  async rememberPrice(key, price) {
    if (price == null || !Number.isFinite(price)) return;
    const prices = (await this.storage.get("prices")) || {};
    if (prices[key] === price) return;
    prices[key] = price;
    await this.storage.put("prices", prices);
  }

  overviewHours() {
    return String(this.env.OVERVIEW || DEFAULT_OVERVIEW).split(",").map(s => s.trim()).filter(Boolean)
      .map(Number).filter(n => Number.isInteger(n) && n >= 0);
  }

  /**
   * Πόσοι αριθμοί υπάρχουν (και τιμή) για την ίδια υπηρεσία/χώρα σε κάθε διάρκεια. Μόνο ανάγνωση.
   * known: προσφορές που διαβάστηκαν ήδη σε αυτή την εκτέλεση (key -> [τιμή, ποσότητα] | null | Error), για λιγότερες κλήσεις.
   */
  async overviewData(key = this.baseKey(), known = new Map()) {
    const name = (await this.label(Bot.parseKey(key).prov ? this.baseKey() : key)).split(" – ").slice(0, 2).join(" – ");
    const watched = new Set(await this.watchKeys());
    const warn = await this.warnMap();
    const items = [];
    for (const c of this.categoryKeys()) {
      const k = c.key;
      let o = known.get(k);
      if (!known.has(k)) {
        try {
          o = await this.offerFor(k);
        } catch (e) {
          o = e;
        }
        known.set(k, o);
      }
      const error = o instanceof Error ? o : null;
      const offer = error ? null : o;
      const limit = this.warnLimit(k, warn);
      items.push({
        ...c, offer, error, limit, watched: watched.has(k),
        available: !!offer && offer[1] > 0,
        expensive: !!offer && this.isExpensive(k, offer[0], limit),
        price: offer ? this.priceStr(k, offer[0]) : null,
        money: offer ? (c.prov ? this.money(c.prov, offer[0]) : `$${offer[0]}`) : null,
        usd: offer ? this.usdOf(k, offer[0]) : null,
      });
    }
    return { name, items, multi: this.multi() };
  }

  /** Η σύνοψη σε μορφή εύκολη στο μάτι: διαθέσιμα, χωρίς αριθμούς, ειδοποιήσεις. */
  async overview(key, known = new Map()) {
    return Bot.overviewText(await this.overviewData(key, known));
  }

  static overviewText({ name, items, multi }) {
    const avail = items.filter(i => i.available);
    const empty = items.filter(i => !i.error && !i.available);
    const failed = items.filter(i => i.error);
    const watched = items.filter(i => i.watched);
    const parts = [`📊 ${name}`];
    const line = i => `• ${periodGr(i.hours)} — ${i.offer[1]} αριθμοί · ${i.price}${i.expensive ? " ⚠️" : ""}`;
    let availText = "";
    if (multi) {
      // Ομαδοποίηση ανά πάροχο, με τη σειρά που εμφανίζονται.
      const groups = [];
      for (const i of avail) {
        const g = groups.find(x => x.pname === i.pname);
        if (g) g.items.push(i); else groups.push({ pname: i.pname, items: [i] });
      }
      availText = groups.map(g => `${g.pname}\n${g.items.map(line).join("\n")}`).join("\n");
    } else {
      availText = avail.map(line).join("\n");
    }
    parts.push(avail.length ? `🟢 Διαθέσιμοι τώρα\n${availText}` : "🔴 Κανένας διαθέσιμος αριθμός τώρα");
    if (empty.length && avail.length) {
      let list;
      if (multi) { // «HeroSMS: 1 ημέρα, 14 ημέρες · 5sim: 20 λεπτά»
        const by = new Map();
        for (const i of empty) by.set(i.pname, [...(by.get(i.pname) || []), periodGr(i.hours)]);
        list = [...by].map(([p, hs]) => `${p}: ${hs.join(", ")}`).join(" · ");
      } else {
        list = empty.map(i => i.name).join(", ");
      }
      parts.push(`⚪ Χωρίς αριθμούς: ${list}`);
    }
    if (failed.length) {
      parts.push(`⚠️ Δεν απάντησε: ${failed.map(i => `${i.name} (${i.error.title || i.error.message})`).join(", ")}`);
    }
    const notes = [`🔔 Ειδοποίηση για: ${watched.length ? watched.map(i => i.name).join(", ") : "καμία"} (/alerts)`];
    const marked = avail.filter(i => i.expensive);
    if (marked.length) {
      const limits = [...new Set(marked.map(i => i.limit))];
      notes.push(`⚠️ = τιμή πάνω από το όριό σου${limits.length === 1 ? ` ($${usd(limits[0])})` : ""}`);
    }
    parts.push(notes.join("\n"));
    return parts.join("\n\n");
  }

  /** Σύνοψη με κουμπιά: μία κατηγορία για αγορά, ανανέωση, ρυθμίσεις ειδοποιήσεων. */
  async overviewMessage(key, known = new Map()) {
    const data = await this.overviewData(key, known);
    const buyable = data.items.filter(i => i.available);
    let text = Bot.overviewText(data);
    if (buyable.length) text += "\n\n👇 Πάτα μια κατηγορία για να αγοράσεις";
    const rows = [];
    const per = data.multi ? 1 : 2; // με πολλούς παρόχους τα ονόματα είναι μεγαλύτερα: ένα κουμπί ανά γραμμή
    for (let i = 0; i < buyable.length; i += per) {
      rows.push(buyable.slice(i, i + per).map(it => ({
        text: `🛒 ${it.name} · ${it.money}${it.expensive ? " ⚠️" : ""}`, callback_data: `p|${it.key}`,
      })));
    }
    rows.push(data.multi
      ? [{ text: "🔄 Ανανέωση", callback_data: "o" }, { text: "📈 Σύγκριση", callback_data: "cmp" }, { text: "⬅️ Μενού", callback_data: "m" }]
      : [{ text: "🔄 Ανανέωση", callback_data: "o" }, { text: "⬅️ Μενού", callback_data: "m" }]);
    return { text, rows, data };
  }

  /**
   * «📈 Σύγκριση τιμών»: για κάθε κατηγορία (διάρκεια) όλοι οι πάροχοι, ο φθηνότερος πρώτος (σε $).
   * Μόνο ανάγνωση. Κουμπί αγοράς για τον φθηνότερο κάθε κατηγορίας.
   */
  async compareMessage() {
    const data = await this.overviewData();
    const byHours = new Map();
    for (const it of data.items) {
      if (!byHours.has(it.hours)) byHours.set(it.hours, []);
      byHours.get(it.hours).push(it);
    }
    const medals = ["🥇", "🥈", "🥉"];
    const parts = [`📈 Σύγκριση τιμών – ${data.name}\nτιμή ανά αριθμό · ο φθηνότερος πρώτος`];
    const rows = [];
    let unknownRate = false;
    const allEmpty = [];
    for (const [h, its] of [...byHours].sort((a, b) => a[0] - b[0])) {
      const avail = its.filter(i => i.available).sort((a, b) => (a.usd ?? Infinity) - (b.usd ?? Infinity));
      if (!avail.length && !its.some(i => i.error)) { // καμία προσφορά πουθενά: μία γραμμή στο τέλος
        allEmpty.push(periodGr(h));
        continue;
      }
      const lines = avail.map((i, n) => {
        if (i.usd == null) unknownRate = true;
        return `${medals[n] || `${n + 1}.`} ${i.pname} — ${i.price} · ${i.offer[1]} αριθμοί${i.expensive ? " ⚠️" : ""}`;
      });
      if (!lines.length) lines.push("🔴 Κανένας διαθέσιμος");
      const empty = its.filter(i => !i.error && !i.available).map(i => i.pname);
      const failed = its.filter(i => i.error).map(i => `${i.pname} (${i.error.title || i.error.message})`);
      if (empty.length) lines.push(`⚪ Χωρίς αριθμούς: ${empty.join(", ")}`);
      if (failed.length) lines.push(`⚠️ Δεν απάντησε: ${failed.join(", ")}`);
      const only = its.length === 1 ? ` (μόνο ${its[0].pname})` : "";
      parts.push(`⏱ ${periodGr(h)}${only}\n${lines.join("\n")}`);
      if (avail.length) {
        const best = avail[0];
        rows.push([{ text: `🛒 ${periodGr(h)}: ${best.pname} · ${best.money}${best.expensive ? " ⚠️" : ""}`, callback_data: `p|${best.key}` }]);
      }
    }
    if (allEmpty.length) parts.push(`⚪ Χωρίς αριθμούς: ${allEmpty.join(", ")}`);
    const notes = [];
    if (data.items.some(i => i.available && i.expensive)) notes.push("⚠️ = τιμή πάνω από το όριό σου");
    if (unknownRate) notes.push("Χωρίς ισοτιμία σε $: μπαίνει στο τέλος της σειράς.");
    if (rows.length) notes.push("👇 Αγορά από τον φθηνότερο κάθε κατηγορίας");
    if (notes.length) parts.push(notes.join("\n"));
    rows.push([{ text: "🔄 Ανανέωση", callback_data: "cmp" }, { text: "🔍 Ανά πάροχο", callback_data: "o" }, { text: "⬅️ Μενού", callback_data: "m" }]);
    return { text: parts.join("\n\n"), rows };
  }

  async showCompare(msg = null) {
    const { text, rows } = await this.compareMessage();
    return msg ? this.edit(msg, text, rows) : this.send(text, rows);
  }

  /** Πάτησες μια κατηγορία: δείχνει τι υπάρχει και ρωτά πόσους (μετά: επιβεβαίωση όπως πάντα). */
  async pickCategory(key) {
    const c = this.categoryKeys().find(x => x.key === key);
    if (!c) return; // μόνο κατηγορίες της λίστας
    const offer = await this.offerFor(key);
    if (!this.available(offer)) return this.send(`😕 Δεν υπάρχουν πλέον διαθέσιμοι αριθμοί.\n${await this.label(key)}`);
    const [price, qty] = offer;
    const warning = this.priceWarning(price, this.warnLimit(key, await this.warnMap()), key);
    return this.send(`${warning}🛒 ${await this.label(key)}\nΔιαθέσιμοι: ${qty} αριθμοί · ${this.priceStr(key, price)} ο καθένας\n\nΠόσους θέλεις να αγοράσεις;`,
      Bot.buyButtons(key, qty, false));
  }

  /** Η σύνοψη ως επιπλέον κομμάτι μηνύματος· αν αποτύχει, απλώς λείπει. */
  async overviewBlock(key, known) {
    try {
      return "\n\n" + await this.overview(key, known);
    } catch {
      return "";
    }
  }

  /** oldPrice: αν δοθεί, το μήνυμα δείχνει την αλλαγή «παλιά → νέα». extra: κείμενο στο τέλος (π.χ. σύνοψη διαρκειών). */
  async alert(key, offer, demo = false, title = null, oldPrice = null, extra = "") {
    const [price, qty] = offer;
    title ||= `🔔 Διαθέσιμο στο ${this.provName(Bot.parseKey(key).prov)}!`;
    const head = this.priceWarning(price, this.warnLimit(key, await this.warnMap()), key) +
      (demo ? "🧪 DEMO – εικονική ειδοποίηση\n" : "");
    const priceLine = oldPrice == null ? `Τιμή: ${this.priceStr(key, price)}`
      : `Τιμή: ${this.priceStr(key, oldPrice)} → ${this.priceStr(key, price)} ${price > oldPrice ? "📈 ανέβηκε" : "📉 έπεσε"}`;
    const text = `${head}${title}\n${await this.label(key)}\nΠοσότητα: ${qty} αριθμοί\n${priceLine}\n${this.siteFor(key)}${extra || ""}`;
    await this.send(text, Bot.buyButtons(key, qty, demo));
  }

  // ------------------------------------------------------------ ρυθμίσεις ειδοποιήσεων (/alerts)

  /** Κείμενο και κουμπιά: ανά κατηγορία ειδοποίηση ναι/όχι και όριο προειδοποίησης. */
  async alertsPanel() {
    const watched = new Set(await this.watchKeys());
    const warn = await this.warnMap();
    const name = (await this.label(this.baseKey())).split(" – ").slice(0, 2).join(" – ");
    const lines = [], rows = [];
    for (const c of this.categoryKeys()) {
      const on = watched.has(c.key);
      const limit = this.warnLimit(c.key, warn);
      const lim = limit == null ? "χωρίς ⚠️" : `⚠️ πάνω από $${usd(limit)}`;
      lines.push(`${on ? "✅" : "⬜"} ${c.name} · ${lim}`);
      // Κουμπιά HeroSMS με τις ώρες (όπως πριν), των άλλων παρόχων με το κλειδί.
      const id = c.prov ? c.key : String(c.hours);
      rows.push([
        { text: `${on ? "✅" : "⬜"} ${c.name}`, callback_data: `w|${id}` },
        { text: limit == null ? "⚠️ —" : `⚠️ $${usd(limit)}`, callback_data: `l|${id}` },
      ]);
    }
    rows.push([{ text: "🔔 Όλα", callback_data: "w|all" }, { text: "🔕 Κανένα", callback_data: "w|none" }]);
    rows.push([{ text: "⬅️ Μενού", callback_data: "m" }]);
    const text = `🔔 Ειδοποιήσεις – ${name}\n\n${lines.join("\n")}\n\n` +
      "✅ = ειδοποίηση όταν βγουν διαθέσιμοι και σε κάθε αλλαγή τιμής.\n" +
      "Πάτα μια διάρκεια για ναι/όχι, και το ⚠️ δίπλα της για να αλλάξεις το όριο προειδοποίησης.";
    return { text, rows };
  }

  async showAlerts(msg = null) {
    const { text, rows } = await this.alertsPanel();
    return msg ? this.edit(msg, text, rows) : this.send(text, rows);
  }

  /** arg: ώρες μιας κατηγορίας (ναι ↔ όχι), "all" ή "none". */
  async toggleWatch(msg, arg) {
    const cats = this.categoryKeys();
    let set = new Set(await this.watchKeys());
    if (arg === "all") set = new Set(cats.map(c => c.key));
    else if (arg === "none") set = new Set();
    else {
      const c = this.findCategory(arg);
      if (!c) return;
      if (set.has(c.key)) set.delete(c.key); else set.add(c.key);
    }
    const list = cats.map(c => c.key).filter(k => set.has(k));
    await this.storage.put("watch", list);
    // Όσες έκλεισαν ξεχνούν ότι ειδοποίησαν, ώστε αν ξανανοίξουν να έρθει νέα ειδοποίηση.
    const sent = (await this.storage.get("sent")) || {};
    let changed = false;
    for (const k of Object.keys(sent)) if (!list.includes(k)) { delete sent[k]; changed = true; }
    if (changed) await this.storage.put("sent", sent);
    return this.showAlerts(msg);
  }

  async askWarn(arg) {
    const c = this.findCategory(arg);
    if (!c) return;
    await this.storage.put("ask", { type: "warn", key: c.key, at: this.now() / 1000 });
    const now = this.warnLimit(c.key, await this.warnMap());
    const p = this.provider(c.prov);
    const conv = p && p.cur !== "$"
      ? (this.rateOf(p) ? `\n(Οι τιμές του ${p.name} μετατρέπονται σε $ με τη σημερινή ισοτιμία.)`
        : `\n(Δεν βρέθηκε ισοτιμία σε $ για το ${p.name}: η προειδοποίηση δεν ενεργοποιείται.)`)
      : "";
    await this.send(`✏️ Όριο προειδοποίησης για ${c.name} (τώρα: ${now == null ? "χωρίς" : `$${usd(now)}`})\n` +
      "Γράψε την τιμή σε $, π.χ. 0.50. Πάνω από αυτήν το μήνυμα θα έχει ⚠️ ΠΡΟΣΟΧΗ.\n" +
      "Γράψε «όχι» για καμία προειδοποίηση." + conv, null, { reply_markup: { force_reply: true } });
  }

  /** «/warn 7 0.60», «/warn 20λ 0.20», «/warn όλα 0.50», «/warn 3 όχι», «/warn smsman 0.60». Χωρίς ορίσματα: δείχνει τις ρυθμίσεις. */
  async warnCommand(args) {
    if (!args.length) return this.showAlerts();
    const cats = this.categoryKeys();
    const which = parseDuration(args[0]);
    const tok = String(args[0]).toLowerCase();
    const byProv = cats.filter(c => c.prov && (c.prov.toLowerCase() === tok || c.pname.toLowerCase() === tok));
    const targets = which === "all" ? cats : byProv.length ? byProv : cats.filter(c => !c.prov && c.hours === which);
    const value = parseLimit(args.slice(1).join(" "));
    if (!targets.length || value.error) {
      return this.send("Γράψε π.χ.\n/warn 7 0.60 – 7 ημέρες, ⚠️ πάνω από $0.60\n/warn 20λ 0.20 – 20 λεπτά\n" +
        "/warn όλα 0.50 – όλες οι κατηγορίες\n/warn 3 όχι – 3 ημέρες χωρίς προειδοποίηση\n" +
        (this.multi() ? `/warn ${this.providers()[0].id} 0.60 – άλλος πάροχος (${this.providers().map(p => p.id).join(", ")})\n` : "") +
        `Διάρκειες: ${cats.filter(c => !c.prov).map(c => periodGr(c.hours)).join(", ")}`);
    }
    await this.setWarn(targets.map(c => c.key), value.value);
    return this.showAlerts();
  }

  async setWarn(keys, value) {
    const warn = await this.warnMap();
    for (const k of keys) warn[k] = value;
    await this.storage.put("warn", warn);
  }

  /** Διάγνωση: φτάνει το HeroSMS; (χωρίς να αλλάζει τίποτα) */
  async health() {
    await this.loadFx().catch(() => {});
    const out = { errorStreak: (await this.storage.get("errorStreak")) || 0, sent: (await this.storage.get("sent")) || {} };
    try {
      out.balance = await this.getBalance();
      out.offers = {};
      out.watch = await this.watchKeys();
      for (const key of out.watch) {
        try { out.offers[key] = await this.offerFor(key); } catch (e) { out.offers[key] = `σφάλμα: ${e.message}`; }
      }
      out.fx = this.fxCache ? { ...this.fxCache.rates, at: new Date(this.fxCache.at).toISOString() } : null;
      out.providers = {};
      for (const p of this.providers()) {
        try { out.providers[p.id] = await this.balanceFor(p.id); } catch (e) { out.providers[p.id] = `σφάλμα: ${e.message}`; }
      }
      out.ok = true;
    } catch (e) {
      out.ok = false;
      out.error = e.message;
    }
    return out;
  }

  // ------------------------------------------------------------ έλεγχος κάθε λεπτό (cron)

  async cron() {
    await this.loadFx().catch(() => {});
    const sent = (await this.storage.get("sent")) || {};
    const prices = (await this.storage.get("prices")) || {};
    let changed = false, error = null;
    const known = new Map(), pending = [];
    for (const key of await this.watchKeys()) {
      const prov = Bot.parseKey(key).prov;
      if (prov && !this.provider(prov)) continue; // πάροχος που αφαιρέθηκε από τις ρυθμίσεις
      let offer;
      try {
        offer = await this.offerFor(key);
      } catch (e) {
        if (prov) e.message = `${this.provName(prov)}: ${e.message}`;
        error = e;
        known.set(key, e);
        continue;
      }
      known.set(key, offer);
      const price = offer && Number.isFinite(offer[0]) ? offer[0] : null;
      const old = prices[key] ?? null;
      if (!this.available(offer)) {
        if (sent[key]) { sent[key] = null; changed = true; }
      } else if (!sent[key]) {
        pending.push({ key, offer, title: undefined, old: null });
        sent[key] = this.now();
        changed = true;
      } else if (old !== null && price !== null && price !== old) {
        // Ήδη διαθέσιμο, αλλά άλλαξε η τιμή: νέα ειδοποίηση με την αλλαγή.
        pending.push({ key, offer, title: `💲 Αλλαγή τιμής στο ${this.provName(prov)}!`, old });
      }
      // Η τιμή αποθηκεύεται πάντα (και χωρίς διαθέσιμους), για να συγκρίνεται την επόμενη φορά.
      if (price !== null && price !== old) { prices[key] = price; changed = true; }
    }
    // Η σύνοψη όλων των διαρκειών μπαίνει μόνο στο τελευταίο μήνυμα, με όσα διαβάστηκαν ήδη.
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      const extra = i === pending.length - 1 ? await this.overviewBlock(this.baseKey(), known) : "";
      await this.alert(p.key, p.offer, false, p.title, p.old, extra);
    }
    if (changed) {
      await this.storage.put("sent", sent);
      await this.storage.put("prices", prices);
    }
    await this.trackErrors(error);
    // Μία φορά τη μέρα: αθόρυβη αποθήκευση του ιστορικού HeroSMS (κρατά μόνο 30 ημέρες).
    if (this.now() - ((await this.storage.get("histAuto")) || 0) >= 86400_000 && !(await this.storage.get("hist"))) {
      await this.startHistory(null, true).catch(e => console.log("ιστορικό:", e.message));
    }
  }

  /** Μετράει συνεχόμενα σφάλματα· ειδοποιεί μία φορά όταν χαλάσει και μία όταν ξαναδουλέψει. */
  async trackErrors(error) {
    const streak = (await this.storage.get("errorStreak")) || 0;
    if (error) {
      console.log("σφάλμα ελέγχου:", error.message);
      await this.storage.put("errorStreak", streak + 1);
      if (streak + 1 === ERROR_ALERT_AFTER) {
        await this.send(`⚠️ Ο έλεγχος τιμών αποτυγχάνει εδώ και ${ERROR_ALERT_AFTER} λεπτά:\n${error.message}`);
      }
    } else if (streak) {
      await this.storage.put("errorStreak", 0);
      if (streak >= ERROR_ALERT_AFTER) await this.send("✅ Ο έλεγχος τιμών λειτουργεί ξανά.");
    }
  }

  // ------------------------------------------------------------ Telegram updates (webhook)

  async handleUpdate(upd) {
    // Το Telegram ξαναστέλνει ένα update αν δεν πάρει απάντηση: κάθε update εκτελείται μία φορά.
    const last = (await this.storage.get("lastUpdate")) || 0;
    if (upd.update_id <= last) return;
    await this.storage.put("lastUpdate", upd.update_id);
    try {
      await this.loadFx().catch(() => {});
      await this.handle(upd);
    } catch (e) {
      console.log("σφάλμα update:", e.message);
      try { await this.send(`⚠️ Σφάλμα: ${e.message}`); } catch { /* τίποτα άλλο να γίνει */ }
    }
  }

  async handle(upd) {
    const me = String(this.env.TELEGRAM_CHAT_ID);
    const cq = upd.callback_query;
    if (cq) {
      const msg = cq.message || {};
      if (String(msg.chat?.id) !== me) return;
      await this.tg("answerCallbackQuery", { callback_query_id: cq.id }).catch(() => {});
      let parts = String(cq.data || "").split("|");
      const demo = parts[parts.length - 1] === "d";
      if (demo) parts = parts.slice(0, -1);
      const [kind, key, arg] = parts;
      if (kind === "b") return this.prepare(key, arg, demo);
      if (kind === "a") return this.askQuantity(key, demo);
      if (kind === "c") {
        if (this.now() / 1000 - (msg.date || 0) > CONFIRM_TTL) {
          return this.edit(msg, "⌛ Η επιβεβαίωση έληξε. Πάτα ξανά ένα κουμπί αγοράς.");
        }
        return this.startPurchase(msg, key, Number(arg), demo, parts[3] != null ? Number(parts[3]) : null);
      }
      if (kind === "p") return this.pickCategory(key);
      if (kind === "o") return this.manualCheck(msg);
      if (kind === "cmp") return this.showCompare(msg);
      if (kind === "hi") return this.startHistory(msg);
      if (kind === "al") return this.showAlerts(msg);
      if (kind === "m") return this.mainMenu(msg);
      if (kind === "n") return this.numbersMenu(msg);
      if (kind === "h") return this.send(this.helpText());
      if (kind === "r" && ["list", "clean", "scan"].includes(key)) {
        return this.startReport(key, key === "scan" ? (this.env.SCAN_SENDER || DEFAULT_SENDER) : null);
      }
      if (kind === "fc") return this.askFinish();
      if (kind === "ls") return this.stopLive(key);
      if (kind === "w") return this.toggleWatch(msg, key);
      if (kind === "l") return this.askWarn(key);
      if (kind === "x") return this.edit(msg, "❌ Ακυρώθηκε.");
      if (kind === "xf") {
        await this.storage.delete("finPending");
        return this.edit(msg, "❌ Ακυρώθηκε το Complete activation. Δεν έγινε καμία αλλαγή.");
      }
      return;
    }
    const msg = upd.message;
    if (!msg || String(msg.chat?.id) !== me) return;
    const text = String(msg.text || "").trim();
    if (text === CHECK_TEXT || text === "/check") {
      await this.storage.delete("ask");
      return this.manualCheck();
    }
    const [cmd, ...args] = text.split(/\s+/);
    const command = cmd.toLowerCase().replace(/@.*$/, ""); // π.χ. /list@Kitsos_HeroSMS_bot
    if (command === "/start" || command === "/menu") {
      await this.storage.delete("ask");
      // Σβήνει τυχόν παλιό πληκτρολόγιο κάτω από το πεδίο γραφής, μετά δείχνει το μενού.
      if (command === "/start") await this.send("👋", null, { reply_markup: NO_KEYBOARD }).catch(() => {});
      return this.mainMenu();
    }
    if (command === "/numbers") {
      await this.storage.delete("ask");
      return this.numbersMenu();
    }
    if (command === "/help") return this.send(this.helpText());
    if (command === "/complete") return this.prepareFinish(args.join(" "));
    if (command === "/confirm") return this.confirmFinish(args.join(" "));
    if (command === "/all") {
      await this.storage.delete("ask");
      return this.manualCheck();
    }
    if (command === "/alerts") {
      await this.storage.delete("ask");
      return this.showAlerts();
    }
    if (command === "/warn") {
      await this.storage.delete("ask");
      return this.warnCommand(args);
    }
    if (command === "/list") return this.startReport("list");
    if (command === "/clean" || text === CLEAN_TEXT) return this.startReport("clean");
    if (command === "/scan") return this.startReport("scan", args.join(" ") || this.env.SCAN_SENDER || DEFAULT_SENDER);
    if (command === "/history") {
      await this.storage.delete("ask");
      return this.startHistory();
    }
    if (command === "/compare") {
      await this.storage.delete("ask");
      return this.showCompare();
    }
    if (command === "/balance") {
      if (!this.multi()) return this.send(`💰 Υπόλοιπο HeroSMS: $${(await this.getBalance()).toFixed(2)}`);
      return this.send(`💰 Υπόλοιπα\n${await this.balanceLines()}`);
    }
    if (command === "/demo") {
      // «/demo 0.60»: εικονική ειδοποίηση με άλλη τιμή (π.χ. για να δεις την προειδοποίηση).
      const key = this.baseKey();
      const p = Number(String(args[0] || "").replace(",", "."));
      return this.alert(key, args[0] && p > 0 ? [p, DEMO_OFFER[1]] : DEMO_OFFER, true);
    }
    const ask = await this.storage.get("ask");
    if (ask?.type === "fin") {
      await this.storage.delete("ask");
      if (this.now() / 1000 - ask.at >= ASK_TTL) return;
      return this.prepareFinish(text); // ίδιοι έλεγχοι ασφαλείας με το /complete
    }
    if (ask?.type === "warn") {
      if (this.now() / 1000 - ask.at >= ASK_TTL) { await this.storage.delete("ask"); return; }
      const v = parseLimit(text);
      if (v.error) return this.send(v.error);
      await this.storage.delete("ask");
      await this.setWarn([ask.key], v.value);
      return this.showAlerts();
    }
    if (ask && /^\d+$/.test(text) && Number(text) > 0 && this.now() / 1000 - ask.at < ASK_TTL) {
      await this.storage.delete("ask");
      return this.prepare(ask.key, text, ask.demo);
    }
    if (ask && text) return this.send("Γράψε μόνο έναν αριθμό, π.χ. 7");
  }

  /** /check, /all και «🔄 Ανανέωση»: ΕΝΑ μήνυμα με όλες τις κατηγορίες και κουμπιά αγοράς. msg: ανανεώνει αυτό το μήνυμα. */
  async manualCheck(msg = null) {
    const { text, rows, data } = await this.overviewMessage(this.baseKey());
    // Ό,τι είδες εδώ δεν ξαναστέλνεται από τον αυτόματο έλεγχο (ούτε ως «διαθέσιμο» ούτε ως «αλλαγή τιμής»).
    const sent = (await this.storage.get("sent")) || {};
    for (const it of data.items) {
      if (!it.watched || !it.offer) continue;
      await this.rememberPrice(it.key, it.offer[0]);
      if (this.available(it.offer)) sent[it.key] = this.now();
    }
    await this.storage.put("sent", sent);
    return msg ? this.edit(msg, text, rows) : this.send(text, rows);
  }

  // ------------------------------------------------------------ μενού με κουμπιά

  /** Αρχικό μενού: υπόλοιπο, ειδοποιήσεις, και τρία κουμπιά για όλα. */
  async mainMenu(msg = null) {
    const multi = this.multi();
    let bal;
    if (multi) {
      bal = `\n${await this.balanceLines()}`;
    } else {
      try { bal = ` $${(await this.getBalance()).toFixed(2)}`; } catch (e) { bal = ` — (${e.title || e.message})`; }
    }
    const watched = new Set(await this.watchKeys());
    const on = this.categoryKeys().filter(c => watched.has(c.key)).map(c => c.name);
    const live = await this.storage.get("live");
    const waiting = live ? live.items.filter(i => i.state === "wait").length : 0;
    const name = (await this.label(this.baseKey())).split(" – ").slice(0, 2).join(" – ");
    const text = `🤖 ${multi ? "Αριθμοί SMS" : "HeroSMS"} – ${name}\n\n` +
      `💰 ${multi ? "Υπόλοιπα" : "Υπόλοιπο"}:${bal}\n` +
      `🔔 Ειδοποίηση για: ${on.length ? on.join(", ") : "καμία"}` +
      (waiting ? `\n📲 Live: ${waiting} αριθμοί 20 λεπτών περιμένουν SMS` : "") +
      "\n\nΤι θέλεις να κάνεις;";
    const rows = [
      multi
        ? [{ text: "🔍 Διαθέσιμοι & αγορά", callback_data: "o" }, { text: "📈 Σύγκριση τιμών", callback_data: "cmp" }]
        : [{ text: "🔍 Διαθέσιμοι & αγορά", callback_data: "o" }],
      [{ text: "📱 Οι αριθμοί μου", callback_data: "n" }, { text: "🔔 Ειδοποιήσεις", callback_data: "al" }],
      [{ text: "📒 Ιστορικό εξόδων", callback_data: "hi" }, { text: "❓ Βοήθεια", callback_data: "h" }],
    ];
    return msg ? this.edit(msg, text, rows) : this.send(text, rows);
  }

  /** «• HeroSMS: $52.09» για κάθε πάροχο και «💵 Σύνολο» σε $ (ένα σφάλμα δεν κρύβει τους υπόλοιπους). */
  async balanceLines() {
    const lines = [], missing = [];
    let total = 0;
    for (const prov of [null, ...this.providers().map(p => p.id)]) {
      try {
        const b = await this.balanceFor(prov);
        lines.push(`• ${this.provName(prov)}: ${prov ? this.money(prov, b.toFixed(2)) : `$${b.toFixed(2)}`}`);
        const rate = prov ? this.rateOf(this.provider(prov)) : 1;
        if (rate) total += b * rate; else missing.push(this.provName(prov));
      } catch (e) {
        lines.push(`• ${this.provName(prov)}: — (${e.title || e.message})`);
        missing.push(this.provName(prov));
      }
    }
    lines.push(`💵 Σύνολο: $${fix2(total)}${missing.length ? ` (χωρίς ${missing.join(", ")})` : ""}`);
    return lines.join("\n");
  }

  /** Όλα όσα αφορούν τους αριθμούς που έχεις ήδη: λίστα, καθαρή λίστα, SMS, Complete activation. */
  numbersMenu(msg = null) {
    const text = "📱 Οι αριθμοί μου\n\n" +
      "📋 Λίστα – κάθε αριθμός με ημερομηνίες και SMS\n" +
      "🧾 Μόνο αριθμοί – 69xxxxxxxx, ένας ανά γραμμή\n" +
      `📩 SMS από ${this.env.SCAN_SENDER || DEFAULT_SENDER} – ολόκληρα τα μηνύματα\n` +
      "✅ Complete activation – σε θέσεις της λίστας, με κωδικό επιβεβαίωσης\n\n" +
      "(Οι αριθμοί 20 λεπτών δεν μπαίνουν στη λίστα· τα SMS τους έρχονται live.)";
    const rows = [
      [{ text: "📋 Λίστα", callback_data: "r|list" }, { text: "🧾 Μόνο αριθμοί", callback_data: "r|clean" }],
      [{ text: `📩 SMS από ${this.env.SCAN_SENDER || DEFAULT_SENDER}`, callback_data: "r|scan" }],
      [{ text: "✅ Complete activation…", callback_data: "fc" }],
      [{ text: "⬅️ Μενού", callback_data: "m" }],
    ];
    return msg ? this.edit(msg, text, rows) : this.send(text, rows);
  }

  /** «✅ Complete activation…»: ζητά τις θέσεις. Χωρίς πρόσφατη λίστα, ζητά πρώτα να τη δεις. */
  async askFinish() {
    const snap = await this.storage.get("snapshot");
    if (!snap || this.now() - snap.at > SNAPSHOT_TTL * 1000) {
      return this.send("Για Complete activation δες πρώτα τη λίστα: οι θέσεις αναφέρονται σε αυτήν.\n" +
        "(Η λίστα ισχύει 60 λεπτά και μόνο μέχρι το επόμενο Complete activation.)",
        [[{ text: "📋 Λίστα", callback_data: "r|list" }, { text: "🧾 Μόνο αριθμοί", callback_data: "r|clean" }]]);
    }
    await this.storage.put("ask", { type: "fin", at: this.now() / 1000 });
    return this.send(`✏️ Γράψε τις θέσεις από τη λίστα της ${fmtDate(new Date(snap.at).toISOString())} ` +
      `(${snap.items.length} αριθμοί), π.χ. 350-400 ή 5 ή 1-3,7\n` +
      "Θα δεις σύνοψη και κωδικό επιβεβαίωσης πριν γίνει οτιδήποτε.", null, { reply_markup: { force_reply: true } });
  }

  helpText() {
    return "❓ Βοήθεια\n\n" +
      "Στο Menu του bot υπάρχουν μόνο 4 εντολές:\n" +
      "/menu – αρχικό μενού με κουμπιά\n" +
      "/check – τι υπάρχει τώρα σε κάθε διάρκεια, με αγορά\n" +
      "/numbers – οι αριθμοί μου (λίστα, SMS, Complete activation)\n" +
      "/alerts – ειδοποιήσεις και όριο ⚠️ για κάθε διάρκεια\n\n" +
      "Γράφονται και με το χέρι:\n" +
      "/list · /clean · /scan [ΑΠΟΣΤΟΛΕΑΣ] · /complete 350-400 · /balance\n" +
      "/warn 7 0.60 · /warn όλα 0.50 · /warn 3 όχι\n" +
      (this.multi() ? "/compare – σύγκριση τιμών όλων των παρόχων\n" : "") +
      "/history – ιστορικό εξόδων ανά πάροχο και ημέρα\n" +
      "/demo – δοκιμή με εικονικές αγορές (/demo 0.60: με άλλη τιμή)\n\n" +
      "🔔 Ειδοποίηση έρχεται όταν βγουν διαθέσιμοι και σε κάθε αλλαγή τιμής, για όσες διάρκειες έχεις ✅. " +
      `Αν η τιμή ξεπερνά το όριο της διάρκειας (αρχικά $${usd(this.priceWarnLimit())}), το μήνυμα ξεκινά με ⚠️ ΠΡΟΣΟΧΗ.\n` +
      "📲 Αριθμοί 20 λεπτών: μετά την αγορά, κάθε SMS έρχεται live εδώ.\n" +
      (this.multi()
        ? `🏪 Πάροχοι: HeroSMS, ${this.providers().map(p => p.name).join(", ")}. Από τους άλλους παρόχους: αριθμοί 20 λεπτών. ` +
          "Λίστα και Complete activation μόνο για HeroSMS.\n"
        : "") +
      "Κάθε αγορά και κάθε Complete activation ζητά πάντα επιβεβαίωση. Το bot δεν ακυρώνει ποτέ αριθμό.";
  }

  async askQuantity(key, demo) {
    await this.storage.put("ask", { key, demo, at: this.now() / 1000 });
    await this.send(`✏️ Πόσους αριθμούς θέλεις να αγοράσεις;\n${await this.label(key)}\nΓράψε μόνο τον αριθμό, π.χ. 7`,
      null, { reply_markup: { force_reply: true } });
  }

  /** Σύνοψη (πόσοι, κόστος, υπόλοιπο) με κουμπιά Επιβεβαίωση / Ακύρωση. */
  async prepare(key, wanted, demo) {
    const { prov } = Bot.parseKey(key);
    const p = prov ? this.providerOf(prov) : null;
    const offer = demo ? DEMO_OFFER : await this.offerFor(key);
    if (!offer || offer[1] <= 0) return this.send(`😕 Δεν υπάρχουν πλέον διαθέσιμοι αριθμοί.\n${await this.label(key)}`);
    const [price, qty] = offer;
    const balance = await this.balanceFor(prov);
    const m = x => (prov ? this.money(prov, x) : `$${x}`);
    const affordable = price > 0 ? Math.floor(balance / price) : qty;
    const limit = this.env.MAX_BUY ? Number(this.env.MAX_BUY) : null;
    let n = wanted === "all" ? qty : Math.min(Number(wanted), qty);
    const notes = [];
    if (wanted !== "all" && Number(wanted) > qty) notes.push(`Υπάρχουν μόνο ${qty} διαθέσιμοι.`);
    if (n > affordable) { notes.push(`Το υπόλοιπο φτάνει για ${affordable}.`); n = affordable; }
    if (limit && n > limit) { notes.push(`Όριο MAX_BUY: ${limit}.`); n = limit; }
    if (p?.maxOpen && n > p.maxOpen) { notes.push(`Το ${p.name} επιτρέπει έως ${p.maxOpen} ανοιχτούς αριθμούς.`); n = p.maxOpen; }
    if (n <= 0) return this.send(`💸 Δεν φτάνει το υπόλοιπο (${m(balance.toFixed(2))}) ούτε για έναν αριθμό (${m(price)}).`);
    const d = demo ? "|d" : "";
    const total = (price * n).toFixed(2);
    const converted = p && p.cur !== "$" && this.rateOf(p)
      ? `Τα ποσά του ${p.name} μετατρέπονται σε $ με τη σημερινή ισοτιμία.\n` : "";
    const text = this.priceWarning(price, this.warnLimit(key, await this.warnMap()), key) + (demo ? "🧪 DEMO – η αγορά θα είναι εικονική\n" : "") +
      `🛒 Αγορά ${n} αριθμών\n${await this.label(key)}\n` +
      `Τιμή: ~${this.priceStr(key, price)} / αριθμό → σύνολο ~${m(total)}\n` + converted +
      `Υπόλοιπο${this.multi() ? ` ${this.provName(prov)}` : ""}: ${m(balance.toFixed(2))}\n` + (notes.length ? notes.join("\n") + "\n" : "") +
      (p ? "Τα SMS έρχονται live εδώ.\n" : "") +
      `🛡️ Αν η τιμή ανέβει πάνω από ${this.priceStr(key, price)}, η αγορά σταματά και σε ρωτά αν θα συνεχίσεις.\n` +
      "\nΕπιβεβαιώνεις; (λήγει σε 5 λεπτά)";
    // Η τιμή που βλέπεις μπαίνει στο κουμπί: είναι το ανώτατο όριο της αγοράς.
    return this.send(text, [[{ text: "✅ Επιβεβαίωση", callback_data: `c|${key}|${n}|${price}${d}` },
      { text: "❌ Ακύρωση", callback_data: "x" }]]);
  }

  // ------------------------------------------------------------ αγορά σε παρτίδες (alarm)

  async startPurchase(msg, key, n, demo, maxPrice = null) {
    if (await this.storage.get("job")) {
      return this.send("⏳ Υπάρχει ήδη αγορά σε εξέλιξη. Περίμενε να τελειώσει.");
    }
    if (!(maxPrice > 0) && !demo) {
      // Παλιό κουμπί χωρίς τιμή: όριο = η τιμή αυτή τη στιγμή.
      const o = await this.offerFor(key);
      if (!o || o[1] <= 0) return this.edit(msg, `😕 Δεν υπάρχουν πλέον διαθέσιμοι αριθμοί.\n${await this.label(key)}`);
      maxPrice = o[0];
    }
    const job = { key, n, demo, bought: [], stop: null, maxPrice: demo ? null : Number(maxPrice), checkedAt: -1,
      msg: { chat: { id: msg.chat.id }, message_id: msg.message_id } };
    // Άλλοι πάροχοι δεν λένε πόσο χρέωσαν: το ιστορικό εξόδων κρατά τη διαφορά υπολοίπου πριν/μετά.
    const { prov } = Bot.parseKey(key);
    if (prov && !demo) {
      try { job.balBefore = await this.balanceFor(prov); } catch { job.balBefore = null; }
    }
    await this.storage.put("job", job);
    await this.edit(job.msg, `⏳ Αγορά ${n} αριθμών σε εξέλιξη… 0/${n}\n${await this.label(key)}`);
    await this.storage.setAlarm(this.now());
  }

  /**
   * Κάθε alarm κάνει ΕΝΑ βήμα (όριο 50 κλήσεων ανά εκτέλεση): αγορές, Complete, λίστα/σάρωση,
   * ή έναν γύρο live SMS. Όταν υπάρχουν και τα δύο, εναλλάσσονται.
   */
  async alarm() {
    await this.loadFx().catch(() => {});
    const busy = async () => !!((await this.storage.get("job")) || (await this.storage.get("fin")) ||
      (await this.storage.get("report")) || (await this.storage.get("hist")));
    const live = await this.storage.get("live");
    const liveDue = !!live && this.now() >= (live.next || 0);
    if (liveDue && (!(await busy()) || this.lastStepWasWork)) {
      this.lastStepWasWork = false;
      await this.liveStep();
    } else if (await busy()) {
      this.lastStepWasWork = true;
      (await this.storage.get("job")) ? await this.purchaseStep()
        : (await this.storage.get("fin")) ? await this.finishStep()
        : (await this.storage.get("report")) ? await this.reportStep()
        : await this.historyStep();
    }
    if (await busy()) {
      await this.storage.setAlarm(this.now()); // συνέχεια στο επόμενο βήμα
    } else {
      const l = await this.storage.get("live");
      if (l) await this.storage.setAlarm(Math.max(this.now(), l.next || 0)); // επόμενος γύρος live
    }
  }

  /** Μια παρτίδα αγορών. Επιστρέφει true αν μένουν κι άλλες. */
  async purchaseStep() {
    const job = await this.storage.get("job");
    if (!job) return false;
    for (let i = 0; i < BATCH && job.bought.length < job.n && !job.stop; i++) {
      // Έλεγχος τιμής πριν από τον 1ο αριθμό και ανά PRICE_CHECK_EVERY: αν ανέβηκε πάνω από όση επιβεβαίωσες, σταματά.
      if (job.maxPrice != null && job.checkedAt !== job.bought.length && job.bought.length % PRICE_CHECK_EVERY === 0) {
        job.checkedAt = job.bought.length;
        let o;
        try {
          o = await this.offerFor(job.key);
        } catch (e) {
          job.stop = `δεν μπόρεσα να ελέγξω την τιμή (${e.message})`;
          job.paused = { reason: "check" };
          await this.storage.put("job", job);
          break;
        }
        if (o && o[1] > 0 && o[0] > job.maxPrice + PRICE_EPS) {
          job.stop = `η τιμή ανέβηκε: ${this.priceStr(job.key, job.maxPrice)} → ${this.priceStr(job.key, o[0])}`;
          job.paused = { reason: "price", price: o[0] };
          await this.storage.put("job", job);
          break;
        }
      }
      try {
        const b = job.demo
          ? { number: `30690000${String(job.bought.length).padStart(4, "0")}`, id: `demo${job.bought.length}`, cost: DEMO_OFFER[0], end: "—" }
          : await this.buyFor(job.key);
        job.bought.push(b);
        // Ο πάροχος χρέωσε περισσότερο από όσο επιβεβαίωσες: ο αριθμός κρατιέται, η αγορά σταματά.
        if (job.maxPrice != null && b.cost != null && Number(b.cost) > job.maxPrice + PRICE_EPS) {
          job.stop = `η τιμή ανέβηκε: ${this.priceStr(job.key, job.maxPrice)} → ${this.priceStr(job.key, Number(b.cost))}`;
          job.paused = { reason: "price", price: Number(b.cost) };
        }
      } catch (e) {
        job.stop = e.message; // π.χ. NO_NUMBERS, NO_BALANCE: σταματά
      }
      await this.storage.put("job", job); // κάθε αριθμός αποθηκεύεται αμέσως: δεν χάνεται, δεν ξαναγοράζεται
    }
    if (job.bought.length < job.n && !job.stop) {
      await this.edit(job.msg, `⏳ Αγορά ${job.n} αριθμών σε εξέλιξη… ${job.bought.length}/${job.n}\n${await this.label(job.key)}`);
      return true;
    }
    await this.finish(job);
    return false;
  }

  // ------------------------------------------------------------ /list και /scan

  /** Ξεκινά λίστα ενεργών αριθμών (type "list") ή σάρωση SMS από αποστολέα (type "scan"). */
  async startReport(type, sender = null) {
    if (await this.storage.get("report")) return this.send("⏳ Υπάρχει ήδη λίστα/σάρωση σε εξέλιξη. Περίμενε λίγο.");
    await this.storage.put("report", { type, sender, page: 1, total: null, listed: false, items: [], queue: null, matches: {} });
    if (type === "list") await this.send("⏳ Διαβάζω τους ενεργούς αριθμούς…");
    if (type === "scan") await this.send(`⏳ Σαρώνω τα SMS όλων των αριθμών για «${sender}»…`);
    // η «clean» δεν στέλνει τίποτα άλλο εκτός από τους αριθμούς
    await this.storage.setAlarm(this.now());
  }

  /** Ένα βήμα (έως STEP_BUDGET κλήσεις). Επιστρέφει true αν μένει δουλειά. */
  async reportStep() {
    const rep = await this.storage.get("report");
    if (!rep) return false;
    let calls = 0;
    try {
      // 1. Όλες οι σελίδες των ενεργών αριθμών (έρχονται από τον νεότερο στον παλαιότερο).
      while (!rep.listed && calls < STEP_BUDGET) {
        const d = await this.heroV1("/activations", { size: PAGE_SIZE, page: rep.page });
        calls++;
        const data = d.data || [];
        if (d.meta?.total != null) rep.total = d.meta.total;
        const seen = new Set(rep.items.map(a => a.id));
        for (const a of data) if (!seen.has(String(a.id))) rep.items.push(compact(a));
        rep.page++;
        if (data.length < PAGE_SIZE || d.meta?.hasMore === false && d.meta?.total == null ||
            (rep.total != null && (rep.page - 1) * PAGE_SIZE >= rep.total)) rep.listed = true;
        await this.storage.put("report", rep);
      }
      if (!rep.listed) return true;

      if (rep.type === "scan") {
        // 2. Όσοι έχουν ένα SMS: φαίνεται ήδη στη λίστα. Όσοι έχουν περισσότερα: ζητάμε όλα τους τα SMS.
        if (!rep.queue) {
          rep.queue = [];
          for (const a of rep.items) {
            if (a.otpCount > 1) rep.queue.push(a.id);
            else if (a.last && sameSender(a.last.from, rep.sender)) addMatch(rep, a.id, a.last);
          }
        }
        while (rep.queue.length && calls < STEP_BUDGET) {
          const id = rep.queue[0];
          for (let page = 1; calls < STEP_BUDGET; page++) {
            const d = await this.heroV1(`/activations/${id}/otp`, { size: PAGE_SIZE, page });
            calls++;
            for (const m of d.data || []) {
              if (sameSender(m.phoneFrom, rep.sender)) {
                addMatch(rep, id, { from: m.phoneFrom, text: m.smsText, code: m.smsCode, at: m.receivedAt });
              }
            }
            if ((d.data || []).length < PAGE_SIZE || d.meta?.hasMore === false) { rep.queue.shift(); break; }
          }
          await this.storage.put("report", rep);
        }
        if (rep.queue.length) return true;
      }
    } catch (e) {
      await this.storage.delete("report");
      await this.send(`⚠️ Σφάλμα στο /${rep.type}: ${e.message}`);
      return false;
    }
    await this.storage.delete("report");
    if (rep.type === "list") await this.sendList(rep);
    else if (rep.type === "clean") await this.sendClean(rep);
    else await this.sendScan(rep);
    return false;
  }

  /**
   * Ενεργοί αριθμοί ενοικίασης, νεότερος → παλαιότερος. Σε αυτούς αναφέρονται οι θέσεις του /complete.
   * Οι αριθμοί 20 λεπτών (subtype 1) ΔΕΝ μπαίνουν, ώστε να μη μετακινούν τις θέσεις.
   */
  activeItems(rep) {
    const now = new Date(this.now()).toISOString();
    return rep.items.filter(a => (!a.expiredAt || a.expiredAt > now) && a.sub !== 1)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  /** Πόσοι ενεργοί αριθμοί 20 λεπτών έμειναν έξω από τη λίστα. */
  shortCount(rep) {
    const now = new Date(this.now()).toISOString();
    return rep.items.filter(a => (!a.expiredAt || a.expiredAt > now) && a.sub === 1).length;
  }

  /** Μόνο οι αριθμοί σε μορφή 69xxxxxxxx, ένας ανά γραμμή, χωρίς τίποτα άλλο. */
  // ------------------------------------------------------------ /complete (Complete activation)
  // Μη αναστρέψιμο: ο αριθμός σταματά να λαμβάνει SMS και τα χρήματα δεν επιστρέφονται. Γι' αυτό:
  // θέσεις μόνο από τη λίστα που είδες, σύνοψη, γραπτός κωδικός μίας χρήσης, εκτέλεση βήμα-βήμα.

  async prepareFinish(spec) {
    if (!spec.trim()) {
      return this.send("Γράψε τις θέσεις από το /list ή το /clean, π.χ.\n/complete 350-400\n/complete 5\n/complete 1-3,7,10-12");
    }
    if ((await this.storage.get("job")) || (await this.storage.get("fin"))) {
      return this.send("⏳ Υπάρχει ήδη αγορά ή Complete activation σε εξέλιξη. Περίμενε να τελειώσει.");
    }
    const snap = await this.storage.get("snapshot");
    if (!snap || this.now() - snap.at > SNAPSHOT_TTL * 1000) {
      return this.send("Γράψε πρώτα /list ή /clean, για να δεις τη λίστα στην οποία αναφέρονται οι θέσεις.\n" +
        "(Η λίστα ισχύει 60 λεπτά και μόνο μέχρι το επόμενο Complete activation.)");
    }
    const parsed = parsePositions(spec, snap.items.length);
    if (parsed.error) return this.send(`❌ ${parsed.error}\nΔεν έγινε καμία αλλαγή.`);
    const items = parsed.positions.map(pos => ({ pos, ...snap.items[pos - 1] }));
    const code = 1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000);
    await this.storage.put("finPending", { items, code, at: this.now() });
    const first = items[0], last = items[items.length - 1];
    await this.sendLines(
      "⚠️ COMPLETE ACTIVATION – ΜΗ ΑΝΑΣΤΡΕΨΙΜΟ\n" +
      "Οι αριθμοί θα σταματήσουν να λαμβάνουν SMS και τα χρήματα ΔΕΝ επιστρέφονται.\n\n" +
      `Θέσεις: ${parsed.normalized} από τη λίστα της ${fmtDate(new Date(snap.at).toISOString())} (${snap.items.length} αριθμοί)\n` +
      `Σύνολο: ${items.length} αριθμοί\n` +
      `Πρώτος: #${first.pos} ${localPhone(first.phone)}\nΤελευταίος: #${last.pos} ${localPhone(last.phone)}\n\nΌλοι:`,
      items.map(it => `#${it.pos} ${localPhone(it.phone)}`));
    await this.send(`Για επιβεβαίωση γράψε ακριβώς:\n/confirm ${code}\n\n` +
      `(ισχύει ${FIN_CODE_TTL / 60} λεπτά και μία φορά· λάθος κωδικός = ακύρωση)`,
      [[{ text: "❌ Ακύρωση", callback_data: "xf" }]]);
  }

  async confirmFinish(codeArg) {
    const p = await this.storage.get("finPending");
    if (!p) return this.send("Δεν υπάρχει εκκρεμές Complete activation. Ξεκίνα με /complete.");
    await this.storage.delete("finPending"); // μίας χρήσης, ό,τι κι αν γίνει παρακάτω
    if (this.now() - p.at > FIN_CODE_TTL * 1000) return this.send("⌛ Ο κωδικός έληξε. Δεν έγινε καμία αλλαγή.");
    if (codeArg.trim() !== String(p.code)) return this.send("❌ Λάθος κωδικός. Ακυρώθηκε, δεν έγινε καμία αλλαγή.");
    if ((await this.storage.get("job")) || (await this.storage.get("fin"))) {
      return this.send("⏳ Υπάρχει ήδη αγορά ή Complete activation σε εξέλιξη. Δεν έγινε καμία αλλαγή.");
    }
    await this.storage.delete("snapshot"); // μετά από αυτό οι θέσεις αλλάζουν: χρειάζεται νέο /list
    const msg = await this.send(`⏳ Complete activation σε εξέλιξη… 0/${p.items.length}`);
    await this.storage.put("fin", { items: p.items, idx: 0, done: [], failed: [], stop: null,
      msg: { chat: { id: msg.chat.id }, message_id: msg.message_id } });
    await this.storage.setAlarm(this.now());
  }

  /** Ένα βήμα ολοκληρώσεων. Επιστρέφει true αν μένουν κι άλλες. */
  async finishStep() {
    const fin = await this.storage.get("fin");
    if (!fin) return false;
    for (let calls = 0; fin.idx < fin.items.length && !fin.stop && calls < STEP_BUDGET; calls++) {
      const it = fin.items[fin.idx];
      try {
        await this.heroV1(`/activations/${encodeURIComponent(it.id)}/finish`, {}, "POST");
        fin.done.push(it);
      } catch (e) {
        // Γενικό σφάλμα (κλειδί, όριο, server, δίκτυο): σταματά όλο, χωρίς να προχωρήσει.
        if (!e.status || e.status === 401 || e.status === 403 || e.status === 429 || e.status >= 500) {
          fin.stop = e.message;
          await this.storage.put("fin", fin);
          break;
        }
        fin.failed.push({ ...it, reason: e.message }); // σφάλμα μόνο αυτού του αριθμού: συνεχίζει
      }
      fin.idx++;
      await this.storage.put("fin", fin); // κάθε ολοκλήρωση αποθηκεύεται αμέσως
    }
    if (fin.idx < fin.items.length && !fin.stop) {
      await this.edit(fin.msg, `⏳ Complete activation σε εξέλιξη… ${fin.idx}/${fin.items.length}`);
      return true;
    }
    await this.storage.delete("fin");
    const notDone = fin.items.slice(fin.idx);
    let head = `${fin.done.length === fin.items.length ? "✅" : "⚠️"} Complete activation: ` +
      `${fin.done.length}/${fin.items.length} ολοκληρώθηκαν`;
    if (fin.failed.length) head += `\n❌ ${fin.failed.length} απέτυχαν (δεν άλλαξαν)`;
    if (fin.stop) head += `\n⛔ Σταμάτησε: ${fin.stop}\n${notDone.length} δεν έγιναν (δεν άλλαξαν)`;
    head += "\nΓια νέο /complete γράψε πρώτα ξανά /list (οι θέσεις άλλαξαν).";
    await this.edit(fin.msg, head);
    const lines = [
      ...fin.failed.map(it => `❌ #${it.pos} ${localPhone(it.phone)} – ${it.reason}`),
      ...notDone.map(it => `⏸ #${it.pos} ${localPhone(it.phone)} – δεν έγινε`),
    ];
    if (lines.length) await this.sendLines("Αριθμοί που ΔΕΝ ολοκληρώθηκαν:", lines);
    console.log(`complete: ${fin.done.length}/${fin.items.length} ${fin.stop || ""}`);
    return false;
  }

  /** Κρατά τη λίστα που είδες (ίδια σειρά με /list και /clean): σε αυτή αναφέρονται οι θέσεις του /complete. */
  async saveSnapshot(active) {
    await this.storage.put("snapshot", { at: this.now(), items: active.map(a => ({ id: a.id, phone: a.phone })) });
  }

  async sendClean(rep) {
    const active = this.activeItems(rep);
    await this.saveSnapshot(active);
    if (!active.length) return this.send("📋 Δεν υπάρχουν ενεργοί αριθμοί.");
    let msg = "";
    for (const line of active.map(a => localPhone(a.phone))) {
      if (msg.length + line.length + 1 > 4000) { await this.send(msg); msg = ""; }
      msg += (msg ? "\n" : "") + line;
    }
    if (msg) await this.send(msg);
  }

  async sendList(rep) {
    const active = this.activeItems(rep);
    await this.saveSnapshot(active);
    const short = this.shortCount(rep);
    const note = short ? `\n(+${short} αριθμοί 20 λεπτών δεν μπαίνουν στη λίστα)` : "";
    if (!active.length) return this.send("📋 Δεν υπάρχουν ενεργοί αριθμοί." + note);
    const lines = active.map((a, i) =>
      `${i + 1}. +${a.phone} · ${fmtDate(a.createdAt)} → ${fmtDate(a.expiredAt)}${a.otpCount ? ` · 📩 ${a.otpCount}` : ""}`);
    await this.sendLines(`📋 Ενεργοί αριθμοί: ${active.length} (νεότερος → παλαιότερος)\nαγορά → λήξη · 📩 = SMS${note}`, lines);
  }

  async sendScan(rep) {
    const now = new Date(this.now()).toISOString();
    const active = rep.items.filter(a => !a.expiredAt || a.expiredAt > now);
    const byId = Object.fromEntries(active.map(a => [a.id, a]));
    const hits = Object.entries(rep.matches).filter(([id]) => byId[id])
      .map(([id, ms]) => ({ a: byId[id], ms: ms.sort((x, y) => String(y.at).localeCompare(String(x.at))) }))
      .sort((x, y) => String(y.ms[0].at).localeCompare(String(x.ms[0].at)));
    const withSms = active.filter(a => a.otpCount > 0).length;
    if (!hits.length) {
      return this.send(`🔎 Κανένας αριθμός δεν έχει λάβει SMS από «${rep.sender}».\n` +
        `Σαρώθηκαν ${active.length} ενεργοί αριθμοί (${withSms} με SMS).`);
    }
    // Κάθε αριθμός με ΟΛΑ τα μηνύματα του αποστολέα, ολόκληρα (νεότερο πρώτο).
    const lines = hits.map(({ a, ms }, i) => {
      const smsBlocks = ms.map(m => {
        // Το HeroSMS βάζει συχνά όλο το μήνυμα στο «code»: αν δεν υπάρχει text, το μήνυμα είναι εκεί.
        const text = fullText(m.text || m.code || "");
        const code = String(m.code || "").trim();
        const codeLine = /^[\w-]{3,10}$/.test(code) && code !== text ? `\n🔑 Κωδικός: ${code}` : "";
        return `🕒 ${fmtDate(m.at)}${codeLine}\n${text || "(χωρίς κείμενο)"}`;
      });
      const block = `━━━━━━━━━━\n${i + 1}. +${a.phone}${ms.length > 1 ? ` · ${ms.length} SMS` : ""}\n` + smsBlocks.join("\n\n");
      return block.length > 3800 ? block.slice(0, 3800) + "…" : block; // ένα μήνυμα Telegram χωράει έως 4096
    });
    await this.sendLines(`🔎 SMS από «${rep.sender}»: ${hits.length} αριθμοί\n` +
      `(σαρώθηκαν ${active.length} ενεργοί, ${withSms} με SMS · νεότερο → παλαιότερο)`, lines);
  }

  /** Στέλνει μια λίστα σε όσα μηνύματα χρειάζονται (όριο Telegram: 4096 χαρακτήρες). */
  async sendLines(header, lines) {
    let msg = header + "\n";
    for (const line of lines) {
      if (msg.length + line.length + 1 > 3900) { await this.send(msg.trim()); msg = ""; }
      msg += "\n" + line;
    }
    if (msg.trim()) await this.send(msg.trim());
  }

  async finish(job) {
    await this.storage.delete("job");
    const { prov, hours } = Bot.parseKey(job.key);
    const total = job.bought.reduce((s, b) => s + (b.cost != null ? Number(b.cost) : 0), 0);
    let head = (job.demo ? "🧪 DEMO – καμία πραγματική αγορά\n" : "") +
      `${job.bought.length ? "✅" : "❌"} Αγοράστηκαν ${job.bought.length}/${job.n}\n${await this.label(job.key)}\n`;
    if (total) head += `Κόστος: ${prov ? this.money(prov, total.toFixed(2)) : `$${total.toFixed(2)}`}\n`;
    if (job.stop) head += `Σταμάτησε: ${job.stop}\n`;
    await this.edit(job.msg, head.trim());
    const lines = job.bought.map(b => `+${b.number}  (id ${b.id}, λήξη ${/T\d\d:/.test(String(b.end)) ? fmtDate(b.end) : b.end})`);
    for (let i = 0; i < lines.length; i += 50) { // έως 4096 χαρακτήρες ανά μήνυμα
      await this.send("📱 Αριθμοί:\n" + lines.slice(i, i + 50).join("\n"));
    }
    console.log(`αγορά ${job.key}: ${job.bought.length}/${job.n} ${job.demo ? "(demo)" : ""} ${job.stop || ""}`);
    // 20 λεπτά: ζωντανή αναμονή SMS, κάθε κωδικός έρχεται στο Telegram μόλις φτάσει.
    if (!hours && !job.demo && job.bought.length) await this.startLive(job.bought, prov);
    if (prov && !job.demo && job.bought.length) await this.recordSpend(job);
    // Σταμάτησε λόγω τιμής (ή δεν ελέγχθηκε η τιμή): ρωτά αν θα συνεχίσει. Η συνέχεια περνά από νέα επιβεβαίωση.
    if (job.paused && !job.demo) {
      const sent = (await this.storage.get("sent")) || {};
      sent[job.key] = this.now();
      await this.storage.put("sent", sent);
      const left = job.n - job.bought.length;
      const why = job.paused.reason === "price"
        ? `💲 Η αγορά σταμάτησε: η τιμή ανέβηκε από ${this.priceStr(job.key, job.maxPrice)} σε ${this.priceStr(job.key, job.paused.price)} ανά αριθμό.`
        : `⚠️ Η αγορά σταμάτησε: ${job.stop}.`;
      return this.send(`${why}\nΑγοράστηκαν ${job.bought.length}/${job.n} · ${await this.label(job.key)}\n\n` +
        `Θέλεις να συνεχίσεις τους υπόλοιπους ${left}${job.paused.reason === "price" ? " στη νέα τιμή" : ""}; ` +
        "Θα δεις πρώτα νέα σύνοψη για επιβεβαίωση.",
        [[{ text: `▶️ Συνέχεια (${left})`, callback_data: `b|${job.key}|${left}` }, { text: "⏹ Όχι, σταματώ", callback_data: "x" }]]);
    }
    // Ρωτάει αμέσως για τους υπόλοιπους.
    let rest;
    try {
      rest = job.demo ? [DEMO_OFFER[0], DEMO_OFFER[1] - job.bought.length] : await this.offerFor(job.key);
    } catch {
      return;
    }
    if (rest && !job.demo) await this.rememberPrice(job.key, rest[0]);
    if (rest && rest[1] > 0) {
      // Χωρίς σύνοψη διαρκειών: το βήμα αγοράς έχει ήδη κάνει πολλές κλήσεις (όριο 50).
      await this.alert(job.key, rest, job.demo, `📦 Απομένουν ${rest[1]} διαθέσιμοι – θέλεις κι άλλους;`, null, "");
    } else {
      await this.send(`Δεν απέμειναν άλλοι διαθέσιμοι.\n${await this.label(job.key)}`);
    }
    if (!job.demo) {
      const sent = (await this.storage.get("sent")) || {};
      sent[job.key] = this.now(); // ο αυτόματος έλεγχος να μην ξαναστείλει την ίδια ειδοποίηση
      await this.storage.put("sent", sent);
    }
  }

  // ------------------------------------------------------------ 📒 ιστορικό εξόδων
  // HeroSMS: χρεώσεις ανά ημέρα από τον ίδιο τον πάροχο (δίνει μόνο 30 ημέρες· το bot κρατά όσες διαβάζει).
  // SMS-Man: όλοι οι αριθμοί από τον ίδιο τον πάροχο (control/get-all-requests), με τη χρέωση κάθε SMS.
  // Υπόλοιποι πάροχοι: δεν δίνουν ιστορικό, οπότε το bot καταγράφει κάθε αγορά που κάνει (διαφορά υπολοίπου).

  /** SMS-Man: μία σελίδα ιστορικού αριθμών (νεότεροι πρώτοι). Μόνο ανάγνωση. */
  async smsmanRequests(p, page) {
    await this.pace(p.id);
    const q = new URLSearchParams({ token: p.key, page: String(page), limit: String(PROV_PAGE) });
    const r = await this.fetch(`${new URL(p.base).origin}/control/get-all-requests?${q}`, { headers: UA });
    const body = (await r.text()).trim();
    let d;
    try {
      d = JSON.parse(body);
    } catch {
      throw new HeroError(`HTTP_${r.status}`, body.startsWith("<") ? htmlHint(body, r) : body.slice(0, 100));
    }
    if (!r.ok || d?.success === false || !Array.isArray(d?.data)) {
      throw new HeroError(String(d?.error_code || `HTTP_${r.status}`), d?.error_msg ? String(d.error_msg).slice(0, 100) : undefined);
    }
    return d;
  }

  /** 5sim: μία σελίδα από το βιβλίο κινήσεων (αγορές «buy», καταθέσεις «charge»). Μόνο ανάγνωση. */
  async fivesimPayments(p, page) {
    await this.pace(p.id);
    const q = new URLSearchParams({ limit: String(PROV_PAGE), offset: String((page - 1) * PROV_PAGE), order: "id", reverse: "true" });
    const r = await this.fetch(`${siteOf(p.base)}/v1/user/payments?${q}`,
      { headers: { ...UA, Accept: "application/json", Authorization: `Bearer ${p.token}` } });
    const body = (await r.text()).trim();
    if (r.status === 401) throw new HeroError("5SIM_TOKEN", "το κλειδί (token) του 5sim δεν ισχύει πια");
    let d;
    try {
      d = JSON.parse(body);
    } catch {
      throw new HeroError(`HTTP_${r.status}`, body.startsWith("<") ? htmlHint(body, r) : body.slice(0, 100));
    }
    if (!r.ok || !d || typeof d !== "object") throw new HeroError(`HTTP_${r.status}`);
    return d;
  }

  /**
   * Μία σελίδα ιστορικού παρόχου, σε κοινή μορφή (νεότερα πρώτα):
   * { items: [{ ts, spend, n, ok, dep }], last } — ποσά στο νόμισμα του παρόχου.
   */
  async historyPage(p, page) {
    if (p.history === "5sim") {
      const d = await this.fivesimPayments(p, page);
      const rows = Array.isArray(d.Data) ? d.Data : [];
      const items = rows.map(x => {
        const amt = Number(x.Amount) || 0;
        const charge = String(x.TypeName) === "charge";
        // charge = κατάθεση· όλα τα άλλα (buy, επιστροφές) είναι έξοδα με πρόσημο.
        return { ts: Date.parse(x.CreatedAt), spend: charge ? 0 : -amt, n: String(x.TypeName) === "buy" ? 1 : 0, ok: null, dep: charge ? amt : 0 };
      });
      return { items, last: !rows.length || (page - 1) * PROV_PAGE + rows.length >= Number(d.Total || 0) };
    }
    const d = await this.smsmanRequests(p, page);
    const items = d.data.map(r => {
      // Χρεώνεται μόνο όταν έρθει SMS: smsCosts = μία χρέωση ανά SMS. Χωρίς SMS = 0.
      const paid = (Array.isArray(r.smsCosts) ? r.smsCosts : []).reduce((s, c) => s + (Number(c?.cost) || 0), 0);
      return { ts: provTime(r.created), spend: paid, n: 1, ok: paid > 0 || (Array.isArray(r.sms) && r.sms.length) ? 1 : 0, dep: 0 };
    });
    return { items, last: !d.data.length || page >= Number(d.pages || 0) };
  }

  /**
   * Ιστορικό από τις σελίδες λογαριασμού των παρόχων (όσα δεν δίνει κανένα API), σε $:
   * { providers: { hero: { deps: { "2026-11-13": 163.28 } }, smsvn: { days: { day: { usd, n, ok } }, deps: {…} } } }
   * Κάθε πάροχος που στέλνεται αντικαθιστά ολόκληρο τον προηγούμενο. Μόνο μέσω /import με το μυστικό.
   */
  async importHistory(data) {
    const okDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d);
    const num = x => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Math.round(Number(x) * 1e4) / 1e4 : null);
    const int = x => Math.max(0, Math.floor(Number(x) || 0));
    const ids = new Set(["hero", ...this.providers().map(p => p.id)]);
    const cur = (await this.storage.get("imported")) || {};
    const out = {};
    for (const [id, v] of Object.entries(data?.providers || {})) {
      if (!ids.has(id) || !v || typeof v !== "object") continue;
      const e = { at: athensDay(this.now()) };
      if (v.deps && typeof v.deps === "object") {
        e.deps = Object.fromEntries(Object.entries(v.deps).filter(([d, x]) => okDay(d) && num(x) != null).map(([d, x]) => [d, num(x)]));
      }
      if (v.days && typeof v.days === "object") {
        e.days = Object.fromEntries(Object.entries(v.days).filter(([d, x]) => okDay(d) && x && num(x.usd) != null)
          .map(([d, x]) => [d, { usd: num(x.usd), n: int(x.n), ok: int(x.ok) }]));
      }
      cur[id] = e;
      out[id] = { deps: Object.keys(e.deps || {}).length, days: Object.keys(e.days || {}).length };
    }
    await this.storage.put("imported", cur);
    return { ok: true, imported: out };
  }

  /** Αγορά από άλλον πάροχο: πόσο κόστισε σε $ (διαφορά υπολοίπου, αλλιώς πλήθος × τιμή επιβεβαίωσης). */
  async recordSpend(job) {
    const { prov } = Bot.parseKey(job.key);
    if (this.provider(prov)?.history) return; // το ιστορικό του το δίνει ο ίδιος ο πάροχος
    let native = null;
    if (job.balBefore != null) {
      try {
        const d = job.balBefore - (await this.balanceFor(prov));
        if (d >= 0) native = d;
      } catch { /* εκτίμηση παρακάτω */ }
    }
    const est = native == null;
    if (est) native = job.bought.length * (job.maxPrice || 0);
    const rate = this.rateOf(this.provider(prov));
    const spend = (await this.storage.get("spend")) || {};
    const e = ((spend[prov] ||= {})[athensDay(this.now())] ||= { usd: 0, n: 0, est: false });
    e.usd += rate ? native * rate : 0;
    e.n += job.bought.length;
    if (est || !rate) e.est = true;
    await this.storage.put("spend", spend);
    if (!(await this.storage.get("spendSince"))) await this.storage.put("spendSince", athensDay(this.now()));
  }

  /** «📒 Ιστορικό εξόδων»: διαβάζει τις ημέρες του HeroSMS σε βήματα (alarm) και μετά στέλνει τη σύνοψη. */
  async startHistory(msg = null, silent = false) {
    const running = await this.storage.get("hist");
    if (running && !running.silent) return this.send("⏳ Το ιστορικό ετοιμάζεται ήδη. Περίμενε λίγο.");
    if (!(await this.storage.get("spendSince"))) await this.storage.put("spendSince", athensDay(this.now()));
    const text = "⏳ Διαβάζω το ιστορικό εξόδων…";
    let m = null;
    if (silent) {
      // Αποθήκευση μία φορά τη μέρα από τον αυτόματο έλεγχο, χωρίς μήνυμα: έτσι δεν χάνεται καμία ημέρα.
    } else if (msg) {
      await this.edit(msg, text);
      m = { chat: { id: msg.chat.id }, message_id: msg.message_id };
    } else {
      const s = await this.send(text);
      m = { chat: { id: s.chat.id }, message_id: s.message_id };
    }
    // Ζητά μόνο όσες ημέρες δεν έχει ήδη, και πάντα τις 2 τελευταίες (αλλάζουν ακόμα).
    const saved = (await this.storage.get("heroDays")) || {};
    const today = athensDay(this.now());
    const days = [];
    for (let i = 0; i < HIST_DAYS; i++) {
      const day = dayShift(today, -i);
      if (i < 2 || !saved[day] || saved[day].partial) days.push(day);
    }
    // Πάροχοι με δικό τους ιστορικό: την πρώτη φορά όλο, μετά μόνο από 2 ημέρες πριν τον τελευταίο έλεγχο.
    const sync = (await this.storage.get("provSync")) || {};
    const provs = this.providers().filter(p => p.history).map(p => ({
      id: p.id, page: 1, days: {}, cutoff: sync[p.id] ? athensMidnight(athensDay(sync[p.id] - PROV_RESYNC_MS)) : 0,
    }));
    await this.storage.put("hist", { msg: m, days, i: 0, err: null, silent, provs, perr: {} });
    await this.storage.put("histAuto", this.now());
    await this.storage.setAlarm(this.now());
  }

  /** Ένα βήμα: έως STEP_BUDGET ημέρες από το HeroSMS. Επιστρέφει true αν μένουν κι άλλες. */
  async historyStep() {
    const h = await this.storage.get("hist");
    if (!h) return false;
    const saved = (await this.storage.get("heroDays")) || {};
    const oldest = this.now() - HIST_DAYS * 86400_000 + 10 * 60_000; // το HeroSMS δεν δίνει πιο παλιά από 30 ημέρες
    let calls = 0;
    while (h.i < h.days.length && calls < STEP_BUDGET && !h.err) {
      const day = h.days[h.i];
      const start = athensMidnight(day);
      const from = Math.max(start, oldest);
      const to = Math.min(athensMidnight(dayShift(day, 1)), this.now());
      if (from < to) {
        try {
          // Το HeroSMS διαβάζει from/to ως ώρα Μόσχας (UTC+3), παρότι γράφονται με «Z» (έλεγχος 12/2026).
          const d = await this.heroV1("/activations/history",
            { from: isoS(from + HERO_HISTORY_TZ_MS), to: isoS(to + HERO_HISTORY_TZ_MS), size: 1, page: 1 });
          calls++;
          saved[day] = {
            usd: Number(d?.totals?.sum || 0), n: Number(d?.meta?.total || 0), ok: Number(d?.totals?.successCount || 0),
            ...(from > start ? { partial: true } : {}),
          };
        } catch (e) {
          h.err = e.message;
          break;
        }
      }
      h.i++;
    }
    await this.storage.put("heroDays", saved);

    // Μετά το HeroSMS: πάροχοι με δικό τους ιστορικό, σελίδα-σελίδα (νεότεροι αριθμοί πρώτοι).
    h.provs ||= [];
    h.perr ||= {};
    const heroDone = h.i >= h.days.length || h.err;
    while (heroDone && h.provs.length && calls < STEP_BUDGET) {
      const q = h.provs[0];
      const p = this.provider(q.id);
      let done = !p;
      if (p) {
        try {
          const pg = await this.historyPage(p, q.page);
          calls++;
          const r4 = x => Math.round(x * 1e4) / 1e4;
          for (const it of pg.items) {
            if (!Number.isFinite(it.ts)) continue;
            if (it.ts < q.cutoff) { done = true; break; }
            const e = (q.days[athensDay(it.ts)] ||= { amt: 0, n: 0, dep: 0 });
            e.amt = r4(e.amt + it.spend);
            e.n += it.n;
            e.dep = r4((e.dep || 0) + it.dep);
            if (it.ok != null) e.ok = (e.ok || 0) + it.ok;
          }
          if (pg.last) done = true;
          q.page++;
        } catch (e) {
          h.perr[q.id] = e.message;
          h.provs.shift();
          continue;
        }
      }
      if (done) {
        if (p) {
          const all = (await this.storage.get("provDays")) || {};
          const cutDay = q.cutoff ? athensDay(q.cutoff) : null;
          const kept = Object.fromEntries(Object.entries(all[q.id] || {}).filter(([day]) => cutDay && day < cutDay));
          all[q.id] = { ...kept, ...q.days };
          await this.storage.put("provDays", all);
          const sync = (await this.storage.get("provSync")) || {};
          sync[q.id] = this.now();
          await this.storage.put("provSync", sync);
        }
        h.provs.shift();
      }
    }

    if ((h.i < h.days.length && !h.err) || h.provs.length) {
      await this.storage.put("hist", h);
      const prog = h.i < h.days.length && !h.err
        ? `${h.i}/${h.days.length} ημέρες HeroSMS`
        : `${this.provName(h.provs[0].id)}, σελίδα ${h.provs[0].page}`;
      if (!h.silent) await this.edit(h.msg, `⏳ Διαβάζω το ιστορικό εξόδων… ${prog}`);
      return true;
    }
    await this.storage.delete("hist");
    if (h.silent) {
      if (h.err) console.log("ιστορικό (αυτόματο):", h.err);
      for (const [id, e] of Object.entries(h.perr)) console.log(`ιστορικό ${id} (αυτόματο):`, e);
      return false;
    }
    await this.sendHistory(h);
    return false;
  }

  /** Σύνολο ανά πάροχο, χρεώσεις ανά ημέρα, και σύνολο όλων σε $. */
  async sendHistory(h) {
    const imported = (await this.storage.get("imported")) || {};
    const heroDays = (await this.storage.get("heroDays")) || {};
    // Παλαιότερες ημέρες HeroSMS από τη σελίδα λογαριασμού: μόνο όπου το bot δεν έχει ολόκληρη την ημέρα.
    for (const [d, e] of Object.entries(imported.hero?.days || {})) {
      if (!heroDays[d] || heroDays[d].partial) heroDays[d] = e;
    }
    const spend = (await this.storage.get("spend")) || {};
    const since = await this.storage.get("spendSince");
    const year = athensDay(this.now()).slice(0, 4);
    const fd = d => (d.slice(0, 4) === year ? fmtDay(d) : `${fmtDay(d)}/${d.slice(2, 4)}`); // έτος μόνο αν δεν είναι φετινό
    const line = (day, e, extra = "") => `• ${fd(day)}: $${fix2(e.usd)} · ${e.n} ${e.n === 1 ? "αριθμός" : "αριθμοί"}${extra}`;
    const blocks = [];
    let grand = 0;

    // Μόνο ημέρες με χρέωση (ημέρες μόνο με ακυρωμένους αριθμούς κοστίζουν $0).
    const hd = Object.keys(heroDays).filter(d => heroDays[d].usd > 0).sort().reverse();
    const heroTotal = hd.reduce((s, d) => s + heroDays[d].usd, 0);
    grand += heroTotal;
    const shown = hd.slice(0, HIST_SHOW);
    const older = hd.slice(HIST_SHOW);
    let hero = `🦸 HeroSMS — σύνολο $${fix2(heroTotal)}${hd.length ? ` (${fd(hd[hd.length - 1])} – ${fd(hd[0])})` : ""}\n`;
    hero += shown.length
      ? shown.map(d => line(d, heroDays[d], (heroDays[d].ok ? ` (${heroDays[d].ok} με SMS)` : "") + (heroDays[d].partial ? " *" : ""))).join("\n")
      : "• Καμία χρέωση στις ημέρες που υπάρχουν";
    if (older.length) hero += `\n• …και ${older.length} παλαιότερες ημέρες: $${fix2(older.reduce((s, d) => s + heroDays[d].usd, 0))}`;
    if (h?.err) hero += `\n⚠️ Δεν διαβάστηκαν όλες οι ημέρες: ${h.err}`;

    // Καταθέσεις ανά ημέρα (σε $), όπου υπάρχουν: από το API (5sim) ή από τη σελίδα λογαριασμού.
    let deposits = 0;
    const siteNames = [];
    const depBlock = (map, name) => {
      const dd = Object.keys(map || {}).filter(d => map[d] > 0).sort().reverse();
      if (!dd.length) return "";
      const dtot = dd.reduce((a, d) => a + map[d], 0);
      deposits += dtot;
      let b = `\n💳 Καταθέσεις — σύνολο $${fix2(dtot)}\n` + dd.slice(0, HIST_SHOW).map(d => `• ${fd(d)}: $${fix2(map[d])}`).join("\n");
      if (dd.length > HIST_SHOW) b += `\n• …και ${dd.length - HIST_SHOW} παλαιότερες: $${fix2(dd.slice(HIST_SHOW).reduce((a, d) => a + map[d], 0))}`;
      if (name) siteNames.push(name);
      return b;
    };
    hero += depBlock(imported.hero?.deps, imported.hero ? "HeroSMS" : null);
    blocks.push(hero);

    let estimated = false;
    const provDays = (await this.storage.get("provDays")) || {};
    const ownNames = [];
    for (const p of this.providers()) {
      if (p.history) {
        // Από τον ίδιο τον πάροχο: όλοι οι αριθμοί του, μετατροπή σε $ με τη σημερινή ισοτιμία.
        const rate = this.rateOf(p) || 0;
        const s = provDays[p.id] || {};
        const ds = Object.keys(s).filter(d => s[d].amt > 0).sort().reverse();
        const usd = d => s[d].amt * rate;
        const tot = ds.reduce((a, d) => a + usd(d), 0);
        grand += tot;
        let b = `🏪 ${p.name} — σύνολο $${fix2(tot)}${ds.length ? ` (${fd(ds[ds.length - 1])} – ${fd(ds[0])})` : ""}\n`;
        b += ds.length
          ? ds.slice(0, HIST_SHOW).map(d => line(d, { usd: usd(d), n: s[d].n }, s[d].ok ? ` (${s[d].ok} με SMS)` : "")).join("\n")
          : "• Καμία χρέωση στο ιστορικό του";
        if (ds.length > HIST_SHOW) {
          b += `\n• …και ${ds.length - HIST_SHOW} παλαιότερες ημέρες: $${fix2(ds.slice(HIST_SHOW).reduce((a, d) => a + usd(d), 0))}`;
        }
        // Καταθέσεις: από το API (5sim), αλλιώς από τη σελίδα λογαριασμού.
        const apiDeps = Object.fromEntries(Object.keys(s).filter(d => s[d].dep > 0).map(d => [d, s[d].dep * rate]));
        b += Object.keys(apiDeps).length ? depBlock(apiDeps) : depBlock(imported[p.id]?.deps, imported[p.id] ? p.name : null);
        if (h?.perr?.[p.id]) b += `\n⚠️ Δεν διαβάστηκε το ιστορικό του τώρα: ${h.perr[p.id]}`;
        blocks.push(b);
        continue;
      }
      // Χωρίς API ιστορικό: οι ημέρες από τη σελίδα λογαριασμού (έως την ενημέρωση) και μετά οι αγορές του bot.
      const imp = imported[p.id];
      const s = { ...(spend[p.id] || {}) };
      if (imp?.days) {
        for (const d of Object.keys(s)) if (d <= imp.at) delete s[d];
        for (const [d, e] of Object.entries(imp.days)) if (e.usd > 0) s[d] = e;
      }
      if (!imp?.days) ownNames.push(p.name);
      const ds = Object.keys(s).sort().reverse();
      const tot = ds.reduce((a, d) => a + s[d].usd, 0);
      grand += tot;
      if (ds.some(d => s[d].est)) estimated = true;
      let b = `🏪 ${p.name} — σύνολο $${fix2(tot)}${imp?.days && ds.length ? ` (${fd(ds[ds.length - 1])} – ${fd(ds[0])})` : ""}\n`;
      b += ds.length
        ? ds.slice(0, HIST_SHOW).map(d => line(d, s[d], (s[d].ok ? ` (${s[d].ok} με SMS)` : "") + (s[d].est ? " ~" : ""))).join("\n")
        : `• Καμία αγορά από το bot${since ? ` (καταγραφή από ${fmtDay(since)})` : ""}`;
      if (ds.length > HIST_SHOW) {
        b += `\n• …και ${ds.length - HIST_SHOW} παλαιότερες ημέρες: $${fix2(ds.slice(HIST_SHOW).reduce((a, d) => a + s[d].usd, 0))}`;
      }
      b += depBlock(imp?.deps, imp && !imp.days ? p.name : null);
      if (imp?.days) siteNames.push(p.name);
      blocks.push(b);
    }

    const notes = ["ℹ️ HeroSMS: οι χρεώσεις όπως τις δίνει ο πάροχος (οι ακυρωμένοι αριθμοί δεν χρεώνονται). " +
      "Δίνει μόνο τις τελευταίες 30 ημέρες· το bot κρατά κάθε ημέρα που διαβάζει, έτσι το ιστορικό μεγαλώνει με τον καιρό."];
    if (hd.some(d => heroDays[d].partial)) notes.push("* μόνο μέρος της ημέρας (όριο 30 ημερών του HeroSMS).");
    for (const p of this.providers().filter(x => x.history)) {
      notes.push(p.history === "5sim"
        ? `${p.name}: όλο το βιβλίο κινήσεων από τον ίδιο τον πάροχο (αγορές και καταθέσεις).`
        : `${p.name}: όλο το ιστορικό από τον ίδιο τον πάροχο· χρεώνονται μόνο οι αριθμοί που πήραν SMS.`);
    }
    if (ownNames.length) {
      notes.push(`${ownNames.join(", ")}: δεν δίνουν ιστορικό στο API· μετράει το bot τις αγορές που κάνει το ίδιο ` +
        `(διαφορά υπολοίπου πριν/μετά${since ? `, από ${fmtDay(since)}` : ""}).`);
    }
    if (siteNames.length) {
      const at = Object.values(imported).map(e => e.at).filter(Boolean).sort().pop();
      notes.push(`${[...new Set(siteNames)].join(", ")}: καταθέσεις/αγορές από τη σελίδα λογαριασμού σου` +
        `${at ? ` (ενημέρωση ${fmtDay(at)})` : ""}· νεότερες αγορές τις μετράει το bot.`);
    }
    if (estimated) notes.push("~ = εκτίμηση από την τιμή επιβεβαίωσης.");

    const head = `📒 Ιστορικό εξόδων\n💵 Σύνολο εξόδων: $${fix2(grand)}` +
      (deposits > 0 ? `\n💳 Σύνολο καταθέσεων: $${fix2(deposits)}` : "");
    const rows = [[{ text: "🔄 Ανανέωση", callback_data: "hi" }, { text: "⬅️ Μενού", callback_data: "m" }]];
    const text = [head, ...blocks, notes.join("\n")].join("\n\n");
    if (text.length <= 3900) return this.edit(h.msg, text, rows);
    await this.edit(h.msg, head);
    for (const b of [...blocks, notes.join("\n")]) await this.send(b.length > 3900 ? b.slice(0, 3900) + "…" : b);
    return this.send("📒 Τέλος ιστορικού", rows);
  }

  // ------------------------------------------------------------ live SMS για αριθμούς 20 λεπτών
  // Μετά την αγορά, το bot ρωτά το HeroSMS κάθε λίγα δευτερόλεπτα και στέλνει κάθε νέο SMS αμέσως.
  // Ένα μήνυμα «📲 Live» ανά αγορά ανανεώνεται με την κατάσταση κάθε αριθμού. Μόνο ανάγνωση: ποτέ ακύρωση.

  async startLive(bought, prov = null) {
    const live = (await this.storage.get("live")) || { items: [], batches: {}, rr: 0, next: 0 };
    const fallback = this.now() + SHORT_MS;
    const items = bought.map(b => {
      const end = Date.parse(b.end);
      const it = { id: String(b.id), phone: String(b.number), until: Number.isFinite(end) ? end : fallback, seen: [], codes: [], state: "wait" };
      if (prov) it.prov = prov; // άλλος πάροχος: έλεγχος με getStatus
      return it;
    });
    const msg = await this.send("📲 Live – ξεκινά η αναμονή SMS…");
    const batch = String(msg.message_id);
    for (const it of items) it.batch = batch;
    live.batches[batch] = { msg: { chat: { id: msg.chat.id }, message_id: msg.message_id } };
    live.items.push(...items);
    live.next = this.now();
    await this.storage.put("live", live);
    await this.renderLive(live, batch);
    await this.storage.setAlarm(this.now() + LIVE_EVERY_MS);
  }

  liveText(live, batch) {
    const items = live.items.filter(i => i.batch === batch);
    const open = items.filter(i => i.state === "wait");
    const until = Math.max(...items.map(i => i.until));
    const icon = { wait: "⏳ περιμένει…", got: "", expired: "⌛ έληξε", stopped: "⏹ σταμάτησε η αναμονή", ended: "🔚 τελείωσε" };
    const lines = items.map((i, n) => {
      const codes = i.codes.length ? `✅ ${i.codes.join(", ")}` : "";
      const st = i.state === "wait" ? (codes ? `${codes} · ⏳` : icon.wait) : (codes || icon[i.state]);
      return `${n + 1}. ${localPhone(i.phone)} — ${st}`;
    });
    const head = open.length
      ? `📲 Live – αναμονή SMS (${open.length}/${items.length} ανοιχτοί)\nΛήγουν: ${fmtDate(new Date(until).toISOString())} · κάθε κωδικός έρχεται και σε νέο μήνυμα`
      : `📲 Τέλος αναμονής SMS (${items.filter(i => i.codes.length).length}/${items.length} έλαβαν)`;
    return { text: `${head}\n\n${lines.join("\n")}`, open: open.length };
  }

  async renderLive(live, batch) {
    const b = live.batches[batch];
    if (!b) return;
    const { text, open } = this.liveText(live, batch);
    await this.edit(b.msg, text, open ? [[{ text: "⏹ Σταμάτα την αναμονή", callback_data: `ls|${batch}` }]] : null);
  }

  /** «⏹ Σταμάτα την αναμονή»: σταματά μόνο το bot να ρωτά. Ο αριθμός μένει όπως είναι στο HeroSMS. */
  async stopLive(batch) {
    const live = await this.storage.get("live");
    if (!live?.batches[batch]) return;
    for (const i of live.items) if (i.batch === batch && i.state === "wait") i.state = "stopped";
    await this.renderLive(live, batch);
    await this.cleanupLive(live);
  }

  /** Βγάζει όσες αγορές τελείωσαν εντελώς. */
  async cleanupLive(live) {
    for (const batch of Object.keys(live.batches)) {
      if (!live.items.some(i => i.batch === batch && i.state === "wait")) {
        delete live.batches[batch];
        live.items = live.items.filter(i => i.batch !== batch);
      }
    }
    if (live.items.length) await this.storage.put("live", live);
    else await this.storage.delete("live");
  }

  /** Ένας γύρος ελέγχου. Επιστρέφει true αν μένουν αριθμοί σε αναμονή. */
  async liveStep() {
    const live = await this.storage.get("live");
    if (!live) return false;
    const now = this.now();
    const changed = new Set();
    for (const i of live.items) {
      if (i.state === "wait" && i.until <= now) { i.state = "expired"; changed.add(i.batch); }
    }
    const open = live.items.filter(i => i.state === "wait");
    let calls = 0;
    for (let k = 0; k < open.length && calls < LIVE_BUDGET; k++) {
      const i = open[(live.rr + k) % open.length];
      let msgs;
      if (i.prov) {
        // Άλλος πάροχος: getStatus (μόνο ανάγνωση). STATUS_OK/STATUS_WAIT_RETRY φέρνουν τον κωδικό.
        const p = this.provider(i.prov);
        if (!p) { i.state = "ended"; changed.add(i.batch); continue; }
        let s;
        try {
          s = String(await this.api(p, "getStatus", { id: i.id }));
          calls++;
        } catch (e) {
          calls++;
          if (/NO_ACTIVATION|WRONG_ACTIVATION_ID|BAD_ID/.test(e.message)) { i.state = "ended"; changed.add(i.batch); continue; }
          console.log(`live σφάλμα ${p.name}:`, e.message);
          continue; // ξαναδοκιμάζει στον επόμενο γύρο, χωρίς να καθυστερεί τους άλλους
        }
        if (/^STATUS_CANCEL/.test(s)) { i.state = "ended"; changed.add(i.batch); continue; }
        const m = /^STATUS_(?:OK|WAIT_RETRY):([\s\S]+)$/.exec(s);
        msgs = m ? [{ id: `code:${m[1].trim()}`, smsCode: m[1].trim(), smsText: "", phoneFrom: "", receivedAt: new Date(now).toISOString() }] : [];
      } else {
        let d;
        try {
          d = await this.heroV1(`/activations/${encodeURIComponent(i.id)}/otp`, { size: 10, page: 1 });
          calls++;
        } catch (e) {
          calls++;
          if (e.status === 404 || e.status === 410) { i.state = "ended"; changed.add(i.batch); continue; }
          console.log("live σφάλμα:", e.message);
          break; // γενικό σφάλμα: ξαναδοκιμάζει στον επόμενο γύρο
        }
        msgs = (d?.data || []).slice().sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
      }
      for (const m of msgs) {
        const sig = String(m.id ?? `${m.receivedAt}|${m.smsText}`);
        if (i.seen.includes(sig)) continue;
        i.seen.push(sig);
        const text = fullText(m.smsText || m.smsCode || "");
        const code = String(m.smsCode || "").trim();
        const isCode = /^[\w-]{3,10}$/.test(code);
        i.codes.push(isCode ? code : "SMS");
        changed.add(i.batch);
        const body = i.prov && isCode && text === code ? "" : `\n\n${text || "(χωρίς κείμενο)"}`;
        await this.send(`📩 SMS στο ${localPhone(i.phone)}${i.prov ? ` (${this.provName(i.prov)})` : ""}\n` +
          (isCode ? `🔑 Κωδικός: ${code}\n` : "") +
          `${i.prov ? "" : `από: ${m.phoneFrom || "—"} · `}${fmtDate(m.receivedAt)}${body}`);
        calls++;
      }
      await this.storage.put("live", live); // κάθε SMS αποθηκεύεται αμέσως: δεν ξαναστέλνεται
    }
    live.rr = open.length ? (live.rr + calls) % open.length : 0;
    live.next = now + LIVE_EVERY_MS;
    for (const batch of changed) await this.renderLive(live, batch);
    await this.cleanupLive(live);
    return live.items.some(i => i.state === "wait");
  }
}

/**
 * '350-400' / '5' / '1-3,7,10-12' -> θέσεις 1..n (ταξινομημένες, χωρίς διπλές) ή { error }.
 * Αυστηρό: μόνο αριθμοί, παύλες και κόμματα. Οτιδήποτε άλλο απορρίπτεται.
 */
export function parsePositions(spec, n) {
  // Κενά μόνο γύρω από - και , (π.χ. «350 - 400»). Κενό ανάμεσα σε αριθμούς («1 2») ΔΕΝ ενώνεται σε «12»: απορρίπτεται.
  const s = String(spec || "").replace(/[–—−]/g, "-").trim().replace(/\s*([-,])\s*/g, "$1");
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(s)) {
    return { error: `Μη έγκυρη μορφή «${spec}». Γράψε π.χ. 350-400 ή 5 ή 1-3,7` };
  }
  const set = new Set();
  for (const part of s.split(",")) {
    const [a, b = a] = part.split("-").map(Number);
    if (a < 1) return { error: "Οι θέσεις αρχίζουν από το 1." };
    if (a > b) return { error: `«${part}»: η αρχή είναι μεγαλύτερη από το τέλος.` };
    if (b > n) return { error: `Η θέση ${b} δεν υπάρχει: η λίστα έχει ${n} αριθμούς.` };
    for (let i = a; i <= b; i++) set.add(i);
  }
  const positions = [...set].sort((x, y) => x - y);
  return { positions, normalized: s };
}

/** 306912345678 -> 6912345678 (χωρίς το +30 της Ελλάδας) */
function localPhone(phone) {
  const p = String(phone).replace(/\D/g, "");
  return p.startsWith("30") && p.length === 12 ? p.slice(2) : p;
}

/** Κρατά μόνο ό,τι χρειάζεται από έναν αριθμό του /activations. */
function compact(a) {
  const o = a.otpLast;
  return {
    id: String(a.id), phone: String(a.phone), createdAt: a.createdAt, expiredAt: a.expiredAt,
    sub: a.subtype != null ? Number(a.subtype) : null, // 1 = 20 λεπτά (ενεργοποίηση), 2 = ενοικίαση
    otpCount: Number(a.otpTotalCount || 0),
    last: o ? { from: o.phoneFrom, text: o.smsText, code: o.smsCode, at: o.receivedAt } : null,
  };
}

/** Σελίδα HTML αντί για απάντηση API (συνήθως μπλόκο Cloudflare): τίτλος + κωδικός για διάγνωση. */
function htmlHint(body, r) {
  const title = (body.match(/<title>([^<]*)<\/title>/i)?.[1] || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const code = body.match(/Error code:?\s*(\d{4})/i)?.[1] || body.match(/error-(\d{4})/)?.[1];
  const ray = r.headers?.get?.("cf-ray");
  const kind = /rate limited|error 1015/i.test(body) ? "όριο ρυθμού"
    : /you have been blocked|error 1020|access denied/i.test(body) ? "μπλόκο τείχους προστασίας"
    : /challenge|enable javascript|verify you are human/i.test(body) ? "έλεγχος bot" : "";
  return `(σελίδα HTML${title ? `: «${title}»` : ""}${kind ? `, ${kind}` : ""}${code ? `, κωδικός ${code}` : ""}${ray ? `, ray ${ray}` : ""})`;
}

/** Ολόκληρο το κείμενο του SMS, χωρίς HTML entities (&#10; &#38; &amp; ...), με τις αλλαγές γραμμής του. */
function fullText(s) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, n) => named[n])
    .replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function sameSender(from, sender) {
  const norm = s => String(s || "").replace(/\s+/g, "").toUpperCase();
  return norm(from) === norm(sender);
}

function addMatch(rep, id, sms) {
  const list = (rep.matches[id] ||= []);
  if (!list.some(m => m.at === sms.at && m.text === sms.text)) list.push(sms);
}

/** Χρονική στιγμή -> '2026-12-03' (ημερομηνία Ελλάδας) */
function athensDay(ts) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(ts));
}

/** Πόσα ms μπροστά από το UTC είναι η ώρα Ελλάδας εκείνη τη στιγμή (2 ή 3 ώρες). */
function athensOffset(ts) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute));
  return Math.round((asUtc - ts) / 60_000) * 60_000;
}

/** '2026-12-03' -> η στιγμή 00:00 ώρα Ελλάδας εκείνης της ημέρας */
function athensMidnight(day) {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - athensOffset(guess);
  return guess - athensOffset(first);
}

/** ('2026-12-03', -1) -> '2026-12-02' */
function dayShift(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** '2026-12-03' -> '03/12' */
function fmtDay(day) {
  const [, m, d] = day.split("-");
  return `${d}/${m}`;
}

/** ISO χωρίς χιλιοστά, όπως το θέλει το HeroSMS: 2026-12-03T10:00:00Z */
function isoS(ts) {
  return new Date(ts).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** '2026-10-21T18:03:34Z' -> '21/10 21:03' (ώρα Ελλάδας) */
function fmtDate(iso) {
  if (!iso) return "—";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Athens", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return `${p.day}/${p.month} ${p.hour}:${p.minute}`;
}

/** 0.5 -> '0.50', 0.15 -> '0.15', 0.525 -> '0.525' (χωρίς στρογγυλοποίηση που παραπλανά) */
function usd(n) {
  const c = Number(n) * 100;
  return Math.abs(c - Math.round(c)) < 1e-9 ? Number(n).toFixed(2) : String(Number(n));
}

/** 9.565 -> '9.57' (χωρίς το λάθος του toFixed σε δεκαδικούς float) */
function fix2(n) {
  return (Math.round(Number(n) * 100 + 1e-7) / 100).toFixed(2);
}

/** 0.6125 -> '0.613' (για τιμή που μετατράπηκε σε $) */
function round3(n) {
  return String(Math.round(Number(n) * 1000) / 1000);
}

/** 'https://api.sms-man.com/stubs/handler_api.php' -> 'https://sms-man.com' */
function hostOf(base) {
  try {
    return new URL(base).host;
  } catch {
    return "";
  }
}

/** SMS-Man '2026-11-27 00:08:12' (ώρα Μόσχας) -> χρονική στιγμή */
function provTime(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s || ""));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - PROV_TZ_MS : NaN;
}

function siteOf(base) {
  try {
    const u = new URL(base);
    return `${u.protocol}//${u.host.replace(/^api\d*\./, "")}`;
  } catch {
    return "";
  }
}

/**
 * Απάντηση getPrices οποιουδήποτε παρόχου -> [τιμή, ποσότητα] ή null.
 * Δέχεται τη συνήθη μορφή {χώρα:{υπηρεσία:{cost,count}}}, τη μορφή {υπηρεσία:{cost,count}} (SMS-Man)
 * και ανά «operator» (5sim: {greece:{other:{virtual34:{cost,count},…}}}): η φθηνότερη με αριθμούς, ποσότητα = άθροισμα.
 * Αν η απάντηση έχει πολλές χώρες/υπηρεσίες (δεν είναι σαφές ποια είναι η δική μας), επιστρέφει null.
 */
export function parseOffer(data, service, country) {
  const isLeaf = o => !!o && typeof o === "object" && ("cost" in o || "price" in o) && "count" in o;
  if (!data || typeof data !== "object") return null;
  let node = data?.[String(country)]?.[service] ?? data?.[service] ?? data;
  while (node && typeof node === "object" && !isLeaf(node) && Object.keys(node).length === 1) node = Object.values(node)[0];
  if (!node || typeof node !== "object") return null;
  const leaves = isLeaf(node) ? [node] : Object.values(node).filter(isLeaf);
  if (!leaves.length || (!isLeaf(node) && leaves.length !== Object.keys(node).length)) return null;
  const cost = l => Number(l.cost ?? l.price);
  const stocked = leaves.filter(l => Number(l.count) > 0 && Number.isFinite(cost(l)));
  const pool = stocked.length ? stocked : leaves.filter(l => Number.isFinite(cost(l)));
  if (!pool.length) return null;
  return [Math.min(...pool.map(cost)), stocked.reduce((s, l) => s + Number(l.count), 0)];
}

/** Όριο προειδοποίησης από κείμενο: «0.50», «0,5», «$0.6» -> αριθμός· «όχι»/«off»/«0» -> "off". */
export function parseLimit(text) {
  const t = String(text || "").trim().toLowerCase().replace(/^\$/, "").replace(/\$$/, "").replace(",", ".").trim();
  if (["όχι", "οχι", "off", "no", "0", "κανένα", "κανενα", "χωρίς", "χωρις"].includes(t)) return { value: "off" };
  if (/^\d+(\.\d+)?$/.test(t) && Number(t) > 0 && Number(t) < 1000) return { value: Number(t) };
  return { error: "Γράψε μια τιμή σε $, π.χ. 0.50, ή «όχι» για καμία προειδοποίηση." };
}

/** «20λ»/«20m»/«20» -> 0 (20 λεπτά), «3»/«3d»/«3 ημέρες» -> 72, «όλα»/«all» -> "all", αλλιώς null. */
export function parseDuration(tok) {
  const t = String(tok || "").trim().toLowerCase();
  if (["all", "όλα", "ολα", "όλες", "ολες"].includes(t)) return "all";
  const m = t.match(/^(\d+)\s*([a-zα-ωάέήίόύώ]*)$/);
  if (!m) return null;
  const n = Number(m[1]), unit = m[2];
  if (/^(m|min|mins|λ|λεπ|λεπτα|λεπτά)$/.test(unit) || (!unit && n === 20)) return 0;
  if (!unit || /^(d|day|days|μ|η|ημ|ημερα|ημέρα|ημερες|ημέρες|μερα|μέρα|μερες|μέρες)$/.test(unit)) return n * 24;
  return null;
}

/** 0 -> '20 λεπτά', 24 -> '1 ημέρα', 72 -> '3 ημέρες', 12 -> '12 ώρες' */
function periodGr(hours) {
  if (!hours) return "20 λεπτά";
  if (hours % 24) return `${hours} ώρες`;
  return hours === 24 ? "1 ημέρα" : `${hours / 24} ημέρες`;
}

function period(hours) {
  if (!hours) return "20 mins";
  if (hours === 24) return "1 day";
  return hours % 24 === 0 ? `${hours / 24} days` : `${hours} hours`;
}
