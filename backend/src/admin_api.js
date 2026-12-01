// src/admin_api.js — handlers for /admin/api/* (SPEC.md §7, §12.1).
// Every handler here assumes auth.requireSession(request, env) has already
// passed (checked centrally in index.js/router wiring).

import * as db from './db.js';
import {
  toCsv, maskEmail, aggregateCustomers, computeLoginLockout, nowSqlite, sqliteMinutesAgo, sqliteMinutesFromNow,
  validateNotes, isValidCurrencyCode, isValidIanaTimeZone, buildBookingAnalytics, addDaysToDateStr,
  buildHighlightsSales, computePctDelta, pageViewsByCity, addGiftCardSalesToHighlights, overlayLegacySales, overlaySiteVisitTraffic,
  validateBlogSlug, validateBlogCategory, sanitizeBlogHtml, stripHtmlTags,
  analyticsRevenueCents, formatNotificationDate, formatEuros, summarizeAddonsForNotification,
  computeBarArrivals, utcToBusinessTime, businessTimeToUtc, businessToday, withExtraStops, validateAddonHours,
} from './logic.js';
import {
  LOGIN_FAIL_THRESHOLD,
  LOGIN_LOCK_BASE_MINUTES,
  LOGIN_LOCK_MAX_MINUTES,
  LOGIN_FAIL_WINDOW_MINUTES,
  MAX_TOKEN_LENGTH,
  BREVO_FOLDER_NAME,
  BREVO_LIST_NAME,
  BREVO_CONTACT_ATTRIBUTES,
  BREVO_LIST_ID_SETTING_KEY,
  WELCOME_CODE,
  WELCOME_DISCOUNT_PERCENT,
  SUBSCRIBE_NAME_MAX_LENGTH,
  SUBSCRIBE_CITY_MAX_LENGTH,
  LOGIN_LINK_TOKEN_EXPIRY_MINUTES,
  LOGIN_LINK_ATTEMPTS_PER_WINDOW,
  LOGIN_LINK_ATTEMPT_WINDOW_MINUTES,
  ADMIN_EMAIL_MAX_LENGTH,
  ANALYTICS_MAX_RANGE_DAYS,
} from './config.js';
import {
  checkAdminToken, createSessionCookieValue, sessionSetCookieHeader, sessionClearCookieHeader,
  hasCsrfHeader, getSession, roleAtLeast, generateLoginLinkToken, sha256Hex,
} from './auth.js';
import {
  sendGuestConfirmationEmails, notifyBars,
  sendGuestRescheduleEmail, notifyBarsReschedule,
  sendGuestCancellationEmail, notifyBarsCancellation,
} from './webhook.js';
import { constantTimeEqual } from './logic.js';
import { verifyTurnstile } from './turnstile.js';
import { runHealthCheck } from './healthcheck.js';
import { ensureContactFolder, ensureContactList, ensureContactAttribute, sendTransactional, listContactTemplates, getTemplate, addEmailsToList, createEmailCampaign, sendCampaignNow, suspendCampaign, listEmailCampaigns, getEmailCampaign, listCampaignRecipients } from './brevo.js';
import { ensureWelcomePromotionCode, setPromotionCodeActive, ensureImportedPromotionCode, getPayoutOverview } from './stripe.js';
import { importSubscribers, handleConfirmedBookingOptIn, getBrevoListId } from './subscribers.js';
import { sendWithRetry } from './email_retry.js';
import { renderAdminLoginLink } from './emails.js';
import {
  getTrafficSummary, isGa4Configured, CACHE_TTL_SECONDS as GA4_CACHE_TTL_SECONDS,
  getRealtimeSummary, REALTIME_CACHE_TTL_SECONDS,
  getHighlightsTraffic, getBehaviorSummary, getMarketingTraffic, getBlogPageViews } from './ga4.js';
import { sendReviewRequestForBooking } from './reviews.js';
import { posterUrlFor, EMAIL_SENDER } from './config.js';
import { upsertTransactionalTemplate } from './brevo.js';
import { buildReferenceTemplateSet, renderAbandonedLastChance } from './emails.js';
import {
  BLOG_CATEGORIES, BLOG_ASSET_MAX_BYTES, BLOG_ASSET_ALLOWED_TYPES, SITE_NOINDEX,
  BLOG_TITLE_MAX_LENGTH, BLOG_EXCERPT_MAX_LENGTH, BLOG_SEO_TITLE_MAX_LENGTH,
  BLOG_SEO_DESCRIPTION_MAX_LENGTH, BLOG_ALT_MAX_LENGTH, BLOG_BODY_MAX_LENGTH,
  GITHUB_COMMIT_BRANCH_DEFAULT,
} from './config.js';
import { putFile } from './github.js';
import { renderPostPage, renderPostPageNl, assetUrl as blogAssetUrl } from './blog_render.js';
import { commitBlogChange } from './blog_publish.js';
import { BLOG_POST_TEMPLATE, BLOG_POST_TEMPLATE_NL, BLOG_INDEX_TEMPLATE, BLOG_INDEX_TEMPLATE_NL } from './blog_templates_data.js';

/** The four generated page templates (English/Dutch post + index) the publish renders from. */
const BLOG_TEMPLATES = {
  postEn: BLOG_POST_TEMPLATE, postNl: BLOG_POST_TEMPLATE_NL,
  indexEn: BLOG_INDEX_TEMPLATE, indexNl: BLOG_INDEX_TEMPLATE_NL,
};
import {
  notifyAdmins, getNotificationPreferences, setNotificationPreferences,
} from './notifications.js';
import { NOTIFICATION_DEFAULT_PREFERENCES, VAPID_PUBLIC_KEY } from './config.js';
import {
  ADDON_DEFAULT_CUTOFF_HOURS, ADDON_DEFAULT_VAT_RATE, ADDON_DEFAULT_MAX_QTY_PER_BOOKING,
  ADDON_NAME_MAX_LENGTH, ADDON_DESCRIPTION_MAX_LENGTH, ADDON_IMAGE_URL_MAX_LENGTH,
  ADDON_MAX_QTY_SANITY_CAP, ADDON_MAX_CUTOFF_HOURS, ADDON_LOW_MARGIN_WARNING_CENTS, ADDON_UNITS,
} from './config.js';
import { isSlotPastCutoff } from './logic.js';

// ---------------------------------------------------------------------------
// Admin mutation audit trail (owner audit item #8, migrations/0007). Called
// AFTER a mutation succeeds — a failed/rejected request (400/404/403) never
// reaches here, since it never actually changed anything. Never throws: a
// logging failure must not turn a successful mutation into a 500 for the
// owner. `detail` is a small plain object, JSON-stringified for storage.
// ---------------------------------------------------------------------------

