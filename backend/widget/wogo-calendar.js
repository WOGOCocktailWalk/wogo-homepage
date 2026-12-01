/* ============================================================================
   WOGO GUEST CALENDAR  ·  wogo-calendar.js
   Vanilla, zero-dependency, self-contained booking widget.

   ── THE ONE SWITCH ────────────────────────────────────────────────────────
   WOGO_API is the single line that turns this widget on. While it is an EMPTY
   STRING the widget is DORMANT: init() returns immediately and touches no DOM,
   so a route page's existing Wix "Book now" button is left completely alone.
   Set it to the deployed Worker URL (e.g. "https://api.wogococktailwalk.com")
   to activate the calendar on every page that has a mount element.
   ────────────────────────────────────────────────────────────────────────── */
const WOGO_API = "https://wogo-booking-backend.purple-glitter-720e.workers.dev";

/* Mount contract:  <div class="wogo-calendar" data-route="rotterdam-hidden-gems"></div>
   Language comes from data-lang, else <html lang>, else "en".                 */

(function () {
  "use strict";

  /* ---- UTM / source capture (BUILD §19 Marketing pass, migrations/0027) --
     The site's shared footer snippet (every page, see amsterdam/index.html
     and the /book pages themselves) reads utm_source/utm_medium/
     utm_campaign/utm_content/fbclid/gclid/msclkid off THIS page's own URL
     (falling back to document.referrer's query string) into a page-global
     `window.__wogoCarry` object, then rewrites every outbound link
     (including the one to a /book/ page) to carry those params forward —
     it is NOT sessionStorage/localStorage, just a same-page-load global
     re-derived on every page. By the time this widget mounts on a /book/
     page, the SAME snippet has already run on THIS page too, so
     `window.__wogoCarry` (when present) is this visit's own first-touch
     params. Falls back to parsing this page's own location.search directly
     — belt-and-suspenders for a book page reached without that shared
     footer script (e.g. a future standalone embed). Capped to
     UTM_FIELD_MAX_LENGTH (100, src/config.js) — anything longer is dropped
     here rather than rejected server-side, so a malformed/huge tracking
     param can never block a real booking. */
  function captureUtm() {
    const MAX = 100;
    const clip = (v) => (v && String(v).length <= MAX ? String(v) : null);
    const out = { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null };
    try {
      const carry = (typeof window !== "undefined" && window.__wogoCarry) || null;
      const sp = new URLSearchParams((typeof window !== "undefined" && window.location.search) || "");
      ["utm_source", "utm_medium", "utm_campaign", "utm_content"].forEach((k) => {
        const v = (carry && carry[k]) || sp.get(k);
        out[k] = clip(v);
      });
    } catch (e) { /* tracking must never block a booking */ }
    try {
      /* First touch (see the shared footer snippet): `wref` is the outside
         site this visit came from and `wlp` the page it landed on, carried
         through the links. Without them, fall back to this page itself. */
      const carry2 = (typeof window !== "undefined" && window.__wogoCarry) || {};
      const sp2 = new URLSearchParams((typeof window !== "undefined" && window.location.search) || "");
      const pick = (k) => carry2[k] || sp2.get(k) || null;
      const wref = pick("wref"), wlp = pick("wlp");
      out.referrer = clip(wref ? "https://" + wref : (typeof document !== "undefined" ? document.referrer : null));
      out.landing_path = clip(wlp || (typeof window !== "undefined" ? window.location.pathname : null));
      /* A click from a Meta or Google ad without campaign tags still carries
         a click id: record at least which platform it was. */
      if (!out.utm_source) {
        if (pick("fbclid")) { out.utm_source = "meta"; out.utm_medium = out.utm_medium || "click-id"; }
        else if (pick("gclid")) { out.utm_source = "google"; out.utm_medium = out.utm_medium || "click-id"; }
      }
    } catch (e) {
      out.referrer = null;
      out.landing_path = null;
    }
    return out;
  }

  /* ---- Localised strings (mirrors the site's data-i18n phrasing) ---------- */
  const STRINGS = {
    en: {
      price_from: "From", per_person: "per person",
      prev_month: "Previous month", next_month: "Next month",
      dow: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
      dow_full: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      months: ["January", "February", "March", "April", "May", "June", "July",
        "August", "September", "October", "November", "December"],
      legend_open: "Available", legend_soldout: "Sold out", legend_closed: "No walk that day",
      next_walk: "Next walk: %s", cutoff_note: "Book at least %n hours ahead.",
      groups_link: "Booking 7 or more? Request a group walk →",
      pick_day: "Pick a date to see times",
      loading: "Loading availability…",
      day_available: "%s — available", day_soldout: "%s — sold out",
      day_closed: "%s — no walks",
      choose_time: "Choose a time", back: "Change date",
      includes_head: "Tickets include",
      inc_cocktails: "3 cocktails", inc_bars: "3 hand-picked bars",
      inc_map: "Digital route map", inc_tables: "Spots reserved",
      seats_left: "%n seats left", one_seat_left: "1 seat left", low_seats: "Only %n spots left", low_one: "Only 1 spot left",
      only_left: "Only %n left", soldout: "Sold out",
      your_details: "Your details", party: "How many guests?",
      guest: "guest", guests: "guests", max_reached: "Max %n online.",
      name: "Full name", name_ph: "Anna de Vries",
      email: "Email", email_ph: "you@email.com",
      phone: "Mobile", phone_ph: "+31 6 12345678",
      notes: "Allergies or notes (optional)",
      notes_ph: "Nut allergy, wheelchair access, celebrating a birthday…",
      gift: "Gift card code (optional)", gift_ph: "WOGO-XXXX-XXXX",
      gift_hint: "Have a discount code? You add it in the next step, on the payment page. A gift card and a discount code cannot be used on the same booking.",
      notes_link: "+ Allergies or notes", gift_link: "+ Use a gift card", discount_line: "Discount code? You add it on the payment page.", paybar_btn: "Pay securely", wa_help: "Question? WhatsApp us",
      /* Marketing opt-in. Unticked by default (GDPR: consent must be a positive
         act) — the checkbox is created unchecked and only ever restored from the
         guest's own in-session snapshot. */
      optin: "Keep me posted on new routes and offers",
      total: "Total", book: "Continue to secure payment",
      redirecting: "Taking you to secure checkout…",
      fine: "You'll pay securely via Stripe: iDEAL, card, Apple Pay or Klarna. Your spot is only reserved once payment completes.",
      legal: 'By continuing you agree to our <a href="{terms}" target="_blank" rel="noopener">Terms &amp; Conditions</a> and <a href="{privacy}" target="_blank" rel="noopener">Privacy Policy</a>. We pass your booking name, date, time and group size to the bars on your route so they can hold your spot.',
      err_name: "Please enter your name.",
      err_phone: "Please enter a mobile number, so the bars can reach you on the night.",
      err_email: "Please enter a valid email.",
      err_load: "We couldn't load availability. Please try again.",
      err_book: "Something went wrong. Your card was not charged — please try again.",
      err_soldout: "Sorry, that time just sold out. Please pick another.",
      err_gift_invalid: "That gift card code wasn't found, or has no balance left.",
      err_gift_currency: "That gift card can't be used on this route.",
      err_gift_format: "That doesn't look like a gift card code. It looks like WOGO-XXXX-XXXX.",
      err_rate_limit: "Too many attempts — please wait a few minutes and try again.",
      retry: "Try again",
      status_month: "Showing availability for %s.",
      status_slots: "%s selected. Choose a time below.",
      status_form: "%s at %t selected. Enter your details to book.",
      step_date: "Date", step_time: "Time", step_details: "Details",
      placeholder_note: "Live booking opens when this city launches.",
      /* Add-ons (migrations/0033) — the skippable "make it a night out?"
         upsell panel. Only ever rendered when the route actually has an
         active add-on to offer (GET /api/routes' has_addons flag) — a route
         with none skips every one of these strings entirely. */
      addons_title: "Make it a night out? (optional)",
      addons_subtitle: "Optional extras from the bars on your route. Skip this if you like.",
      addons_skip: "Nothing here is required to book.",
      addons_each: "each",
      addons_pp: "per person",
      addon_add: "Add",
      addon_added: "Added ✓",
      addon_group_full: "Not enough room left for your whole group at this time.",
      addons_total: "Extras total",
      addon_notes: "Allergies or dietary needs?",
      addon_notes_ph: "Let the kitchen know about any allergies or dietary needs…",
      err_addon_sold_out: "Sorry, one of your extras just sold out for this time. Please adjust your order.",
      err_addon_cutoff: "It's too late to add that extra to this booking. The kitchen needs more notice.",
      err_addon_unavailable: "One of the selected extras is no longer available. Please remove it and try again.",
    },
    nl: {
      price_from: "Vanaf", per_person: "per persoon",
      prev_month: "Vorige maand", next_month: "Volgende maand",
      dow: ["ma", "di", "wo", "do", "vr", "za", "zo"],
      dow_full: ["maandag", "dinsdag", "woensdag", "donderdag", "vrijdag", "zaterdag", "zondag"],
      months: ["januari", "februari", "maart", "april", "mei", "juni", "juli",
        "augustus", "september", "oktober", "november", "december"],
      legend_open: "Beschikbaar", legend_soldout: "Uitverkocht", legend_closed: "Geen walk op deze dag",
      next_walk: "Eerstvolgende walk: %s", cutoff_note: "Boek uiterlijk %n uur van tevoren.",
      groups_link: "Met 7 of meer? Vraag een groepswalk aan →",
      pick_day: "Kies een datum voor de tijden",
      loading: "Beschikbaarheid laden…",
      day_available: "%s — beschikbaar", day_soldout: "%s — uitverkocht",
      day_closed: "%s — geen walks",
      choose_time: "Kies een tijd", back: "Datum wijzigen",
      includes_head: "Inclusief",
      inc_cocktails: "3 cocktails", inc_bars: "3 geselecteerde bars",
      inc_map: "Digitale routekaart", inc_tables: "Plekken gereserveerd",
      seats_left: "%n plekken vrij", one_seat_left: "nog 1 plek", low_seats: "Nog maar %n plekken", low_one: "Nog maar 1 plek",
      only_left: "Nog maar %n vrij", soldout: "Uitverkocht",
      your_details: "Jouw gegevens", party: "Hoeveel gasten?",
      guest: "gast", guests: "gasten", max_reached: "Max %n online.",
      name: "Volledige naam", name_ph: "Anna de Vries",
      email: "E-mail", email_ph: "jij@email.com",
      phone: "Mobiel", phone_ph: "+31 6 12345678",
      notes: "Allergieën of opmerkingen (optioneel)",
      notes_ph: "Notenallergie, rolstoeltoegang, een verjaardag vieren…",
      gift: "Cadeaubon-code (optioneel)", gift_ph: "WOGO-XXXX-XXXX",
      gift_hint: "Heb je een kortingscode? Die vul je in bij de volgende stap, op de betaalpagina. Een cadeaubon en een kortingscode kun je niet op dezelfde boeking gebruiken.",
      notes_link: "+ Allergieën of opmerkingen", gift_link: "+ Cadeaubon gebruiken", discount_line: "Kortingscode? Die vul je in op de betaalpagina.", paybar_btn: "Veilig betalen", wa_help: "Vraag? WhatsApp ons",
      optin: "Houd me op de hoogte van nieuwe routes en acties",
      total: "Totaal", book: "Naar veilig betalen",
      redirecting: "Je gaat naar de beveiligde betaalpagina…",
      fine: "Je betaalt veilig via Stripe: iDEAL, kaart, Apple Pay of Klarna. Je plek is pas gereserveerd zodra de betaling rond is.",
      legal: 'Door verder te gaan ga je akkoord met onze <a href="{terms}" target="_blank" rel="noopener">algemene voorwaarden</a> en ons <a href="{privacy}" target="_blank" rel="noopener">privacybeleid</a>. We geven de naam van je boeking, de datum, de tijd en het aantal gasten door aan de bars op je route, zodat ze een plek voor je kunnen vrijhouden.',
      err_name: "Vul je naam in.",
      err_phone: "Vul een mobiel nummer in, zodat de bars je die avond kunnen bereiken.",
      err_email: "Vul een geldig e-mailadres in.",
      err_load: "We konden de beschikbaarheid niet laden. Probeer opnieuw.",
      err_book: "Er ging iets mis. Er is niets afgeschreven — probeer opnieuw.",
      err_soldout: "Helaas, die tijd is net uitverkocht. Kies een andere.",
      err_gift_invalid: "Die cadeaubon-code is niet gevonden, of heeft geen saldo meer.",
      err_gift_currency: "Die cadeaubon kan niet worden gebruikt voor deze route.",
      err_gift_format: "Dat lijkt geen cadeaubon-code. Een code ziet eruit als WOGO-XXXX-XXXX.",
      err_rate_limit: "Te veel pogingen — wacht een paar minuten en probeer het opnieuw.",
      retry: "Opnieuw proberen",
      status_month: "Beschikbaarheid voor %s.",
      status_slots: "%s geselecteerd. Kies hieronder een tijd.",
      status_form: "%s om %t geselecteerd. Vul je gegevens in om te boeken.",
      step_date: "Datum", step_time: "Tijd", step_details: "Gegevens",
      placeholder_note: "Online boeken opent zodra deze stad live gaat.",
      addons_title: "Maak er een avond van? (optioneel)",
      addons_subtitle: "Optionele extra's van de bars op jouw route. Sla dit gerust over.",
      addons_skip: "Niets hier is verplicht om te boeken.",
      addons_each: "per stuk",
      addons_pp: "per persoon",
      addon_add: "Toevoegen",
      addon_added: "Toegevoegd ✓",
      addon_group_full: "Niet genoeg plek meer voor je hele groep op dit tijdstip.",
      addons_total: "Totaal extra's",
      addon_notes: "Allergieën of dieetwensen?",
      addon_notes_ph: "Laat de keuken weten over allergieën of dieetwensen…",
      err_addon_sold_out: "Helaas, een van je extra's is net uitverkocht voor dit tijdstip. Pas je bestelling aan.",
      err_addon_cutoff: "Het is te laat om deze extra toe te voegen. De keuken heeft meer tijd nodig.",
      err_addon_unavailable: "Een van de gekozen extra's is niet meer beschikbaar. Verwijder deze en probeer opnieuw.",
    },
  };

  /* "Tickets include" reassurance shown the moment a timeslot is chosen —
     mirrors the route pages' blush ticket card. Route-agnostic default; a
     route may override it later via an `includes` array on /api/routes
     (items: {icon, en, nl} or {icon, label}). Emoji are decorative
     (aria-hidden); the labels carry the meaning. */
  const DEFAULT_INCLUDES = [
    { icon: "🍸", key: "inc_cocktails" },
    { icon: "🍹", key: "inc_bars" },
    { icon: "🗺️", key: "inc_map" },
    { icon: "🪑", key: "inc_tables" },
  ];

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const HORIZON_DAYS = 90;
  const LOW_SEATS = 3; // "only N left" urgency threshold

  /* ---- tiny helpers ------------------------------------------------------- */
  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parseYmd = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
  const isoWeekday = (d) => ((d.getDay() + 6) % 7) + 1; // Mon=1..Sun=7
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const fmt = (tpl, map) => tpl.replace(/%[a-z]/g, (k) => (k in map ? map[k] : k));
  /* Site root, derived from this script's own URL (<root>/backend/widget/
     wogo-calendar.js), so the Terms and Privacy links resolve on the live
     domain and on a staging sub-path alike. */
  const SITE_ROOT = (function () {
    try {
      const sc = document.currentScript
        || [].slice.call(document.querySelectorAll('script[src*="wogo-calendar.js"]')).pop();
      if (sc && sc.src) return sc.src.replace(/backend\/widget\/wogo-calendar\.js.*$/, "");
    } catch (e) {}
    return "/";
  })();
  const el = (tag, cls, txt) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  };
  // Currency-aware price formatter — mirrors the engine's formatMoney()
  // (src/logic.js) byte-for-byte so the widget shows exactly what Stripe
  // charges: EUR "€29,95" (comma decimal), GBP "£29.95" / USD "$29.95"
  // (point decimal), symbol always before the amount. The route's currency
  // (from /api/routes, migrations/0011) is the single source of truth; an
  // unlisted ISO code still formats sanely as "CODE 29.95". Locale-independent
  // on purpose, so NL and EN visitors see the same figure the backend does.
  const CURRENCY_FORMATS = {
    EUR: { symbol: "€", decimal: "," },
    GBP: { symbol: "£", decimal: "." },
    USD: { symbol: "$", decimal: "." },
  };
  const money = (cents, currency) => {
    const code = String(currency || "EUR").toUpperCase();
    const f = CURRENCY_FORMATS[code] || { symbol: code + " ", decimal: "." };
    const amount = ((Number(cents) || 0) / 100).toFixed(2).replace(".", f.decimal);
    return `${f.symbol}${amount}`;
  };

  /* Resolve the language to use right now: an explicit data-lang on the mount
     wins, otherwise whatever <html lang> currently says. Called at mount, on
     every language change, and again at submit. */
  function currentLang(mount, fallback) {
    const raw = ((mount && mount.getAttribute("data-lang")) ||
      document.documentElement.lang || fallback || "en").slice(0, 2).toLowerCase();
    return STRINGS[raw] ? raw : "en";
  }

  /* Every mounted widget, so a page-level language change can reach them all. */
  const INSTANCES = [];

  /* ---- the widget --------------------------------------------------------- */
  class WogoCalendar {
    constructor(mount, opts) {
      opts = opts || {};
      this.mount = mount;
      this.api = (opts.api != null ? opts.api : WOGO_API).replace(/\/$/, "");
      this._fetch = opts.fetchImpl || ((...a) => fetch(...a));
      this.routeId = mount.getAttribute("data-route") || opts.route;
      this.lang = currentLang(mount, "en");
      this.t = STRINGS[this.lang];

      this.hideTitle = mount.getAttribute("data-hide-title") === "1";
      this._auto = false; this._autoStep = 0; this.step = 0;

      this.route = null;        // {name, price_cents, max_party, ...}
      this.month = startOfDay(new Date()); this.month.setDate(1);
      this.availability = {};   // {date: 'open'|'closed'|'soldout'}
      this.selectedDate = null;
      this.selectedSlot = null;
      this.slots = [];          // [{slot, capacity, seats_left}]
      this.party = 2;
    }

    /* ---- language ---------------------------------------------------------
       The host page's setLang() runs AFTER this widget has mounted, so the
       widget has to be told when the guest flips EN↔NL — otherwise the
       calendar stays in the language it happened to mount in. Re-rendering is
       destructive, so everything the guest has already done (chosen day, time,
       party size, typed name/email/phone/notes/gift code, opt-in) is snapshotted
       and put back afterwards.                                                */
    relang(lang) {
      const next = STRINGS[lang] ? lang : "en";
      if (next === this.lang) return;
      this.lang = next;
      this.t = STRINGS[next];
      if (!this.card || !this.route) return;                 // nothing drawn yet
      if (this.route._placeholder) { this.renderPlaceholder(); return; }

      const date = this.selectedDate, slot = this.selectedSlot, party = this.party;
      const form = this._formSnapshot();

      this.renderCalendar();                                  // resets step + hosts
      this.selectedDate = date; this.selectedSlot = slot; this.party = party;

      if (date) {
        const cell = this.card.querySelector('.wc-day[data-date="' + date + '"]');
        if (cell) { cell.setAttribute("aria-pressed", "true"); this._dayCell = cell; }
        this.renderSlots();
        this.setStep(1);
      }
      if (slot) {
        const sb = this.slotHost && this.slotHost.querySelector('.wc-slot[data-slot="' + slot.slot + '"]');
        if (sb) sb.setAttribute("aria-pressed", "true");
        this.renderForm();
        this._formRestore(form);
        this.setStep(2);
      }
    }

    _formSnapshot() {
      const v = (f) => (f && f.el ? f.el.value : "");
      return {
        name: v(this.nameInput), email: v(this.emailInput), phone: v(this.phoneInput),
        notes: v(this.notesInput), gift: v(this.giftInput),
        optIn: this.optIn ? !!this.optIn.checked : false,
      };
    }
    _formRestore(s) {
      if (!s) return;
      const set = (f, val) => { if (f && f.el && val) f.el.value = val; };
      set(this.nameInput, s.name); set(this.emailInput, s.email); set(this.phoneInput, s.phone);
      set(this.notesInput, s.notes); set(this.giftInput, s.gift);
      if (s.notes && this.notesInput && this.notesInput._open) this.notesInput._open(false);
      if (s.gift && this.giftInput && this.giftInput._open) this.giftInput._open(false);
      if (this.optIn) this.optIn.checked = s.optIn;
    }

    /* ---- lifecycle -------------------------------------------------------- */
    async init() {
      if (!this.routeId) return;
      this.renderShell();
      this.setLoading();
      try {
        await this.loadRoute();
        if (this.route && this.route._placeholder) { this.renderPlaceholder(); return; }
        this._auto = true; this._autoStep = 0;
        await this.loadMonth();
      } catch (e) {
        this.renderError();
      }
    }

    async loadRoute() {
      // A single-route page only knows its slug — fetch the route meta so we
      // can show price + clamp party size. Cached after first call.
      const res = await this._fetch(`${this.api}/api/routes`);
      if (!res.ok) throw new Error("routes_failed");
      const data = await res.json();
      const found = (data.routes || []).find((r) => r.id === this.routeId);
      if (found) {
        this.route = found;
      } else {
        // Route not in the engine yet — e.g. a PLACEHOLDER city page (London)
        // whose backend route isn't seeded. Fall back to the mount's data-*
        // so the example still shows the right price + currency. When the
        // mount is explicitly flagged data-placeholder="1", init() shows a
        // "launching soon" card instead of hard-erroring on availability.
        const pc = parseInt(this.mount.getAttribute("data-price-cents"), 10);
        const mp = parseInt(this.mount.getAttribute("data-max-party"), 10);
        this.route = {
          id: this.routeId,
          name: this.mount.getAttribute("data-name") || "WOGO Cocktail Walk",
          city: this.mount.getAttribute("data-city") || "",
          price_cents: pc > 0 ? pc : 2995,
          max_party: mp > 0 ? mp : 6,
          currency: (this.mount.getAttribute("data-currency") || "EUR").toUpperCase(),
          _placeholder: this.mount.getAttribute("data-placeholder") === "1",
        };
      }
      this.party = Math.min(2, this.route.max_party);
    }

    async loadMonth() {
      this.setLoading();
      const m = `${this.month.getFullYear()}-${pad(this.month.getMonth() + 1)}`;
      const res = await this._fetch(`${this.api}/api/availability?route=${encodeURIComponent(this.routeId)}&month=${m}`);
      if (!res.ok) throw new Error("availability_failed");
      const data = await res.json();
      this.availability = data.days || {};
      this.selectedDate = null; this.selectedSlot = null; this.slots = [];

      // Fewest taps to a valid date: on the first open, skip past any month with
      // no openings so the guest lands on one that has dates to pick (max 3 hops).
      if (this._auto && this._autoStep < 3) {
        const hasOpen = Object.keys(this.availability).some((k) => this.availability[k] === "open");
        const horizon = startOfDay(new Date()); horizon.setDate(horizon.getDate() + HORIZON_DAYS);
        const nextStart = new Date(this.month.getFullYear(), this.month.getMonth() + 1, 1);
        if (!hasOpen && nextStart <= new Date(horizon.getFullYear(), horizon.getMonth(), 1)) {
          this._autoStep++; this.month.setMonth(this.month.getMonth() + 1);
          return this.loadMonth();
        }
        this._auto = false;
      }

      this.renderCalendar();
      this.announce(fmt(this.t.status_month, { "%s": this.monthLabel() }));
    }

    async loadSlots(date) {
      const res = await this._fetch(`${this.api}/api/slots?route=${encodeURIComponent(this.routeId)}&date=${date}`);
      if (!res.ok) throw new Error("slots_failed");
      return res.json();
    }

    /* ---- shell + skeleton ------------------------------------------------- */
    renderShell() {
      this.mount.innerHTML = "";
      this.card = el("div", "wc-card");
      this.mount.appendChild(this.card);
    }

    /* ---- progress cue: Date · Time · Details ------------------------------ */
    renderProgress() {
      const labels = [this.t.step_date, this.t.step_time, this.t.step_details];
      const wrap = el("div", "wc-steps");
      wrap.setAttribute("aria-hidden", "true"); // the wc-status region already speaks to AT
      this.stepEls = labels.map((label, i) => {
        const s = el("div", "wc-step");
        s.appendChild(el("span", "wc-step-num", String(i + 1)));
        s.appendChild(el("span", "wc-step-lb", label));
        wrap.appendChild(s);
        return s;
      });
      this._paintStep();
      return wrap;
    }
    setStep(i) { this.step = i; this._paintStep(); }
    _paintStep() {
      if (!this.stepEls) return;
      this.stepEls.forEach((s, i) => {
        s.classList.toggle("wc-step--on", i === this.step);
        s.classList.toggle("wc-step--done", i < this.step);
      });
    }

    monthLabel() {
      return `${this.t.months[this.month.getMonth()]} ${this.month.getFullYear()}`;
    }

    setLoading() {
      this.card.innerHTML = "";
      const head = el("div", "wc-head");
      if (!this.hideTitle) {
      head.appendChild(el("div", "wc-eyebrow", (this.route && this.route.city) || "WOGO"));
      head.appendChild(el("div", "wc-title", (this.route && this.route.name) || " "));
      }
      this.card.appendChild(head);
      const status = el("div", "wc-status", this.t.loading);
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      this.card.appendChild(status);
      const skel = el("div", "wc-skel-grid");
      for (let i = 0; i < 35; i++) skel.appendChild(el("div", "wc-skel"));
      this.card.appendChild(skel);
    }

    /* PLACEHOLDER card — a not-yet-launched city (e.g. London example). Shows the
       price + currency exactly as the live widget would, plus a "launching soon"
       note, instead of hard-erroring on the missing availability endpoint. */
    renderPlaceholder() {
      this.card.innerHTML = "";
      const head = el("div", "wc-head");
      if (!this.hideTitle) {
        head.appendChild(el("div", "wc-eyebrow", this.route.city || "WOGO"));
        head.appendChild(el("div", "wc-title", this.route.name));
      }
      if (this.route.price_cents) {
        const p = el("div", "wc-price");
        p.innerHTML = `<b>${money(this.route.price_cents, this.route.currency)}</b> ${this.t.per_person}`;
        head.appendChild(p);
      }
      this.card.appendChild(head);
      const note = el("div", "wc-status", this.t.placeholder_note);
      note.setAttribute("role", "status");
      this.card.appendChild(note);
      this.announce(this.t.placeholder_note);
    }

    renderError() {
      this.card.innerHTML = "";
      const box = el("div", "wc-errbox");
      box.appendChild(el("p", null, this.t.err_load));
      const btn = el("button", "wc-retry", this.t.retry);
      btn.type = "button";
      btn.addEventListener("click", () => this.init());
      box.appendChild(btn);
      this.card.appendChild(box);
      this.announce(this.t.err_load);
    }

    /* ---- the calendar ----------------------------------------------------- */
    renderCalendar() {
      this.card.innerHTML = "";
      this.step = 0; // fresh month = back at "pick a date"

      // header
      const head = el("div", "wc-head");
      if (!this.hideTitle) {
      head.appendChild(el("div", "wc-eyebrow", this.route.city || "WOGO"));
      head.appendChild(el("div", "wc-title", this.route.name));
      }
      if (this.route.price_cents) {
        const p = el("div", "wc-price");
        p.innerHTML = `<b>${money(this.route.price_cents, this.route.currency)}</b> ${this.t.per_person}`;
        head.appendChild(p);
      }
      this.card.appendChild(head);

      // progress cue (Date · Time · Details) — a visible mirror of the aria-live status
      this.card.appendChild(this.renderProgress());

      // live status region
      this.status = el("div", "wc-status");
      this.status.setAttribute("role", "status");
      this.status.setAttribute("aria-live", "polite");
      this.card.appendChild(this.status);

      // "Next walk: Thu 3 Dec" — the first bookable day of the month on screen.
      const nextOpen = Object.keys(this.availability).filter((d) => this.availability[d] === "open").sort()[0];
      if (nextOpen) this.card.appendChild(el("div", "wc-nextwalk", fmt(this.t.next_walk, { "%s": this.dayLabel(nextOpen) })));

      // month nav
      const bar = el("div", "wc-monthbar");
      const today = startOfDay(new Date());
      const prev = el("button", "wc-navbtn", "‹");
      prev.type = "button"; prev.setAttribute("aria-label", this.t.prev_month);
      prev.disabled = this.month <= new Date(today.getFullYear(), today.getMonth(), 1);
      prev.addEventListener("click", () => { this._auto = false; this.month.setMonth(this.month.getMonth() - 1); this.loadMonth(); });
      const maxMonth = startOfDay(new Date()); maxMonth.setDate(maxMonth.getDate() + HORIZON_DAYS);
      const next = el("button", "wc-navbtn", "›");
      next.type = "button"; next.setAttribute("aria-label", this.t.next_month);
      next.disabled = this.month >= new Date(maxMonth.getFullYear(), maxMonth.getMonth(), 1);
      next.addEventListener("click", () => { this._auto = false; this.month.setMonth(this.month.getMonth() + 1); this.loadMonth(); });
      const label = el("div", "wc-monthlabel", this.monthLabel());
      label.setAttribute("aria-live", "polite");
      bar.appendChild(prev); bar.appendChild(label); bar.appendChild(next);
      this.card.appendChild(bar);

      // weekday header
      const dow = el("div", "wc-dow");
      dow.setAttribute("aria-hidden", "true");
      this.t.dow.forEach((d) => dow.appendChild(el("span", null, d)));
      this.card.appendChild(dow);

      // day grid
      const grid = el("div", "wc-grid");
      const first = new Date(this.month.getFullYear(), this.month.getMonth(), 1);
      const lead = isoWeekday(first) - 1; // blank cells before day 1
      for (let i = 0; i < lead; i++) grid.appendChild(el("div", "wc-day wc-day--empty"));
      const daysInMonth = new Date(this.month.getFullYear(), this.month.getMonth() + 1, 0).getDate();
      for (let day = 1; day <= daysInMonth; day++) {
        grid.appendChild(this.dayCell(day, today));
      }
      this.card.appendChild(grid);

      // legend
      const legend = el("div", "wc-legend");
      const lo = el("span"); lo.appendChild(el("i", "wc-lg-open")); lo.appendChild(document.createTextNode(this.t.legend_open));
      const ls = el("span"); ls.appendChild(el("i", "wc-lg-soldout")); ls.appendChild(document.createTextNode(this.t.legend_soldout));
      const lc = el("span"); lc.appendChild(el("i", "wc-lg-closed")); lc.appendChild(document.createTextNode(this.t.legend_closed));
      legend.appendChild(lo); legend.appendChild(ls); legend.appendChild(lc);
      this.card.appendChild(legend);
      /* Routes that close well ahead (Premium 24h, Delft 10h): say so, or a
         guest only sees an empty day. */
      const cut = Number(this.route && this.route.booking_cutoff_minutes) || 0;
      if (cut >= 180) this.card.appendChild(el("div", "wc-cutoff", fmt(this.t.cutoff_note, { "%n": Math.round(cut / 60) })));

      this.slotHost = el("div"); // panels mount here
      this.card.appendChild(this.slotHost);
    }

    dayCell(day, today) {
      const date = new Date(this.month.getFullYear(), this.month.getMonth(), day);
      const ds = ymd(date);
      const state = this.availability[ds]; // undefined = not selectable
      const longLabel = `${this.t.dow_full[isoWeekday(date) - 1]} ${day} ${this.t.months[date.getMonth()]}`;

      if (!state) {
        const cell = el("div", "wc-day wc-day--empty", String(day));
        cell.setAttribute("aria-hidden", "true");
        return cell;
      }
      const cell = el("button", "wc-day wc-day--" + state);
      cell.type = "button";
      cell.setAttribute("data-date", ds); // lets relang() re-find the chosen day after a re-render
      cell.appendChild(document.createTextNode(String(day)));
      if (ymd(today) === ds) cell.classList.add("wc-day--today");

      if (state === "open") {
        cell.appendChild(el("span", "wc-day-dot"));
        cell.setAttribute("aria-label", fmt(this.t.day_available, { "%s": longLabel }));
        cell.setAttribute("aria-pressed", "false");
        cell.addEventListener("click", () => this.selectDay(ds, cell));
      } else {
        cell.disabled = true;
        cell.setAttribute("aria-label",
          fmt(state === "soldout" ? this.t.day_soldout : this.t.day_closed, { "%s": longLabel }));
      }
      return cell;
    }

    dayLabel(ds) {
      const d = parseYmd(ds);
      return `${this.t.dow_full[isoWeekday(d) - 1]} ${d.getDate()} ${this.t.months[d.getMonth()]}`;
    }

    /* ---- step 2: slots ---------------------------------------------------- */
    async selectDay(ds, cell) {
      // toggle pressed state across all day buttons
      this.card.querySelectorAll('.wc-day[aria-pressed]').forEach((b) => b.setAttribute("aria-pressed", "false"));
      cell.setAttribute("aria-pressed", "true");
      this.selectedDate = ds; this.selectedSlot = null; this._dayCell = cell;
      this._removePaybar();
      this.slotHost.innerHTML = "";
      /* Step counting (23 Nov 2026): date picked. GA4 custom event via the
         site's shared helper (buffers until analytics consent). */
      try { if (window.wogoTrack) window.wogoTrack("select_date", { item_id: this.routeId, date: ds }); } catch (e) {}
      this.announce(fmt(this.t.status_slots, { "%s": this.dayLabel(ds) }));

      // loading placeholder
      const panel = el("div", "wc-panel");
      panel.appendChild(el("div", "wc-status", this.t.loading));
      this.slotHost.appendChild(panel);

      let data;
      try { data = await this.loadSlots(ds); }
      catch (e) { this.slotHost.innerHTML = ""; this.renderInlineError(); return; }
      this.slots = data.closed ? [] : (data.slots || []);
      this.renderSlots();
    }

    renderInlineError() {
      const panel = el("div", "wc-panel wc-errbox");
      panel.appendChild(el("p", null, this.t.err_load));
      const btn = el("button", "wc-retry", this.t.retry);
      btn.type = "button";
      btn.addEventListener("click", () => this.selectDay(this.selectedDate, this._dayCell));
      panel.appendChild(btn);
      this.slotHost.appendChild(panel);
    }

    renderSlots() {
      this._removePaybar();
      this.slotHost.innerHTML = "";
      const panel = el("div", "wc-panel");
      const ph = el("div", "wc-panel-head");
      ph.appendChild(el("div", "wc-panel-title", `${this.t.choose_time} · ${this.dayLabel(this.selectedDate)}`));
      panel.appendChild(ph);

      const list = el("div", "wc-slots");
      this.slots.forEach((s) => list.appendChild(this.slotCell(s)));
      panel.appendChild(list);
      this.slotHost.appendChild(panel);

      // focus first available slot for keyboard users
      const firstOpen = panel.querySelector(".wc-slot:not(.wc-slot--soldout)");
      if (firstOpen) firstOpen.focus();
      this.formHost = el("div");
      panel.appendChild(this.formHost);
      this.setStep(1); // a date is chosen, we're now picking a time
    }

    slotCell(s) {
      const soldout = s.seats_left <= 0;
      const btn = el("button", "wc-slot" + (soldout ? " wc-slot--soldout" : ""));
      btn.type = "button";
      btn.setAttribute("data-slot", s.slot); // lets relang() re-find the chosen time after a re-render
      btn.appendChild(el("span", "wc-slot-time", s.slot));
      // The number of seats left is NOT shown for a slot with plenty of room
      // (owner decision, 15 Nov 2026: a quiet slot should not look empty). It
      // IS shown once only 1 to 5 are left (owner, 18 Nov 2026), because that
      // is real and helps a guest decide. seats_left still caps the party size.
      const low = !soldout && s.seats_left >= 1 && s.seats_left <= 5;
      const lowTxt = low ? (s.seats_left === 1 ? this.t.low_one : this.t.low_seats.replace("%n", s.seats_left)) : "";
      if (soldout) btn.appendChild(el("span", "wc-slot-seats", this.t.soldout));
      else if (low) btn.appendChild(el("span", "wc-slot-seats wc-low", lowTxt));

      if (soldout) {
        btn.disabled = true;
        btn.setAttribute("aria-label", `${s.slot} — ${this.t.soldout}`);
      } else {
        btn.setAttribute("aria-pressed", "false");
        btn.setAttribute("aria-label", low ? `${s.slot} — ${lowTxt}` : s.slot);
        btn.addEventListener("click", () => this.selectSlot(s, btn));
      }
      return btn;
    }

    /* ---- step 3: party + details ------------------------------------------ */
    selectSlot(s, btn) {
      this.slotHost.querySelectorAll('.wc-slot[aria-pressed]').forEach((b) => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
      this.selectedSlot = s;
      try { if (window.wogoTrack) window.wogoTrack("select_time", { item_id: this.routeId, slot: s.slot }); } catch (e) {}
      this.party = Math.min(this.party, Math.min(this.route.max_party, s.seats_left));
      if (this.party < 1) this.party = 1;
      this.announce(fmt(this.t.status_form, { "%s": this.dayLabel(this.selectedDate), "%t": s.slot }));
      this.renderForm();
    }

    /* Compact "Tickets include" strip — re-rendered with the form, so it
       appears on the first slot pick and simply stays put (with fresh data)
       when the guest switches to another time. */
    renderIncludes() {
      const items = (this.route && Array.isArray(this.route.includes) && this.route.includes.length)
        ? this.route.includes
        : DEFAULT_INCLUDES;
      const wrap = el("div", "wc-includes");
      wrap.appendChild(el("div", "wc-includes-head", this.t.includes_head));
      const rows = el("ul", "wc-includes-rows");
      items.forEach((it) => {
        const label = it.key ? this.t[it.key] : (it[this.lang] || it.en || it.label || "");
        if (!label) return;
        const li = el("li", "wc-inc");
        if (it.icon) {
          const ico = el("span", "wc-inc-ico", it.icon);
          ico.setAttribute("aria-hidden", "true");
          li.appendChild(ico);
        }
        li.appendChild(el("span", null, label));
        rows.appendChild(li);
      });
      wrap.appendChild(rows);
      return wrap;
    }

    renderForm() {
      this.formHost.innerHTML = "";
      const t = this.t;
      const maxParty = Math.min(this.route.max_party, this.selectedSlot.seats_left);
      const panel = el("div", "wc-panel");

      // Add-ons (migrations/0033) — fresh state per slot selection. this.addons
      // stays [] (and this.addonsHost stays an empty, un-appended-to div —
      // see loadAddons' early return) for the overwhelming majority of
      // routes, which never fetch GET /api/addons at all (gated below on
      // route.has_addons) — the flow is byte-for-byte unchanged for them.
      this._addons = [];
      this._addonQty = {};
      this._addonCardSyncs = [];
      this._addonNotesInput = null;
      this._addonsSubtotalEl = null;

      // Reassurance at the moment of commitment: what the ticket includes,
      // right between the chosen time and the party-size step.
      panel.appendChild(this.renderIncludes());

      const ph = el("div", "wc-panel-head");
      ph.appendChild(el("div", "wc-panel-title", t.your_details));
      const back = el("button", "wc-back", t.back);
      back.type = "button";
      back.addEventListener("click", () => {
        this._removePaybar();
        this.formHost.innerHTML = "";
        this.slotHost.querySelectorAll('.wc-slot[aria-pressed]').forEach((b) => b.setAttribute("aria-pressed", "false"));
        this.setStep(1);
        if (this._dayCell) this._dayCell.focus();
      });
      ph.appendChild(back);
      panel.appendChild(ph);

      // party stepper
      const pf = el("div", "wc-field");
      pf.appendChild(el("label", "wc-label", t.party));
      const stepper = el("div", "wc-stepper");
      stepper.setAttribute("role", "group");
      stepper.setAttribute("aria-label", t.party);
      const minus = el("button", "wc-step-btn", "−"); minus.type = "button"; minus.setAttribute("aria-label", "−");
      const val = el("div", "wc-step-val"); val.setAttribute("aria-live", "polite");
      const plus = el("button", "wc-step-btn", "+"); plus.type = "button"; plus.setAttribute("aria-label", "+");
      const hint = el("span", "wc-step-hint");
      const syncParty = () => {
        val.textContent = String(this.party);
        val.setAttribute("aria-label", `${this.party} ${this.party === 1 ? t.guest : t.guests}`);
        minus.disabled = this.party <= 1;
        plus.disabled = this.party >= maxParty;
        hint.textContent = "";
        if (this.party >= maxParty) {
          hint.appendChild(document.createTextNode(fmt(t.max_reached, { "%n": maxParty })));
          if (maxParty >= this.route.max_party) {
            const ga = el("a", "wc-groups-link", t.groups_link);
            ga.href = (this.lang === "nl" ? "/nl" : "") + "/groups/";
            hint.appendChild(document.createTextNode(" ")); hint.appendChild(ga);
          }
        }
        // Add-ons: a smaller party can shrink a per_person cap below an
        // already-chosen quantity — reclamp every card, then recompute the
        // combined total (ticket + extras).
        this.reclampAddonQty();
        this.syncAddonNotesVisibility();
        this.updateGrandTotal();
      };
      minus.addEventListener("click", () => { if (this.party > 1) { this.party--; syncParty(); } });
      plus.addEventListener("click", () => { if (this.party < maxParty) { this.party++; syncParty(); } });
      stepper.appendChild(minus); stepper.appendChild(val); stepper.appendChild(plus);
      pf.appendChild(stepper); pf.appendChild(hint);
      panel.appendChild(pf);

      // Add-ons host — a fixed, EMPTY placeholder positioned here (after
      // party size, before the contact fields) regardless of when the async
      // GET /api/addons fetch below resolves. Nothing is appended to the
      // DOM at all for a route with no active add-ons (loadAddons returns
      // before touching this node) — "byte-for-byte as today".
      this.addonsHost = el("div", "wc-addons-host");
      /* 23 Nov 2026: appended further down (just above the newsletter box and
         the total) so the extra is a last, small choice instead of a block
         between the guest count and the name field. */

      // name
      this.nameInput = this.textField(panel, "wc-name", t.name, "text", t.name_ph, "name");
      // email
      this.emailInput = this.textField(panel, "wc-email", t.email, "email", t.email_ph, "email");
      // phone
      this.phoneInput = this.textField(panel, "wc-phone", t.phone, "tel", t.phone_ph, "tel");
      // allergies / notes — optional free text, sent as `notes` on /api/book
      this.notesInput = this.textareaField(panel, "wc-notes", t.notes, t.notes_ph);
      this._collapse(panel, this.notesInput, t.notes_link);
      // gift-card code — optional, SEPARATE from any marketing promo code
      // (which is entered on Stripe's own Checkout page, not here). Sent as
      // `gift_code` on /api/book; server validates it (backend/src/guest_api.js).
      this.giftInput = this.textField(panel, "wc-gift", t.gift, "text", t.gift_ph, "off");
      // Where the OTHER kind of code goes: discount codes live on Stripe's page.
      const giftHint = el("div", "wc-hint", t.gift_hint);
      giftHint.id = "wc-gift-hint";
      this.giftInput.el.parentNode.appendChild(giftHint);
      this.giftInput.el.setAttribute("aria-describedby", "wc-gift-err wc-gift-hint");
      this._collapse(panel, this.giftInput, t.gift_link);
      panel.appendChild(el("div", "wc-hint wc-discount-line", t.discount_line));

      panel.appendChild(this.addonsHost);

      // opt-in
      const optWrap = el("label", "wc-check");
      this.optIn = el("input"); this.optIn.type = "checkbox";
      /* Owner decision 16 Nov 2026: ticked by default; the guest can untick. */
      this.optIn.checked = true;
      optWrap.appendChild(this.optIn);
      optWrap.appendChild(el("span", null, t.optin));
      panel.appendChild(optWrap);

      // total
      this.totalEl = el("div", "wc-total");
      panel.appendChild(this.totalEl);

      // book
      const book = el("button", "wc-book", t.book);
      book.type = "button";
      book.addEventListener("click", () => this.submit(book));
      panel.appendChild(book);
      this._book = book;
      panel.appendChild(el("div", "wc-fine", t.fine));
      if (t.legal) {
        const legal = el("div", "wc-fine wc-legal");
        legal.innerHTML = t.legal
          .replace("{terms}", SITE_ROOT + "terms/")
          .replace("{privacy}", SITE_ROOT + "privacy/");
        panel.appendChild(legal);
      }
      /* The WhatsApp bubble is hidden while this form is open on phones, so
         offer it here as a quiet text link (review 23 Nov). */
      const wa = el("a", "wc-fine wc-wa-link", this.t.wa_help);
      wa.href = "https://wa.me/31202101168"; wa.target = "_blank"; wa.rel = "noopener";
      panel.appendChild(wa);

      this.formHost.appendChild(panel);
      this._renderPaybar(panel, book);
      /* While the details form is open on a phone the WhatsApp bubble is
         hidden (it covered the price and the pay button). Removed again by
         _removePaybar (back / new date). */
      try { document.documentElement.classList.add("wc-form-on"); } catch (e) {}
      this.setStep(2); // details step
      syncParty();
      /* No automatic keyboard: the guest first sees guests, total and what is
         included; the panel is scrolled into view instead. */
      try { panel.scrollIntoView({ behavior: "smooth", block: "start" }); } catch (e) {}

      // Add-ons (migrations/0033): fire-and-forget, AFTER the panel is
      // already live in the DOM — the addons host is already correctly
      // positioned (right after party size), so filling it in asynchronously
      // doesn't shift anything the guest has already started reading/typing.
      // Gated on route.has_addons (GET /api/routes) so a route with none
      // never calls GET /api/addons at all — not just "renders nothing".
      if (this.route && this.route.has_addons) {
        this.loadAddons();
      }
    }

    /* ---- add-ons (migrations/0033) ----------------------------------------- */

    async loadAddons() {
      let addons = [];
      try {
        const url = `${this.api}/api/addons?route=${encodeURIComponent(this.routeId)}&date=${encodeURIComponent(this.selectedDate)}&slot=${encodeURIComponent(this.selectedSlot.slot)}`;
        const res = await this._fetch(url);
        const data = await res.json().catch(() => ({}));
        if (res.ok && Array.isArray(data.addons)) addons = data.addons;
      } catch (e) { /* a failed add-ons fetch must never block booking */ }
      // The guest may have already moved past this slot (back button, a
      // slower network) by the time this resolves — bail if the host this
      // fetch was for is no longer the live one.
      if (!this.addonsHost || !this.addonsHost.isConnected) return;
      this._addons = addons;
      if (addons.length === 0) return; // nothing to offer — host stays empty
      this.renderAddonsPanel(addons);
    }

    renderAddonsPanel(addons) {
      const t = this.t;
      const host = this.addonsHost;
      const wrap = el("div", "wc-addons");
      wrap.appendChild(el("div", "wc-addons-title", t.addons_title));
      wrap.appendChild(el("div", "wc-addons-subtitle", t.addons_subtitle));
      const list = el("div", "wc-addons-list");
      addons.forEach((addon) => {
        this._addonQty[addon.id] = 0;
        list.appendChild(this.renderAddonCard(addon));
      });
      wrap.appendChild(list);
      wrap.appendChild(el("div", "wc-addons-skip", t.addons_skip));
      this._addonsSubtotalEl = el("div", "wc-addons-subtotal");
      wrap.appendChild(this._addonsSubtotalEl);
      host.appendChild(wrap);
      this.updateAddonsSubtotal();
    }

    renderAddonCard(addon) {
      const t = this.t;
      const lang = currentLang(this.mount, this.lang);
      const name = (lang === "nl" ? (addon.name_nl || addon.name_en) : (addon.name_en || addon.name_nl)) || "";
      const desc = lang === "nl" ? addon.description_nl : addon.description_en;

      const card = el("div", "wc-addon-card");
      if (addon.image_url) {
        const img = document.createElement("img");
        img.src = addon.image_url; img.alt = ""; img.loading = "lazy";
        img.className = "wc-addon-img";
        card.appendChild(img);
      }
      const info = el("div", "wc-addon-info");
      info.appendChild(el("div", "wc-addon-name", name));
      if (desc) info.appendChild(el("div", "wc-addon-desc", desc));
      const wholeGroup = addon.unit === "whole_group";
      info.appendChild(el("div", "wc-addon-price", `${money(addon.price_cents, addon.currency)} ${wholeGroup ? t.addons_pp : t.addons_each}`));
      card.appendChild(info);

      /* whole_group (migrations/0034, e.g. the extra 4th bar): one yes/no
         button for the entire party — the quantity is always the party size,
         which is exactly what the server requires. */
      if (wholeGroup) {
        const btn = el("button", "wc-addon-toggle", t.addon_add);
        btn.type = "button";
        const note = el("div", "wc-addon-desc wc-addon-full");
        const sync = () => {
          const on = (this._addonQty[addon.id] || 0) > 0;
          const fits = this.addonCapFor(addon) >= this.party;
          btn.textContent = on ? t.addon_added : t.addon_add;
          btn.setAttribute("aria-pressed", on ? "true" : "false");
          btn.classList.toggle("is-on", on);
          btn.disabled = !on && !fits;
          note.textContent = fits ? "" : t.addon_group_full;
        };
        btn.addEventListener("click", () => {
          const on = (this._addonQty[addon.id] || 0) > 0;
          this._addonQty[addon.id] = on ? 0 : this.party;
          sync(); this.onAddonQtyChanged();
        });
        info.appendChild(note);
        card.appendChild(btn);
        this._addonCardSyncs.push(sync);
        sync();
        return card;
      }

      const stepper = el("div", "wc-stepper wc-addon-stepper");
      stepper.setAttribute("role", "group");
      stepper.setAttribute("aria-label", name);
      const minus = el("button", "wc-step-btn", "−"); minus.type = "button"; minus.setAttribute("aria-label", "−");
      const val = el("div", "wc-step-val"); val.setAttribute("aria-live", "polite"); val.textContent = "0";
      const plus = el("button", "wc-step-btn", "+"); plus.type = "button"; plus.setAttribute("aria-label", "+");
      const sync = () => {
        const qty = this._addonQty[addon.id] || 0;
        val.textContent = String(qty);
        minus.disabled = qty <= 0;
        plus.disabled = qty >= this.addonCapFor(addon);
      };
      minus.addEventListener("click", () => {
        if ((this._addonQty[addon.id] || 0) > 0) {
          this._addonQty[addon.id]--; sync(); this.onAddonQtyChanged();
        }
      });
      plus.addEventListener("click", () => {
        if ((this._addonQty[addon.id] || 0) < this.addonCapFor(addon)) {
          this._addonQty[addon.id] = (this._addonQty[addon.id] || 0) + 1; sync(); this.onAddonQtyChanged();
        }
      });
      stepper.appendChild(minus); stepper.appendChild(val); stepper.appendChild(plus);
      card.appendChild(stepper);

      this._addonCardSyncs.push(sync);
      sync();
      return card;
    }

    /* Per-addon quantity ceiling: per_person caps at the current party size,
       per_booking caps at 1 — either way ALSO capped by the add-on's own
       max_qty_per_booking, and by remaining_qty (capacity left for this
       exact slot) when the server reported a finite one. Mirrors the exact
       same cap logic src/guest_api.js:handleBook enforces server-side —
       this is only the UX ceiling; the server never trusts it. */
    addonCapFor(addon) {
      if (addon.unit === "whole_group") {
        return addon.remaining_qty != null && addon.remaining_qty < this.party ? 0 : this.party;
      }
      const unitCap = addon.unit === "per_booking" ? 1 : this.party;
      let cap = Math.min(unitCap, addon.max_qty_per_booking);
      if (addon.remaining_qty != null) cap = Math.min(cap, addon.remaining_qty);
      return Math.max(0, cap);
    }

    reclampAddonQty() {
      (this._addons || []).forEach((a) => {
        const cap = this.addonCapFor(a);
        // whole_group follows the party size up AND down (or drops off when
        // the remaining room no longer fits the whole group).
        if (a.unit === "whole_group") {
          if ((this._addonQty[a.id] || 0) > 0) this._addonQty[a.id] = cap >= this.party ? this.party : 0;
          return;
        }
        if ((this._addonQty[a.id] || 0) > cap) this._addonQty[a.id] = cap;
      });
      (this._addonCardSyncs || []).forEach((fn) => fn());
    }

    onAddonQtyChanged() {
      this.updateAddonsSubtotal();
      this.syncAddonNotesVisibility();
      this.updateGrandTotal();
    }

    addonsTotalCents() {
      return (this._addons || []).reduce((sum, a) => sum + (this._addonQty[a.id] || 0) * a.price_cents, 0);
    }

    updateAddonsSubtotal() {
      if (!this._addonsSubtotalEl) return;
      const total = this.addonsTotalCents();
      this._addonsSubtotalEl.innerHTML = total > 0
        ? `${this.t.addons_total} <b>${money(total, this.route.currency)}</b>`
        : "";
    }

    /* The ONE total the guest actually pays — ticket + every extra combined.
       Replaces the old party-stepper-only total calc (same wc-total node). */
    updateGrandTotal() {
      if (!this.totalEl) return;
      const grand = this.route.price_cents * this.party + this.addonsTotalCents();
      this.totalEl.innerHTML = `${this.t.total} <b>${money(grand, this.route.currency)}</b>`;
      if (this._paybarTotal) this._paybarTotal.innerHTML = `${this.t.total} <b>${money(grand, this.route.currency)}</b>`;
    }

    /* The dietary/allergy field appears the MOMENT any FOOD add-on has
       qty > 0 — never before, and it disappears again the moment the last
       food item is removed (its typed value is discarded with it; nothing
       lingers to accidentally submit once hidden). Reuses textareaField's
       exact label/error contract and 500-char maxlength. */
    syncAddonNotesVisibility() {
      const anyFood = (this._addons || []).some((a) => a.is_food && (this._addonQty[a.id] || 0) > 0);
      if (anyFood && !this._addonNotesInput) {
        this._addonNotesInput = this.textareaField(this.addonsHost, "wc-addon-notes", this.t.addon_notes, this.t.addon_notes_ph);
      } else if (!anyFood && this._addonNotesInput) {
        const wrap = this._addonNotesInput.el.parentNode;
        if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
        this._addonNotesInput = null;
      }
    }

    /* Optional field tucked behind a small "+ ..." link (23 Nov 2026: shorter
       form on phones). The field itself is unchanged; it is only hidden until
       the guest taps the link, and opens by itself if it already has a value. */
    _collapse(parent, field, linkText) {
      const wrap = field.el.parentNode;
      const link = el("button", "wc-more-link", linkText);
      link.type = "button";
      link.setAttribute("aria-expanded", "false");
      wrap.hidden = true;
      parent.insertBefore(link, wrap);
      field._open = (focus) => {
        wrap.hidden = false; link.hidden = true; link.setAttribute("aria-expanded", "true");
        if (focus !== false) field.el.focus();
      };
      link.addEventListener("click", () => field._open(true));
    }

    /* Phone-only sticky bar with the total + pay button, shown while the
       details form is on screen but its own pay button is not (23 Nov 2026).
       Tapping it runs the exact same submit as the real button. */
    _removePaybar() {
      if (this._paybarObs) { try { this._paybarObs.disconnect(); } catch (e) {} this._paybarObs = null; }
      if (this._paybar && this._paybar.parentNode) this._paybar.parentNode.removeChild(this._paybar);
      this._paybar = null; this._paybarTotal = null;
      try { document.documentElement.classList.remove("wc-paybar-on", "wc-form-on"); } catch (e) {}
    }
    _renderPaybar(panel, book) {
      this._removePaybar();
      if (!("IntersectionObserver" in window)) return;
      const bar = el("div", "wc-paybar");
      bar.setAttribute("aria-hidden", "true");
      this._paybarTotal = el("div", "wc-paybar-total");
      const btn = el("button", "wc-paybar-btn", this.t.paybar_btn);
      btn.type = "button"; btn.tabIndex = -1;
      btn.addEventListener("click", () => {
        if (book.disabled) return;
        book.click();
        /* Feedback (review 23 Nov): if validation did not jump to an empty
           field, bring the real button (with its "redirecting" text or its
           error message) into view; the bar then hides itself. */
        setTimeout(() => {
          const a = document.activeElement;
          const onField = a && panel.contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName);
          if (!onField) book.scrollIntoView({ block: "center", behavior: "smooth" });
        }, 60);
      });
      bar.appendChild(this._paybarTotal); bar.appendChild(btn);
      document.body.appendChild(bar);
      this._paybar = bar;
      let panelIn = false, bookIn = false, typing = false;
      const sync = () => {
        const on = panelIn && !bookIn && !typing;
        bar.classList.toggle("is-on", on);
        try { document.documentElement.classList.toggle("wc-paybar-on", on); } catch (e) {}
      };
      this._paybarObs = new IntersectionObserver((entries) => {
        entries.forEach((en) => { if (en.target === panel) panelIn = en.isIntersecting; else if (en.target === book) bookIn = en.isIntersecting; });
        sync();
      });
      this._paybarObs.observe(panel); this._paybarObs.observe(book);
      /* Hidden while the guest types (iPhone keyboard + fixed bars misbehave). */
      const isField = (n) => n && /^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName) && n.type !== "checkbox";
      panel.addEventListener("focusin", (e) => { if (isField(e.target)) { typing = true; sync(); } });
      panel.addEventListener("focusout", () => { setTimeout(() => { typing = isField(document.activeElement) && panel.contains(document.activeElement); sync(); }, 120); });
    }

    textField(parent, id, label, type, placeholder, autocomplete) {
      const wrap = el("div", "wc-field");
      const lab = el("label", "wc-label", label);
      lab.setAttribute("for", id);
      const input = el("input", "wc-input");
      input.id = id; input.type = type; input.placeholder = placeholder;
      input.setAttribute("autocomplete", autocomplete);
      const err = el("div", "wc-error");
      input.setAttribute("aria-describedby", id + "-err");
      err.id = id + "-err";
      wrap.appendChild(lab); wrap.appendChild(input); wrap.appendChild(err);
      parent.appendChild(wrap);
      return { el: input, err };
    }

    /* Optional multi-line field (allergies/notes). Same label/error contract
       as textField; maxlength mirrors the server's 500-char cap. */
    textareaField(parent, id, label, placeholder) {
      const wrap = el("div", "wc-field");
      const lab = el("label", "wc-label", label);
      lab.setAttribute("for", id);
      const input = el("textarea", "wc-input wc-textarea");
      input.id = id; input.placeholder = placeholder;
      input.rows = 2; input.maxLength = 500;
      input.setAttribute("autocomplete", "off");
      const err = el("div", "wc-error");
      input.setAttribute("aria-describedby", id + "-err");
      err.id = id + "-err";
      wrap.appendChild(lab); wrap.appendChild(input); wrap.appendChild(err);
      parent.appendChild(wrap);
      return { el: input, err };
    }

    /* ---- submit ----------------------------------------------------------- */
    async submit(book) {
      const t = this.t;
      let ok = true;
      const setErr = (field, msg) => {
        field.err.textContent = msg || "";
        field.err.classList.toggle("show", !!msg);
        field.el.setAttribute("aria-invalid", msg ? "true" : "false");
        if (msg && ok) { field.el.focus(); ok = false; }
      };
      const name = this.nameInput.el.value.trim();
      const email = this.emailInput.el.value.trim();
      setErr(this.nameInput, name ? "" : t.err_name);
      setErr(this.emailInput, EMAIL_RE.test(email) ? "" : t.err_email);
      /* The bar notification carries this number so a bar can reach the group
         on the night, so it is required, not optional. Deliberately loose:
         any 7+ digits, so international formats all pass. */
      const phone = this.phoneInput.el.value.trim();
      setErr(this.phoneInput, (phone.replace(/\D/g, "").length >= 7) ? "" : t.err_phone);
      if (!ok) return;

      /* Analytics: "continue to payment" IS the GA4 begin_checkout step (and
         Meta's InitiateCheckout). window.wogoTrack is the site's shared helper
         (see ANALYTICS.md); it buffers and sends nothing until the visitor has
         consented, so this is safe to call unconditionally. */
      try {
        const price = ((this.route && this.route.price_cents) || 0) / 100;
        const currency = (this.route && this.route.currency) || "EUR";
        const item = {
          item_id: this.routeId,
          item_name: (this.route && this.route.name) || this.routeId,
          price, quantity: this.party,
        };
        if (this.route && this.route.city) item.item_category = this.route.city;
        /* One id for this checkout, shared by the browser event below and the
           server-side copy the booking system sends to Meta, so Meta counts
           the checkout once. */
        this._checkoutEventId = "ic_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
        if (window.wogoTrack) {
          window.wogoTrack("begin_checkout", {
            currency, value: Math.round(price * this.party * 100) / 100, items: [item],
            event_id: this._checkoutEventId,
          });
        }
        /* Stash the route so the confirmation page — reached after a same-tab
           round trip through Stripe — can send `purchase` with an item_id that
           MATCHES this begin_checkout. GET /api/booking returns route_name but
           not route_id, so without this the funnel items wouldn't line up. */
        sessionStorage.setItem("wogo_last_route", JSON.stringify({
          id: this.routeId, name: item.item_name, city: (this.route && this.route.city) || "",
        }));
      } catch (e) { /* analytics must never block a booking */ }

      book.disabled = true;
      const original = book.textContent;
      book.textContent = t.redirecting;
      this.announce(t.redirecting);

      const giftCode = this.giftInput ? this.giftInput.el.value.trim() : "";
      const payload = {
        route_id: this.routeId, date: this.selectedDate, slot: this.selectedSlot.slot,
        party: this.party, name, email, phone,
        notes: this.notesInput ? this.notesInput.el.value.trim() : "",
        // Locale is read at SUBMIT time, not at mount time: the guest may have
        // switched language mid-booking, and this value decides which language
        // their confirmation email and confirmation page come back in.
        locale: currentLang(this.mount, this.lang), marketing_opt_in: !!this.optIn.checked,
      };
      /* Marketing-cookie choice + Meta's own browser ids (only when the guest
         accepted marketing cookies): lets the booking system report this
         checkout and the later purchase to Meta server-side. Nothing is sent
         for a guest who declined. */
      try {
        { /* sent for every booking, like the old Wix site (owner decision 23 Nov 2026) */
          const ck = (n) => { const m = document.cookie.match(new RegExp("(?:^|; )" + n + "=([^;]*)")); return m ? decodeURIComponent(m[1]) : null; };
          let fbc = ck("_fbc");
          if (!fbc) {
            const c = window.__wogoCarry || {};
            const click = c.fbclid || new URLSearchParams(window.location.search).get("fbclid");
            if (click) fbc = "fb.1." + Date.now() + "." + click;
          }
          payload.tracking = { consent: true, event_id: this._checkoutEventId || null, fbp: ck("_fbp"), fbc: fbc || null };
        }
      } catch (e) { /* tracking must never block a booking */ }
      if (giftCode) payload.gift_code = giftCode;
      // Add-ons (migrations/0033) — ONLY present on the request at all when
      // at least one was actually picked (qty > 0). A route with no active
      // add-ons (addonsHost never fetched/populated) or a guest who picked
      // nothing ends up with NO `addons` key and NO `addon_notes` key on
      // the body whatsoever — byte-for-byte the same POST /api/book this
      // widget sent before this feature existed. The server recomputes
      // every price/cost/VAT from its own DB row (src/guest_api.js) — only
      // addon_id + qty travel here.
      const chosenAddons = (this._addons || [])
        .map((a) => ({ addon_id: a.id, qty: this._addonQty[a.id] || 0 }))
        .filter((a) => a.qty > 0);
      if (chosenAddons.length > 0) {
        payload.addons = chosenAddons;
        const addonNotes = this._addonNotesInput ? this._addonNotesInput.el.value.trim() : "";
        if (addonNotes) payload.addon_notes = addonNotes;
      }
      // UTM / source capture (BUILD §19 Marketing pass) — every field is
      // optional server-side; a booking with none of them is simply
      // "Direct / unknown" in the dashboard's Sales-by-source breakdown.
      Object.assign(payload, captureUtm());
      try {
        const res = await this._fetch(`${this.api}/api/book`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.checkout_url) {
          window.location.href = data.checkout_url; // hand off to Stripe
          return;
        }
        if (res.status === 409 && data.error === "sold_out") {
          book.disabled = false; book.textContent = original;
          this.announce(t.err_soldout);
          // refresh the day's slots so the numbers are honest again
          try { const s = await this.loadSlots(this.selectedDate); this.slots = s.closed ? [] : (s.slots || []); this.selectedSlot = null; this.renderSlots(); } catch (e) { /* noop */ }
          this.flashError(t.err_soldout);
          return;
        }
        // Add-ons (migrations/0033): a race lost between the widget's own
        // GET /api/addons read and this submit (someone else took the last
        // unit, or the cutoff passed mid-form) — the seat hold itself was
        // already released server-side, so simply re-enable the button and
        // let the guest adjust their extras (or remove them) and retry.
        if ((res.status === 409 || res.status === 400) &&
            ["addon_sold_out", "addon_cutoff_passed", "addon_not_found"].includes(data.error)) {
          book.disabled = false; book.textContent = original;
          const msg = data.error === "addon_cutoff_passed" ? t.err_addon_cutoff
            : data.error === "addon_not_found" ? t.err_addon_unavailable
            : t.err_addon_sold_out;
          this.flashError(msg);
          this.announce(msg);
          return;
        }
        // Rate limiter: "too many attempts" is a wait-and-retry situation, not a
        // failure the guest can fix by re-typing — so it gets its own honest
        // message instead of the generic "something went wrong".
        if (res.status === 429) {
          book.disabled = false; book.textContent = original;
          this.flashError(t.err_rate_limit);
          this.announce(t.err_rate_limit);
          return;
        }
        // A bad/typo'd gift code shouldn't read as a mystery "something went
        // wrong" — surface it on the gift field itself, same as name/email.
        // Three server shapes land here: a malformed code (bad_request +
        // "gift card code" in the message), an unknown/empty card, and a
        // currency mismatch.
        const giftFormatErr = data.error === "bad_request" &&
          String(data.message || "").toLowerCase().indexOf("gift card code") !== -1;
        if (res.status === 400 && this.giftInput &&
            (giftFormatErr || data.error === "invalid_gift_card" || data.error === "gift_card_currency_mismatch")) {
          book.disabled = false; book.textContent = original;
          const msg = giftFormatErr ? t.err_gift_format
            : data.error === "invalid_gift_card" ? t.err_gift_invalid
            : t.err_gift_currency;
          setErr(this.giftInput, msg);
          this.announce(msg);
          return;
        }
        throw new Error(data.error || "book_failed");
      } catch (e) {
        book.disabled = false; book.textContent = original;
        this.flashError(t.err_book);
        this.announce(t.err_book);
      }
    }

    flashError(msg) {
      // reuse email field's error line as a general banner if the form is present
      let banner = this.card.querySelector(".wc-book-error");
      if (!banner && this.formHost) {
        banner = el("div", "wc-error wc-book-error show");
        banner.setAttribute("role", "alert");
        const book = this.formHost.querySelector(".wc-book");
        if (book) book.parentNode.insertBefore(banner, book);
      }
      if (banner) { banner.textContent = msg; banner.classList.add("show"); }
    }

    /* ---- a11y: announce + Escape ------------------------------------------ */
    announce(msg) { if (this.status) this.status.textContent = msg; }
  }

  /* ---- Escape closes the open detail panel, returns focus to the day ------ */
  function wireKeyboard(inst) {
    inst.mount.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (inst.formHost && inst.formHost.firstChild) {
        if (inst._removePaybar) inst._removePaybar();
        inst.formHost.innerHTML = "";
        inst.slotHost.querySelectorAll('.wc-slot[aria-pressed]').forEach((b) => b.setAttribute("aria-pressed", "false"));
        inst.setStep(1);
        if (inst._dayCell) inst._dayCell.focus();
      } else if (inst.slotHost && inst.slotHost.firstChild) {
        inst.slotHost.innerHTML = "";
        inst.setStep(0);
        if (inst._dayCell) { inst._dayCell.setAttribute("aria-pressed", "false"); inst._dayCell.focus(); }
      }
    });
  }

  /* ---- CTA re-aim (ACTIVE pages only) -------------------------------------
     When the calendar is live on a page, the page's existing booking CTAs
     (the #book section's "Book your walk" button, the sticky mobile book
     bar, and the nav CTA — all of which point at the old Wix
     /booking-calendar/ URL) should bring the guest HERE instead of leaving
     the site. One page: land → tap Book → you're at the calendar.

     This is ONLY called from autoInit() *after* the WOGO_API dormancy guard
     (or explicitly by a host shell like the preview) — a dormant widget
     never reaches this code, so Wix buttons stay untouched while the
     switch is off. Scoped to Wix booking-calendar links plus the sticky
     bar button; gift-card / group links are never matched. Idempotent
     (data-wc-retarget) and defensive: if selectors miss, nothing happens. */
  function retargetCtas(mountNode) {
    try {
      if (!mountNode || !document.contains(mountNode)) return;
      // Stable scroll target: first active calendar claims id="wogo-book".
      let anchor = document.getElementById("wogo-book");
      if (!anchor) { mountNode.id = "wogo-book"; anchor = mountNode; }
      // Focusable (not tabbable) so keyboard/AT users land where they scrolled.
      if (!mountNode.hasAttribute("tabindex")) mountNode.setAttribute("tabindex", "-1");

      const ctas = document.querySelectorAll('a[href*="booking-calendar"], .w-sticky-cta-btn');
      ctas.forEach((a) => {
        if (a.getAttribute("data-wc-retarget")) return; // idempotent
        a.setAttribute("data-wc-retarget", "1");
        a.setAttribute("href", "#wogo-book"); // real anchor → still works if JS below fails
        a.removeAttribute("target");
        a.addEventListener("click", (e) => {
          e.preventDefault();
          // If the mobile nav menu is open, close it so it doesn't cover the page.
          const burger = document.querySelector(".w-nav-burger.open");
          if (burger) burger.click();
          const reduce = window.matchMedia &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          anchor.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
          try { mountNode.focus({ preventScroll: true }); } catch (err) { mountNode.focus(); }
        });
      });
    } catch (e) { /* a CTA rewrite must never break the page */ }
  }

  /* ---- language changes on the host page ---------------------------------
     Two triggers, because booking pages and the preview shell differ:
       1. `wogo:langchange` — dispatched by each page's own setLang().
       2. a MutationObserver on <html lang> — the safety net, so any host that
          only flips the attribute still re-renders the widget.
     Both funnel into the same idempotent relang(): it no-ops when the language
     has not actually changed, so the two firing together is harmless.        */
  function applyLang(lang) {
    INSTANCES.forEach((inst) => {
      try { inst.relang(currentLang(inst.mount, lang)); } catch (e) { /* never break the page */ }
    });
  }

  let langWired = false;
  function wireLangChanges() {
    if (langWired) return;
    langWired = true;
    document.addEventListener("wogo:langchange", (e) => {
      applyLang((e && e.detail && e.detail.lang) || document.documentElement.lang);
    });
    try {
      new MutationObserver(() => applyLang(document.documentElement.lang))
        .observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
    } catch (e) { /* observer unavailable — the event listener above still works */ }
  }

  /* ---- public API + auto-init -------------------------------------------- */
  function mount(node, opts) {
    const inst = new WogoCalendar(node, opts);
    INSTANCES.push(inst);
    wireKeyboard(inst);
    wireLangChanges();
    inst.init();
    return inst;
  }

  function autoInit() {
    if (!WOGO_API) return; // DORMANT — do not touch the page (Wix button stays)
    let first = null;
    document.querySelectorAll(".wogo-calendar").forEach((node) => {
      if (!first) first = node;
      if (node.getAttribute("data-wc-ready")) return;
      node.setAttribute("data-wc-ready", "1");
      mount(node);
    });
    if (first) retargetCtas(first); // ACTIVE + mount exists ⇒ Book buttons aim here
  }

  // Exposed so the preview shell (and any future host) can drive the REAL
  // widget with an injected fetch, while production uses the WOGO_API switch.
  window.WogoCalendar = { mount, autoInit, retargetCtas, WogoCalendar };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoInit);
  } else {
    autoInit();
  }
})();