// `actor` (migrations/0025) is read off `request.adminSession` — set by
// src/index.js right after it resolves the request's session, BEFORE the
// matched handler ever runs (see resolveSession below). Reading it back off
// the Request object rather than threading a `session` parameter through
// every one of this file's ~20 handler signatures keeps every existing
// handler's signature untouched; a handler that genuinely NEEDS the session
// object (not just the audit actor string) reads the same property — see
// handleMe/handleInviteUser/handleUpdateUser. A request that never went
// through index.js's gate (every existing unit test that calls a handler
// directly) simply has no `adminSession` — `actor` falls back to 'token',
// matching this table's pre-0025 meaning (one shared ADMIN_TOKEN, no
// per-user identity).
export async function audit(env, request, action, entity_type, entity_id, detail) {
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const session = request.adminSession;
    const actor = session && session.email ? session.email : 'token';
    await db.insertAdminAudit(env.DB, {
      ip, action, entity_type,
      entity_id: entity_id == null ? null : String(entity_id),
      detail: detail ? JSON.stringify(detail) : null,
      actor,
    });
  } catch (err) {
    console.error('admin_audit_write_failed', action, err);
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Rejects whitespace and the characters that have no place in a mailbox
// (quotes, braces, angle brackets, backslash) so an address can never double
// as structured text (for example JSON) anywhere it is later embedded.
const EMAIL_RE = /^[^\s@"{}<>\\]+@[^\s@"{}<>\\]+\.[^\s@"{}<>\\]+$/;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function errorJson(code, message, status) {
  return json({ error: code, message: message || code }, status);
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export async function handleLogin(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  // Brute-force lockout (SPEC.md §15.2): failed attempts from this IP since
  // its last successful login. While locked, the token is never even checked
  // and the attempt is NOT recorded (hammering can't extend the current lock),
  // but each post-lockout failure escalates: 15 → 30 → 60 → ... → 240 min.
  const recentFails = await db.listRecentLoginFailures(
    env.DB, ip, sqliteMinutesAgo(LOGIN_FAIL_WINDOW_MINUTES)
  );
  const lock = computeLoginLockout(recentFails, nowSqlite(), {
    threshold: LOGIN_FAIL_THRESHOLD,
    baseMinutes: LOGIN_LOCK_BASE_MINUTES,
    maxMinutes: LOGIN_LOCK_MAX_MINUTES,
  });
  if (lock.locked) {
    return json(
      { error: 'too_many_attempts', message: 'too many attempts — try again later' },
      429,
      { 'Retry-After': String(lock.retryAfterSeconds) }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }

  // Bot protection (owner audit items #1/#10): config-gated and INERT until
  // env.TURNSTILE_SECRET_KEY is set — verifyTurnstile() returns { ok: true,
  // skipped: true } with no key configured, so this is a no-op today. Once
  // live, a failed/missing Turnstile token counts as a failed attempt (same
  // as a wrong token) so it also feeds the lockout counter above — a bot that
  // skips solving the widget can't get unlimited free tries at the token.
  const turnstile = await verifyTurnstile(env, body && body.turnstile_token, ip);
  if (!turnstile.ok) {
    await db.recordAuthEvent(env.DB, ip, 0);
    return errorJson('turnstile_failed', 'verification failed, please retry', 400);
  }

  const { token } = body || {};
  const submitted = typeof token === 'string' && token.length <= MAX_TOKEN_LENGTH ? token : '';
  if (!checkAdminToken(submitted, env.ADMIN_TOKEN)) {
    await db.recordAuthEvent(env.DB, ip, 0);
    return errorJson('invalid_token', null, 401);
  }
  await db.recordAuthEvent(env.DB, ip, 1); // audit trail + resets this IP's fail count
  // Emergency owner login (migrations/0025): no admin_users row behind this
  // path by design — `uid`/`email` stay null, role is fixed 'owner'. See
  // auth.js:createSessionCookieValue's doc comment for the payload shape.
  const cookieValue = await createSessionCookieValue(env.ADMIN_SESSION_SECRET, { uid: null, role: 'owner', email: null });
  const secure = env.ENVIRONMENT !== 'development';
  return json({ ok: true }, 200, { 'Set-Cookie': sessionSetCookieHeader(cookieValue, secure) });
}

/**
 * GET /admin/public-config (unauthenticated, by design — see index.js's
 * PUBLIC_ADMIN_PATHS) — tells the login form whether to render the Turnstile
 * widget and, if so, with which site key. The site key is PUBLIC by design
 * (Cloudflare embeds it in the page HTML on every Turnstile site); only
 * TURNSTILE_SECRET_KEY is sensitive and never leaves the Worker.
 */
export async function handlePublicConfig(request, env) {
  return json({
    turnstile_site_key: env.TURNSTILE_SITE_KEY || null,
    // VAPID public key (migrations/0032 PWA/push build) — NOT sensitive,
    // the browser hands it straight back to the push service on every
    // subscribe() call (see config.js's own doc comment). Needed pre-
    // session in principle, though today it's only ever read after login
    // (the Notifications settings card) — kept on this existing public
    // endpoint rather than a new one, same "one list of public config
    // values" shape as the Turnstile site key above.
    vapid_public_key: VAPID_PUBLIC_KEY,
  });
}

/**
 * GET /admin/api/security/login-attempts (session-guarded) — the audit view:
 * how many failed admin logins happened recently, and from where. Rows are
 * pruned after AUTH_EVENTS_RETENTION_MINUTES (30 days) by the cron sweep.
 */
export async function handleLoginAttempts(request, env) {
  const failed24h = await db.countLoginFailuresSince(env.DB, sqliteMinutesAgo(24 * 60));
  const failed7d = await db.countLoginFailuresSince(env.DB, sqliteMinutesAgo(7 * 24 * 60));
  const recent = await db.listLoginFailures(env.DB, 50);
  return json({ failed_24h: failed24h, failed_7d: failed7d, recent_failures: recent });
}

export async function handleLogout(request, env) {
  const secure = env.ENVIRONMENT !== 'development';
  return json({ ok: true }, 200, { 'Set-Cookie': sessionClearCookieHeader(secure) });
}

// ---------------------------------------------------------------------------
// Personal team logins (migrations/0025_admin_users.sql, BUILD §18).
// ---------------------------------------------------------------------------

const ROLES = new Set(['owner', 'staff', 'viewer']);

/**
 * The authoritative minimum-role-per-route table (owner audit item: "table
 * in SPEC" — mirrored verbatim in SPEC.md §18). Keyed exactly as
 * `${method} ${pattern}`, `pattern` being the route's ORIGINAL registration
 * string from src/index.js (e.g. '/admin/api/bookings/:id'), which
 * src/router.js's `match()` now round-trips. Enforced CENTRALLY in
 * src/index.js, right after the router matches a request and before the
 * handler ever runs — a table beats a guard copy-pasted into every handler
 * because a newly-added route that's missing from this table fails CLOSED
 * (default-deny 'owner', see index.js), and test/admin_users.test.js asserts
 * every registered /admin/api/* route has an explicit entry here, so a
 * missing row is a test failure, not a silent security gap.
 *
 * 'viewer' = read-only: bookings list/detail, analytics, routes (needed just
 * to boot the dashboard shell and label things — see admin.js:boot()).
 * 'staff' = day-to-day booking ops: manual booking, reschedule/cancel/resend,
 * date overrides, gift card view/void, read-only routes/bars/subscribers/
 * inquiries/customers (incl. editing a customer's own contact details — a
 * routine CS task, not a settings change).
 * 'owner' = everything else: user management, route/bar STRUCTURE changes
 * (the "settings" the owner role covers), Brevo/Stripe setup, CSV exports,
 * subscriber import, and every internal-observability endpoint (audit log,
 * error log, failed emails, health, login-attempt security audit) — none of
 * that was asked for by name for staff/viewer, so it defaults to the most
 * restrictive role rather than guessing wider.
 */
export const ROUTE_ROLES = {
  'GET /admin/api/me': 'viewer',
  'GET /admin/api/routes': 'viewer',
  'GET /admin/api/bookings': 'viewer',
  'GET /admin/api/bookings/:id': 'viewer',
  'GET /admin/api/analytics': 'viewer',
  'GET /admin/api/analytics/kpi': 'viewer',
  'GET /admin/api/analytics/traffic': 'viewer',
  'GET /admin/api/analytics/highlights': 'viewer',
  'GET /admin/api/analytics/realtime': 'viewer',
  'GET /admin/api/analytics/behavior': 'viewer',
  'GET /admin/api/analytics/marketing': 'viewer',
  'GET /admin/api/analytics/addons': 'viewer',
  'GET /admin/api/routes/:id/addons': 'viewer',

  'GET /admin/api/participants-per-hour': 'staff',
  'GET /admin/api/routes/:id/bars': 'staff',
  // Add-ons (migrations/0033): editing is STAFF+, deliberately looser than
  // the bars editor just below (owner-only) — the owner's explicit
  // instruction for this feature. Viewing stays with the general
  // 'GET .../addons': 'viewer' entry above.
  'POST /admin/api/routes/:id/addons': 'staff',
  'PUT /admin/api/routes/:id/addons/:addonId': 'staff',
  'DELETE /admin/api/routes/:id/addons/:addonId': 'staff',
  'POST /admin/api/bookings/:id/resend': 'staff',
  'GET /admin/api/bookings/:id/bars': 'staff',
  'POST /admin/api/bookings/:id/reschedule': 'staff',
  'POST /admin/api/bookings/:id/cancel': 'staff',
  'POST /admin/api/bookings/:id/send-review': 'staff',
  'POST /admin/api/bookings/manual': 'staff',
  'POST /admin/api/import/bookings': 'owner',
  'POST /admin/api/import/gift-cards': 'owner',
  'POST /admin/api/import/promo-codes': 'owner',
  'GET /admin/api/date-overrides': 'staff',
  'POST /admin/api/date-overrides': 'staff',
  'DELETE /admin/api/date-overrides/:id': 'staff',
  'GET /admin/api/customers': 'staff',
  'GET /admin/api/customers/:email': 'staff',
  'PUT /admin/api/customers/:email': 'staff',
  'GET /admin/api/gift-cards': 'staff',
  'POST /admin/api/gift-cards/:code/void': 'staff',
  'GET /admin/api/inquiries': 'staff',
  'POST /admin/api/waitlist': 'staff',
  'POST /admin/api/inquiries/:id/status': 'staff',
  'DELETE /admin/api/inquiries/:id': 'staff',
  'GET /admin/api/subscribers': 'staff',
  // Missing-page log (Tools screen): which addresses that do not exist still get visits.
  'GET /admin/api/missing-pages': 'staff',
  'POST /admin/api/missing-pages/forget': 'staff',
  // Export or erase one person's data (privacy requests): OWNER only.
  'POST /admin/api/privacy/export': 'owner',
  'POST /admin/api/privacy/erase': 'owner',

  'POST /admin/api/routes': 'owner',
  'PUT /admin/api/routes/:id': 'owner',
  'POST /admin/api/routes/:id/bars': 'owner',
  'PUT /admin/api/routes/:id/bars': 'owner',
  'PUT /admin/api/routes/:id/bars/:barId': 'owner',
  'DELETE /admin/api/routes/:id/bars/:barId': 'owner',
  'GET /admin/api/bookings.csv': 'owner',
  'GET /admin/api/security/login-attempts': 'owner',
  'GET /admin/api/audit-log': 'owner',
  'GET /admin/api/error-log': 'owner',
  'GET /admin/api/failed-emails': 'owner',
  'GET /admin/api/email-log': 'owner',
  'GET /admin/api/health': 'owner',
  'POST /admin/api/brevo/setup': 'owner',
  'POST /admin/api/brevo/push-reference-templates': 'owner',
  'POST /admin/api/brevo/upsert-template': 'staff',
  'GET /admin/api/campaigns': 'owner',
  'POST /admin/api/campaigns': 'owner',
  'POST /admin/api/campaigns/test': 'owner',
  'POST /admin/api/abandoned/last-chance/test': 'owner',
  'POST /admin/api/campaigns/:id/cancel': 'owner',
  'POST /admin/api/campaigns/:id/send-rest': 'owner',
  'POST /admin/api/stripe/ensure-welcome-code': 'owner',
  'POST /admin/api/stripe/promo-code': 'owner',
  'GET /admin/api/stripe/payouts': 'owner',
  'GET /admin/api/subscribers.csv': 'owner',
  'POST /admin/api/subscribers/import': 'owner',
  'GET /admin/api/subscribers/sync-queue': 'owner',
  'GET /admin/api/users': 'owner',
  'POST /admin/api/users': 'owner',
  'PUT /admin/api/users/:id': 'owner',

  // Blog (migrations/0030_blog_posts.sql, BUILD §21) — diverges from the
  // "owner = structure change" reading above on purpose: list/get/preview
  // are read-only (preview commits nothing, even though it's a POST — it
  // needs a body for `lang`/`overrides`, not because it mutates); create/
  // edit/publish/unpublish/upload-asset are staff-level day-to-day content
  // ops; only delete is owner-only. The one EXTRA restriction — only an
  // owner may create a post pre-seeded as `status:'published'` (the import
  // script's path) — is enforced inside handleCreateBlogPost itself, since
  // ROUTE_ROLES can't see into a request body.
  'GET /admin/api/blog': 'viewer',
  'GET /admin/api/blog-views': 'viewer',
  'GET /admin/api/blog/:id': 'viewer',
  'POST /admin/api/blog/:id/preview': 'viewer',
  'POST /admin/api/blog': 'staff',
  'PUT /admin/api/blog/:id': 'staff',
  'POST /admin/api/blog/:id/publish': 'staff',
  'POST /admin/api/blog/:id/unpublish': 'staff',
  'POST /admin/api/blog/:id/schedule': 'staff',
  'DELETE /admin/api/blog/:id/schedule': 'staff',
  'POST /admin/api/blog/:id/assets': 'staff',
  'DELETE /admin/api/blog/:id': 'owner',

  // Push notifications + in-dashboard feed (migrations/0032, PWA/push
  // build) — staff+ across the board per BUILD's own spec (Selin should be
  // able to enable push on her own phone and manage her own preferences,
  // not just the owner).
  'POST /admin/api/push/subscribe': 'staff',
  'POST /admin/api/push/unsubscribe': 'staff',
  'GET /admin/api/push/subscriptions': 'staff',
  'POST /admin/api/push/test': 'staff',
  'GET /admin/api/notifications': 'staff',
  'POST /admin/api/notifications/:id/read': 'staff',
  'GET /admin/api/notifications/pending': 'staff',
  'GET /admin/api/notification-preferences': 'staff',
  'PUT /admin/api/notification-preferences': 'staff',
};

/**
 * Resolves the LIVE identity behind an admin request — wraps
 * auth.js:getSession (pure cookie decode) with a fresh DB read for any
 * personal (uid-bearing) session, so a role change or a disable takes effect
 * on this user's VERY NEXT request rather than waiting up to 12h for their
 * cookie to expire. The emergency ADMIN_TOKEN session (uid === null) skips
 * the DB read entirely — there's no admin_users row behind it to re-check.
 * Returns `null` if there's no session, it's expired/invalid, or (for a
 * personal session) the user row is gone or `status !== 'active'`.
 */
export async function resolveSession(request, env) {
  const session = await getSession(request, env);
  if (!session) return null;
  if (session.uid == null) return session; // token login — role fixed 'owner', nothing to re-check
  const user = await db.getAdminUserById(env.DB, session.uid);
  if (!user || user.status !== 'active') return null;
  return { exp: session.exp, uid: user.id, role: user.role, email: user.email, name: user.name };
}

/** GET /admin/api/me (viewer+) — what the dashboard shell needs to know
 * about who's signed in: fills the sidebar's "Signed in" line and lets
 * admin.js hide owner/staff-only UI affordances client-side (the server-side
 * ROUTE_ROLES table above is the REAL control; this is just so the UI
 * doesn't dangle buttons a 403 will reject). */
export async function handleMe(request, env) {
  const session = request.adminSession;
  if (!session) return errorJson('unauthenticated', null, 401); // defensive only — index.js already gates this
  return json({
    uid: session.uid,
    email: session.email,
    name: session.name || null,
    role: session.role,
  });
}

/** POST /admin/login/request {email} — self-serve magic-link request
 * (BUILD §18). ALWAYS responds 200 {ok:true}, whether or not the email
 * belongs to an active admin_users row — this is the enumeration-safety
 * requirement: an attacker probing emails can't distinguish "exists" from
 * "doesn't" by status code, timing-sensitive branch, or response shape.
 * Rate-limited in TWO own buckets (per-IP and per-email, src/config.js) —
 * reuses the generic `rate_events` sliding-window mechanism §15.1 already
 * built (kind='login_link_ip'/'login_link_email'); hitting either bucket
 * also returns a plain 200 (never 429) so a rate-limited probe looks
 * identical to a successful one from the outside. */
export async function handleLoginLinkRequest(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const emailRaw = body && body.email;
  if (typeof emailRaw !== 'string' || emailRaw.length > ADMIN_EMAIL_MAX_LENGTH || !EMAIL_RE.test(emailRaw)) {
    return errorJson('bad_request', 'valid email required', 400);
  }
  const email = emailRaw.trim().toLowerCase();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  await db.recordRateEvent(env.DB, 'login_link_ip', ip);
  await db.recordRateEvent(env.DB, 'login_link_email', email);
  const since = sqliteMinutesAgo(LOGIN_LINK_ATTEMPT_WINDOW_MINUTES);
  const [ipCount, emailCount] = await Promise.all([
    db.countRateEventsSince(env.DB, 'login_link_ip', ip, since),
    db.countRateEventsSince(env.DB, 'login_link_email', email, since),
  ]);
  if (ipCount > LOGIN_LINK_ATTEMPTS_PER_WINDOW || emailCount > LOGIN_LINK_ATTEMPTS_PER_WINDOW) {
    return json({ ok: true }, 200); // silently dropped — see doc comment above
  }

  const user = await db.getAdminUserByEmail(env.DB, email);
  if (user && user.status === 'active') {
    await sendLoginLinkEmail(request, env, user, { invite: false });
  }
  return json({ ok: true }, 200);
}

/** Shared by the self-serve request above and handleInviteUser below — mints
 * one single-use token, stores only its hash, and sends the branded mail.
 * Never throws (sendWithRetry already queues a failed send for retry; a
 * DB-write failure here is logged, same posture as the `audit()` helper —
 * an owner inviting a teammate must still get their 201, the mail is a
 * best-effort side effect). */
async function sendLoginLinkEmail(request, env, user, opts) {
  try {
    const rawToken = generateLoginLinkToken();
    const tokenHash = await sha256Hex(rawToken);
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    await db.createLoginLink(env.DB, {
      token_hash: tokenHash,
      user_id: user.id,
      expires_at: sqliteMinutesFromNow(LOGIN_LINK_TOKEN_EXPIRY_MINUTES),
      ip_hash: ip === 'unknown' ? null : await sha256Hex(ip),
    });
    const baseUrl = new URL(request.url).origin;
    const magicUrl = `${baseUrl}/admin/login/magic?token=${rawToken}`;
    const mail = renderAdminLoginLink(user, magicUrl, opts);
    // NOTE: sendWithRetry's first backoff step is 5 minutes (src/config.js's
    // FAILED_EMAIL_RETRY_BACKOFF_MINUTES) while this link expires in
    // LOGIN_LINK_TOKEN_EXPIRY_MINUTES (15) — a retried send could in
    // principle deliver a link that's already dead. Acceptable: the common
    // case is an immediate successful send, and the person can just click
    // "log in" again for a fresh one if a retry ever does land late.
    await sendWithRetry(
      env,
      { to: user.email, subject: mail.subject, htmlContent: mail.html },
      { database: db, sendTransactional, kind: opts.invite ? 'admin_invite' : 'admin_login_link' }
    );
  } catch (err) {
    console.error('admin_login_link_send_failed', maskEmail(user.email), maskEmail(String(err && err.message ? err.message : err)));
  }
}

/** POST /admin/login/resolve {url} (public, rate-limited per IP) — for the
 * iPhone Home Screen app. The login mail's button is wrapped by the mail
 * provider's click tracking, so "Copy Link" gives a tracking address, not our
 * own /admin/login/magic link. This follows that ONE tracking redirect on the
 * server and hands back only the token, and only when it lands on this
 * Worker's own magic-link URL. Hosts are limited to the mail provider's
 * tracking domains, so it cannot be used to make the Worker fetch anything else. */
const TRACKING_HOST_RE = /(^|\.)(sendibt\d*\.com|sendinblue\.com|brevo\.com)$/i;
export async function handleLoginLinkResolve(request, env) {
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const raw = body && typeof body.url === 'string' ? body.url.trim() : '';
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  await db.recordRateEvent(env.DB, 'login_resolve_ip', ip);
  const tries = await db.countRateEventsSince(env.DB, 'login_resolve_ip', ip, new Date(Date.now() - 15 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' '));
  if (tries > 12) return errorJson('too_many_requests', 'too many attempts, please wait a few minutes', 429);

  const origin = new URL(request.url).origin;
  const tokenFrom = (u) => {
    if (u.origin !== origin || u.pathname !== '/admin/login/magic') return null;
    const t = u.searchParams.get('token');
    return t && /^[A-Za-z0-9._~-]{16,200}$/.test(t) ? t : null;
  };
  let current;
  try { current = new URL(raw); } catch { return errorJson('bad_request', 'not a link', 400); }
  for (let hop = 0; hop < 4; hop++) {
    const direct = tokenFrom(current);
    if (direct) return json({ token: direct });
    if (current.protocol !== 'https:' || !TRACKING_HOST_RE.test(current.hostname)) break;
    let res;
    try { res = await fetch(current.toString(), { redirect: 'manual' }); } catch { break; }
    const loc = res.headers.get('Location');
    if (!loc) break;
    try { current = new URL(loc, current); } catch { break; }
  }
  return errorJson('bad_request', 'that is not a WOGO login link', 400);
}

/**
 * GET /admin/login/magic?token=... (public — the link clicked out of an
 * email, never a fetch() call, so this always responds with a 302 redirect,
 * never JSON). Single-use: db.consumeLoginLink is ONE atomic guarded UPDATE
 * (unused + not expired), so a mail client prefetching the link, or the
 * person clicking it twice, can't double-spend it. Sets the SAME session
 * cookie mechanism as the ADMIN_TOKEN login, carrying this user's real
 * id/role/email.
 */
export async function handleLoginLinkMagic(request, env) {
  const url = new URL(request.url);
  const token = url.searchParams.get('token');
  const invalidRedirect = () => new Response(null, { status: 302, headers: { Location: `${url.origin}/admin/login?state=invalid` } });
  if (!token || typeof token !== 'string') return invalidRedirect();

  // The link is single-use, and mail apps OPEN links by themselves: iPhone
  // Mail loads a preview when you hold your finger on a link, and spam
  // scanners fetch every link in a mail. Either would burn the login before
  // the person ever tapped it. So a plain visit only shows a "Sign in"
  // button; the login is used up by that button (go=1), which no preview or
  // scanner presses.
  if (url.searchParams.get('go') !== '1') {
    const goUrl = `${url.origin}/admin/login/magic?token=${encodeURIComponent(token)}&go=1`;
    const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>WOGO sign in</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f7e8dd;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<div style="background:#fffaf6;border-radius:22px;padding:36px 28px;max-width:340px;width:86%;text-align:center;box-shadow:0 10px 30px rgba(26,20,16,.1);">
<div style="font-weight:800;letter-spacing:.3em;font-size:20px;color:#3f2b21;">WO<span style="color:#f2905c;">G</span>O</div>
<p style="color:#643e2b;font-size:16px;line-height:1.5;margin:18px 0 24px;">Tap the button to sign in to the booking dashboard.</p>
<a href="${goUrl}" style="display:block;background:#f2905c;color:#201611;font-weight:800;font-size:17px;text-decoration:none;border-radius:14px;padding:15px 18px;">Sign in</a>
</div></body></html>`;
    return new Response(page, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  }

  const tokenHash = await sha256Hex(token);
  const consumed = await db.consumeLoginLink(env.DB, tokenHash);
  if (!consumed) return invalidRedirect();

  const user = await db.getAdminUserById(env.DB, consumed.user_id);
  if (!user || user.status !== 'active') return invalidRedirect(); // disabled since the link was sent

  await db.touchAdminUserLogin(env.DB, user.id);
  const cookieValue = await createSessionCookieValue(env.ADMIN_SESSION_SECRET, { uid: user.id, role: user.role, email: user.email });
  const secure = env.ENVIRONMENT !== 'development';
  // Built as a plain Response, NOT Response.redirect(url, 302) — a redirect
  // Response's headers cannot reliably have Set-Cookie appended afterward,
  // so the cookie has to be set at construction time, in the same object
  // that carries the Location header.
  return new Response(null, {
    status: 302,
    headers: { Location: `${url.origin}/admin`, 'Set-Cookie': sessionSetCookieHeader(cookieValue, secure) },
  });
}

/** GET /admin/api/users (owner only) — the Team tab's list. */
export async function handleListUsers(request, env) {
  const users = await db.listAdminUsers(env.DB);
  return json({ users });
}

/**
 * POST /admin/api/users (owner only) — invite a NEW teammate: creates the
 * admin_users row and sends the magic link as the invite mail (same
 * mechanism as a self-serve login request, just with invite-flavored copy).
 * 409s if the email already has a row (active OR disabled) — re-activating
 * a disabled user or resending an active one's link is PUT's/the self-serve
 * request endpoint's job respectively, kept separate so "invite" always
 * unambiguously means "brand new person".
 */
export async function handleInviteUser(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const emailRaw = body && body.email;
  const name = body && typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
  const role = body && typeof body.role === 'string' ? body.role : '';
  if (typeof emailRaw !== 'string' || emailRaw.length > ADMIN_EMAIL_MAX_LENGTH || !EMAIL_RE.test(emailRaw)) {
    return errorJson('bad_request', 'valid email required', 400);
  }
  if (!name) return errorJson('bad_request', 'name is required', 400);
  if (!ROLES.has(role)) return errorJson('bad_request', 'role must be owner, staff or viewer', 400);

  const email = emailRaw.trim().toLowerCase();
  const existing = await db.getAdminUserByEmail(env.DB, email);
  if (existing) return errorJson('user_exists', 'a user with this email already exists', 409);

  const session = request.adminSession;
  const user = await db.createAdminUser(env.DB, {
    id: `admuser_${crypto.randomUUID()}`,
    email, name, role, status: 'active', locale: null,
    invited_by: session && session.email ? session.email : null,
  });
  await audit(env, request, 'admin_user.invite', 'admin_user', user.id, { email, role });
  await sendLoginLinkEmail(request, env, user, { invite: true });
  return json({ user }, 201);
}

/**
 * PUT /admin/api/users/:id (owner only) — change role/status/name of an
 * EXISTING teammate. Last-owner guard: if `user` is currently an ACTIVE
 * owner and this patch would either demote them away from 'owner' or
 * disable them, and they're the ONLY active owner right now, reject —
 * otherwise the dashboard could lock every owner out of itself with one
 * click. (A soft check, not a transactional guarantee — two concurrent PUTs
 * targeting two different owners could both pass; acceptable for a
 * small-team admin tool that isn't defending against itself.)
 */
export async function handleUpdateUser(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const user = await db.getAdminUserById(env.DB, params.id);
  if (!user) return errorJson('not_found', null, 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const patch = {};
  if (body && body.role !== undefined) {
    if (!ROLES.has(body.role)) return errorJson('bad_request', 'invalid role', 400);
    patch.role = body.role;
  }
  if (body && body.status !== undefined) {
    if (body.status !== 'active' && body.status !== 'disabled') return errorJson('bad_request', 'invalid status', 400);
    patch.status = body.status;
  }
  if (body && body.name !== undefined) {
    const name = String(body.name).trim().slice(0, 200);
    if (!name) return errorJson('bad_request', 'name cannot be empty', 400);
    patch.name = name;
  }
  if (Object.keys(patch).length === 0) return errorJson('bad_request', 'nothing to update', 400);

  const demotingOwner = user.role === 'owner' && patch.role && patch.role !== 'owner';
  const disablingOwner = user.role === 'owner' && user.status === 'active' && patch.status === 'disabled';
  if (demotingOwner || disablingOwner) {
    const activeOwners = await db.countActiveOwners(env.DB);
    if (activeOwners <= 1) return errorJson('last_owner', 'cannot remove the last owner', 400);
  }

  const updated = await db.updateAdminUser(env.DB, params.id, patch);
  // A disabled person's phones must stop receiving anything from the dashboard.
  if (patch.status === 'disabled') await db.deletePushSubscriptionsForUser(env.DB, params.id);
  await audit(env, request, 'admin_user.update', 'admin_user', params.id, patch);
  return json({ user: updated });
}

// ---------------------------------------------------------------------------
// Bookings list / detail / CSV export
// ---------------------------------------------------------------------------

function parseBookingFilters(url) {
  const p = url.searchParams;
  return {
    route: p.get('route') || undefined,
    city: p.get('city') || undefined,
    date_from: p.get('date_from') || undefined,
    date_to: p.get('date_to') || undefined,
    status: p.get('status') || undefined,
    q: p.get('q') || undefined,
    limit: p.get('limit') ? Number(p.get('limit')) : undefined,
    offset: p.get('offset') ? Number(p.get('offset')) : undefined,
  };
}

export async function handleListBookings(request, env) {
  const url = new URL(request.url);
  const filters = parseBookingFilters(url);
  const bookings = await db.listBookings(env.DB, filters);
  return json({ bookings });
}

export async function handleGetBooking(request, env, params) {
  const booking = await db.getBooking(env.DB, params.id);
  if (!booking) return errorJson('not_found', null, 404);
  // migrations/0033: the booking detail drawer shows what was ordered
  // (and, via booking.addon_notes, the allergy/dietary note) — [] for the
  // overwhelming majority of bookings.
  const addons = await db.getAddonsForBooking(env.DB, params.id);
  return json({ booking: { ...booking, addons } });
}

/** Re-sends the guest confirmation email (which includes the route-map section
 * when the route has a map for the booking's language —
 * map_url_nl for NL, map_url otherwise) for an already-confirmed
 * booking (SPEC.md §12.2 "resend confirmation email" drawer action). Does NOT
 * re-notify the bars — they already have the reservation; re-pinging them on
 * every resend click would be noise, not a fix. */
export async function handleResendConfirmation(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const booking = await db.getBooking(env.DB, params.id);
  if (!booking) return errorJson('not_found', null, 404);
  if (booking.status !== 'confirmed' && booking.status !== 'confirmed_conflict') {
    return errorJson('bad_request', 'only confirmed bookings can be resent', 400);
  }
  const route = await db.getRoute(env.DB, booking.route_id);
  if (!route) return errorJson('route_not_found', null, 404);

  // migrations/0033: a resend must show the same extras list the original
  // confirmation did — [] for the overwhelming majority of bookings.
  const addons = await db.getAddonsForBooking(env.DB, booking.id);
  // Optional body { bars: true }: ALSO re-send the bar notifications. Off by
  // default (see above). Meant for the rare case where the original bar mails
  // never reached the bars, e.g. a booking made while the pre-launch email
  // test redirect was still on.
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const alsoBars = !!(body && body.bars === true);
  // Optional body { bar_email, arrival_time? }: mail ONE bar on this
  // booking's line-up (and nobody else — the guest is skipped too), with an
  // optional "HH:MM" arrival time that replaces the computed one for this
  // mail only. For a booking a bar never heard about, e.g. a Wix booking on
  // a date where the line-up differs from what Wix forwarded.
  const oneBar = body && typeof body.bar_email === 'string' ? body.bar_email.trim().toLowerCase() : '';
  if (oneBar) {
    const arrivalTime = body.arrival_time == null || body.arrival_time === '' ? null : String(body.arrival_time);
    if (arrivalTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(arrivalTime)) {
      return errorJson('bad_request', 'arrival_time must be HH:MM', 400);
    }
    const sent = await notifyBars(env, booking, route, { addons, onlyBarEmail: oneBar, arrivalTime });
    if (!sent.length) return errorJson('bad_request', 'that bar is not on this booking\'s route for this date', 400);
    await audit(env, request, 'booking.resend_one_bar', 'booking', booking.id, { bar: sent[0].bar_name, arrival_time: sent[0].arrival_time });
    return json({ ok: true, bar: sent[0].bar_name, arrival_time: sent[0].arrival_time });
  }
  if (!(body && body.guest === false)) await sendGuestConfirmationEmails(env, booking, route, { addons });
  if (alsoBars) await notifyBars(env, booking, route, { addons });
  await audit(env, request, 'booking.resend_confirmation', 'booking', booking.id, { email: booking.email, bars: alsoBars });
  return json({ ok: true, bars: alsoBars });
}

/** GET /admin/api/bookings/:id/bars — the bars on this booking's line-up for
 * its date (date overrides applied) with each one's computed arrival time.
 * Feeds the drawer's "Send to one bar" list. */
export async function handleBookingBars(request, env, params) {
  const booking = await db.getBooking(env.DB, params.id);
  if (!booking) return errorJson('not_found', null, 404);
  const route = await db.getRoute(env.DB, booking.route_id);
  if (!route) return errorJson('route_not_found', null, 404);
  const bars = await db.listBarsForDate(env.DB, booking.route_id, booking.date);
  const overrides = await db.listOverridesForDate(env.DB, booking.route_id, booking.date);
  const addonLines = await db.getAddonsForBooking(env.DB, booking.id);
  const arrivals = withExtraStops(route, computeBarArrivals(route, bars, overrides, booking), booking, addonLines);
  return json({ bars: arrivals.map((a) => ({ bar_name: a.bar_name, bar_email: a.bar_email, arrival_time: a.arrival_time })) });
}

// migrations/0033: addons_summary/addons_revenue_cents/addon_notes are
// computed just below (never stored columns) — see the doc comment on the
// decoration loop in handleExportCsv for why a bulk grouped read, not one
// extra query per row, keeps a 10,000-row export cheap.
const CSV_COLUMNS = ['id', 'route_name', 'city', 'date', 'slot', 'party', 'name', 'email', 'phone', 'notes', 'addon_notes', 'addons_summary', 'addons_revenue_cents', 'status', 'source', 'payment_status', 'discount_code', 'discount_cents', 'stripe_session', 'created_at'];

export async function handleExportCsv(request, env) {
  const url = new URL(request.url);
  const filters = parseBookingFilters(url);
  filters.limit = 10000;
  const bookings = await db.listBookings(env.DB, filters);
  // One bulk grouped read for EVERY booking's add-on lines (not one query
  // per exported row — db.listAddonsGroupedByBooking's own doc comment
  // explains why that's cheap even at a 10,000-row export: most bookings
  // carry zero add-ons, so booking_addons stays small relative to bookings).
  const addonsByBooking = await db.listAddonsGroupedByBooking(env.DB);
  const decorated = bookings.map((b) => {
    const lines = addonsByBooking[b.id] || [];
    return {
      ...b,
      addons_summary: lines.map((l) => `${l.qty}x ${l.name_snapshot_en}`).join('; '),
      addons_revenue_cents: lines.reduce((sum, l) => sum + l.qty * l.unit_price_cents, 0),
    };
  });
  const csv = toCsv(decorated, CSV_COLUMNS);
  const today = new Date().toISOString().slice(0, 10);
  // A CSV export is a full-PII data pull (owner audit item #8 explicitly
  // lists it) — worth an audit row even though it's a GET, unlike every
  // other audited action here which is a state-changing POST/PUT/DELETE.
  await audit(env, request, 'bookings.export_csv', null, null, { rows: bookings.length, filters });
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="wogo-bookings-${today}.csv"`,
    },
  });
}

// ---------------------------------------------------------------------------
// Participants per hour
// ---------------------------------------------------------------------------

export async function handleParticipantsPerHour(request, env) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  const route = url.searchParams.get('route') || undefined;
  if (!date) return errorJson('bad_request', 'date is required', 400);
  // Raw per-route-per-slot rows ({route_id, route_name, slot, guests, bookings}) —
  // the admin dashboard groups/stacks these client-side for its bar chart.
  // (logic.js's buildHourBars — a flat pct-normalized view — stays available
  // and unit-tested for any consumer that wants a single-series bar instead.)
  const rows = await db.participantsPerHour(env.DB, date, route);
  return json({ date, rows });
}

// ---------------------------------------------------------------------------
// Route manager
// ---------------------------------------------------------------------------

function requireCsrf(request) {
  return hasCsrfHeader(request);
}

export async function handleListAllRoutes(request, env) {
  const routes = await db.listAllRoutes(env.DB);
  return json({ routes });
}

export async function handleCreateRoute(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const { id, name, city, price_cents, capacity, max_party, open_days, slots, slot_capacity, weekday_capacity, map_url, map_url_nl, active, currency, timezone, booking_cutoff_minutes } = body || {};
  if (!id || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
    return errorJson('bad_request', 'id must be a lowercase-kebab slug', 400);
  }
  if (!name || !city || !Number.isInteger(price_cents)) {
    return errorJson('bad_request', 'name, city, price_cents are required', 400);
  }
  // migrations/0029: optional per-route booking cutoff — validated (not
  // defaulted) when given, same convention as currency/timezone below;
  // db.createRoute supplies the 60-minute default (mirrors the column's own
  // SQL DEFAULT) when omitted.
  if (booking_cutoff_minutes !== undefined) {
    const cutoffCheck = validateBookingCutoffMinutes(booking_cutoff_minutes);
    if (!cutoffCheck.ok) return errorJson('bad_request', cutoffCheck.message, 400);
  }
  const slotsResult = parseSlotsField(slots);
  if (!slotsResult.ok) return errorJson('bad_request', slotsResult.message, 400);

  // Different-start-times-per-weekday (SPEC): when slots is the per-weekday
  // OBJECT shape, routes.open_days is DERIVED from which weekday keys carry
  // >=1 time — never taken from the client — so the two columns can never
  // drift apart. The plain ARRAY shape keeps the original behaviour exactly:
  // open_days is whatever the client sent, validated as before.
  let openDaysStr;
  if (slotsResult.shape === 'object') {
    openDaysStr = JSON.stringify(slotsResult.openDays);
  } else {
    let openDaysArr;
    try {
      openDaysArr = JSON.parse(open_days);
    } catch {
      return errorJson('bad_request', 'open_days and slots must be JSON arrays', 400);
    }
    if (!Array.isArray(openDaysArr) || !openDaysArr.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) {
      return errorJson('bad_request', 'open_days must be ints 1-7', 400);
    }
    openDaysStr = open_days;
  }
  let slotCapacityStr = '{}';
  if (slot_capacity !== undefined) {
    const validated = validateSlotCapacityMap(slot_capacity);
    if (!validated.ok) return errorJson('bad_request', validated.message, 400);
    slotCapacityStr = validated.raw;
  }
  // migrations/0014: optional per-weekday capacity default — NULL (falls
  // through to db.createRoute's own NULL default) unless given.
  let weekdayCapacityStr = null;
  if (weekday_capacity !== undefined) {
    const validatedWeekday = validateWeekdayCapacityMap(weekday_capacity);
    if (!validatedWeekday.ok) return errorJson('bad_request', validatedWeekday.message, 400);
    weekdayCapacityStr = validatedWeekday.raw;
  }
  // migrations/0011: optional per-route currency (ISO 4217) + timezone (IANA
  // zone) — both default (falling straight through to db.createRoute's own
  // 'EUR'/'Europe/Amsterdam' defaults) when omitted, so nothing about
  // creating an NL route changes; only validated (not defaulted) when given,
  // so a typo'd zone/code is rejected at creation time, not silently stored.
  if (currency !== undefined && !isValidCurrencyCode(currency)) {
    return errorJson('bad_request', 'currency must be a 3-letter ISO code (e.g. EUR, GBP, USD)', 400);
  }
  if (timezone !== undefined && !isValidIanaTimeZone(timezone)) {
    return errorJson('bad_request', 'timezone must be a valid IANA zone (e.g. Europe/London)', 400);
  }
  const existing = await db.getRoute(env.DB, id);
  if (existing) return errorJson('bad_request', 'route id already exists', 400);

  const route = await db.createRoute(env.DB, {
    id, name, city, price_cents,
    capacity: capacity ?? 10,
    max_party: max_party ?? 6,
    open_days: openDaysStr,
    slots: slotsResult.raw,
    slot_capacity: slotCapacityStr,
    weekday_capacity: weekdayCapacityStr,
    map_url: map_url || null,
    map_url_nl: map_url_nl || null,
    active: active === undefined ? 1 : (active ? 1 : 0),
    currency,
    timezone,
    booking_cutoff_minutes,
  });
  await audit(env, request, 'route.create', 'route', route.id, { name, city, price_cents, currency: route.currency, timezone: route.timezone, booking_cutoff_minutes: route.booking_cutoff_minutes });
  return json({ route }, 201);
}

/**
 * Validates + classifies routes.slots — POLYMORPHIC (different start times
 * on different weekdays):
 *   - a JSON ARRAY of "HH:MM" strings -> same start times every open day.
 *     Validated EXACTLY as before this feature (bare regex, no behaviour
 *     change for any existing route).
 *   - a JSON OBJECT keyed by ISO weekday string "1".."7" (Mon=1 .. Sun=7),
 *     each value an array of unique "HH:MM" strings -> per-weekday start
 *     times; a weekday absent (or present but empty) has none.
 * Returns { ok: true, shape: 'array', raw } or
 *         { ok: true, shape: 'object', openDays, raw } — openDays is the
 *         derived, ascending list of weekday ints that have >=1 time, which
 *         the caller uses as the single source of truth for routes.open_days
 *         whenever slots is object-shaped; `raw` is the value re-stringified
 *         in canonical form (same pattern as validateSlotCapacityMap below)
 *         — persisting THIS rather than the caller's original `value` is
 *         what keeps a non-string `slots` (a bare object/array in the JSON
 *         body, rather than a JSON-encoded string) from ever reaching D1,
 *         which can only bind strings/numbers/null — or { ok: false, message }.
 */
function parseSlotsField(value) {
  let parsed;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return { ok: false, message: 'slots must be a JSON array or object' };
  }
  if (Array.isArray(parsed)) {
    if (!parsed.every((s) => /^\d{2}:\d{2}$/.test(s))) {
      return { ok: false, message: 'slots must be HH:MM strings' };
    }
    return { ok: true, shape: 'array', raw: JSON.stringify(parsed) };
  }
  if (parsed && typeof parsed === 'object') {
    const openDays = [];
    for (const key of Object.keys(parsed)) {
      if (!/^[1-7]$/.test(key)) {
        return { ok: false, message: `slots key "${key}" must be a weekday 1-7 (Mon=1 .. Sun=7)` };
      }
      const times = parsed[key];
      if (!Array.isArray(times) || !times.every((s) => typeof s === 'string' && /^\d{2}:\d{2}$/.test(s))) {
        return { ok: false, message: `slots["${key}"] must be an array of HH:MM strings` };
      }
      if (new Set(times).size !== times.length) {
        return { ok: false, message: `slots["${key}"] contains duplicate times` };
      }
      if (times.length > 0) openDays.push(Number(key));
    }
    openDays.sort((a, b) => a - b);
    return { ok: true, shape: 'object', openDays, raw: JSON.stringify(parsed) };
  }
  return { ok: false, message: 'slots must be a JSON array or object' };
}

/**
 * Shared validator for the "{ HH:MM: capacity, ... }" JSON shape used by
 * both routes.slot_capacity (route-level per-slot default, SPEC.md §7.6)
 * and date_overrides' 'slot_capacity_override' payload (date+slot override).
 * `raw` is the value re-stringified in canonical form, ready to persist.
 */
function validateSlotCapacityMap(value) {
  let parsed;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return { ok: false, message: 'slot_capacity must be a JSON object of {"HH:MM": capacity}' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'slot_capacity must be a JSON object of {"HH:MM": capacity}' };
  }
  for (const [slot, cap] of Object.entries(parsed)) {
    if (!/^\d{2}:\d{2}$/.test(slot)) {
      return { ok: false, message: `slot_capacity key "${slot}" must be an HH:MM time` };
    }
    if (!Number.isInteger(cap) || cap < 0) {
      return { ok: false, message: `slot_capacity["${slot}"] must be a non-negative integer` };
    }
  }
  return { ok: true, raw: JSON.stringify(parsed) };
}

/**
 * Validates the optional "{ "1".."7": capacity, ... }" JSON shape used by
 * routes.weekday_capacity (migrations/0014, per-weekday capacity default —
 * e.g. Saturdays cap 6 seats while every other open day stays at the route's
 * normal 10). Keys are ISO weekday strings (Mon=1..Sun=7); values must be
 * POSITIVE integers (unlike slot_capacity's 0-allowed "closed that slot"
 * shape — a weekday-level 0 has no such meaning, so it's rejected instead of
 * silently accepted). An empty object is valid and normalizes to NULL (the
 * column's own "not using this feature" default), matching the DB layer's
 * NULL = "no per-weekday capacity" convention throughout this feature.
 */
function validateWeekdayCapacityMap(value) {
  let parsed;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return { ok: false, message: 'weekday_capacity must be a JSON object of {"1".."7": capacity}' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'weekday_capacity must be a JSON object of {"1".."7": capacity}' };
  }
  for (const [wd, cap] of Object.entries(parsed)) {
    if (!/^[1-7]$/.test(wd)) {
      return { ok: false, message: `weekday_capacity key "${wd}" must be a weekday 1-7 (Mon=1 .. Sun=7)` };
    }
    if (!Number.isInteger(cap) || cap < 1) {
      return { ok: false, message: `weekday_capacity["${wd}"] must be a positive integer` };
    }
  }
  const raw = Object.keys(parsed).length === 0 ? null : JSON.stringify(parsed);
  return { ok: true, raw };
}

/**
 * Validates routes.booking_cutoff_minutes (migrations/0029) — minutes before
 * a slot's start it stops being bookable, per route. Must be a non-negative
 * integer, capped at 10080 (exactly 7 days — generous enough for any real
 * policy while still bounded, rather than accepting an arbitrary number that
 * could put a route's ENTIRE booking horizon out of reach).
 */
function validateBookingCutoffMinutes(value) {
  if (!Number.isInteger(value) || value < 0 || value > 10080) {
    return { ok: false, message: 'booking_cutoff_minutes must be an integer between 0 and 10080' };
  }
  return { ok: true };
}

export async function handleUpdateRoute(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const existing = await db.getRoute(env.DB, params.id);
  if (!existing) return errorJson('not_found', null, 404);

  const patch = {};
  for (const k of ['name', 'city', 'price_cents', 'capacity', 'max_party', 'map_url', 'map_url_nl']) {
    if (k in body) patch[k] = body[k];
  }
  // Different-start-times-per-weekday (SPEC): when 'slots' is part of THIS
  // patch and is the per-weekday OBJECT shape, open_days is DERIVED from it
  // and any 'open_days' also present in the same request body is ignored —
  // the two columns can never be told to disagree in one PUT.
  let slotsIsObjectShape = false;
  if ('slots' in body) {
    const slotsResult = parseSlotsField(body.slots);
    if (!slotsResult.ok) return errorJson('bad_request', slotsResult.message, 400);
    patch.slots = slotsResult.raw;
    if (slotsResult.shape === 'object') {
      slotsIsObjectShape = true;
      patch.open_days = JSON.stringify(slotsResult.openDays);
    }
  }
  if ('open_days' in body && !slotsIsObjectShape) {
    // 'slots' wasn't part of THIS patch — but if the route ALREADY has
    // per-weekday slots, open_days is still owned by that shape (it's never
    // a free-standing field once a route uses per-weekday slots), so a
    // lone open_days edit can't desync the two columns either.
    let existingSlotsIsObject = false;
    try {
      const existingParsed = JSON.parse(existing.slots);
      existingSlotsIsObject = !!(existingParsed && typeof existingParsed === 'object' && !Array.isArray(existingParsed));
    } catch {
      existingSlotsIsObject = false;
    }
    if (existingSlotsIsObject) {
      return errorJson(
        'bad_request',
        'this route uses different start times per weekday — edit slots (not open_days) to change which days are open',
        400
      );
    }
    try {
      const arr = JSON.parse(body.open_days);
      if (!Array.isArray(arr) || !arr.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) throw new Error();
      patch.open_days = body.open_days;
    } catch {
      return errorJson('bad_request', 'open_days must be a JSON array of ints 1-7', 400);
    }
  }
  if ('slot_capacity' in body) {
    const validated = validateSlotCapacityMap(body.slot_capacity);
    if (!validated.ok) return errorJson('bad_request', validated.message, 400);
    patch.slot_capacity = validated.raw;
  }
  if ('weekday_capacity' in body) {
    const validatedWeekday = validateWeekdayCapacityMap(body.weekday_capacity);
    if (!validatedWeekday.ok) return errorJson('bad_request', validatedWeekday.message, 400);
    patch.weekday_capacity = validatedWeekday.raw;
  }
  if ('active' in body) patch.active = body.active ? 1 : 0;
  // migrations/0011: currency/timezone edits — validated the same way as at
  // creation; a route not touching these fields is entirely unaffected.
  if ('currency' in body) {
    if (!isValidCurrencyCode(body.currency)) {
      return errorJson('bad_request', 'currency must be a 3-letter ISO code (e.g. EUR, GBP, USD)', 400);
    }
    patch.currency = body.currency;
  }
  if ('timezone' in body) {
    if (!isValidIanaTimeZone(body.timezone)) {
      return errorJson('bad_request', 'timezone must be a valid IANA zone (e.g. Europe/London)', 400);
    }
    patch.timezone = body.timezone;
  }
  // migrations/0029: per-route booking cutoff — validated the same way as at
  // creation; a route not touching this field is entirely unaffected.
  if ('booking_cutoff_minutes' in body) {
    const cutoffCheck = validateBookingCutoffMinutes(body.booking_cutoff_minutes);
    if (!cutoffCheck.ok) return errorJson('bad_request', cutoffCheck.message, 400);
    patch.booking_cutoff_minutes = body.booking_cutoff_minutes;
  }

  const route = await db.updateRoute(env.DB, params.id, patch);
  await audit(env, request, 'route.update', 'route', params.id, patch);
  return json({ route });
}

// ---------------------------------------------------------------------------
// Bars CRUD
// ---------------------------------------------------------------------------

export async function handleListBars(request, env, params) {
  const bars = await db.listBars(env.DB, params.id);
  return json({ bars });
}

export async function handleAddBar(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  if (!body.bar_name || !body.bar_email || !Number.isInteger(body.ord)) {
    return errorJson('bad_request', 'ord, bar_name, bar_email are required', 400);
  }
  const bar = await db.addBar(env.DB, params.id, body);
  await audit(env, request, 'bar.create', 'bar', bar.id, { route_id: params.id, bar_name: body.bar_name });
  return json({ bar }, 201);
}

export async function handleUpdateBar(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const bar = await db.updateBar(env.DB, Number(params.barId), body);
  await audit(env, request, 'bar.update', 'bar', params.barId, body);
  return json({ bar });
}

export async function handleDeleteBar(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const ok = await db.deleteBar(env.DB, Number(params.barId));
  await audit(env, request, 'bar.delete', 'bar', params.barId, null);
  return json({ ok });
}

/** Bulk-replace the whole bar list for a route — what the admin dashboard's
 * "Save bars" button sends: body { bars: [{ord, bar_name, bar_email, minutes_offset}, ...], weekday? }.
 * `weekday` (migrations/0015, additive, optional): omitted/null replaces the
 * DEFAULT set (today's behaviour, unchanged); an ISO weekday 1-7 replaces
 * ONLY that weekday's own recurring bar set, leaving every other weekday's
 * set (and the default set) untouched. */
export async function handleReplaceBars(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const bars = body && body.bars;
  if (!Array.isArray(bars) || !bars.every((b) => b && b.bar_name && b.bar_email)) {
    return errorJson('bad_request', 'bars must be an array of {bar_name, bar_email, minutes_offset}', 400);
  }
  let weekday = null;
  if (body.weekday !== undefined && body.weekday !== null) {
    if (!Number.isInteger(body.weekday) || body.weekday < 1 || body.weekday > 7) {
      return errorJson('bad_request', 'weekday must be an int 1-7 (Mon=1 .. Sun=7)', 400);
    }
    weekday = body.weekday;
  }
  const route = await db.getRoute(env.DB, params.id);
  if (!route) return errorJson('route_not_found', null, 404);

  const saved = await db.replaceBars(env.DB, params.id, bars, weekday);
  await audit(env, request, 'bar.replace_all', 'route', params.id, { count: bars.length, weekday });
  return json({ bars: saved });
}

// ---------------------------------------------------------------------------
// Add-ons CRUD (migrations/0033) — the Routes editor's "add-ons" panel.
// Viewing = viewer+ (ROUTE_ROLES below); editing = staff+, deliberately
// LOOSER than the bars editor (owner-only) per the owner's explicit
// instruction for this feature — add-ons are meant to be day-to-day staff
// work (new seasonal item, price tweak, switching one on/off), not a
// structural route change.
// ---------------------------------------------------------------------------

/** Validates the addon-shaped fields present in `body` against `cols` (the
 * exact set being written — full on create, partial on update). Shared by
 * handleCreateAddon/handleUpdateAddon so the two can never drift. Returns
 * `{ ok: true }` or `{ ok: false, message }`. Does NOT apply defaults —
 * that's each caller's own job, since "missing" means something different
 * on create (fill with a sane default) vs. update (leave untouched). */
function validateAddonFields(body, cols) {
  if (cols.includes('name_en') && (!body.name_en || typeof body.name_en !== 'string' || body.name_en.length > ADDON_NAME_MAX_LENGTH)) {
    return { ok: false, message: `name_en is required (max ${ADDON_NAME_MAX_LENGTH} chars)` };
  }
  if (cols.includes('name_nl') && (!body.name_nl || typeof body.name_nl !== 'string' || body.name_nl.length > ADDON_NAME_MAX_LENGTH)) {
    return { ok: false, message: `name_nl is required (max ${ADDON_NAME_MAX_LENGTH} chars)` };
  }
  for (const field of ['description_en', 'description_nl']) {
    if (cols.includes(field) && body[field] != null && (typeof body[field] !== 'string' || body[field].length > ADDON_DESCRIPTION_MAX_LENGTH)) {
      return { ok: false, message: `${field} must be at most ${ADDON_DESCRIPTION_MAX_LENGTH} chars` };
    }
  }
  if (cols.includes('image_url') && body.image_url != null && (typeof body.image_url !== 'string' || body.image_url.length > ADDON_IMAGE_URL_MAX_LENGTH)) {
    return { ok: false, message: `image_url must be at most ${ADDON_IMAGE_URL_MAX_LENGTH} chars` };
  }
  if (cols.includes('price_cents') && (!Number.isInteger(body.price_cents) || body.price_cents < 0)) {
    return { ok: false, message: 'price_cents must be a non-negative integer' };
  }
  if (cols.includes('cost_cents') && (!Number.isInteger(body.cost_cents) || body.cost_cents < 0)) {
    return { ok: false, message: 'cost_cents must be a non-negative integer' };
  }
  // Guest price must never be below what the bar invoices WOGO — a genuine
  // data error, not a judgment call, so this one BLOCKS (unlike the
  // margin-under-€1 check below, which only warns). Only checked when both
  // numbers are present in this write (an update that touches just one of
  // the pair is checked against the OTHER's final value by the caller,
  // after merging the patch — see handleUpdateAddon).
  if (cols.includes('price_cents') && cols.includes('cost_cents') && body.price_cents < body.cost_cents) {
    return { ok: false, message: 'the guest price must be at least the bar’s own cost — never sell below the bar’s invoice price' };
  }
  if (cols.includes('currency') && body.currency !== undefined && !isValidCurrencyCode(body.currency)) {
    return { ok: false, message: 'currency must be a 3-letter ISO code (e.g. EUR, GBP, USD)' };
  }
  if (cols.includes('vat_rate') && (!Number.isInteger(body.vat_rate) || body.vat_rate < 0 || body.vat_rate > 100)) {
    return { ok: false, message: 'vat_rate must be an integer percent 0-100 (NL food is 9, the ticket itself is 21 — never assume one from the other)' };
  }
  if (cols.includes('unit') && body.unit !== undefined && !ADDON_UNITS.includes(body.unit)) {
    return { ok: false, message: `unit must be one of: ${ADDON_UNITS.join(', ')}` };
  }
  if (cols.includes('max_qty_per_booking') && (!Number.isInteger(body.max_qty_per_booking) || body.max_qty_per_booking < 1 || body.max_qty_per_booking > ADDON_MAX_QTY_SANITY_CAP)) {
    return { ok: false, message: `max_qty_per_booking must be an integer between 1 and ${ADDON_MAX_QTY_SANITY_CAP}` };
  }
  if (cols.includes('capacity_per_slot') && body.capacity_per_slot !== null && body.capacity_per_slot !== undefined) {
    if (!Number.isInteger(body.capacity_per_slot) || body.capacity_per_slot < 1) {
      return { ok: false, message: 'capacity_per_slot must be a positive integer, or null for unlimited' };
    }
  }
  if (cols.includes('cutoff_hours') && (!Number.isInteger(body.cutoff_hours) || body.cutoff_hours < 0 || body.cutoff_hours > ADDON_MAX_CUTOFF_HOURS)) {
    return { ok: false, message: `cutoff_hours must be an integer between 0 and ${ADDON_MAX_CUTOFF_HOURS}` };
  }
  if (cols.includes('sort_order') && body.sort_order !== undefined && !Number.isInteger(body.sort_order)) {
    return { ok: false, message: 'sort_order must be an integer' };
  }
  // migrations/0034 — extra stop, opening hours, 4-bar map. All optional.
  if (cols.includes('extra_stop_name') && body.extra_stop_name != null && (typeof body.extra_stop_name !== 'string' || body.extra_stop_name.length > ADDON_NAME_MAX_LENGTH)) {
    return { ok: false, message: `extra_stop_name must be at most ${ADDON_NAME_MAX_LENGTH} chars` };
  }
  if (cols.includes('extra_stop_email') && body.extra_stop_email != null && (typeof body.extra_stop_email !== 'string' || body.extra_stop_email.length > 300
    || !body.extra_stop_email.split(',').map((e) => e.trim()).filter(Boolean).length
    || !body.extra_stop_email.split(',').map((e) => e.trim()).filter(Boolean).every((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))) {
    return { ok: false, message: 'extra_stop_email must be a valid email address (several allowed, separated by commas)' };
  }
  if (cols.includes('extra_stop_locale') && body.extra_stop_locale != null && !['nl', 'en'].includes(body.extra_stop_locale)) {
    return { ok: false, message: "extra_stop_locale must be 'nl' or 'en'" };
  }
  if (cols.includes('extra_stop_offset_minutes') && body.extra_stop_offset_minutes != null && (!Number.isInteger(body.extra_stop_offset_minutes) || body.extra_stop_offset_minutes < 0 || body.extra_stop_offset_minutes > 720)) {
    return { ok: false, message: 'extra_stop_offset_minutes must be an integer between 0 and 720' };
  }
  if (cols.includes('min_minutes_before_close') && body.min_minutes_before_close !== undefined && (!Number.isInteger(body.min_minutes_before_close) || body.min_minutes_before_close < 0 || body.min_minutes_before_close > 600)) {
    return { ok: false, message: 'min_minutes_before_close must be an integer between 0 and 600' };
  }
  if (cols.includes('hours')) {
    const h = validateAddonHours(body.hours);
    if (!h.ok) return { ok: false, message: h.message };
  }
  for (const field of ['available_from', 'available_until']) {
    if (cols.includes(field) && body[field] != null && body[field] !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(body[field]))) {
      return { ok: false, message: `${field} must be a date YYYY-MM-DD (or empty for no limit)` };
    }
  }
  if (cols.includes('available_from') && cols.includes('available_until') && body.available_from && body.available_until && body.available_from > body.available_until) {
    return { ok: false, message: 'available_from must be on or before available_until' };
  }
  for (const field of ['map_url_en', 'map_url_nl']) {
    if (cols.includes(field) && body[field] != null && (typeof body[field] !== 'string' || !/^https:\/\//.test(body[field]) || body[field].length > ADDON_IMAGE_URL_MAX_LENGTH)) {
      return { ok: false, message: `${field} must be an https:// link` };
    }
  }
  return { ok: true };
}

/** Normalizes the 0034 fields on a create/update body in place: `hours` is
 * stored as a canonical JSON string (or null); empty strings become null. */
function normalizeAddonExtraFields(body) {
  if ('hours' in body) body.hours = validateAddonHours(body.hours).value;
  for (const f of ['extra_stop_name', 'extra_stop_email', 'extra_stop_locale', 'map_url_en', 'map_url_nl', 'available_from', 'available_until']) {
    if (f in body && (body[f] === '' || body[f] === undefined)) body[f] = null;
  }
  if ('extra_stop_email' in body && typeof body.extra_stop_email === 'string') body.extra_stop_email = body.extra_stop_email.trim();
}

/** `true` when the margin (price_cents - cost_cents) is under the owner's
 * €1 warning threshold — NEVER blocks (ADDON_LOW_MARGIN_WARNING_CENTS's own
 * doc comment), just something the admin UI surfaces so the owner notices a
 * thin margin before switching the add-on on. */
function addonMarginWarning(priceCents, costCents) {
  return priceCents - costCents < ADDON_LOW_MARGIN_WARNING_CENTS;
}

export async function handleListRouteAddons(request, env, params) {
  const addons = await db.listAddonsForRoute(env.DB, params.id);
  return json({ addons });
}

export async function handleCreateAddon(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const route = await db.getRoute(env.DB, params.id);
  if (!route) return errorJson('route_not_found', null, 404);

  const payload = {
    bar_id: body.bar_id ?? null,
    name_en: body.name_en,
    name_nl: body.name_nl,
    description_en: body.description_en ?? null,
    description_nl: body.description_nl ?? null,
    image_url: body.image_url ?? null,
    price_cents: body.price_cents,
    cost_cents: body.cost_cents,
    currency: body.currency ?? route.currency ?? 'EUR',
    vat_rate: Number.isInteger(body.vat_rate) ? body.vat_rate : ADDON_DEFAULT_VAT_RATE,
    is_food: !!body.is_food,
    unit: body.unit ?? 'per_person',
    max_qty_per_booking: Number.isInteger(body.max_qty_per_booking) ? body.max_qty_per_booking : ADDON_DEFAULT_MAX_QTY_PER_BOOKING,
    capacity_per_slot: body.capacity_per_slot ?? null,
    cutoff_hours: Number.isInteger(body.cutoff_hours) ? body.cutoff_hours : ADDON_DEFAULT_CUTOFF_HOURS,
    sort_order: Number.isInteger(body.sort_order) ? body.sort_order : 0,
    // Deliberately defaults to false even if the client sends `active: true`
    // on create — "ship with zero active add-ons" (owner requirement) means
    // a brand-new add-on is NEVER live by surprise; the owner has to come
    // back and flip it on once the details are right.
    active: false,
    extra_stop_name: body.extra_stop_name ?? null,
    extra_stop_email: body.extra_stop_email ?? null,
    extra_stop_locale: body.extra_stop_locale ?? null,
    extra_stop_offset_minutes: body.extra_stop_offset_minutes ?? null,
    hours: body.hours ?? null,
    min_minutes_before_close: Number.isInteger(body.min_minutes_before_close) ? body.min_minutes_before_close : 90,
    map_url_en: body.map_url_en ?? null,
    map_url_nl: body.map_url_nl ?? null,
    available_from: body.available_from ?? null,
    available_until: body.available_until ?? null,
  };
  const allCols = ['name_en', 'name_nl', 'description_en', 'description_nl', 'image_url', 'price_cents', 'cost_cents', 'currency', 'vat_rate', 'unit', 'max_qty_per_booking', 'capacity_per_slot', 'cutoff_hours', 'sort_order',
    'extra_stop_name', 'extra_stop_email', 'extra_stop_locale', 'extra_stop_offset_minutes', 'hours', 'min_minutes_before_close', 'map_url_en', 'map_url_nl', 'available_from', 'available_until'];
  const check = validateAddonFields(payload, allCols);
  if (!check.ok) return errorJson('bad_request', check.message, 400);
  normalizeAddonExtraFields(payload);
  if (!!payload.extra_stop_name !== !!payload.extra_stop_email) {
    return errorJson('bad_request', 'an extra stop needs both a bar name and a bar email', 400);
  }

  if (payload.bar_id) {
    const bars = await db.listBars(env.DB, params.id);
    if (!bars.some((b) => String(b.id) === String(payload.bar_id))) {
      return errorJson('bad_request', 'bar_id must belong to this route (or be omitted for "the whole walk")', 400);
    }
  }

  const addon = await db.createAddon(env.DB, params.id, payload);
  await audit(env, request, 'addon.create', 'addon', addon.id, { route_id: params.id, name_en: addon.name_en });
  return json({ addon, margin_warning: addonMarginWarning(addon.price_cents, addon.cost_cents) }, 201);
}

export async function handleUpdateAddon(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const existing = await db.getAddon(env.DB, params.addonId);
  if (!existing || existing.route_id !== params.id) return errorJson('not_found', null, 404);

  const writableCols = ['bar_id', 'name_en', 'name_nl', 'description_en', 'description_nl', 'image_url', 'price_cents', 'cost_cents', 'currency', 'vat_rate', 'is_food', 'unit', 'max_qty_per_booking', 'capacity_per_slot', 'cutoff_hours', 'sort_order', 'active',
    'extra_stop_name', 'extra_stop_email', 'extra_stop_locale', 'extra_stop_offset_minutes', 'hours', 'min_minutes_before_close', 'map_url_en', 'map_url_nl', 'available_from', 'available_until'];
  const touchedCols = writableCols.filter((c) => c in body);
  const check = validateAddonFields(body, touchedCols);
  if (!check.ok) return errorJson('bad_request', check.message, 400);
  normalizeAddonExtraFields(body);
  const finalStopName = 'extra_stop_name' in body ? body.extra_stop_name : existing.extra_stop_name;
  const finalStopEmail = 'extra_stop_email' in body ? body.extra_stop_email : existing.extra_stop_email;
  if (!!finalStopName !== !!finalStopEmail) {
    return errorJson('bad_request', 'an extra stop needs both a bar name and a bar email', 400);
  }

  // The price >= cost guard needs BOTH final values, even when only one of
  // the pair is in this particular PUT — merge against the existing row
  // first, same "check the result, not just the diff" rule a partial PATCH
  // always needs for a cross-field invariant.
  const finalPrice = 'price_cents' in body ? body.price_cents : existing.price_cents;
  const finalCost = 'cost_cents' in body ? body.cost_cents : existing.cost_cents;
  if (finalPrice < finalCost) {
    return errorJson('bad_request', 'the guest price must be at least the bar’s own cost — never sell below the bar’s invoice price', 400);
  }

  if ('bar_id' in body && body.bar_id) {
    const bars = await db.listBars(env.DB, params.id);
    if (!bars.some((b) => String(b.id) === String(body.bar_id))) {
      return errorJson('bad_request', 'bar_id must belong to this route (or be null for "the whole walk")', 400);
    }
  }

  const addon = await db.updateAddon(env.DB, params.addonId, body);
  await audit(env, request, 'addon.update', 'addon', params.addonId, body);
  return json({ addon, margin_warning: addonMarginWarning(finalPrice, finalCost) });
}

export async function handleDeleteAddon(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getAddon(env.DB, params.addonId);
  if (!existing || existing.route_id !== params.id) return errorJson('not_found', null, 404);
  const ok = await db.deleteAddon(env.DB, params.addonId);
  await audit(env, request, 'addon.delete', 'addon', params.addonId, { route_id: params.id, name_en: existing.name_en });
  return json({ ok });
}

// ---------------------------------------------------------------------------
// Date overrides
// ---------------------------------------------------------------------------

export async function handleListOverrides(request, env) {
  const url = new URL(request.url);
  const route = url.searchParams.get('route');
  const dateFrom = url.searchParams.get('date_from');
  const dateTo = url.searchParams.get('date_to');
  if (!route) return errorJson('bad_request', 'route is required', 400);
  const overrides = await db.listOverrides(env.DB, route, dateFrom, dateTo);
  return json({ overrides });
}

const VALID_ACTIONS = new Set([
  'closed', 'alternate_bars', 'extra_slot', 'remove_slot', 'capacity_override', 'slot_capacity_override',
]);

export async function handleCreateOverride(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const { route_id, date, action, payload } = body || {};
  if (!route_id || !date || !VALID_ACTIONS.has(action)) {
    return errorJson('bad_request', 'route_id, date, and a valid action are required', 400);
  }
  const route = await db.getRoute(env.DB, route_id);
  if (!route) return errorJson('route_not_found', null, 404);

  // 'slot_capacity_override' payload is { "HH:MM": capacity, ... } — this
  // upsert REPLACES the whole map for (route_id, date), same as every other
  // action here (INSERT OR REPLACE); the caller (admin UI) is responsible
  // for merging in any existing overrides before submitting, exactly like
  // the "Save bars" bulk-replace pattern elsewhere in this file.
  let storedPayload = payload ?? null;
  if (action === 'slot_capacity_override') {
    const validated = validateSlotCapacityMap(payload);
    if (!validated.ok) return errorJson('bad_request', validated.message, 400);
    storedPayload = validated.raw;
  }

  const override = await db.upsertOverride(env.DB, { route_id, date, action, payload: storedPayload });
  await audit(env, request, 'date_override.create', 'date_override', override.id, { route_id, date, action });
  return json({ override }, 201);
}

export async function handleDeleteOverride(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const ok = await db.deleteOverride(env.DB, Number(params.id));
  await audit(env, request, 'date_override.delete', 'date_override', params.id, null);
  return json({ ok });
}

// ---------------------------------------------------------------------------
// Customers (CRM) — Dashboard v2. No customers table: every row here is
// DERIVED from `bookings` by src/logic.js:aggregateCustomers (SPEC.md §12.5 /
// migrations/0004). Listing re-aggregates on every call — fine at her volume
// (a few thousand bookings), and means there is never a stale cache to
// invalidate when a booking is added/edited.
// ---------------------------------------------------------------------------

export async function handleListCustomers(request, env) {
  const url = new URL(request.url);
  const q = url.searchParams.get('q') || undefined;
  const rows = await db.listCustomerBookingRows(env.DB);
  const customers = aggregateCustomers(rows, q);
  return json({ customers });
}

export async function handleGetCustomer(request, env, params) {
  // router.js already decodeURIComponent()s path params — no double-decode here.
  const email = String(params.email || '').trim().toLowerCase();
  if (!email) return errorJson('bad_request', 'email is required', 400);

  const rows = await db.listCustomerBookingRows(env.DB);
  const ownRows = rows.filter((r) => String(r.email || '').trim().toLowerCase() === email);
  if (ownRows.length === 0) return errorJson('not_found', null, 404);

  const [customer] = aggregateCustomers(ownRows);
  // Newest-first, so the detail drawer reads like a timeline of this person.
  const bookings = ownRows
    .slice()
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return json({ customer, bookings });
}

/**
 * Edits a customer's name/phone/email and propagates the change onto every
 * one of their booking rows (owner requirement: "fix a typo once, it's fixed
 * everywhere" — see db.js:updateCustomer). `params.email` is the CURRENT
 * (old) email being edited; the body may include a new `email` to move them
 * to, which re-points every row to that new address in one statement.
 */
export async function handleUpdateCustomer(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const oldEmail = String(params.email || '').trim().toLowerCase();
  if (!oldEmail) return errorJson('bad_request', 'email is required', 400);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }

  const patch = {};
  if ('name' in body) {
    if (!body.name || typeof body.name !== 'string') return errorJson('bad_request', 'name must be a non-empty string', 400);
    patch.name = body.name;
  }
  if ('phone' in body) patch.phone = body.phone || null;
  if ('email' in body) {
    if (!body.email || !EMAIL_RE.test(body.email)) return errorJson('bad_request', 'email must be a valid address', 400);
    patch.email = body.email;
  }

  const result = await db.updateCustomer(env.DB, oldEmail, patch);
  if (result.updated === 0) return errorJson('not_found', 'no bookings found for that email', 404);
  await audit(env, request, 'customer.update', 'customer', oldEmail, patch);
  return json({ ok: true, updated: result.updated });
}

// ---------------------------------------------------------------------------
// Manual (phone) booking — Dashboard v2 owner requirement #2. Lands straight
// as a CONFIRMED, source='manual' booking (no Stripe checkout), guarded by
// the exact same atomic seat-capacity SQL as the guest widget's hold
// (db.js:createManualBooking / SPEC.md §12.6) — so a booking taken over the
// phone can never oversell a bar the same way a web booking can't.
// ---------------------------------------------------------------------------

const VALID_PAYMENT_STATUS = new Set(['paid_invoice', 'free', 'comp']);

export async function handleCreateManualBooking(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }

  const { route_id, date, slot, party, name, email, phone, notes, locale, marketing_opt_in, payment_status, discount_code, discount_cents } = body || {};

  if (!route_id || typeof route_id !== 'string') return errorJson('bad_request', 'route_id is required', 400);
  if (!date || !DATE_RE.test(date)) return errorJson('bad_request', 'date must be YYYY-MM-DD', 400);
  if (!slot || typeof slot !== 'string') return errorJson('bad_request', 'slot is required', 400);
  if (!Number.isInteger(party) || party < 1) return errorJson('bad_request', 'party must be a positive integer', 400);
  if (!name || typeof name !== 'string') return errorJson('bad_request', 'name is required', 400);
  if (!email || !EMAIL_RE.test(email)) return errorJson('bad_request', 'a valid email is required', 400);
  if (payment_status !== undefined && !VALID_PAYMENT_STATUS.has(payment_status)) {
    return errorJson('bad_request', `payment_status must be one of ${[...VALID_PAYMENT_STATUS].join(', ')}`, 400);
  }
  if (discount_cents !== undefined && (!Number.isInteger(discount_cents) || discount_cents < 0)) {
    return errorJson('bad_request', 'discount_cents must be a non-negative integer', 400);
  }
  // Same rules as the guest widget's /api/book (logic.js:validateNotes) —
  // the phone-booking path must not become a backdoor for junk notes.
  const notesCheck = validateNotes(notes);
  if (!notesCheck.ok) return errorJson('bad_request', notesCheck.message, 400);

  // route need only exist (any active state) — a manual entry is the owner
  // overriding the normal open/closed/max_party guest-facing rules on
  // purpose, per db.js:createManualBooking's doc comment. Only the physical
  // seat count is kept a hard, atomic guard.
  const route = await db.getRoute(env.DB, route_id);
  if (!route) return errorJson('route_not_found', null, 404);

  const bookingId = `b_${crypto.randomUUID()}`;
  const result = await db.createManualBooking(env.DB, {
    id: bookingId,
    route_id,
    date,
    slot,
    party,
    name,
    email,
    phone: phone || null,
    notes: notesCheck.notes,
    locale: locale === 'nl' ? 'nl' : 'en',
    marketing_opt_in: !!marketing_opt_in,
    payment_status: payment_status || 'paid_invoice',
    discount_code: discount_code || null,
    discount_cents: discount_cents || 0,
  });

  if (!result.created) {
    return errorJson('sold_out', `only ${result.seats_left} seat(s) left for that date/slot`, 409);
  }

  // Same guest-facing confirmation + bar heads-up a web booking gets — the
  // guest booked over the phone still deserves a real confirmation email,
  // and the bar still needs to know these guests are coming. No owner
  // notification: she's the one who just typed this in.
  await sendGuestConfirmationEmails(env, result.booking, route);
  await notifyBars(env, result.booking, route);
  // Newsletter subscriber plumbing (BUILD item #3) — a manual (phone) booking
  // is just as real a consent act as a web one; never throws, see
  // src/subscribers.js's own try/catch contract.
  const baseUrl = new URL(request.url).origin;
  await handleConfirmedBookingOptIn(env, result.booking, route, { baseUrl });
  const totalCents = analyticsRevenueCents({
    price_cents: route.price_cents, party: result.booking.party,
    discount_cents: result.booking.discount_cents, gift_applied_cents: result.booking.gift_applied_cents,
    source: result.booking.source, payment_status: result.booking.payment_status,
  });
  await notifyAdmins(env, {
    kind: 'booking_new',
    title: `💸 Nieuwe boeking · ${formatEuros(totalCents)}`,
    body: `${result.booking.name} · ${result.booking.party} ${result.booking.party === 1 ? 'gast' : 'gasten'} · ${route.name} · ${formatNotificationDate(result.booking.date)} ${result.booking.slot}`,
    url: `/admin/#/bookings/${bookingId}`,
    booking_id: bookingId,
  });
  await audit(env, request, 'booking.create_manual', 'booking', bookingId, { route_id, date, slot, party, email });

  return json({ booking: result.booking }, 201);
}

// ---------------------------------------------------------------------------
// Move / Cancel — owner drawer actions on an already-CONFIRMED booking
// (SPEC addendum). Both mirror handleCreateManualBooking's shape: CSRF →
// parse/validate → load route → atomic db op → map failure codes → send the
// already-approved emails → audit → json(). Refunds are OUT OF SCOPE here —
// cancelling only frees the seat and emails guest+bars; any money movement
// is the owner's own manual Stripe-dashboard action. The cancel email's
// optional `message` is where she pastes refund wording, if any.
// ---------------------------------------------------------------------------

/**
 * POST /admin/api/bookings/:id/reschedule — body { date, slot }. Moves a
 * confirmed booking to a new date/slot ON THE SAME ROUTE, guarded by the
 * same atomic seat check every other booking write uses (db.rescheduleBooking).
 * Same date+slot as today is accepted as a no-op (200, booking unchanged,
 * no emails) rather than an error — a deliberate choice so an owner who
 * re-submits the form with nothing changed doesn't spam the guest and every
 * bar with a "your booking moved" email that describes no actual change.
 */
export async function handleRescheduleBooking(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const { date, slot } = body || {};
  if (!date || !DATE_RE.test(date)) return errorJson('bad_request', 'date must be YYYY-MM-DD', 400);
  if (!slot || typeof slot !== 'string') return errorJson('bad_request', 'slot is required', 400);

  const existing = await db.getBooking(env.DB, params.id);
  if (!existing) return errorJson('not_found', null, 404);
  const route = await db.getRoute(env.DB, existing.route_id);
  if (!route) return errorJson('route_not_found', null, 404);

  // Add-ons (migrations/0033) — re-check cutoff AND capacity for every line
  // item on this booking BEFORE the booking itself ever moves. "Fail
  // loudly" per the owner's explicit requirement: a reschedule that can't
  // honour a paid add-on is REJECTED outright (the booking stays exactly
  // where it was) rather than moving it and silently stranding the order —
  // the admin gets a clear, itemised reason to act on by hand (cancel the
  // item, refund it, call the bar). Skipped entirely for the overwhelming
  // majority of bookings (no add-ons at all), so this is a no-op query for
  // most reschedules.
  const addonProblems = await db.checkAddonsFitSlot(env.DB, params.id, existing.route_id, date, slot, route.timezone);
  if (addonProblems.length > 0) {
    return errorJson(
      'addon_conflict',
      `this booking's add-ons can't move to that slot: ${addonProblems
        .map((p) => (p.reason === 'cutoff' ? `${p.name_en} (past its cutoff for that time)`
          : p.reason === 'hours' ? `${p.name_en} (the extra bar is closed or closes too soon for that time)`
          : `${p.name_en} (only ${p.available_qty} left, needs ${p.requested_qty})`))
        .join('; ')}`,
      409
    );
  }

  const result = await db.rescheduleBooking(env.DB, { id: params.id, date, slot });
  if (result.not_found) return errorJson('not_found', null, 404);
  if (result.not_movable) return errorJson('not_movable', 'only confirmed bookings can be moved', 409);
  if (result.moved === false) {
    return errorJson('sold_out', `only ${result.seats_left} seat(s) left for that date/slot`, 409);
  }

  if (!result.noop) {
    // Add-ons move WITH the booking (same rows, same booking_id) — re-read
    // once here (already know every line item fits, from the check above)
    // and thread into both the guest + every bar's reschedule email.
    const addonLines = await db.getAddonsForBooking(env.DB, params.id);
    await sendGuestRescheduleEmail(env, result.booking, route, { previous: result.previous, addons: addonLines });
    await notifyBarsReschedule(env, result.booking, route, { previous: result.previous, addons: addonLines });
    const addonSummary = summarizeAddonsForNotification(addonLines);
    await notifyAdmins(env, {
      kind: 'booking_moved',
      title: `🔁 Boeking verplaatst — ${route.name}`,
      body: `${formatNotificationDate(result.previous.date)} ${result.previous.slot} → ${formatNotificationDate(date)} ${slot} · ${result.booking.name}${addonSummary}`,
      url: `/admin/#/bookings/${params.id}`,
      booking_id: params.id,
    });
  }
  await audit(env, request, 'booking.reschedule', 'booking', params.id, {
    from: result.previous, to: { date, slot }, noop: !!result.noop,
  });
  return json({ booking: result.booking });
}

const MAX_CANCEL_MESSAGE_LENGTH = 2000;

/**
 * POST /admin/api/bookings/:id/cancel — body { message? }. Cancels a
 * confirmed booking, freeing its seats (cancelled bookings never count
 * toward capacity — see every SUM guard in db.js), and emails the guest +
 * every bar. `message` is an optional free-text note the owner can attach to
 * the guest email (e.g. refund wording) — it does NOT trigger any refund by
 * itself; refunds stay a manual Stripe-dashboard action.
 */
export async function handleCancelBooking(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const { message } = body || {};
  if (message !== undefined && message !== null) {
    if (typeof message !== 'string') return errorJson('bad_request', 'message must be a string', 400);
    if (message.length > MAX_CANCEL_MESSAGE_LENGTH) {
      return errorJson('bad_request', `message must be ${MAX_CANCEL_MESSAGE_LENGTH} characters or fewer`, 400);
    }
  }

  const existing = await db.getBooking(env.DB, params.id);
  if (!existing) return errorJson('not_found', null, 404);
  const route = await db.getRoute(env.DB, existing.route_id);
  if (!route) return errorJson('route_not_found', null, 404);

  const result = await db.cancelBooking(env.DB, { id: params.id });
  if (result.not_found) return errorJson('not_found', null, 404);
  if (result.not_cancellable) return errorJson('not_cancellable', 'only confirmed bookings can be cancelled', 409);

  const trimmedMessage = message && String(message).trim() ? message : undefined;
  await sendGuestCancellationEmail(env, result.booking, route, { message: trimmedMessage });
  await notifyBarsCancellation(env, result.booking, route);
  await notifyAdmins(env, {
    kind: 'booking_cancelled',
    title: `❌ Boeking geannuleerd — ${route.name}`,
    body: `${formatNotificationDate(result.booking.date)} · ${result.booking.slot} · ${result.booking.party} gasten · ${result.booking.name}`,
    url: `/admin/#/bookings/${params.id}`,
    booking_id: params.id,
  });
  await audit(env, request, 'booking.cancel', 'booking', params.id, { message: !!trimmedMessage });
  return json({ booking: result.booking });
}

/**
 * POST /admin/api/bookings/:id/send-review (staff+, migrations/0026, BUILD
 * §20) — manual trigger for the "how was your walk?" email, for testing a
 * specific booking without waiting for the next day's cron. Uses the SAME
 * atomic claim (src/reviews.js:sendReviewRequestForBooking) the cron uses,
 * so this can't double-send a review request the cron already sent (or vice
 * versa) — only a booking that's 'confirmed' and hasn't been sent one yet
 * actually goes out.
 */
export async function handleSendReviewRequest(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const booking = await db.getBooking(env.DB, params.id);
  if (!booking) return errorJson('not_found', null, 404);
  const route = await db.getRoute(env.DB, booking.route_id);
  if (!route) return errorJson('route_not_found', null, 404);

  const result = await sendReviewRequestForBooking(env, { ...booking, route_name: route.name, city: route.city, route_id: route.id });
  if (!result.sent) return errorJson(result.reason || 'not_sent', 'could not send a review request for this booking', 409);
  await audit(env, request, 'booking.send_review', 'booking', params.id, { email: booking.email });
  return json({ ok: true });
}

// REMOVED 2026-10-14 — POST /admin/api/bookings/:id/thank-review and its
// `renderReviewThankYou` mail. Detecting a review is entirely manual (no
// Trustpilot/Google webhook reaches this system), so the flow required the
// owner to spot a review, match it to a guest by hand and press a button —
// busywork she asked to be rid of rather than a feature. The
// `bookings.review_thanked_at` column stays (migrations/0031 is already
// applied remotely; dropping a column is riskier than leaving an unused
// one) and is now never written. The automatic post-walk review REQUEST
// (handleSendReview above, src/reviews.js) is unaffected and still runs.

// ---------------------------------------------------------------------------
// Production hardening (2026-07): dashboard-readable observability for the
// error_log (item #5), admin_audit (item #8), and failed_email (item #12)
// tables, plus an on-demand health-check endpoint (item #6) so the owner can
// see current status without waiting for the next cron tick or a crash
// alert email. All session-guarded like every other /admin/api/* route.
// ---------------------------------------------------------------------------

export async function handleAuditLog(request, env) {
  const entries = await db.listAdminAudit(env.DB, 200);
  return json({ entries });
}

export async function handleErrorLog(request, env) {
  const errors = await db.listRecentErrors(env.DB, 100);
  const count24h = await db.countErrorsSince(env.DB, sqliteMinutesAgo(24 * 60));
  return json({ count_24h: count24h, errors });
}

export async function handleFailedEmails(request, env) {
  const emails = await db.listRecentFailedEmails(env.DB, 100);
  return json({ emails });
}

/** GET /admin/api/email-log?email=x&days=3 — what the mail service (Brevo)
 * itself recorded for one recipient: every transactional mail with its
 * subject and its delivery events (sent / delivered / opened / bounced).
 * Read-only; this is the proof that a mail really went out, as opposed to
 * failed-emails, which only lists the ones that did NOT. */
export async function handleEmailLog(request, env) {
  const url = new URL(request.url);
  const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return errorJson('bad_request', 'email required', 400);
  const days = Math.min(30, Math.max(1, parseInt(url.searchParams.get('days') || '3', 10) || 3));
  const qs = new URLSearchParams({ email, days: String(days), limit: '100', sort: 'desc' });
  const res = await fetch(`https://api.brevo.com/v3/smtp/statistics/events?${qs}`, {
    headers: { 'api-key': env.BREVO_API_KEY, accept: 'application/json' },
  });
  if (!res.ok) return errorJson('brevo_error', `${res.status} ${(await res.text()).slice(0, 200)}`, 502);
  const data = await res.json();
  const events = (data.events || []).map((e) => ({
    date: e.date, event: e.event, subject: e.subject, message_id: e.messageId, reason: e.reason || undefined,
  }));
  return json({ email, days, events });
}

export async function handleHealthCheck(request, env) {
  const result = await runHealthCheck(env);
  return json(result, result.ok ? 200 : 503);
}

// ---------------------------------------------------------------------------
// Gift cards (migrations/0018/0019) — dashboard visibility + owner "void".
// Balances themselves only ever change via src/db.js:redeemGiftCard (the
// atomic guarded UPDATE called from the Stripe webhook) — nothing here ever
// edits balance_cents directly.
// ---------------------------------------------------------------------------

export async function handleListGiftCards(request, env) {
  const gift_cards = await db.listGiftCards(env.DB);
  return json({ gift_cards });
}

// ---------------------------------------------------------------------------
// Contact + group-booking inquiries (migrations/0021, audit item 9)
// ---------------------------------------------------------------------------

/** GET /admin/api/inquiries — session-guarded like every /admin/api/* route
 * (index.js). Read-only list for now; the admin UI to mark one read/replied
 * is a follow-up (SETUP.md notes this as the next step). */
export async function handleListInquiries(request, env) {
  const inquiries = await db.listInquiries(env.DB);
  return json({ inquiries });
}

// ---------------------------------------------------------------------------
// Waiting list by hand (17 Nov 2026). Guests who ask by WhatsApp, phone or
// mail to be told when a closed walk reopens are added here by the team, so
// the dashboard holds the ONE complete list (website-form sign-ups land in
// the same table by themselves). Deliberately sends NOTHING: no mail to the
// guest (they were already answered personally), no owner mail, no push.
// A waitlist row is an `inquiries` row whose message starts with
// "[<City> waitlist]" — the same marker the website form writes.
// ---------------------------------------------------------------------------
const WAITLIST_MAX = { name: 120, email: 200, phone: 40, city: 40, date: 80, note: 1000 };

/** POST /admin/api/waitlist (staff+). Email is optional; a phone number
 * alone is enough. */
export async function handleAddWaitlistEntry(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const str = (v, max) => stripHtmlTags(typeof v === 'string' ? v : '', max).trim();
  const name = str(body && body.name, WAITLIST_MAX.name) || 'Name unknown';
  const email = str(body && body.email, WAITLIST_MAX.email).toLowerCase();
  const phone = str(body && body.phone, WAITLIST_MAX.phone);
  const city = str(body && body.city, WAITLIST_MAX.city);
  const date = str(body && body.date, WAITLIST_MAX.date);
  const note = str(body && body.note, WAITLIST_MAX.note);
  if (!city || /[\[\]]/.test(city)) return errorJson('bad_request', 'choose a city', 400);
  if (!email && !phone) return errorJson('bad_request', 'fill in a phone number or an email address, so we can reach this guest', 400);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return errorJson('bad_request', 'that email address does not look right', 400);
  let partySize = null;
  if (body && body.party_size != null && body.party_size !== '') {
    partySize = Number(body.party_size);
    if (!Number.isInteger(partySize) || partySize < 1 || partySize > 200) {
      return errorJson('bad_request', 'guests must be a whole number', 400);
    }
  }
  const session = request.adminSession;
  const actor = session && session.email ? session.email : 'token';
  const inquiry = await db.createInquiry(env.DB, {
    id: `inq_${crypto.randomUUID()}`,
    kind: 'contact',
    name,
    email, // '' when the guest only gave a phone number (the column is NOT NULL)
    phone: phone || null,
    city,
    date: date || null,
    party_size: partySize,
    message: `[${city} waitlist]\n\nAdded by hand (${actor})${note ? '\n' + note : ''}`,
    locale: body && body.locale === 'en' ? 'en' : 'nl',
  });
  await audit(env, request, 'waitlist.add', 'inquiry', inquiry.id, { city, by_hand: true });
  return json({ inquiry }, 201);
}

/** POST /admin/api/inquiries/:id/status (staff+) — body `{ status }`. Used
 * by the waiting list to tick someone off once they have been told. */
export async function handleSetInquiryStatus(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const status = body && body.status;
  if (!['new', 'read', 'replied', 'closed'].includes(status)) return errorJson('bad_request', 'unknown status', 400);
  const existing = await db.getInquiry(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'not found', 404);
  const inquiry = await db.updateInquiryStatus(env.DB, params.id, status);
  await audit(env, request, 'inquiry.status', 'inquiry', params.id, { status });
  return json({ inquiry });
}

/** DELETE /admin/api/inquiries/:id (staff+) — ONLY for waiting-list rows
 * (a mistake, or a guest who no longer wants to be on it). Ordinary contact
 * and group messages are never deleted from here. */
export async function handleDeleteWaitlistEntry(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getInquiry(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'not found', 404);
  if (!/^\[.{2,40} waitlist\]/i.test(String(existing.message || ''))) {
    return errorJson('bad_request', 'only waiting-list entries can be removed here', 400);
  }
  await db.deleteInquiry(env.DB, params.id);
  await audit(env, request, 'waitlist.remove', 'inquiry', params.id, { city: existing.city });
  return json({ ok: true });
}

/** POST /admin/api/gift-cards/:code/void — owner cancels an active card (e.g.
 * a refunded purchase). Already-depleted/void cards are left untouched. */
export async function handleVoidGiftCard(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const ok = await db.voidGiftCard(env.DB, params.code);
  if (!ok) return errorJson('not_found', 'no active gift card with that code', 404);
  await audit(env, request, 'gift_card.void', 'gift_card', params.code, null);
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Newsletter subscribers (migrations/0024, BUILD §17) — Brevo contact model
// setup, the Stripe welcome-code bootstrap, admin list/CSV, and the Wix
// import. Session-guarded like every other /admin/api/* route.
// ---------------------------------------------------------------------------

/**
 * POST /admin/api/brevo/setup — idempotently ensures the folder, list, and
 * every custom contact attribute the subscriber plumbing needs exist in
 * Brevo (BUILD item #1). Safe to call repeatedly: each ensure* helper
 * (src/brevo.js) checks for an existing match by name before creating
 * anything. The resulting list id is stored in `settings` (BREVO_LIST_ID_SETTING_KEY)
 * so every later contact upsert/unsubscribe (src/subscribers.js) knows which
 * list to add to/remove from without re-querying Brevo each time.
 */
export async function handleBrevoSetup(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);

  let folder, list;
  try {
    folder = await ensureContactFolder(env, BREVO_FOLDER_NAME);
    list = await ensureContactList(env, BREVO_LIST_NAME, folder.id);
    await db.setSetting(env.DB, BREVO_LIST_ID_SETTING_KEY, String(list.id));
  } catch (err) {
    return errorJson('brevo_error', String(err && err.message ? err.message : err), 502);
  }

  const attributes = [];
  for (const attr of BREVO_CONTACT_ATTRIBUTES) {
    try {
      attributes.push(await ensureContactAttribute(env, attr.name, attr.type));
    } catch (err) {
      attributes.push({ name: attr.name, type: attr.type, created: false, error: String(err && err.message ? err.message : err) });
    }
  }

  await audit(env, request, 'brevo.setup', null, null, {
    folder, list, attributes_created: attributes.filter((a) => a.created).length,
  });
  return json({ folder, list, attributes });
}

/**
 * POST /admin/api/brevo/push-reference-templates (owner only, BUILD §19's
 * Brevo reference-copy pass) — renders every transactional email this
 * codebase can send (src/emails.js:buildReferenceTemplateSet, realistic
 * sample data) and idempotently creates/updates one INACTIVE
 * "[REFERENCE] ..." template per email in the Brevo account, via
 * brevo.js:upsertTransactionalTemplate (lookup-by-name, PUT if it already
 * exists, POST if not). Purely a reviewable COPY inside Brevo's own UI —
 * editing a pushed template there changes nothing about what WOGO actually
 * sends (every real send still goes through sendTransactional's owned-HTML
 * path, never a Brevo template id). Safe to re-run any time; re-running
 * after an emails.js copy change updates the existing reference templates
 * in place rather than piling up duplicates.
 *
 * A per-template Brevo failure is collected and reported rather than
 * aborting the whole run — one bad template (a transient Brevo error, a
 * rate limit) shouldn't block the other 20 from being pushed.
 */
export async function handleBrevoPushReferenceTemplates(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);

  const templates = buildReferenceTemplateSet();
  const results = [];
  for (const tpl of templates) {
    try {
      const result = await upsertTransactionalTemplate(env, {
        templateName: tpl.name,
        subject: tpl.subject,
        sender: EMAIL_SENDER,
        htmlContent: tpl.html,
        isActive: false,
      });
      results.push({ name: tpl.name, id: result.id, created: result.created });
    } catch (err) {
      results.push({ name: tpl.name, error: String(err && err.message ? err.message : err) });
    }
  }

  const pushed = results.filter((r) => !r.error).length;
  const failed = results.filter((r) => r.error).length;
  await audit(env, request, 'brevo.push_reference_templates', null, null, { pushed, failed });
  return json({ pushed, failed, templates: results });
}

/**
 * POST /admin/api/brevo/upsert-template (staff: the newsletter maker at
 * /admin/newsletter uses it) — body
 * { name, subject, html }: saves ONE marketing/newsletter template into the
 * Brevo account by exact name (update if it exists, create if not), so
 * newsletter HTML built outside this codebase can be placed in Brevo
 * without a second API key. Saves a template only — never sends anything.
 */
export async function handleBrevoUpsertTemplate(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const name = String((body && body.name) || '').trim();
  const subject = String((body && body.subject) || '').trim();
  const html = String((body && body.html) || '');
  if (!name || !subject || !html) return errorJson('bad_request', 'name, subject and html are required', 400);
  if (name.startsWith('[REFERENCE]') || /MASTER/.test(name)) return errorJson('bad_request', 'That name is reserved. Pick another name.', 400);
  if (html.length > 400000) return errorJson('bad_request', 'html is too large', 400);
  try {
    const result = await upsertTransactionalTemplate(env, {
      templateName: name, subject, sender: EMAIL_SENDER, htmlContent: html, isActive: true,
    });
    await audit(env, request, 'brevo.upsert_template', null, null, { name, id: result.id, created: result.created });
    return json({ name, id: result.id, created: result.created });
  } catch (err) {
    return errorJson('upstream_error', String(err && err.message ? err.message : err), 502);
  }
}

/** POST /admin/api/stripe/promo-code — body { code, active }: switch one
 * existing Stripe promotion code on or off. Owner only. */
/** GET /admin/api/stripe/payouts (owner) — read-only: when Stripe pays out. */
export async function handleStripePayouts(request, env) {
  return json(await getPayoutOverview(env));
}

export async function handleSetPromoCodeActive(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const code = body && typeof body.code === 'string' ? body.code.trim() : '';
  if (!code || typeof body.active !== 'boolean') return errorJson('bad_request', 'code and active are required', 400);
  try {
    const result = await setPromotionCodeActive(env, code, body.active);
    await audit(env, request, 'stripe.promo_code_active', null, null, result);
    return json(result);
  } catch (err) {
    return errorJson('stripe_error', String(err && err.message ? err.message : err), 502);
  }
}

/**
 * POST /admin/api/stripe/ensure-welcome-code — idempotently creates the
 * WELCOME10 Stripe Promotion Code (10% off, see src/stripe.js's doc comment
 * on the "once per customer" approximation it actually applies). Stripe's own
 * error body is surfaced on failure rather than a generic message, so the
 * owner can see exactly why Stripe rejected the create.
 */
export async function handleEnsureWelcomeCode(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.STRIPE_SECRET_KEY) return errorJson('bad_request', 'STRIPE_SECRET_KEY is not configured', 400);
  try {
    const result = await ensureWelcomePromotionCode(env, WELCOME_CODE, WELCOME_DISCOUNT_PERCENT);
    await audit(env, request, 'stripe.ensure_welcome_code', null, null, { created: result.created, code: result.code });
    return json(result);
  } catch (err) {
    return errorJson('stripe_error', String(err && err.message ? err.message : err), 502);
  }
}

function parseSubscriberFilters(url) {
  const p = url.searchParams;
  return {
    status: p.get('status') || undefined,
    source: p.get('source') || undefined,
    locale: p.get('locale') || undefined,
    q: p.get('q') || undefined,
    limit: p.get('limit') ? Number(p.get('limit')) : undefined,
    offset: p.get('offset') ? Number(p.get('offset')) : undefined,
  };
}

/** GET /admin/api/subscribers?status=&source=&locale=&q=&page= — list +
 * counts by status/source/locale for the dashboard's Subscribers tab. `page`
 * (1-based, optional) is a convenience over raw limit/offset: page N with the
 * request's own `limit` (default 200) maps to offset = (N-1)*limit. */
export async function handleListSubscribers(request, env) {
  const url = new URL(request.url);
  const filters = parseSubscriberFilters(url);
  const page = url.searchParams.get('page') ? Math.max(1, Number(url.searchParams.get('page'))) : 1;
  const limit = filters.limit || 200;
  filters.limit = limit;
  filters.offset = (page - 1) * limit;

  const subscribers = await db.listSubscribers(env.DB, filters);
  const total = await db.countSubscribersFiltered(env.DB, filters);
  const by_status = await db.countSubscribersByStatus(env.DB);
  const by_source = await db.countSubscribersBySource(env.DB);
  const by_locale = await db.countSubscribersByLocale(env.DB);
  return json({ subscribers, total, page, limit, counts: { by_status, by_source, by_locale } });
}

const SUBSCRIBER_CSV_COLUMNS = ['id', 'email', 'first_name', 'locale', 'city', 'source', 'status', 'created_at', 'confirmed_at', 'unsubscribed_at'];

export async function handleSubscribersCsv(request, env) {
  const url = new URL(request.url);
  const filters = parseSubscriberFilters(url);
  filters.limit = 10000;
  filters.offset = 0;
  const subscribers = await db.listSubscribers(env.DB, filters);
  const csv = toCsv(subscribers, SUBSCRIBER_CSV_COLUMNS);
  const today = new Date().toISOString().slice(0, 10);
  await audit(env, request, 'subscribers.export_csv', null, null, { rows: subscribers.length, filters });
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="wogo-subscribers-${today}.csv"`,
    },
  });
}

const MAX_IMPORT_ROWS = 2000;

/**
 * POST /admin/api/subscribers/import — body: a JSON array (max 2000) of
 * { email, first_name?, locale?, city?, consented_at? } (BUILD item #5).
 * `consented_at` is accepted for the owner's own record-keeping but not
 * persisted on the subscriber row today (the row's own created_at/confirmed_at
 * already mark "when WOGO's system first knew about this consent" — adding a
 * separate historical-consent-date column is a natural follow-up if Maroussia
 * wants the ORIGINAL Wix consent date preserved distinctly; flagged in
 * SETUP.md rather than silently dropped). Every row lands as a CONFIRMED,
 * source='wix_import' subscriber — see src/subscribers.js:importSubscribers
 * for the chunked Brevo upsert + per-row retry-on-failure behaviour.
 */
export async function handleImportSubscribers(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  if (!Array.isArray(body) || body.length === 0) {
    return errorJson('bad_request', 'body must be a non-empty JSON array of {email, first_name?, locale?, city?}', 400);
  }
  if (body.length > MAX_IMPORT_ROWS) {
    return errorJson('bad_request', `max ${MAX_IMPORT_ROWS} rows per call`, 400);
  }
  for (const row of body) {
    if (!row || typeof row.email !== 'string' || !EMAIL_RE.test(row.email)) {
      return errorJson('bad_request', `invalid or missing email in one row: ${row && row.email}`, 400);
    }
    if (row.first_name !== undefined && row.first_name !== null && (typeof row.first_name !== 'string' || row.first_name.length > SUBSCRIBE_NAME_MAX_LENGTH)) {
      return errorJson('bad_request', `invalid first_name for ${row.email}`, 400);
    }
    if (row.city !== undefined && row.city !== null && (typeof row.city !== 'string' || row.city.length > SUBSCRIBE_CITY_MAX_LENGTH)) {
      return errorJson('bad_request', `invalid city for ${row.email}`, 400);
    }
  }

  const result = await importSubscribers(env, body);
  await audit(env, request, 'subscribers.import', null, null, {
    rows: body.length, imported: result.imported, updated: result.updated,
    queued_for_retry: result.queued_for_retry, errors: result.errors.length,
  });
  return json(result, 201);
}

/** GET /admin/api/subscribers/sync-queue — dashboard visibility into the
 * Brevo retry queue (BUILD item #7), same shape as GET /admin/api/failed-emails. */
export async function handleBrevoSyncQueue(request, env) {
  const items = await db.listRecentBrevoSyncItems(env.DB, 100);
  return json({ items });
}

// ---------------------------------------------------------------------------
// Analytics (migrations/0025's idx_bookings_created, BUILD §19, viewer+).
// SPEC.md §19 documents the full response shape for a future reader (e.g. a
// skill that pulls the weekly KPI set into Maroussia's Notion tracker).
// ---------------------------------------------------------------------------

/** `from`/`to` both 'YYYY-MM-DD', from <= to, range capped at
 * ANALYTICS_MAX_RANGE_DAYS. Returns `null` on anything invalid. */
function parseAnalyticsRange(url) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!from || !to || !DATE_RE.test(from) || !DATE_RE.test(to) || from > to) return null;
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (!(days > 0) || days > ANALYTICS_MAX_RANGE_DAYS) return null;
  return { from, to };
}

const LEGACY_SALES_CUTOFF = '2026-11-01';
const SITE_VISIT_COUNTER_FIRST_PARTIAL_DAY = '2026-11-23';
const ANALYTICS_GROUPS = new Set(['day', 'week', 'month']);

/** ?channel=wix|web on any analytics endpoint narrows the numbers to
 * bookings copied from Wix, or to bookings made in this system. */
function analyticsChannel(request) {
  const c = new URL(request.url).searchParams.get('channel');
  return c === 'wix' || c === 'web' ? c : null;
}

/**
 * GET /admin/api/analytics?from&to&group=day|week|month (viewer+). Two
 * independent lenses on the SAME [from,to] window (owner requirement: "by
 * booking DATE (walk date) and also by created_at (sale date)"):
 *   - `series_by_booking_date` / every `by_*` breakdown / `totals` — built
 *     from bookings whose WALK date falls in the range ("business that
 *     happened in this period").
 *   - `series_by_sale_date` — built from bookings whose CREATED_AT falls in
 *     the range ("bookings sold in this period"); deliberately does NOT get
 *     its own by-route/by-city/etc. breakdowns (see logic.js:buildBookingAnalytics's
 *     doc comment — one well-tested function, called twice, the second
 *     call's extra breakdowns are just unused rather than duplicated as a
 *     second function).
 * `cancellations`/`inquiries_by_kind`/`subscribers.new_confirmed`/gift-card
 * sold+redeemed are period-bound the same [from,to] window (sale-side dates
 * where no walk-date concept applies — see each db.js function's doc
 * comment for exactly which date column). `gift_cards.outstanding_balance_cents`
 * and `top_upcoming_days` are deliberately NOT period-bound — they're "right
 * now" / "what's coming" snapshots, not "what happened in this window".
 */
export async function handleAnalytics(request, env) {
  const url = new URL(request.url);
  const range = parseAnalyticsRange(url);
  if (!range) {
    return errorJson('bad_request', `from and to (YYYY-MM-DD, from <= to, max ${ANALYTICS_MAX_RANGE_DAYS} days) are required`, 400);
  }
  const groupParam = url.searchParams.get('group');
  const group = ANALYTICS_GROUPS.has(groupParam) ? groupParam : 'day';
  // The chosen days are Dutch days; the database clock is UTC.
  const saleFrom = businessTimeToUtc(`${range.from} 00:00:00`);
  const saleTo = businessTimeToUtc(`${range.to} 23:59:59`);

  const [walkRows, saleRowsUtc, cancelled, upcoming, giftSales, giftRedeemedCents, giftOutstandingCents, inquiries, newSubs, subsByStatus] = await Promise.all([
    db.listBookingsForAnalyticsByWalkDate(env.DB, range.from, range.to, analyticsChannel(request)),
    db.listBookingsForAnalyticsBySaleDate(env.DB, saleFrom, saleTo, analyticsChannel(request)),
    db.countCancelledBookingsByWalkDate(env.DB, range.from, range.to),
    db.listUpcomingGuestsByDate(env.DB, nowSqlite().slice(0, 10), 10),
    db.giftCardSalesSummary(env.DB, saleFrom, saleTo),
    db.giftCardRedemptionsSummary(env.DB, saleFrom, saleTo),
    db.giftCardOutstandingBalance(env.DB),
    db.countInquiriesByKind(env.DB, saleFrom, saleTo),
    db.countNewConfirmedSubscribers(env.DB, saleFrom, saleTo),
    db.countSubscribersByStatus(env.DB),
  ]);

  const saleRows = saleRowsUtc.map((r) => ({ ...r, created_at: utcToBusinessTime(r.created_at) }));
  const walkAnalytics = buildBookingAnalytics(walkRows, { group, dateField: 'date' });
  const saleAnalytics = buildBookingAnalytics(saleRows, { group, dateField: 'created_at' });
  const confirmedTotalRow = subsByStatus.find((r) => r.status === 'confirmed');

  return json({
    from: range.from,
    to: range.to,
    group,
    series_by_booking_date: walkAnalytics.series,
    series_by_sale_date: saleAnalytics.series,
    by_route: walkAnalytics.by_route,
    by_city: walkAnalytics.by_city,
    by_weekday: walkAnalytics.by_weekday,
    by_slot: walkAnalytics.by_slot,
    by_source: walkAnalytics.by_source,
    by_locale: walkAnalytics.by_locale,
    discount_usage: walkAnalytics.discount_usage,
    totals: walkAnalytics.totals,
    // Everything BOOKED in this period (whenever the walk itself is) — what
    // the Sales screen leads with. `totals` above counts walks TAKING PLACE
    // in the period, which is a different question.
    sales: {
      totals: saleAnalytics.totals,
      by_route: saleAnalytics.by_route,
      by_city: saleAnalytics.by_city,
      by_source: saleAnalytics.by_source,
      discount_usage: saleAnalytics.discount_usage,
    },
    cancellations: { count: cancelled.n, guests: cancelled.guests },
    gift_cards: {
      sold_count: giftSales.sold_count,
      sold_value_cents: giftSales.sold_value_cents,
      redeemed_value_cents: giftRedeemedCents,
      outstanding_balance_cents: giftOutstandingCents,
    },
    inquiries_by_kind: inquiries,
    subscribers: { new_confirmed: newSubs, total_confirmed: confirmedTotalRow ? confirmedTotalRow.n : 0 },
    top_upcoming_days: upcoming,
  });
}

/**
 * GET /admin/api/analytics/addons?from=&to= (viewer+, migrations/0033) —
 * the Analytics → Sales add-on breakdown: per add-on, units sold, guest
 * revenue, bar cost, WOGO margin, and take-rate (the share of CONFIRMED
 * bookings on that add-on's route, in the same window, that included it at
 * least once) — the number the owner will use to decide whether a
 * packaged ticket is worth building later. Same `from`/`to` range
 * contract (YYYY-MM-DD, from <= to, max ANALYTICS_MAX_RANGE_DAYS days) as
 * every other /admin/api/analytics/* endpoint, judged by WALK date like
 * the main handleAnalytics above (not sale date) — take-rate only makes
 * sense against bookings for walks in this window, not sales made in it.
 */
export async function handleAnalyticsAddons(request, env) {
  const url = new URL(request.url);
  const range = parseAnalyticsRange(url);
  if (!range) {
    return errorJson('bad_request', `from and to (YYYY-MM-DD, from <= to, max ${ANALYTICS_MAX_RANGE_DAYS} days) are required`, 400);
  }
  const addons = await db.listAddonSalesAnalytics(env.DB, range.from, range.to);
  return json({ from: range.from, to: range.to, addons });
}

/**
 * GET /admin/api/analytics/kpi (viewer+) — the compact weekly set the
 * owner's Monday Notion tracker needs (a future skill can read this
 * verbatim). "Last 7 days vs previous 7" is judged by SALE date
 * (created_at) — a rolling sales-velocity read ("how much did we sell this
 * week"), matching new_subscribers/gift_cards_sold which are naturally dated
 * by when they happened, not by some future walk date. `next_14_days_by_city`
 * is the separate forward-looking WALK-date lens (guests already booked to
 * walk in the next 14 days, per city) for "what's coming up operationally".
 *
 * Response shape:
 * {
 *   last_7_days:     { bookings, guests, revenue_cents, avg_order_value_cents, new_subscribers, gift_cards_sold },
 *   previous_7_days: { same shape },
 *   next_14_days_by_city: [{city, guests}]
 * }
 */
export async function handleAnalyticsKpi(request, env) {
  const today = businessToday();
  const last7From = addDaysToDateStr(today, -6);
  const prev7To = addDaysToDateStr(today, -7);
  const prev7From = addDaysToDateStr(today, -13);
  const next14To = addDaysToDateStr(today, 14);

  async function windowKpi(fromDate, toDate) {
    const fromDt = businessTimeToUtc(`${fromDate} 00:00:00`);
    const toDt = businessTimeToUtc(`${toDate} 23:59:59`);
    const [rows, newSubs, giftSales] = await Promise.all([
      db.listBookingsForAnalyticsBySaleDate(env.DB, fromDt, toDt, analyticsChannel(request)),
      db.countNewConfirmedSubscribers(env.DB, fromDt, toDt),
      db.giftCardSalesSummary(env.DB, fromDt, toDt),
    ]);
    const a = buildBookingAnalytics(rows, { group: 'day', dateField: 'created_at' });
    // Revenue = bookings + gift cards sold on this site, the same as the
    // Highlights tab (owner, 24 Nov 2026: the two tabs must agree).
    const revenue = a.totals.revenue_cents + (giftSales.sold_value_cents || 0);
    const orders = a.totals.bookings + (giftSales.sold_count || 0);
    const avgOrder = orders > 0 ? Math.round(revenue / orders) : 0;
    return {
      bookings: a.totals.bookings,
      guests: a.totals.guests,
      revenue_cents: revenue,
      avg_order_value_cents: avgOrder,
      new_subscribers: newSubs,
      gift_cards_sold: giftSales.sold_count,
    };
  }

  const [last7, previous7, byCity] = await Promise.all([
    windowKpi(last7From, today),
    windowKpi(prev7From, prev7To),
    db.listUpcomingGuestsByCity(env.DB, today, next14To),
  ]);

  return json({
    last_7_days: last7,
    previous_7_days: previous7,
    next_14_days_by_city: byCity,
  });
}

// ---------------------------------------------------------------------------
// GA4 traffic (BUILD §19's "Traffic" sub-page, viewer+). Config-gated — see
// src/ga4.js's doc comment: with GA4_SERVICE_ACCOUNT_JSON/GA4_PROPERTY_ID
// unset, this always returns {configured:false} and the dashboard shows a
// "connect Google Analytics" card instead of an error.
//
// Cached in `settings` (the same generic k/v table alerts.js already reuses
// as a clock) for GA4_CACHE_TTL_SECONDS (1h) PER [from,to] pair — GA4's Data
// API free tier has a real daily quota, and an owner tabbing between date
// ranges a few times a session should never risk hitting it. `settings` has
// no TTL of its own, so the cached value carries its own timestamp and this
// function compares that itself.
// ---------------------------------------------------------------------------

function ga4CacheKey(from, to) {
  return `ga4_traffic:${from}:${to}`;
}

export async function handleAnalyticsTraffic(request, env) {
  const url = new URL(request.url);
  const range = parseAnalyticsRange(url);
  if (!range) {
    return errorJson('bad_request', `from and to (YYYY-MM-DD, from <= to, max ${ANALYTICS_MAX_RANGE_DAYS} days) are required`, 400);
  }
  if (!isGa4Configured(env)) return json({ configured: false });

  const cacheKey = ga4CacheKey(range.from, range.to);
  try {
    const cachedRaw = await db.getSetting(env.DB, cacheKey);
    if (cachedRaw) {
      const cached = JSON.parse(cachedRaw);
      const ageSeconds = Math.floor(Date.now() / 1000) - cached.ts;
      if (ageSeconds >= 0 && ageSeconds < GA4_CACHE_TTL_SECONDS) return json(cached.data);
    }
  } catch (err) {
    console.error('ga4_cache_read_failed', err); // fall through to a fresh fetch
  }

  const data = await getTrafficSummary(env, range.from, range.to);
  if (data.configured) {
    try {
      await db.setSetting(env.DB, cacheKey, JSON.stringify({ ts: Math.floor(Date.now() / 1000), data }));
    } catch (err) {
      console.error('ga4_cache_write_failed', err); // the response is still correct, just not cached
    }
  }
  return json(data);
}

/** Shared settings-table cache wrapper for every GA4-backed endpoint below —
 * same read-then-maybe-fetch-then-maybe-write shape as handleAnalyticsTraffic
 * above, factored out so Realtime/Highlights/Behavior/Marketing don't each
 * hand-roll the same try/catch-and-fall-through. `fetcher()` is only called
 * on a cache miss/expiry/read-failure; its result is cached only when
 * `.configured` is true (an unconfigured response is cheap enough — and
 * changes rarely enough on its own — that caching it would just risk
 * serving a stale "not configured" after the owner DOES connect GA4).
 */
async function cachedGa4(env, cacheKey, ttlSeconds, fetcher) {
  try {
    const cachedRaw = await db.getSetting(env.DB, cacheKey);
    if (cachedRaw) {
      const cached = JSON.parse(cachedRaw);
      const ageSeconds = Math.floor(Date.now() / 1000) - cached.ts;
      if (ageSeconds >= 0 && ageSeconds < ttlSeconds) return cached.data;
    }
  } catch (err) {
    console.error('ga4_cache_read_failed', err); // fall through to a fresh fetch
  }
  const data = await fetcher();
  if (data.configured) {
    try {
      await db.setSetting(env.DB, cacheKey, JSON.stringify({ ts: Math.floor(Date.now() / 1000), data }));
    } catch (err) {
      console.error('ga4_cache_write_failed', err); // the response is still correct, just not cached
    }
  }
  return data;
}

// ---------------------------------------------------------------------------
// Highlights (BUILD §19.4's "Highlights" page, viewer+): the Wix-style "Key
// stats" grid (current + previous period in one call so the dashboard
// computes deltas/sparklines client-side) and "Track your sales" (top
// selling items, sales by source, top paying customers) — the three
// explicitly-not-built-yet modules from the earlier Analytics pass.
// ---------------------------------------------------------------------------

/** Same length immediately preceding [from, to] — e.g. [2026-02-08,
 * 2026-02-21] (14 days) -> previous = [2026-01-25, 2026-02-07]. Used for
 * EVERY %-vs-previous-period comparison on this page (sales totals, traffic
 * totals, top-selling-items/sales-by-source deltas) so "previous period"
 * means the same thing everywhere on Highlights. */
function previousPeriod(from, to) {
  // Month-to-date (starts on the 1st, ends in the same month): compare with
  // the SAME days of the month before, like Wix did — "how far was I on this
  // day last month" (owner, 23 Nov 2026).
  if (from.slice(8) === '01' && from.slice(0, 7) === to.slice(0, 7)) {
    const lastOfPrev = addDaysToDateStr(from, -1);
    const prevMonth = lastOfPrev.slice(0, 7);
    const day = to.slice(8) > lastOfPrev.slice(8) ? lastOfPrev.slice(8) : to.slice(8);
    return { previousFrom: `${prevMonth}-01`, previousTo: `${prevMonth}-${day}` };
  }
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  const previousTo = addDaysToDateStr(from, -1);
  const previousFrom = addDaysToDateStr(previousTo, -(days - 1));
  return { previousFrom, previousTo };
}

/** Zero-fills a GA4 daily-metrics array (GA4 simply omits a day with zero
 * sessions) against the full [from, to] window, so it lines up index-for-
 * index with logic.js:buildHighlightsSales' already-zero-filled D1 series
 * for a sparkline. */
function zeroFillTrafficDaily(rows, from, to) {
  const byDate = new Map((rows || []).map((r) => [r.date, r]));
  const out = [];
  // `d <= to` is a defensive bound, not load-bearing today (every caller
  // already validates from <= to via parseAnalyticsRange/previousPeriod) —
  // without it, a future bad range would spin this loop until the Worker's
  // CPU-time limit kills the request instead of just returning wrong data.
  for (let d = from; d <= to; d = addDaysToDateStr(d, 1)) {
    out.push(byDate.get(d) || { date: d, sessions: 0, page_views: 0, unique_visitors: 0 });
    if (d === to) break;
  }
  return out;
}

export async function handleAnalyticsHighlights(request, env) {
  const url = new URL(request.url);
  const range = parseAnalyticsRange(url);
  if (!range) {
    return errorJson('bad_request', `from and to (YYYY-MM-DD, from <= to, max ${ANALYTICS_MAX_RANGE_DAYS} days) are required`, 400);
  }
  const { previousFrom, previousTo } = previousPeriod(range.from, range.to);

  // Highlights is deliberately SALE-date throughout (logic.js:
  // buildHighlightsSales' doc comment) — matching §19.2's KPI endpoint and
  // the fact that utm_source/GA4 sessions are both naturally dated by when
  // the visit/purchase happened, not by some future walk date.
  // The chosen days are Dutch days; the database clock is UTC (same as
  // handleAnalytics) — otherwise a sale just after midnight lands on the day before.
  const curFrom = businessTimeToUtc(`${range.from} 00:00:00`), curTo = businessTimeToUtc(`${range.to} 23:59:59`);
  const prevFrom = businessTimeToUtc(`${previousFrom} 00:00:00`), prevTo = businessTimeToUtc(`${previousTo} 23:59:59`);
  const toLocal = (rows) => rows.map((r) => ({ ...r, created_at: utcToBusinessTime(r.created_at) }));
  const [currentRowsUtc, previousRowsUtc, trafficRaw] = await Promise.all([
    db.listBookingsForAnalyticsBySaleDate(env.DB, curFrom, curTo, analyticsChannel(request)),
    db.listBookingsForAnalyticsBySaleDate(env.DB, prevFrom, prevTo, analyticsChannel(request)),
    isGa4Configured(env)
      ? cachedGa4(
          env,
          `ga4_highlights:${range.from}:${range.to}`,
          GA4_CACHE_TTL_SECONDS,
          () => getHighlightsTraffic(env, range.from, range.to, previousFrom, previousTo)
        )
      : Promise.resolve({ configured: false }),
  ]);

  const currentRows = toLocal(currentRowsUtc), previousRows = toLocal(previousRowsUtc);
  const sales = buildHighlightsSales(currentRows, range.from, range.to, { dateField: 'created_at' });
  const previousSales = buildHighlightsSales(previousRows, previousFrom, previousTo, { dateField: 'created_at' });
  // Gift cards sold count as revenue + orders (owner, 23 Nov 2026) — only on
  // the unfiltered view, since a gift card has no booking channel.
  // Own site-visit counter replaces GA4 traffic on days it has data.
  const [giftNowUtc, giftPrevUtc, ownNow, ownPrev] = await Promise.all([
    analyticsChannel(request) ? [] : db.listGiftCardSalesBySaleDate(env.DB, curFrom, curTo),
    analyticsChannel(request) ? [] : db.listGiftCardSalesBySaleDate(env.DB, prevFrom, prevTo),
    db.listSiteVisitDays(env.DB, range.from, range.to),
    db.listSiteVisitDays(env.DB, previousFrom, previousTo),
  ]);
  const giftNow = toLocal(giftNowUtc), giftPrev = toLocal(giftPrevUtc);
  addGiftCardSalesToHighlights(sales, giftNow);
  addGiftCardSalesToHighlights(previousSales, giftPrev);
  // Days before 1 Nov 2026: the old Wix site's own daily sales (see
  // logic.js:overlayLegacySales). Only on the unfiltered view.
  if (!analyticsChannel(request) && (range.from < LEGACY_SALES_CUTOFF || previousFrom < LEGACY_SALES_CUTOFF)) {
    let legacy = null;
    try { legacy = JSON.parse((await db.getSetting(env.DB, 'legacy_daily_sales')) || 'null'); } catch { legacy = null; }
    overlayLegacySales(sales, legacy, LEGACY_SALES_CUTOFF);
    overlayLegacySales(previousSales, legacy, LEGACY_SALES_CUTOFF);
  }

  // Top selling items / sales by source: match current <-> previous rows by
  // key and attach a %-delta — a route/source with no previous-period rows
  // at all still appears (computePctDelta(cur, 0) -> null, "new").
  const previousByRoute = new Map(previousSales.by_route.map((r) => [r.route_id, r]));
  const topSellingItems = sales.by_route.map((r) => ({
    route_id: r.route_id,
    route_name: r.route_name,
    city: r.city,
    poster_url: posterUrlFor({ id: r.route_id }),
    revenue_cents: r.revenue_cents,
    guests: r.guests,
    orders: r.orders,
    pct_delta: computePctDelta(r.revenue_cents, previousByRoute.has(r.route_id) ? previousByRoute.get(r.route_id).revenue_cents : 0),
  }));

  const previousBySource = new Map(previousSales.by_source.map((r) => [r.source, r]));
  const salesBySource = sales.by_source.map((r) => ({
    source: r.source,
    revenue_cents: r.revenue_cents,
    orders: r.orders,
    pct_delta: computePctDelta(r.revenue_cents, previousBySource.has(r.source) ? previousBySource.get(r.source).revenue_cents : 0),
  }));

  const traffic = trafficRaw.configured
    ? {
        configured: true,
        daily: zeroFillTrafficDaily(trafficRaw.daily, range.from, range.to),
        previous_daily: zeroFillTrafficDaily(trafficRaw.previous_daily, previousFrom, previousTo),
        totals: trafficRaw.totals,
        previous_totals: trafficRaw.previous_totals,
      }
    : { configured: false };
  const hasOwn = Object.keys(ownNow).length > 0 || Object.keys(ownPrev).length > 0;
  let trafficOut = traffic;
  if (hasOwn) {
    const baseNow = traffic.configured ? traffic.daily : zeroFillTrafficDaily([], range.from, range.to);
    const basePrev = traffic.configured ? traffic.previous_daily : zeroFillTrafficDaily([], previousFrom, previousTo);
    const cur = overlaySiteVisitTraffic(baseNow, ownNow);
    const prev = overlaySiteVisitTraffic(basePrev, ownPrev);
    trafficOut = { ...traffic, configured: true, daily: cur.daily, previous_daily: prev.daily, totals: cur.totals, previous_totals: prev.totals, own_counter: true };
  }
  // Honest-numbers flags for the dashboard. The site's own visit counter
  // (every visitor) started on the evening of 23 Nov 2026; before that only
  // Google Analytics' cookie-accepters were counted. `complete` = every day of
  // the chosen period is a FULL own-counter day; `comparable` = the previous
  // period is too, so a %-change compares like with like.
  if (trafficOut.configured) {
    const fullOwn = (own, from, to) => {
      for (let d = from; d <= to; d = addDaysToDateStr(d, 1)) { if (d <= SITE_VISIT_COUNTER_FIRST_PARTIAL_DAY || !own[d]) return false; }
      return true;
    };
    const complete = fullOwn(ownNow, range.from, range.to);
    trafficOut = { ...trafficOut, complete, comparable: complete && fullOwn(ownPrev, previousFrom, previousTo), counter_started: '2026-11-23 18:30' };
  }

  return json({
    from: range.from,
    to: range.to,
    previous_from: previousFrom,
    previous_to: previousTo,
    sales: { daily: sales.daily, totals: sales.totals, legacy: !!sales.legacy },
    previous_sales: { daily: previousSales.daily, totals: previousSales.totals, legacy: !!previousSales.legacy },
    traffic: trafficOut,
    top_selling_items: topSellingItems,
    sales_by_source: salesBySource,
    top_paying_customers: sales.top_customers,
  });
}

// ---------------------------------------------------------------------------
// Real-time (BUILD §19.4's "Real-time" page, viewer+) — GA4 only, config-
// gated like Traffic. Cached 30s (REALTIME_CACHE_TTL_SECONDS) — the
// dashboard itself auto-refreshes every 60s while the page is open, so this
// floor just stops a burst of near-simultaneous tabs/reloads from each
// re-hitting GA4.
// ---------------------------------------------------------------------------

export async function handleAnalyticsRealtime(request, env) {
  if (!isGa4Configured(env)) return json({ configured: false });
  const data = await cachedGa4(env, 'ga4_realtime', REALTIME_CACHE_TTL_SECONDS, () => getRealtimeSummary(env));
  return json(data);
}

// ---------------------------------------------------------------------------
// Behavior (BUILD §19.4's "Behavior" page, viewer+) — GA4 top pages/
// engagement/funnel/events, plus page-views-per-city (logic.js:pageViewsByCity
// over the same top-pages rows GA4 already returned — no extra report).
// ---------------------------------------------------------------------------

export async function handleAnalyticsBehavior(request, env) {
  const url = new URL(request.url);
  const range = parseAnalyticsRange(url);
  if (!range) {
    return errorJson('bad_request', `from and to (YYYY-MM-DD, from <= to, max ${ANALYTICS_MAX_RANGE_DAYS} days) are required`, 400);
  }
  if (!isGa4Configured(env)) return json({ configured: false });

  const data = await cachedGa4(
    env,
    `ga4_behavior:${range.from}:${range.to}`,
    GA4_CACHE_TTL_SECONDS,
    () => getBehaviorSummary(env, range.from, range.to)
  );
  if (!data.configured) return json(data);
  return json({ ...data, by_city: pageViewsByCity(data.by_page) });
}

// ---------------------------------------------------------------------------
// Marketing (BUILD §19.4's "Marketing" page, viewer+) — GA4 sessions/
// purchases/revenue by source×medium and by campaign (top 15), PLUS D1:
// subscriber growth in-period + lifetime totals by source, discount-code
// usage in-period, and gift cards sold/redeemed in-period.
// ---------------------------------------------------------------------------

/** Zero-fills db.js:subscribersGrowthByDay's sparse rows against [from,to] —
 * same reasoning as zeroFillTrafficDaily above, just for the subscribers
 * growth chart instead of GA4 traffic. */
function zeroFillSubscriberGrowth(rows, from, to) {
  const byDate = new Map((rows || []).map((r) => [r.date, r.n]));
  const out = [];
  for (let d = from; d <= to; d = addDaysToDateStr(d, 1)) {
    out.push({ date: d, new_subscribers: byDate.get(d) || 0 });
    if (d === to) break;
  }
  return out;
}

export async function handleAnalyticsMarketing(request, env) {
  const url = new URL(request.url);
  const range = parseAnalyticsRange(url);
  if (!range) {
    return errorJson('bad_request', `from and to (YYYY-MM-DD, from <= to, max ${ANALYTICS_MAX_RANGE_DAYS} days) are required`, 400);
  }
  const fromDt = `${range.from} 00:00:00`;
  const toDt = `${range.to} 23:59:59`;

  const [walkRows, subscriberGrowth, subscribersBySource, giftSales, giftRedeemedCents, traffic] = await Promise.all([
    db.listBookingsForAnalyticsByWalkDate(env.DB, range.from, range.to, analyticsChannel(request)),
    db.subscribersGrowthByDay(env.DB, fromDt, toDt),
    db.countSubscribersBySource(env.DB),
    db.giftCardSalesSummary(env.DB, fromDt, toDt),
    db.giftCardRedemptionsSummary(env.DB, fromDt, toDt),
    isGa4Configured(env)
      ? cachedGa4(env, `ga4_marketing:${range.from}:${range.to}`, GA4_CACHE_TTL_SECONDS, () => getMarketingTraffic(env, range.from, range.to))
      : Promise.resolve({ configured: false }),
  ]);

  const walkAnalytics = buildBookingAnalytics(walkRows, { group: 'day', dateField: 'date' });

  return json({
    from: range.from,
    to: range.to,
    traffic,
    subscribers: {
      growth: zeroFillSubscriberGrowth(subscriberGrowth, range.from, range.to),
      by_source: subscribersBySource,
    },
    discount_usage: walkAnalytics.discount_usage,
    gift_cards: { sold_count: giftSales.sold_count, sold_value_cents: giftSales.sold_value_cents, redeemed_value_cents: giftRedeemedCents },
  });
}

// ---------------------------------------------------------------------------
// Blog (migrations/0030_blog_posts.sql, BUILD §21) — a non-technical
// teammate writes/previews/publishes blog posts without touching code. D1
// is the editable source of truth; the committed blog/<slug>/index.html,
// blog/index.html and (post-launch) sitemap.xml entries are a BUILD OUTPUT
// regenerated in full on every publish/unpublish via the GitHub Contents
// API (src/github.js) — never hand-edited, never read back into D1.
//
// Roles diverge from this table's usual "owner = structure change" reading,
// on purpose, matching BUILD §21's own spec:
//   viewer  — list/get/preview (preview never mutates anything — it renders
//             either the stored row or a POST body's draft fields, commits
//             nothing)
//   staff+  — create/edit/publish/unpublish/upload-asset (day-to-day
//             content ops, same tier as manual booking / date overrides)
//   owner   — delete, AND the one-off import script's "seed as already-
//             published" create path (a bulk write that bypasses the normal
//             publish-commit flow entirely — see handleCreateBlogPost)
// ---------------------------------------------------------------------------

/** Decorates a post row with `cover_url` — the absolute URL the dashboard's
 * editor/list view can drop straight into an `<img src>`, computed with the
 * SAME `assetUrl()` the renderer itself uses, so the admin preview thumbnail
 * and the eventual live page always agree on where the image lives.
 * `null` when the post has no cover yet (list/editor render a placeholder). */
function withCoverUrl(post) {
  if (!post) return post;
  return { ...post, cover_url: post.cover_image_path ? blogAssetUrl(post.cover_image_path) : null };
}

export async function handleListBlogPosts(request, env) {
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  if (status && status !== 'draft' && status !== 'published') {
    return errorJson('bad_request', "status must be 'draft' or 'published'", 400);
  }
  const [posts, counts] = await Promise.all([
    db.listBlogPosts(env.DB, status ? { status } : {}),
    db.countBlogPostsByStatus(env.DB),
  ]);
  const schedule = await blogScheduleMap(env);
  return json({ posts: posts.map(withCoverUrl).map((x) => ({ ...x, scheduled_at: schedule[x.id] || null })), counts });
}

/** GET /admin/api/blog-views?days=30 (viewer) — how often each article was
 * opened, from Google Analytics. Counts the English page, the Dutch page and
 * the article's old Wix address together. Only visitors who accepted
 * analytics cookies are in these numbers. */
export async function handleBlogViews(request, env) {
  const daysParam = Number(new URL(request.url).searchParams.get('days'));
  const days = [7, 30, 90].includes(daysParam) ? daysParam : 30;
  const to = businessToday();
  const from = addDaysToDateStr(to, -(days - 1));
  const [ga, posts, counted] = await Promise.all([getBlogPageViews(env, from, to), db.listBlogPosts(env.DB, {}), db.listBlogViewCounts(env.DB)]);
  const bySlug = {};
  const slugOfPath = {};
  for (const p of posts) {
    // `total` = every visit ever: the count carried over from Wix plus our
    // own counter since 18 Nov 2026. `views`/`visitors` = Google Analytics for
    // the chosen days (cookie-accepting visitors only).
    const c = counted[p.slug] || { views: 0, wix: 0 };
    bySlug[p.slug] = { views: 0, visitors: 0, total: c.wix + c.views, wix: c.wix, since_move: c.views };
    slugOfPath[`/blog/${p.slug}`] = p.slug;
    slugOfPath[`/nl/blog/${p.slug}`] = p.slug;
    if (p.old_wix_slug) {
      try {
        const old = decodeURIComponent(new URL(p.old_wix_slug).pathname).replace(/\/+$/, '').toLowerCase();
        slugOfPath[old] = p.slug;
      } catch { /* not a URL: ignore */ }
    }
  }
  let overview = 0;
  for (const row of ga.rows || []) {
    let path = String(row.path || '');
    try { path = decodeURIComponent(path); } catch { /* keep as is */ }
    path = path.replace(/\/+$/, '').toLowerCase();
    if (path === '/blog' || path === '/nl/blog') { overview += row.views; continue; }
    const slug = slugOfPath[path];
    if (!slug) continue;
    bySlug[slug].views += row.views;
    // Visitors of the English and Dutch page are added up; someone who read
    // both counts twice. Good enough for "which articles are read".
    bySlug[slug].visitors += row.visitors;
  }
  return json({ configured: !!ga.configured, error: ga.error || null, from, to, days, by_slug: bySlug, blog_overview_views: overview });
}

export async function handleGetBlogPost(request, env, params) {
  const post = await db.getBlogPost(env.DB, params.id);
  if (!post) return errorJson('not_found', 'post not found', 404);
  const scheduledAt = post.status === 'published' ? null : await db.getSetting(env.DB, BLOG_SCHEDULE_PREFIX + post.id);
  // Bodies are re-sanitised on the way out too (older rows predate sanitizer fixes).
  const clean = { ...post, body_en: post.body_en ? sanitizeBlogHtml(post.body_en) : post.body_en, body_nl: post.body_nl ? sanitizeBlogHtml(post.body_nl) : post.body_nl };
  return json({ post: { ...withCoverUrl(clean), scheduled_at: scheduledAt || null } });
}

/**
 * Validates + normalizes the blog_posts fields a create/update/preview body
 * can carry. `requireCore` (create only) demands title_en + category;
 * everything else is optional on every call, so a PUT only touching one
 * field never has to resend the whole post. Plain-English messages
 * throughout (BUILD §21's own requirement) — this is the ONE place that
 * decides them, so create/update/preview can never disagree on wording.
 * Returns `{ ok: true, fields }` (only the KEYS actually present in `body`
 * are in `fields`, so callers can tell "omitted" from "cleared to empty"
 * — matches db.js:updateBlogPost's own "only patch what's present" shape)
 * or `{ ok: false, message }`.
 */
function validateBlogFields(body, { requireCore } = {}) {
  const b = body || {};
  const fields = {};

  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);

  if (requireCore || has('title_en')) {
    const titleEn = typeof b.title_en === 'string' ? b.title_en.trim() : '';
    if (!titleEn) return { ok: false, message: 'please give the post a title' };
    if (titleEn.length > BLOG_TITLE_MAX_LENGTH) {
      return { ok: false, message: `the title must be at most ${BLOG_TITLE_MAX_LENGTH} characters` };
    }
    fields.title_en = titleEn;
  }
  if (has('title_nl')) {
    const v = typeof b.title_nl === 'string' ? b.title_nl.trim() : '';
    if (v.length > BLOG_TITLE_MAX_LENGTH) return { ok: false, message: `the Dutch title must be at most ${BLOG_TITLE_MAX_LENGTH} characters` };
    fields.title_nl = v || null;
  }

  if (requireCore || has('category')) {
    const catCheck = validateBlogCategory(b.category, BLOG_CATEGORIES);
    if (!catCheck.ok) return { ok: false, message: catCheck.message };
    fields.category = catCheck.category;
  }

  for (const [key, max, label] of [
    ['excerpt_en', BLOG_EXCERPT_MAX_LENGTH, 'the excerpt'],
    ['excerpt_nl', BLOG_EXCERPT_MAX_LENGTH, 'the Dutch excerpt'],
    ['seo_title_en', BLOG_SEO_TITLE_MAX_LENGTH, 'the SEO title'],
    ['seo_title_nl', BLOG_SEO_TITLE_MAX_LENGTH, 'the Dutch SEO title'],
    ['seo_description_en', BLOG_SEO_DESCRIPTION_MAX_LENGTH, 'the SEO description'],
    ['seo_description_nl', BLOG_SEO_DESCRIPTION_MAX_LENGTH, 'the Dutch SEO description'],
    ['cover_alt_en', BLOG_ALT_MAX_LENGTH, 'the cover photo description'],
    ['cover_alt_nl', BLOG_ALT_MAX_LENGTH, 'the Dutch cover photo description'],
  ]) {
    if (!has(key)) continue;
    const plain = stripHtmlTags(b[key], max);
    if (String(b[key] ?? '').trim().length > max) {
      return { ok: false, message: `${label} must be at most ${max} characters` };
    }
    fields[key] = plain || null;
  }

  for (const key of ['body_en', 'body_nl']) {
    if (!has(key)) continue;
    const raw = typeof b[key] === 'string' ? b[key] : '';
    if (raw.length > BLOG_BODY_MAX_LENGTH) {
      return { ok: false, message: `the ${key === 'body_en' ? 'English' : 'Dutch'} post body is too long` };
    }
    // Re-sanitize on EVERY write — never trust what the client sent, and
    // never trust what's already stored either (same "sanitize at the
    // write edge, always" posture as validateNotes elsewhere in this file).
    fields[key] = sanitizeBlogHtml(raw) || null;
  }

  if (has('read_minutes')) {
    const n = Number(b.read_minutes);
    if (!Number.isInteger(n) || n < 1 || n > 120) {
      return { ok: false, message: 'read time must be a whole number of minutes between 1 and 120' };
    }
    fields.read_minutes = n;
  }

  // Normally set by POST /admin/api/blog/:id/assets' own follow-up PUT (the
  // dashboard's cover-upload flow — see admin.js) rather than typed by hand,
  // but the one-off import script (BUILD §21.5) also sets this directly for
  // the 8 pre-existing posts' already-live cover photos. A plain repo-
  // relative path check — no `..` traversal, reasonable length — not a
  // real filesystem check (GitHub's own API is the real existence check,
  // at publish time).
  if (has('cover_image_path')) {
    const v = b.cover_image_path;
    if (v !== null && (typeof v !== 'string' || !v || v.includes('..') || v.length > 300)) {
      return { ok: false, message: 'cover photo path is invalid' };
    }
    fields.cover_image_path = v || null;
  }

  return { ok: true, fields };
}

/**
 * POST /admin/api/blog (staff+ normally). Creates a new draft. The ONE
 * exception — `status: 'published'` + `last_published_commit` in the body —
 * seeds a post that is ALREADY live on the site (the one-off import script,
 * backend/scripts/import_blog_posts.mjs, for the 8 pre-existing hand-built
 * posts): no GitHub commit happens on this path, it only writes D1 metadata
 * for content that's already sitting on disk. That bypasses every one of
 * the normal publish-time checks (cover photo present, etc.), so it is
 * gated to OWNER ONLY, on top of this route's normal staff+ minimum.
 */
export async function handleCreateBlogPost(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }

  const slugCheck = validateBlogSlug(body && body.slug);
  if (!slugCheck.ok) return errorJson('bad_request', slugCheck.message, 400);
  const existing = await db.getBlogPostBySlug(env.DB, slugCheck.slug);
  if (existing) return errorJson('slug_taken', 'that URL is already used by another post', 409);

  const fieldsCheck = validateBlogFields(body, { requireCore: true });
  if (!fieldsCheck.ok) return errorJson('bad_request', fieldsCheck.message, 400);

  const wantsPublishedSeed = body && body.status === 'published';
  const session = request.adminSession;
  if (wantsPublishedSeed && !(session && session.role === 'owner')) {
    return errorJson('forbidden', 'only an owner can import a post as already published', 403);
  }

  const id = `blogpost_${crypto.randomUUID()}`;
  const actor = session && session.email ? session.email : 'token';
  const post = await db.createBlogPost(env.DB, {
    id,
    slug: slugCheck.slug,
    ...fieldsCheck.fields,
    status: wantsPublishedSeed ? 'published' : 'draft',
    published_at: wantsPublishedSeed ? (body.published_at || nowSqlite()) : null,
    last_published_commit: wantsPublishedSeed ? (body.last_published_commit || null) : null,
    old_wix_slug: wantsPublishedSeed ? (body.old_wix_slug || null) : null,
    created_by: actor,
  });

  await audit(env, request, 'blog.create', 'blog_post', id, { slug: slugCheck.slug, seeded_published: !!wantsPublishedSeed });
  return json({ post: withCoverUrl(post) }, 201);
}

/**
 * PUT /admin/api/blog/:id (staff+) — the dashboard's "Save draft" action
 * (also used for any edit to an already-published post, which does NOT
 * republish it — the teammate must click Publish again for a change to go
 * live; this just updates the editable D1 row). `slug` is accepted only
 * while the post has never been published (no `last_published_commit` and
 * `status !== 'published'`) — editable until first publish, immutable
 * after, per BUILD §21's own rule (renaming would break any link already
 * out in the world).
 */
export async function handleUpdateBlogPost(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }

  const patch = {};
  if (Object.prototype.hasOwnProperty.call(body || {}, 'slug')) {
    const everPublished = existing.status === 'published' || !!existing.last_published_commit;
    if (everPublished) {
      return errorJson(
        'slug_immutable',
        'the URL can no longer be changed — this post has already been published and changing it would break the link',
        400
      );
    }
    const slugCheck = validateBlogSlug(body.slug);
    if (!slugCheck.ok) return errorJson('bad_request', slugCheck.message, 400);
    if (slugCheck.slug !== existing.slug) {
      const clash = await db.getBlogPostBySlug(env.DB, slugCheck.slug);
      if (clash) return errorJson('slug_taken', 'that URL is already used by another post', 409);
    }
    patch.slug = slugCheck.slug;
  }

  const fieldsCheck = validateBlogFields(body, { requireCore: false });
  if (!fieldsCheck.ok) return errorJson('bad_request', fieldsCheck.message, 400);
  Object.assign(patch, fieldsCheck.fields);

  const session = request.adminSession;
  patch.updated_by = session && session.email ? session.email : 'token';

  const post = await db.updateBlogPost(env.DB, params.id, patch);
  await audit(env, request, 'blog.update', 'blog_post', params.id, { fields: Object.keys(patch) });
  return json({ post: withCoverUrl(post) });
}

/**
 * DELETE /admin/api/blog/:id (owner only). A PUBLISHED post must be
 * unpublished first — deleting its D1 row out from under a live committed
 * file would leave the site serving a page the dashboard no longer knows
 * about. Deleting never removes any already-committed image from GitHub
 * (an orphaned upload is harmless; see SETUP.md).
 */
export async function handleDeleteBlogPost(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);
  if (existing.status === 'published') {
    return errorJson('bad_request', 'unpublish this post before deleting it', 400);
  }
  // blog_assets.post_id is a real foreign key (migrations/0030) — must go
  // first, or deleting a post that ever had an image uploaded fails the
  // constraint on real D1 (the test sqlite adapter runs with foreign_keys
  // OFF, which is why this only ever surfaces against the live database).
  await db.deleteSetting(env.DB, BLOG_SCHEDULE_PREFIX + params.id);
  await db.deleteBlogAssetsForPost(env.DB, params.id);
  await db.deleteBlogPost(env.DB, params.id);
  await audit(env, request, 'blog.delete', 'blog_post', params.id, { slug: existing.slug });
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// "Publish later" (17 Nov 2026). A planned post is one row in the generic
// settings table — key `blog_schedule:<post id>`, value the UTC moment — so
// no database change was needed. The 5-minute timer (src/index.js) calls
// publishDueBlogPosts(), which runs the exact same publish as the button.
// ---------------------------------------------------------------------------
const BLOG_SCHEDULE_PREFIX = 'blog_schedule:';
const BLOG_SCHEDULE_GIVE_UP_MS = 6 * 3600 * 1000; // stop retrying a failing post after 6h

async function blogScheduleMap(env) {
  const rows = await db.listSettingsByPrefix(env.DB, BLOG_SCHEDULE_PREFIX);
  const map = {};
  for (const r of rows || []) map[r.k.slice(BLOG_SCHEDULE_PREFIX.length)] = r.v;
  return map;
}

/** POST /admin/api/blog/:id/schedule (staff+) — body `{ publish_at }` (ISO
 * date-time). The post must already be complete enough to publish, so a
 * planned post can't silently fail later for a missing photo. */
export async function handleScheduleBlogPost(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);
  if (existing.status === 'published') return errorJson('bad_request', 'this post is already live', 400);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const when = Date.parse(body && body.publish_at);
  if (!Number.isFinite(when)) return errorJson('bad_request', 'choose a date and time', 400);
  if (when < Date.now() + 60 * 1000) return errorJson('bad_request', 'choose a moment in the future', 400);
  if (when > Date.now() + 366 * 24 * 3600 * 1000) return errorJson('bad_request', 'choose a moment within one year', 400);
  const readyCheck = checkPublishReady(existing);
  if (!readyCheck.ok) return errorJson('not_ready', readyCheck.message, 400);
  const iso = new Date(when).toISOString();
  await db.setSetting(env.DB, BLOG_SCHEDULE_PREFIX + params.id, iso);
  await audit(env, request, 'blog.schedule', 'blog_post', params.id, { slug: existing.slug, publish_at: iso });
  return json({ post: { ...withCoverUrl(existing), scheduled_at: iso } });
}

/** DELETE /admin/api/blog/:id/schedule (staff+) — back to a plain draft. */
export async function handleUnscheduleBlogPost(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);
  await db.deleteSetting(env.DB, BLOG_SCHEDULE_PREFIX + params.id);
  await audit(env, request, 'blog.unschedule', 'blog_post', params.id, { slug: existing.slug });
  return json({ post: { ...withCoverUrl(existing), scheduled_at: null } });
}

/** Called by the 5-minute timer: publishes every planned post whose moment
 * has come. Returns a small report (used by the tests). A post that fails
 * stays planned and is retried on the next tick, for at most 6 hours. */
export async function publishDueBlogPosts(env, now = Date.now()) {
  const report = { published: [], failed: [], dropped: [] };
  const map = await blogScheduleMap(env);
  for (const [id, iso] of Object.entries(map)) {
    const due = Date.parse(iso);
    if (!Number.isFinite(due)) { await db.deleteSetting(env.DB, BLOG_SCHEDULE_PREFIX + id); report.dropped.push(id); continue; }
    if (due > now) continue;
    const post = await db.getBlogPost(env.DB, id);
    if (!post || post.status === 'published') { await db.deleteSetting(env.DB, BLOG_SCHEDULE_PREFIX + id); report.dropped.push(id); continue; }
    let ok = false;
    try {
      const req = new Request('https://internal.invalid/admin/api/blog/' + id + '/publish', {
        method: 'POST',
        headers: { 'X-Requested-With': 'wogo-admin', 'Content-Type': 'application/json' },
        body: '{}',
      });
      req.adminSession = { role: 'owner', email: 'planned publish' };
      const res = await handlePublishBlogPost(req, env, { id });
      ok = res.status === 200;
      if (!ok) console.error('blog_scheduled_publish_failed', id, res.status, await res.text());
    } catch (err) {
      console.error('blog_scheduled_publish_failed', id, String(err && err.message ? err.message : err));
    }
    if (ok) { report.published.push(id); continue; } // handlePublishBlogPost cleared the row
    if (now - due > BLOG_SCHEDULE_GIVE_UP_MS) { await db.deleteSetting(env.DB, BLOG_SCHEDULE_PREFIX + id); report.dropped.push(id); }
    else report.failed.push(id);
  }
  return report;
}

/**
 * Publish-readiness check (BUILD §21.2) — separate from validateBlogFields
 * above because these rules apply only at the moment of going live, never
 * while saving a draft in progress. `post` here is the fields AFTER any
 * pending patch has been merged in (handlePublishBlogPost merges first).
 */
function checkPublishReady(post) {
  if (!post.title_en || !post.title_en.trim()) return { ok: false, message: 'add a title before publishing' };
  if (!post.category) return { ok: false, message: 'choose a category before publishing' };
  if (!post.body_en || !post.body_en.trim()) return { ok: false, message: 'the post needs some body text before publishing' };
  if (!post.cover_image_path) return { ok: false, message: 'upload a cover photo before publishing' };
  if (!post.cover_alt_en || !post.cover_alt_en.trim()) {
    return { ok: false, message: 'describe the cover photo (alt text) before publishing' };
  }
  return { ok: true };
}

const NO_DUTCH_PAGE_NOTICE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
  '<body style="font-family:system-ui,sans-serif;max-width:34em;margin:3em auto;padding:0 1em;line-height:1.5;color:#201611">' +
  '<h2>There is no Dutch page for this post yet</h2>' +
  '<p>A post only gets a Dutch page on the website when it has Dutch text. Fill in the Dutch text (body, and ideally title and summary) and this preview will show the page exactly as it will go live under <code>/nl/blog/</code>.</p>' +
  '<p>Until then only the English page is published, and nothing Dutch is listed in the Dutch blog.</p></body></html>';

/**
 * POST /admin/api/blog/:id/preview (viewer+ — read-only, renders but never
 * commits or writes anything). Body: `{ lang: 'en'|'nl', overrides?: {...} }`
 * — `overrides` lets the editor preview UNSAVED changes (any of the same
 * fields PUT accepts) without a save round-trip first. Returns
 * `{ html }` — the dashboard assigns this straight to an `<iframe>`'s
 * `.srcdoc` (see security_headers.js's ADMIN_HTML_CSP doc comment for why
 * that iframe's images still load).
 */
export async function handlePreviewBlogPost(request, env, params) {
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const lang = body && body.lang === 'nl' ? 'nl' : 'en';

  let merged = existing;
  if (body && body.overrides) {
    const fieldsCheck = validateBlogFields(body.overrides, { requireCore: false });
    if (!fieldsCheck.ok) return errorJson('bad_request', fieldsCheck.message, 400);
    merged = { ...existing, ...fieldsCheck.fields };
  }

  let html;
  try {
    // The preview is the page as it will really be published: the Dutch one is
    // the real Dutch page (nl/blog/<slug>/), and when the post has no Dutch text
    // there will be no Dutch page at all — the preview says so instead of
    // showing English under a Dutch label.
    if (lang === 'nl') {
      html = renderPostPageNl(BLOG_POST_TEMPLATE_NL, merged, { siteNoindex: SITE_NOINDEX, preview: true });
      if (!html) html = NO_DUTCH_PAGE_NOTICE;
    } else {
      html = renderPostPage(BLOG_POST_TEMPLATE, merged, { siteNoindex: SITE_NOINDEX, preview: true });
    }
  } catch (err) {
    return errorJson('render_failed', err.message, 500);
  }
  return json({ html, lang, exists: !(lang === 'nl' && html === NO_DUTCH_PAGE_NOTICE) });
}

/** Which git branch a blog commit goes to. Only the owner may name a branch
 * (the scratch-branch rehearsal in SETUP.md); everyone else always commits to
 * the default one, whatever the request says. A name must look like a plain
 * branch name; an invalid one returns null (the caller must refuse). */
function resolveBlogBranch(request, requested) {
  const session = request.adminSession;
  if (!session || session.role !== 'owner') return GITHUB_COMMIT_BRANCH_DEFAULT;
  const name = typeof requested === 'string' ? requested.trim() : '';
  if (!name) return GITHUB_COMMIT_BRANCH_DEFAULT;
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/.test(name) || name.includes('..') || name.endsWith('/') || name.endsWith('.lock')) {
    return null; // caller answers 400; never fall back to the live branch for a mistyped scratch name
  }
  return name;
}

/** The OTHER published posts (everything the indexes and sitemap must keep listing). */
async function otherPublishedPosts(env, postId) {
  return (await db.listBlogPosts(env.DB, { status: 'published' })).filter((p) => p.id !== postId);
}

/**
 * POST /admin/api/blog/:id/publish (staff+). Body: `{ branch? }` — defaults
 * to GITHUB_COMMIT_BRANCH_DEFAULT ('main'); the scratch-branch end-to-end
 * test (SETUP.md) passes its own throwaway branch so a test run never
 * touches the live site. Renders the English page (blog/<slug>/), the Dutch
 * page (nl/blog/<slug>/, only when the post has a Dutch body), both indexes
 * and the sitemap lines, commits them as ONE git commit (src/blog_publish.js),
 * then marks the row published in D1. A re-publish that changes nothing makes
 * no commit.
 * `published_at` is set ONLY the first time (never moved by a re-publish);
 * `last_published_commit` is the commit the files went out in.
 */
export async function handlePublishBlogPost(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);

  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    body = {};
  }
  const branch = resolveBlogBranch(request, body.branch);
  if (branch === null) return errorJson('bad_request', 'invalid branch name', 400);

  const readyCheck = checkPublishReady(existing);
  if (!readyCheck.ok) return errorJson('not_ready', readyCheck.message, 400);

  const session = request.adminSession;
  const actor = session && session.email ? session.email : 'token';
  const wasFirstPublish = existing.status !== 'published' && !existing.published_at;
  const publishedAt = wasFirstPublish ? nowSqlite() : existing.published_at;

  // ONE commit for everything this publish changes (English page, Dutch page
  // when there is Dutch text, both indexes, sitemap) — see blog_publish.js.
  // Nothing is written to D1 unless the commit succeeded.
  let postResult;
  try {
    postResult = await commitBlogChange(env, {
      templates: BLOG_TEMPLATES, post: { ...existing, status: 'published', published_at: publishedAt },
      others: await otherPublishedPosts(env, params.id), mode: 'publish', siteNoindex: SITE_NOINDEX,
    }, `Publish blog post: ${existing.title_en}`, branch);
  } catch (err) {
    if (err && /^github_api_failed/.test(String(err.message))) throw err;
    return errorJson('render_failed', err.message, 500);
  }

  const patch = {
    status: 'published',
    // a re-publish that changed no file makes no commit: keep pointing at the one the page went out in
    last_published_commit: (postResult.changed ? postResult.commit_sha : existing.last_published_commit) || postResult.commit_sha,
    updated_by: actor,
  };
  if (wasFirstPublish) patch.published_at = publishedAt;
  const post = await db.updateBlogPost(env.DB, params.id, patch);

  await db.deleteSetting(env.DB, BLOG_SCHEDULE_PREFIX + params.id); // it's live now: nothing left to plan
  await audit(env, request, 'blog.publish', 'blog_post', params.id, { slug: post.slug, branch, commit: postResult.commit_sha });
  return json({ post: withCoverUrl(post), commit_sha: postResult.commit_sha });
}

/**
 * POST /admin/api/blog/:id/unpublish (staff+). Body: `{ branch? }`, same
 * default/override as publish. Removes the English AND the Dutch page of the
 * post, regenerates both indexes without it and removes its sitemap lines,
 * all in one commit. `published_at`/`last_published_commit` are left
 * as history, not cleared — the migration's own doc comment says why.
 */
export async function handleUnpublishBlogPost(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);
  if (existing.status !== 'published') {
    return errorJson('bad_request', 'this post is not currently published', 400);
  }

  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    body = {};
  }
  const branch = resolveBlogBranch(request, body.branch);
  if (branch === null) return errorJson('bad_request', 'invalid branch name', 400);

  const session = request.adminSession;
  const actor = session && session.email ? session.email : 'token';

  // One commit: both post pages go, the indexes and the sitemap are rewritten.
  await commitBlogChange(env, {
    templates: BLOG_TEMPLATES, post: existing,
    others: await otherPublishedPosts(env, params.id), mode: 'unpublish', siteNoindex: SITE_NOINDEX,
  }, `Unpublish blog post: ${existing.title_en}`, branch);

  const post = await db.updateBlogPost(env.DB, params.id, { status: 'draft', updated_by: actor });

  await audit(env, request, 'blog.unpublish', 'blog_post', params.id, { slug: post.slug, branch });
  return json({ post: withCoverUrl(post) });
}

/** Builds a collision-safe, URL-safe filename from an uploaded file's own
 * name: strip the extension, lowercase, replace anything that isn't
 * [a-z0-9-] with '-', collapse repeats, cap length, then append a short
 * random suffix (so two guests — or one teammate twice — uploading
 * "cover.jpg" never overwrite each other) and the EXTENSION THE SERVER
 * DECIDED FROM THE MIME TYPE, not whatever the original filename claimed. */
function buildAssetFilename(originalName, ext) {
  const base = String(originalName || 'image')
    .replace(/\.[a-zA-Z0-9]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'image';
  const suffix = crypto.randomUUID().slice(0, 8);
  return `${base}-${suffix}.${ext}`;
}

/**
 * POST /admin/api/blog/:id/assets (staff+, multipart/form-data) — uploads
 * ONE image (cover or in-body), committing it to GitHub IMMEDIATELY (not
 * batched with a later publish) so "Preview EN/NL" can show it right away,
 * even on a still-unpublished draft. Form fields: `file` (required), `branch`
 * (optional, same default/override as publish/unpublish — the e2e test
 * uploads its test image to the scratch branch). Returns `{ url, path, bytes }`
 * — `url` is the absolute, already-live image URL (src/blog_render.js's
 * `assetUrl()`, so the editor can paste it straight into the rich-text body
 * via its own "insert image" toolbar button without any extra lookup).
 */
export async function handleUploadBlogAsset(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getBlogPost(env.DB, params.id);
  if (!existing) return errorJson('not_found', 'post not found', 404);

  let form;
  try {
    form = await request.formData();
  } catch {
    return errorJson('bad_request', 'expected a multipart/form-data upload', 400);
  }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return errorJson('bad_request', 'no file was uploaded', 400);
  }
  const ext = BLOG_ASSET_ALLOWED_TYPES[file.type];
  if (!ext) {
    return errorJson('bad_request', 'images must be JPG, PNG or WEBP', 400);
  }
  if (file.size > BLOG_ASSET_MAX_BYTES) {
    return errorJson('bad_request', `images must be ${Math.round(BLOG_ASSET_MAX_BYTES / 1024 / 1024 * 10) / 10}MB or smaller`, 400);
  }
  const branch = resolveBlogBranch(request, form.get('branch'));
  if (branch === null) return errorJson('bad_request', 'invalid branch name', 400);

  const filename = buildAssetFilename(file.name, ext);
  const path = `blog/${existing.slug}/${filename}`;
  const bytes = new Uint8Array(await file.arrayBuffer());

  await putFile(env, path, bytes, `Upload blog image: ${path}`, { branch });

  const assetId = `blogasset_${crypto.randomUUID()}`;
  await db.insertBlogAsset(env.DB, { id: assetId, post_id: existing.id, path, bytes: file.size });

  const url = blogAssetUrl(path);
  await audit(env, request, 'blog.upload_asset', 'blog_post', existing.id, { path, bytes: file.size, branch });
  return json({ url, path, bytes: file.size }, 201);
}

// ---------------------------------------------------------------------------
// Push notifications + the in-dashboard notification feed (migrations/0032,
// the PWA/push build). Subscribing, listing a user's own devices, the
// per-kind preference toggles, and the test send are all tied to a
// PERSONAL login (`request.adminSession.uid`) — there's no admin_users row
// behind the shared emergency ADMIN_TOKEN session to own a device or a
// preference row against, so those four reject with `personal_login_required`
// rather than silently doing nothing. Reading/marking-read notifications has
// no such requirement — a token session just sees every broadcast row and
// none of the (today nonexistent, since every real trigger broadcasts)
// user-targeted ones.
// ---------------------------------------------------------------------------

function requirePersonalSession(request) {
  const session = request.adminSession;
  return session && session.uid ? session.uid : null;
}

/** POST /admin/api/push/subscribe — body { endpoint, keys:{p256dh,auth},
 * user_agent? }. Re-subscribing the SAME device (endpoint UNIQUE) updates
 * the existing row in place — see db.js:upsertPushSubscription. */
export async function handlePushSubscribe(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const uid = requirePersonalSession(request);
  if (!uid) return errorJson('personal_login_required', 'sign in with your personal email link to register a device', 400);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const endpoint = body && body.endpoint;
  const keys = (body && body.keys) || {};
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') || endpoint.length > 2000) {
    return errorJson('bad_request', 'a valid https endpoint is required', 400);
  }
  if (typeof keys.p256dh !== 'string' || !keys.p256dh || typeof keys.auth !== 'string' || !keys.auth) {
    return errorJson('bad_request', 'subscription keys are required', 400);
  }
  const userAgent = typeof body.user_agent === 'string' ? body.user_agent.slice(0, 300) : null;

  await db.upsertPushSubscription(env.DB, {
    id: `push_${crypto.randomUUID()}`, user_id: uid, endpoint, p256dh: keys.p256dh, auth: keys.auth, user_agent: userAgent,
  });
  return json({ ok: true }, 201);
}

/** POST /admin/api/push/unsubscribe — body { id }. Scoped to the caller's
 * OWN subscriptions — a device can only ever remove itself (or, from the
 * Settings device list, one of this SAME user's other devices), never
 * someone else's. */
export async function handlePushUnsubscribe(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const uid = requirePersonalSession(request);
  if (!uid) return errorJson('personal_login_required', 'sign in with your personal email link to manage devices', 400);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const id = body && body.id;
  if (typeof id !== 'string' || !id) return errorJson('bad_request', 'id is required', 400);

  const deleted = await db.deletePushSubscriptionForUserById(env.DB, uid, id);
  if (!deleted) return errorJson('not_found', null, 404);
  return json({ ok: true });
}

/** GET /admin/api/push/subscriptions — this user's own registered devices.
 * Deliberately omits `endpoint`/`p256dh`/`auth` from the response — the
 * client never needs its push credentials back, only enough to show and
 * remove a device by id. A token session (no personal login) just sees an
 * empty list — there's no user to own any devices against. */
export async function handleListPushSubscriptions(request, env) {
  const uid = requirePersonalSession(request);
  if (!uid) return json({ subscriptions: [] });
  const rows = await db.listPushSubscriptionsForUser(env.DB, uid);
  return json({
    subscriptions: rows.map((r) => ({
      id: r.id, user_agent: r.user_agent, created_at: r.created_at,
      last_success_at: r.last_success_at, last_error: r.last_error, failure_count: r.failure_count,
    })),
  });
}

/** POST /admin/api/push/test — "send me a test notification" button.
 * User-scoped (never broadcast) and bypasses every preference toggle — see
 * config.js:NOTIFICATION_KIND_PREFERENCE_GROUP (`test` has no group), so a
 * person can always verify a device still works regardless of what they've
 * turned off. */
export async function handlePushTest(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const uid = requirePersonalSession(request);
  if (!uid) return errorJson('personal_login_required', 'sign in with your personal email link to use push', 400);

  await notifyAdmins(env, {
    kind: 'test',
    title: '🔔 Test notification',
    body: 'If you can see this, push is working on this device.',
    user_id: uid,
  });
  return json({ ok: true });
}

/** GET /admin/api/notifications?unread=1 — the in-dashboard feed (Today
 * view). `read_at` is a single shared column (migrations/0032's doc
 * comment) — this is every BROADCAST notification plus any targeted
 * specifically at the caller, newest first. */
export async function handleListNotifications(request, env) {
  const url = new URL(request.url);
  const session = request.adminSession;
  const notifications = await db.listNotifications(env.DB, {
    userId: session ? session.uid : null,
    unreadOnly: url.searchParams.get('unread') === '1',
    limit: 50,
  });
  return json({ notifications });
}

/** POST /admin/api/notifications/:id/read — idempotent; 404 only if the id
 * never existed at all (marking an already-read row is a quiet 200, not an
 * error — a race between two tabs/devices marking the same row shouldn't
 * surface as a failure to either). */
export async function handleMarkNotificationRead(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const existing = await db.getNotificationById(env.DB, params.id);
  if (!existing) return errorJson('not_found', null, 404);
  await db.markNotificationRead(env.DB, params.id);
  return json({ ok: true });
}

/** GET /admin/api/notifications/pending — used by the service worker
 * (src/admin/sw.js) after a payload-less push tickle wakes it: a SAME-
 * ORIGIN authenticated fetch (the browser sends the session cookie
 * automatically) for the real content to show. Same visibility rule as
 * handleListNotifications, just always unread and capped tighter (a push
 * tickle should surface a HANDFUL of fresh things, not the full backlog —
 * that's what the Today view is for). If the session has expired, index.js
 * itself already returns 401 before this ever runs — sw.js's push handler
 * is what turns THAT into the generic "New activity in WOGO" fallback. */
export async function handleNotificationsPending(request, env) {
  const session = request.adminSession;
  const notifications = await db.listNotifications(env.DB, {
    userId: session ? session.uid : null,
    unreadOnly: true,
    limit: 5,
  });
  return json({ notifications });
}

const PUSH_PENDING_PER_10_MIN = 60;

/** POST /admin/push/pending — same answer as handleNotificationsPending,
 * but authenticated by the DEVICE instead of a login session: the service
 * worker sends its own push subscription's endpoint + auth secret (both
 * known only to that browser, this server and the push service). This is
 * what lets a phone show "New booking: Delft, 2 guests" days after the last
 * login, instead of a generic fallback or nothing. Read-only; returns the
 * same handful of unread notifications, never anything else. */
export async function handlePushPending(request, env) {
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const endpoint = body && typeof body.endpoint === 'string' ? body.endpoint : '';
  const auth = body && typeof body.auth === 'string' ? body.auth : '';
  if (!endpoint || !auth || endpoint.length > 2000) return errorJson('unauthorized', null, 401);
  // Unauthenticated by design (device secret only), so cap it per IP: a normal
  // phone calls this once per push, far below the cap.
  const pushIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  await db.recordRateEvent(env.DB, 'push_pending_ip', pushIp);
  const pushTries = await db.countRateEventsSince(env.DB, 'push_pending_ip', pushIp, sqliteMinutesAgo(10));
  if (pushTries > PUSH_PENDING_PER_10_MIN) return errorJson('rate_limited', 'too many requests', 429);
  const sub = await db.getPushSubscriptionByEndpoint(env.DB, endpoint);
  if (!sub || !sub.auth || !constantTimeEqual(String(sub.auth), auth)) return errorJson('unauthorized', null, 401);
  // A disabled (or deleted) person's old devices must stop receiving content.
  if (sub.user_id) {
    const owner = await db.getAdminUserById(env.DB, sub.user_id);
    if (!owner || owner.status !== 'active') return errorJson('unauthorized', null, 401);
  }
  const notifications = await db.listNotifications(env.DB, { userId: sub.user_id || null, unreadOnly: true, limit: 5 });
  return json({ notifications });
}

/** GET /admin/api/notification-preferences — this user's own per-kind
 * toggles (defaults to every kind ON — see config.js). A token session has
 * no user to key preferences on, so it just sees the defaults. */
export async function handleGetNotificationPreferences(request, env) {
  const session = request.adminSession;
  const preferences = await getNotificationPreferences(env, session ? session.uid : null);
  return json({ preferences });
}

/** PUT /admin/api/notification-preferences — body is a partial patch, e.g.
 * { cancellation: false } — only recognized keys are applied; anything else
 * (typo, future client/old client mismatch) is rejected outright rather
 * than silently ignored, so a client bug surfaces immediately. */
export async function handleSetNotificationPreferences(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  const uid = requirePersonalSession(request);
  if (!uid) return errorJson('personal_login_required', 'sign in with your personal email link to change notification settings', 400);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson('bad_request', 'invalid JSON', 400);
  }
  const validKeys = new Set(Object.keys(NOTIFICATION_DEFAULT_PREFERENCES));
  for (const key of Object.keys(body || {})) {
    if (!validKeys.has(key)) return errorJson('bad_request', `unknown preference: ${key}`, 400);
    if (typeof body[key] !== 'boolean') return errorJson('bad_request', `${key} must be true or false`, 400);
  }
  const preferences = await setNotificationPreferences(env, uid, body || {});
  return json({ preferences });
}

// ---------------------------------------------------------------------------
// One-off carry-over from the old Wix site (go-live, Nov 2026). All three are
// owner-only, take { items: [...] } (max 50 per call), are safe to re-run
// (an item that is already there is reported as 'skipped'), and send NO email
// of any kind: these guests and bars were already told by Wix.
// ---------------------------------------------------------------------------

const IMPORT_MAX_ITEMS = 50;

function readImportItems(body) {
  const items = body && Array.isArray(body.items) ? body.items : null;
  if (!items || items.length === 0 || items.length > IMPORT_MAX_ITEMS) return null;
  return items;
}

/** POST /admin/api/import/bookings — each item:
 * { external_id, route_id, date, slot, party, name, email, phone?, locale? }.
 * Lands as a confirmed booking with source 'wix' and id `b_wix_<external_id>`.
 * Only the real seat count is enforced (same guard as a manual booking). */
export async function handleImportBookings(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const items = readImportItems(body);
  if (!items) return errorJson('bad_request', `items must be an array of 1-${IMPORT_MAX_ITEMS}`, 400);

  const results = [];
  for (const it of items) {
    const ext = it && typeof it.external_id === 'string' ? it.external_id : '';
    try {
      if (!/^[A-Za-z0-9-]{6,64}$/.test(ext)) throw new Error('bad external_id');
      if (!it.route_id || !DATE_RE.test(it.date || '') || !/^\d{2}:\d{2}$/.test(it.slot || '')) throw new Error('bad route/date/slot');
      if (!Number.isInteger(it.party) || it.party < 1) throw new Error('bad party');
      if (!it.name || !it.email || !EMAIL_RE.test(it.email)) throw new Error('bad name/email');
      const id = `b_wix_${ext}`;
      if (await db.getBooking(env.DB, id)) { results.push({ external_id: ext, status: 'skipped' }); continue; }
      const route = await db.getRoute(env.DB, it.route_id);
      if (!route) throw new Error('route_not_found');
      const r = await db.createManualBooking(env.DB, {
        id, route_id: it.route_id, date: it.date, slot: it.slot, party: it.party,
        name: String(it.name).slice(0, 200), email: String(it.email).toLowerCase(), phone: it.phone || null,
        notes: null, locale: it.locale === 'en' ? 'en' : 'nl', marketing_opt_in: false,
        payment_status: 'paid_invoice', source: 'wix',
      });
      results.push(r.created
        ? { external_id: ext, status: 'created' }
        : { external_id: ext, status: 'failed', reason: `no seats (${r.seats_left} left)` });
    } catch (err) {
      results.push({ external_id: ext, status: 'failed', reason: String(err && err.message ? err.message : err).slice(0, 200) });
    }
  }
  const created = results.filter((r) => r.status === 'created').length;
  await audit(env, request, 'import.bookings', null, null, { created, total: results.length });
  return json({ created, results });
}

/** POST /admin/api/import/gift-cards — each item:
 * { code, initial_cents, balance_cents, buyer_name?, buyer_email?,
 *   recipient_name?, recipient_email?, message?, created_at? }. */
export async function handleImportGiftCards(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const items = readImportItems(body);
  if (!items) return errorJson('bad_request', `items must be an array of 1-${IMPORT_MAX_ITEMS}`, 400);

  const results = [];
  for (const it of items) {
    const code = it && typeof it.code === 'string' ? it.code.trim().toUpperCase() : '';
    try {
      if (!/^[A-Z0-9-]{4,40}$/.test(code)) throw new Error('bad code');
      if (!Number.isInteger(it.initial_cents) || !Number.isInteger(it.balance_cents)) throw new Error('bad amounts');
      if (it.balance_cents <= 0 || it.balance_cents > it.initial_cents) throw new Error('balance out of range');
      const r = await db.importGiftCard(env.DB, { ...it, code });
      results.push({ code: code.slice(-4), status: r.created ? 'created' : 'skipped' });
    } catch (err) {
      results.push({ code: code.slice(-4), status: 'failed', reason: String(err && err.message ? err.message : err).slice(0, 200) });
    }
  }
  const created = results.filter((r) => r.status === 'created').length;
  await audit(env, request, 'import.gift_cards', null, null, { created, total: results.length });
  return json({ created, results });
}

/** POST /admin/api/import/promo-codes — each item:
 * { code, percent_off | amount_off_cents, max_redemptions?, expires_at?, name? }.
 * Creates them in whichever Stripe mode (test/live) the Worker's key is in. */
export async function handleImportPromoCodes(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.STRIPE_SECRET_KEY) return errorJson('bad_request', 'STRIPE_SECRET_KEY is not configured', 400);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const items = readImportItems(body);
  if (!items || items.length > 15) return errorJson('bad_request', 'items must be an array of 1-15', 400);

  const results = [];
  for (const it of items) {
    const code = it && typeof it.code === 'string' ? it.code.trim() : '';
    try {
      if (!/^[A-Za-z0-9_-]{3,60}$/.test(code)) throw new Error('bad code');
      const pct = Number(it.percent_off) || 0;
      const amt = Number.isInteger(it.amount_off_cents) ? it.amount_off_cents : 0;
      if (!(pct > 0 && pct <= 100) && !(amt > 0)) throw new Error('needs percent_off or amount_off_cents');
      const r = await ensureImportedPromotionCode(env, {
        code, percent_off: pct > 0 ? pct : 0, amount_off_cents: amt,
        max_redemptions: Number.isInteger(it.max_redemptions) && it.max_redemptions > 0 ? it.max_redemptions : 0,
        expires_at: Number.isInteger(it.expires_at) ? it.expires_at : 0,
        name: it.name,
        first_time_only: it.first_time_only === true,
        source: typeof it.source === 'string' ? it.source.slice(0, 40) : undefined,
      });
      results.push({ code, status: r.created ? 'created' : 'skipped' });
    } catch (err) {
      results.push({ code, status: 'failed', reason: String(err && err.message ? err.message : err).slice(0, 300) });
    }
  }
  const created = results.filter((r) => r.status === 'created').length;
  await audit(env, request, 'import.promo_codes', null, null, { created, total: results.length, live: String(env.STRIPE_SECRET_KEY).startsWith('sk_live') });
  return json({ created, live: String(env.STRIPE_SECRET_KEY).startsWith('sk_live'), results });
}

// ---------------------------------------------------------------------------
// CAMPAIGNS (owner only, 20 Nov 2026) — send or schedule a newsletter from the
// dashboard (page: GET /admin/campaigns). A campaign = a saved Brevo template
// + an audience (everyone / Dutch / English confirmed subscribers) + a time.
// For a language audience we build a fresh Brevo list for that one campaign
// from D1's confirmed subscribers, so it never includes unsubscribed people.
// Nothing here sends without an explicit `confirm: true` from the page.
// ---------------------------------------------------------------------------

const CAMPAIGN_AUDIENCES = { all: null, nl: 'nl', en: 'en' };

function campaignTemplateUsable(t) {
  return t && t.isActive && !String(t.name || '').startsWith('[REFERENCE]') && !/MASTER/.test(String(t.name || ''));
}

/** Brevo requires {{ unsubscribe }} in campaign HTML; a test mail has no
 * campaign context, so swap the placeholders for working links there. */
function htmlForTest(html) {
  return String(html || '')
    .replace(/\{\{\s*unsubscribe\s*\}\}/g, 'https://www.wogococktailwalk.com/')
    .replace(/\{\{\s*mirror\s*\}\}/g, 'https://www.wogococktailwalk.com/');
}

/** GET /admin/api/campaigns — templates to choose from, audience sizes, and
 * the latest campaigns with their status. */
export async function handleListCampaigns(request, env) {
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);
  try {
    const [templates, campaigns, all, nl, en] = await Promise.all([
      listContactTemplates(env),
      listEmailCampaigns(env),
      db.listConfirmedSubscriberEmails(env.DB, null),
      db.listConfirmedSubscriberEmails(env.DB, 'nl'),
      db.listConfirmedSubscriberEmails(env.DB, 'en'),
    ]);
    return json({
      templates: templates.filter(campaignTemplateUsable)
        .sort((a, b) => String(b.modifiedAt || '').localeCompare(String(a.modifiedAt || '')))
        .map((t) => ({ id: t.id, name: t.name, subject: t.subject, modified_at: t.modifiedAt })),
      audiences: { all: all.length, nl: nl.length, en: en.length },
      campaigns: campaigns.map((c) => {
        const g = (c.statistics && c.statistics.globalStats) || {};
        return {
          id: c.id, name: c.name, subject: c.subject, status: c.status,
          scheduled_at: c.scheduledAt || null, sent_at: c.sentDate || null,
          sent: g.sent || 0, opened: g.uniqueViews || 0, clicked: g.uniqueClicks || 0,
        };
      }),
    });
  } catch (err) {
    return errorJson('upstream_error', String(err && err.message ? err.message : err), 502);
  }
}

/** POST /admin/api/campaigns/test — body { template_id, subject, to }:
 * sends ONE copy to `to` (marked [TEST]). Never reaches subscribers. */
export async function handleTestCampaign(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const to = String((body && body.to) || '').trim();
  const subject = String((body && body.subject) || '').trim();
  if (!EMAIL_RE.test(to)) return errorJson('bad_request', 'Fill in a valid email address for the test.', 400);
  if (!subject) return errorJson('bad_request', 'Fill in the subject.', 400);
  try {
    const t = await getTemplate(env, body.template_id);
    if (!t || !t.htmlContent) return errorJson('not_found', 'That email design was not found in Brevo.', 404);
    await sendTransactional(env, { to, subject: `[TEST] ${subject}`, htmlContent: htmlForTest(t.htmlContent) });
    await audit(env, request, 'campaign.test', null, null, { template_id: t.id, to });
    return json({ ok: true, to });
  } catch (err) {
    return errorJson('upstream_error', String(err && err.message ? err.message : err), 502);
  }
}

/** POST /admin/api/campaigns — body { template_id, subject, preview_text?,
 * audience: 'all'|'nl'|'en', send_now?: bool, scheduled_at?: ISO, confirm: true }. */
export async function handleCreateCampaign(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  if (!body || body.confirm !== true) return errorJson('bad_request', 'Not confirmed.', 400);
  const subject = String(body.subject || '').trim();
  const previewText = String(body.preview_text || '').trim();
  const audience = String(body.audience || '');
  if (!subject || subject.length > 200) return errorJson('bad_request', 'Fill in the subject (max 200 characters).', 400);
  if (!(audience in CAMPAIGN_AUDIENCES)) return errorJson('bad_request', 'Pick who gets the email.', 400);
  const sendNow = body.send_now === true;
  let scheduledAt = null;
  if (!sendNow) {
    const when = new Date(String(body.scheduled_at || ''));
    const now = Date.now();
    if (Number.isNaN(when.getTime())) return errorJson('bad_request', 'Pick a date and time.', 400);
    if (when.getTime() < now + 10 * 60 * 1000) return errorJson('bad_request', 'Pick a time at least 10 minutes from now, or choose "Send now".', 400);
    if (when.getTime() > now + 90 * 24 * 3600 * 1000) return errorJson('bad_request', 'Pick a time within the next 90 days.', 400);
    scheduledAt = when.toISOString();
  }
  try {
    const t = await getTemplate(env, body.template_id);
    if (!campaignTemplateUsable(t) || !t.htmlContent) return errorJson('bad_request', 'That email design cannot be sent. Pick another one.', 400);
    if (!/\{\{\s*unsubscribe\s*\}\}/.test(t.htmlContent)) return errorJson('bad_request', 'This email has no unsubscribe link. Make it with the newsletter maker first.', 400);

    let listId;
    let recipients;
    let notYetInBrevo = 0;
    const locale = CAMPAIGN_AUDIENCES[audience];
    if (!locale) {
      listId = await getBrevoListId(env);
      if (!listId) return errorJson('bad_request', 'The Brevo subscriber list is not set up.', 400);
      recipients = (await db.listConfirmedSubscriberEmails(env.DB, null)).length;
    } else {
      const emails = await db.listConfirmedSubscriberEmails(env.DB, locale);
      if (!emails.length) return errorJson('bad_request', 'Nobody in that group yet.', 400);
      const folder = await ensureContactFolder(env, BREVO_FOLDER_NAME);
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
      const list = await ensureContactList(env, `Campaign ${locale.toUpperCase()} ${stamp}`, folder.id);
      listId = list.id;
      const r = await addEmailsToList(env, listId, emails);
      recipients = r.added;
      notYetInBrevo = r.failed;
    }

    const name = `${t.name} · ${audience.toUpperCase()} · ${sendNow ? 'sent' : scheduledAt.slice(0, 10)}`;
    const campaignBody = {
      name, subject, sender: EMAIL_SENDER, htmlContent: t.htmlContent,
      recipients: { listIds: [listId] },
    };
    if (previewText) campaignBody.previewText = previewText.slice(0, 150);
    if (scheduledAt) campaignBody.scheduledAt = scheduledAt;
    const created = await createEmailCampaign(env, campaignBody);
    if (sendNow) await sendCampaignNow(env, created.id);
    await audit(env, request, sendNow ? 'campaign.send_now' : 'campaign.schedule', null, String(created.id),
      { template_id: t.id, audience, recipients, scheduled_at: scheduledAt, subject });
    return json({ id: created.id, recipients, not_yet_in_brevo: notYetInBrevo, scheduled_at: scheduledAt, sent_now: sendNow });
  } catch (err) {
    return errorJson('upstream_error', String(err && err.message ? err.message : err), 502);
  }
}

/** POST /admin/api/campaigns/:id/cancel — stops a scheduled campaign. */
export async function handleCancelCampaign(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);
  const id = params && params.id;
  if (!/^\d+$/.test(String(id || ''))) return errorJson('bad_request', 'bad campaign id', 400);
  try {
    await suspendCampaign(env, id);
    await audit(env, request, 'campaign.cancel', null, String(id), {});
    return json({ ok: true, id: Number(id) });
  } catch (err) {
    return errorJson('upstream_error', String(err && err.message ? err.message : err), 502);
  }
}

/** POST /admin/api/campaigns/:id/send-rest — body { confirm: true }: for a
 * campaign Brevo stopped part-way (e.g. the free plan's daily cap), send the
 * same email now to everyone on its list who did NOT get it yet. The people
 * who already received it go into a one-off exclusion list. */
export async function handleSendCampaignRest(request, env, params) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  if (!env.BREVO_API_KEY) return errorJson('bad_request', 'BREVO_API_KEY is not configured', 400);
  const id = params && params.id;
  if (!/^\d+$/.test(String(id || ''))) return errorJson('bad_request', 'bad campaign id', 400);
  let body = {};
  try { body = await request.json(); } catch { /* empty */ }
  if (!body || body.confirm !== true) return errorJson('bad_request', 'Not confirmed.', 400);
  try {
    const orig = await getEmailCampaign(env, id);
    if (!orig || !orig.htmlContent) return errorJson('not_found', 'Campaign not found.', 404);
    if (orig.status === 'sent' || orig.status === 'queued' || orig.status === 'in_process') {
      return errorJson('bad_request', 'This campaign is not stopped, so there is nothing to resend.', 400);
    }
    const listIds = (orig.recipients && orig.recipients.lists) || (orig.recipients && orig.recipients.listIds) || [];
    if (!listIds.length) return errorJson('bad_request', 'This campaign has no list.', 400);
    const already = await listCampaignRecipients(env, id);
    const recipients = { listIds };
    if (already.length) {
      const folder = await ensureContactFolder(env, BREVO_FOLDER_NAME);
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
      const ex = await ensureContactList(env, `Already got campaign ${id} ${stamp}`, folder.id);
      await addEmailsToList(env, ex.id, already);
      recipients.exclusionListIds = [ex.id];
    }
    const campaignBody = {
      name: `${orig.name} · rest`, subject: orig.subject, sender: EMAIL_SENDER,
      htmlContent: orig.htmlContent, recipients,
    };
    if (orig.previewText) campaignBody.previewText = orig.previewText;
    const created = await createEmailCampaign(env, campaignBody);
    await sendCampaignNow(env, created.id);
    await audit(env, request, 'campaign.send_rest', null, String(created.id), { from: Number(id), excluded: already.length });
    return json({ id: created.id, excluded: already.length, list_ids: listIds });
  } catch (err) {
    return errorJson('upstream_error', String(err && err.message ? err.message : err), 502);
  }
}


/** POST /admin/api/abandoned/last-chance/test — body { to, locale?, route_id? }:
 * one SAMPLE third-reminder email (dummy code, not valid in Stripe) to `to`. */
export async function handleTestLastChance(request, env) {
  if (!requireCsrf(request)) return errorJson('forbidden', 'missing CSRF header', 403);
  let body;
  try { body = await request.json(); } catch { return errorJson('bad_request', 'invalid JSON', 400); }
  const to = String((body && body.to) || '').trim();
  if (!EMAIL_RE.test(to)) return errorJson('bad_request', 'valid "to" required', 400);
  const route = await db.getRoute(env.DB, (body && body.route_id) || 'rotterdam-hidden-gems');
  if (!route) return errorJson('not_found', 'route not found', 404);
  const locale = body && body.locale === 'en' ? 'en' : 'nl';
  const sample = { name: 'Sanne de Vries', locale, party: 2, date: '2026-12-12', slot: '19:00' };
  const mail = renderAbandonedLastChance(sample, route, { code: 'WOGO-TEST01', percent: 10, validUntil: '2026-12-06', unsubscribeUrl: 'https://www.wogococktailwalk.com/' });
  await sendTransactional(env, { to, subject: `[TEST] ${mail.subject}`, htmlContent: mail.html });
  return json({ ok: true, to, locale });
}
