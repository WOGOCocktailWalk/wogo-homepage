// src/index.js — entry point. export default { fetch, scheduled }.
// Plain Web-standard fetch handler — no Cloudflare-specific APIs beyond the
// env.DB binding (touched only inside db.js) and the Cron Trigger signature.

import { createRouter } from './router.js';
import * as guestApi from './guest_api.js';
import * as adminApi from './admin_api.js';
import * as missingPages from './missing_pages.js';
import * as privacyTools from './privacy_tools.js';
import { handleWebhook } from './webhook.js';
import { roleAtLeast } from './auth.js';
import {
  expireHolds, pruneRateEvents, pruneAuthEvents,
  pruneErrorLog, pruneAdminAudit, pruneResolvedFailedEmails,
  pruneResolvedBrevoSyncItems, pruneMissingPages,
} from './db.js';
import { constantTimeEqual, sqliteMinutesAgo } from './logic.js';
import {
  RATE_EVENTS_RETENTION_MINUTES, AUTH_EVENTS_RETENTION_MINUTES,
  ERROR_LOG_RETENTION_MINUTES, ADMIN_AUDIT_RETENTION_MINUTES,
  FAILED_EMAIL_RESOLVED_RETENTION_MINUTES, BREVO_SYNC_RESOLVED_RETENTION_MINUTES,
  MISSING_PAGE_RETENTION_DAYS,
} from './config.js';
import { adminResponse, newsletterResponse, campaignsResponse } from './admin/assets.js';
import { manifestResponse, serviceWorkerResponse, iconResponse } from './admin/pwa.js';
import { withSecurityHeaders } from './security_headers.js';
import { captureError } from './errors.js';
import { runHealthCheck } from './healthcheck.js';
import { setPromotionCodeActive } from './stripe.js';
import { SCHEDULED_PROMO_ACTIVATIONS } from './config.js';
import { retryFailedEmails } from './email_retry.js';
import { runGdprRetention, runInquiryRetention } from './retention.js';
import { exportBackupToR2 } from './backup.js';
import { retryBrevoSyncQueue } from './brevo_sync.js';
import { sendDailyReviewRequests } from './reviews.js';
import { sendAbandonedSweep } from './abandoned.js';
import { sendDailyWalkReminders } from './reminders.js';
import { pruneOldNotifications } from './notifications.js';

// Second, less-frequent cron for daily housekeeping (GDPR retention, R2
// backup export, pruning the long-retention audit/error/email-log tables) —
// see wrangler.toml's `[triggers]` block. The frequent 5-minute trigger stays
// dedicated to what actually needs 5-minute latency (hold expiry, the
// failed-email retry queue's first backoff step, the health check).
const DAILY_CRON = '0 3 * * *';

// Third daily cron, deliberately a SEPARATE time from DAILY_CRON — review
// requests (BUILD §20) need to land in a guest's inbox at a sensible hour,
// not 3am. 09:00 UTC = 10:00 Amsterdam in winter (CET) / 11:00 in summer
// (CEST) — either is a reasonable late-morning send; see wrangler.toml's
// `[triggers]` block.
const REVIEW_CRON = '0 9 * * *';

const router = createRouter();
// Named export, test-only (test/admin_users.test.js walks router.routes() to
// assert every /admin/api/* route has a ROUTE_ROLES entry) — production code
// only ever uses the default export.
export { router };

// -- Guest API ---------------------------------------------------------------
router.get('/api/geo', guestApi.handleGeo);
router.get('/api/routes', guestApi.handleListRoutes);
router.get('/api/availability', guestApi.handleAvailability);
router.get('/api/slots', guestApi.handleSlots);
router.get('/api/addons', guestApi.handleListAddons);
router.get('/api/booking', guestApi.handleBookingLookup);
router.post('/api/book', guestApi.handleBook);
router.post('/api/giftcard/checkout', guestApi.handleGiftCardCheckout);
router.post('/api/contact', guestApi.handleContact);
router.post('/api/subscribe', guestApi.handleSubscribe);
router.get('/api/subscribe/confirm', guestApi.handleSubscribeConfirm);
router.get('/api/unsubscribe', guestApi.handleUnsubscribe);
router.get('/api/reminders/unsubscribe', guestApi.handleReminderUnsubscribe);
// Beacon from the website's 404 page: records the missing PATH only (src/missing_pages.js).
router.post('/api/missing-page', missingPages.handleMissingPageHit);
router.post('/api/blog-view', missingPages.handleBlogViewHit);
router.post('/api/site-visit', missingPages.handleSiteVisitHit);

// -- Webhook ------------------------------------------------------------------
router.post('/webhooks/stripe', (request, env) => handleWebhook(request, env));

// -- Internal cron fallback (portability, §10) ---------------------------------
router.post('/internal/cron/expire-holds', async (request, env) => {
  const provided = request.headers.get('X-Cron-Secret') || '';
  // Constant-time compare + closed-by-default when the secret isn't configured.
  if (!env.CRON_SECRET || !constantTimeEqual(provided, env.CRON_SECRET)) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  }
  const result = await expireHolds(env.DB);
  return new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
});

// -- Admin PWA shell assets (migrations/0032) — public, static, non-
// sensitive (see PUBLIC_ADMIN_PATHS below): a Service-Worker script MUST
// NEVER be redirected, and the manifest/icons need to resolve before a
// session necessarily exists (the browser's own "Add to Home Screen"
// machinery, not a logged-in page, is what fetches most of these). --------
router.get('/admin/manifest.webmanifest', () => manifestResponse());
router.get('/admin/sw.js', () => serviceWorkerResponse());
router.get('/admin/icon-192.png', () => iconResponse('icon192'));
router.get('/admin/icon-512.png', () => iconResponse('icon512'));
router.get('/admin/apple-touch-icon.png', () => iconResponse('appleTouchIcon'));

// -- Admin auth -----------------------------------------------------------------
router.post('/admin/login', adminApi.handleLogin);
router.post('/admin/logout', adminApi.handleLogout);
// Public (pre-login) config the login form needs — today just whether
// Turnstile is on and, if so, its PUBLIC site key (not sensitive, same as a
// reCAPTCHA site key — see src/turnstile.js). Excluded from the session
// guard below like /admin/login and /admin/logout.
router.get('/admin/public-config', adminApi.handlePublicConfig);
// Personal team logins (migrations/0025_admin_users.sql, SPEC.md §18) — both
// public/pre-session, like the two routes above: the login-link REQUEST is
// the self-serve entry point (no session exists yet), and the magic-link
// CLICK carries its own one-time proof (the token itself), not a cookie.
router.post('/admin/login/request', adminApi.handleLoginLinkRequest);
router.post('/admin/login/resolve', adminApi.handleLoginLinkResolve);
router.get('/admin/login/magic', adminApi.handleLoginLinkMagic);

// -- Admin API (session-guarded, role-guarded — see ROUTE_ROLES below) ----------
router.get('/admin/api/me', adminApi.handleMe);
router.get('/admin/api/users', adminApi.handleListUsers);
router.post('/admin/api/users', adminApi.handleInviteUser);
router.put('/admin/api/users/:id', adminApi.handleUpdateUser);
router.get('/admin/api/analytics', adminApi.handleAnalytics);
router.get('/admin/api/analytics/kpi', adminApi.handleAnalyticsKpi);
router.get('/admin/api/analytics/traffic', adminApi.handleAnalyticsTraffic);
router.get('/admin/api/analytics/highlights', adminApi.handleAnalyticsHighlights);
router.get('/admin/api/analytics/realtime', adminApi.handleAnalyticsRealtime);
router.get('/admin/api/analytics/behavior', adminApi.handleAnalyticsBehavior);
router.get('/admin/api/analytics/marketing', adminApi.handleAnalyticsMarketing);
router.get('/admin/api/analytics/addons', adminApi.handleAnalyticsAddons);
router.get('/admin/api/bookings', adminApi.handleListBookings);
router.get('/admin/api/bookings.csv', adminApi.handleExportCsv);
router.get('/admin/api/bookings/:id', adminApi.handleGetBooking);
router.get('/admin/api/participants-per-hour', adminApi.handleParticipantsPerHour);
router.get('/admin/api/routes', adminApi.handleListAllRoutes);
router.post('/admin/api/routes', adminApi.handleCreateRoute);
router.put('/admin/api/routes/:id', adminApi.handleUpdateRoute);
router.post('/admin/api/bookings/:id/resend', adminApi.handleResendConfirmation);
router.get('/admin/api/bookings/:id/bars', adminApi.handleBookingBars);
router.post('/admin/api/bookings/:id/reschedule', adminApi.handleRescheduleBooking);
router.post('/admin/api/bookings/:id/cancel', adminApi.handleCancelBooking);
router.post('/admin/api/bookings/:id/send-review', adminApi.handleSendReviewRequest);
router.get('/admin/api/routes/:id/bars', adminApi.handleListBars);
router.post('/admin/api/routes/:id/bars', adminApi.handleAddBar);
router.put('/admin/api/routes/:id/bars', adminApi.handleReplaceBars);
router.put('/admin/api/routes/:id/bars/:barId', adminApi.handleUpdateBar);
router.delete('/admin/api/routes/:id/bars/:barId', adminApi.handleDeleteBar);
router.get('/admin/api/routes/:id/addons', adminApi.handleListRouteAddons);
router.post('/admin/api/routes/:id/addons', adminApi.handleCreateAddon);
router.put('/admin/api/routes/:id/addons/:addonId', adminApi.handleUpdateAddon);
router.delete('/admin/api/routes/:id/addons/:addonId', adminApi.handleDeleteAddon);
router.get('/admin/api/date-overrides', adminApi.handleListOverrides);
router.post('/admin/api/date-overrides', adminApi.handleCreateOverride);
router.delete('/admin/api/date-overrides/:id', adminApi.handleDeleteOverride);

// -- Customers (CRM) + manual (phone) booking — Dashboard v2 -----------------
router.get('/admin/api/customers', adminApi.handleListCustomers);
router.get('/admin/api/customers/:email', adminApi.handleGetCustomer);
router.put('/admin/api/customers/:email', adminApi.handleUpdateCustomer);
router.post('/admin/api/bookings/manual', adminApi.handleCreateManualBooking);
router.post('/admin/api/import/bookings', adminApi.handleImportBookings);
router.post('/admin/api/import/gift-cards', adminApi.handleImportGiftCards);
router.post('/admin/api/import/promo-codes', adminApi.handleImportPromoCodes);

// -- Security audit (SPEC.md §15.2) — session-guarded like all /admin/api/* --
router.get('/admin/api/security/login-attempts', adminApi.handleLoginAttempts);

// -- Production hardening (2026-07): dashboard-readable observability -------
router.get('/admin/api/audit-log', adminApi.handleAuditLog);
router.get('/admin/api/error-log', adminApi.handleErrorLog);
router.get('/admin/api/failed-emails', adminApi.handleFailedEmails);
router.get('/admin/api/email-log', adminApi.handleEmailLog);
router.get('/admin/api/health', adminApi.handleHealthCheck);

// -- Gift cards (migrations/0018/0019) ---------------------------------------
router.get('/admin/api/gift-cards', adminApi.handleListGiftCards);
router.post('/admin/api/gift-cards/:code/void', adminApi.handleVoidGiftCard);

// -- Missing-page log (public beacon above; dashboard list + forget here) ---
router.get('/admin/api/missing-pages', missingPages.handleListMissingPages);
router.post('/admin/api/missing-pages/forget', missingPages.handleForgetMissingPage);

// -- Export / erase one person's data (owner only, src/privacy_tools.js) ----
router.post('/admin/api/privacy/export', privacyTools.handlePrivacyExport);
router.post('/admin/api/privacy/erase', privacyTools.handlePrivacyErase);

// -- Contact + group-booking inquiries (migrations/0021) ---------------------
router.get('/admin/api/inquiries', adminApi.handleListInquiries);
router.post('/admin/api/waitlist', adminApi.handleAddWaitlistEntry);
router.post('/admin/api/inquiries/:id/status', adminApi.handleSetInquiryStatus);
router.delete('/admin/api/inquiries/:id', adminApi.handleDeleteWaitlistEntry);

// -- Newsletter subscribers (migrations/0024, BUILD §17) ---------------------
router.post('/admin/api/brevo/setup', adminApi.handleBrevoSetup);
router.post('/admin/api/brevo/push-reference-templates', adminApi.handleBrevoPushReferenceTemplates);
router.post('/admin/api/brevo/upsert-template', adminApi.handleBrevoUpsertTemplate);
router.get('/admin/api/campaigns', adminApi.handleListCampaigns);
router.post('/admin/api/campaigns/test', adminApi.handleTestCampaign);
router.post('/admin/api/abandoned/last-chance/test', adminApi.handleTestLastChance);
router.post('/admin/api/campaigns', adminApi.handleCreateCampaign);
router.post('/admin/api/campaigns/:id/cancel', adminApi.handleCancelCampaign);
router.post('/admin/api/campaigns/:id/send-rest', adminApi.handleSendCampaignRest);
router.post('/admin/api/stripe/ensure-welcome-code', adminApi.handleEnsureWelcomeCode);
router.post('/admin/api/stripe/promo-code', adminApi.handleSetPromoCodeActive);
router.get('/admin/api/stripe/payouts', adminApi.handleStripePayouts);
router.get('/admin/api/subscribers', adminApi.handleListSubscribers);
router.get('/admin/api/subscribers.csv', adminApi.handleSubscribersCsv);
router.post('/admin/api/subscribers/import', adminApi.handleImportSubscribers);
router.get('/admin/api/subscribers/sync-queue', adminApi.handleBrevoSyncQueue);

// -- Blog (migrations/0030_blog_posts.sql, BUILD §21) ------------------------
router.get('/admin/api/blog', adminApi.handleListBlogPosts);
router.get('/admin/api/blog-views', adminApi.handleBlogViews);
router.get('/admin/api/blog/:id', adminApi.handleGetBlogPost);
router.post('/admin/api/blog', adminApi.handleCreateBlogPost);
router.put('/admin/api/blog/:id', adminApi.handleUpdateBlogPost);
router.delete('/admin/api/blog/:id', adminApi.handleDeleteBlogPost);
router.post('/admin/api/blog/:id/preview', adminApi.handlePreviewBlogPost);
router.post('/admin/api/blog/:id/publish', adminApi.handlePublishBlogPost);
router.post('/admin/api/blog/:id/unpublish', adminApi.handleUnpublishBlogPost);
router.post('/admin/api/blog/:id/schedule', adminApi.handleScheduleBlogPost);
router.delete('/admin/api/blog/:id/schedule', adminApi.handleUnscheduleBlogPost);
router.post('/admin/api/blog/:id/assets', adminApi.handleUploadBlogAsset);

// -- Push notifications + in-dashboard feed (migrations/0032, PWA/push build) --
router.post('/admin/api/push/subscribe', adminApi.handlePushSubscribe);
router.post('/admin/api/push/unsubscribe', adminApi.handlePushUnsubscribe);
router.get('/admin/api/push/subscriptions', adminApi.handleListPushSubscriptions);
router.post('/admin/api/push/test', adminApi.handlePushTest);
router.get('/admin/api/notifications', adminApi.handleListNotifications);
router.post('/admin/api/notifications/:id/read', adminApi.handleMarkNotificationRead);
router.get('/admin/api/notifications/pending', adminApi.handleNotificationsPending);
router.post('/admin/push/pending', adminApi.handlePushPending);
router.get('/admin/api/notification-preferences', adminApi.handleGetNotificationPreferences);
router.put('/admin/api/notification-preferences', adminApi.handleSetNotificationPreferences);

const ADMIN_API_PREFIX = '/admin/api/';
const PUBLIC_ADMIN_PATHS = new Set([
  '/admin/login', '/admin/logout', '/admin/public-config',
  '/admin/login/request', '/admin/login/magic', '/admin/login/resolve',
  // Device-authenticated (push endpoint + auth secret), see handlePushPending.
  '/admin/push/pending',
  // PWA shell assets (migrations/0032) — static and non-sensitive; a
  // Service-Worker script response must never redirect (so /admin/sw.js
  // can NEVER sit behind the session gate below), and the manifest/icons
  // are read by the browser's own install machinery, which has no session
  // cookie to present in the first place.
  '/admin/manifest.webmanifest', '/admin/sw.js',
  '/admin/icon-192.png', '/admin/icon-512.png', '/admin/apple-touch-icon.png',
]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // SECURITY (audit 16 Nov 2026): the router ignores empty path segments, so
    // '//admin/api/x' matched the '/admin/api/x' route while the login gate
    // below, which looked at the raw path, did not see '/admin' at the start
    // and let it through without a session. Every check in this function now
    // works on the SAME normalised path the router matches on: one leading
    // slash, no empty segments, no trailing slash.
    const pathname = '/' + url.pathname.split('/').filter(Boolean).join('/');

    let response;
    try {
      // CORS preflight for the public guest API only.
      if (request.method === 'OPTIONS' && pathname.startsWith('/api/')) {
        response = guestApi.handleOptions(request);
      } else if (
        // /admin and /admin/login both serve the SAME single-page app shell —
        // it's not two server-rendered pages, it's one SPA that shows its own
        // login view client-side (src/admin/admin.js: boot() calls an /admin/api/*
        // endpoint and shows the login form on a 401). The shell HTML itself
        // carries no data, so it needs no session check to be served.
        // GET only — POST /admin/login is the actual login API call and must
        // reach the router (adminApi.handleLogin), not this shortcut.
        request.method === 'GET' && (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin/login')
      ) {
        response = adminResponse();
      } else if (request.method === 'GET' && pathname === '/admin/newsletter') {
        // Newsletter maker: a data-free tool page, same reasoning as the shell
        // above. Saving goes through the gated /admin/api/ route.
        response = newsletterResponse();
      } else if (request.method === 'GET' && pathname === '/admin/campaigns') {
        // Campaigns page: data-free shell like the newsletter maker; every
        // read/send goes through the owner-only /admin/api/campaigns routes.
        response = campaignsResponse();
      } else {
        // Matched ONCE, up front — both the role check below and the final
        // dispatch need the SAME match (its `pattern` is how ROUTE_ROLES is
        // keyed; see src/router.js/src/admin_api.js:ROUTE_ROLES).
        const match = request.method === 'OPTIONS' ? null : router.match(request.method, pathname);

        // Session + role guard for /admin/api/* (the only part that's
        // actually gated). /admin/login, /admin/logout, /admin/public-config,
        // /admin/login/request and /admin/login/magic are intentionally
        // public (login IS the auth check; logout must work even with a
        // stale/expired cookie; public-config/login-request/login-magic are
        // what the pre-session login page itself needs).
        // Second, independent lock: the gate also keys on the ROUTE THAT
        // MATCHED, not only on how the address is spelled. Whatever form a
        // path takes, a handler registered under /admin can never run
        // without passing this block unless it is on the public list.
        const matchedAdmin = !!(match && (match.pattern === '/admin' || match.pattern.startsWith('/admin/')));
        const isPublicAdmin = PUBLIC_ADMIN_PATHS.has(pathname) && (!match || PUBLIC_ADMIN_PATHS.has(match.pattern));
        if ((pathname.startsWith('/admin') || matchedAdmin) && !isPublicAdmin) {
          const isApi = pathname.startsWith(ADMIN_API_PREFIX) || !!(match && match.pattern.startsWith(ADMIN_API_PREFIX));
          // resolveSession (src/admin_api.js) wraps auth.js's pure cookie
          // decode with a live admin_users re-check for a personal login, so
          // a disable/role-change takes effect on this very request, not up
          // to 12h later when the cookie would otherwise expire.
          const session = await adminApi.resolveSession(request, env);
          if (!session) {
            if (isApi) {
              response = new Response(JSON.stringify({ error: 'unauthenticated' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
              });
            } else {
              response = Response.redirect(`${url.origin}/admin/login`, 302);
            }
          } else {
            // Attach for handlers that need the acting identity — the
            // audit-trail `actor`, handleMe, and the Team-management
            // handlers (invited_by, last-owner guard context). See
            // admin_api.js's `audit()` doc comment for why this is a
            // Request property rather than a 5th handler argument.
            request.adminSession = session;

            if (isApi && ['POST', 'PUT', 'DELETE'].includes(request.method) && request.headers.get('X-Requested-With') !== 'wogo-admin') {
              // CSRF mitigation for state-changing admin API calls (§12.1).
              response = new Response(JSON.stringify({ error: 'forbidden', message: 'missing CSRF header' }), {
                status: 403,
                headers: { 'Content-Type': 'application/json' },
              });
            } else if (isApi && match) {
              // Default-deny: a route missing from ROUTE_ROLES requires
              // 'owner' — the most restrictive role, not the most permissive
              // — so a newly-added endpoint that forgets to register its
              // role fails CLOSED. test/admin_users.test.js asserts every
              // registered /admin/api/* route has an explicit entry, so this
              // default should never actually fire in practice.
              const minRole = adminApi.ROUTE_ROLES[`${match.method} ${match.pattern}`] || 'owner';
              if (!roleAtLeast(session.role, minRole)) {
                response = new Response(JSON.stringify({ error: 'forbidden', message: 'insufficient role' }), {
                  status: 403,
                  headers: { 'Content-Type': 'application/json' },
                });
              }
            }
          }
        }

        if (!response) {
          if (match) {
            response = await match.handler(request, env, match.params, ctx);
          } else {
            response = new Response(JSON.stringify({ error: 'not_found' }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        }
      }
    } catch (err) {
      console.error('unhandled_error', err);
      // Never let error reporting itself delay or risk the error response —
      // captureError never throws, but ctx.waitUntil keeps it running past
      // this return without the guest/admin waiting on it.
      ctx.waitUntil(captureError(env, err, { url: pathname, method: request.method }));
      response = new Response(JSON.stringify({ error: 'internal_error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return withSecurityHeaders(response);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(event, env));
  },
};

/**
 * Consolidated cron entry point — see wrangler.toml's `[triggers]` for the
 * two schedules that call this. Every step is independently safe to re-run
 * (idempotent or purely additive), so a partial failure part-way through
 * just means "the rest catches up on the next tick", never a stuck state.
 * Any exception is captured the same way an unhandled fetch() exception is
 * (src/errors.js) — a crashing cron must not go unnoticed just because
 * nobody's looking at an HTTP response for it.
 */
async function runScheduled(event, env) {
  // The nightly backup goes FIRST and on its own: it now reads every business
  // table, and Cloudflare's free plan allows a limited number of database
  // reads per run. Run first, it can never be starved by the other chores,
  // and a problem in it can never stop them either.
  if (event.cron === DAILY_CRON) {
    try { await exportBackupToR2(env); } catch (err) {
      console.error('backup_error', err);
      await captureError(env, err, { cron: event.cron, step: 'backup' });
    }
  }
  try {
    // Every trigger fire (currently every 5 minutes): expired-hold sweep
    // (§6.5, correctness does NOT depend on this cadence — see SPEC.md §7.2),
    // security-table retention pruning (§15), the failed-email retry drain
    // (short backoff steps start at 5 minutes — src/config.js), and the
    // cheap self health-check (src/healthcheck.js).
    await expireHolds(env.DB);
    await pruneRateEvents(env.DB, sqliteMinutesAgo(RATE_EVENTS_RETENTION_MINUTES));
    await pruneAuthEvents(env.DB, sqliteMinutesAgo(AUTH_EVENTS_RETENTION_MINUTES));
    await retryFailedEmails(env);
    await retryBrevoSyncQueue(env);
    await runHealthCheck(env);
    // Discount codes with a start moment (src/config.js): switch them on
    // during the hour that starts at their activate_at.
    for (const p of SCHEDULED_PROMO_ACTIVATIONS) {
      const start = Date.parse(p.activate_at);
      const now = Date.now();
      if (now >= start && now < start + 3600 * 1000) {
        try { await setPromotionCodeActive(env, p.code, true); } catch (err) { console.error('scheduled_promo_activation_failed', p.code, err); }
      }
    }
    // Abandoned-booking sweep (migrations/0031, BUILD items 1+4): the 1h
    // "still free" nudge + the ~24h follow-up. Reuses this existing 5-minute
    // cadence rather than a dedicated trigger — correctness doesn't depend
    // on exact timing (same reasoning as the hold-expiry sweep above), and
    // the Workers free plan is already at 3 triggers (see wrangler.toml).
    await sendAbandonedSweep(env);
    // Blog posts planned for later (dashboard → Blog → "Publish later").
    try { await adminApi.publishDueBlogPosts(env); } catch (err) { console.error('blog_schedule_sweep_failed', err); }

    if (event.cron === DAILY_CRON) {
      // Once/day: GDPR retention anonymization, the R2 backup export
      // (no-op until env.BACKUP_BUCKET is bound — src/backup.js), and
      // pruning the long-retention audit/error/resolved-email-log tables
      // (no value in pruning these every 5 minutes given their multi-month
      // retention windows).
      await runGdprRetention(env);
      await runInquiryRetention(env);
      await pruneErrorLog(env.DB, sqliteMinutesAgo(ERROR_LOG_RETENTION_MINUTES));
      await pruneAdminAudit(env.DB, sqliteMinutesAgo(ADMIN_AUDIT_RETENTION_MINUTES));
      await pruneResolvedFailedEmails(env.DB, sqliteMinutesAgo(FAILED_EMAIL_RESOLVED_RETENTION_MINUTES));
      await pruneResolvedBrevoSyncItems(env.DB, sqliteMinutesAgo(BREVO_SYNC_RESOLVED_RETENTION_MINUTES));
      // Missing addresses nobody visited for 90 days drop off the dashboard list.
      await pruneMissingPages(env.DB, sqliteMinutesAgo(MISSING_PAGE_RETENTION_DAYS * 24 * 60));
      // Notifications feed housekeeping (migrations/0032) — read rows prune
      // sooner than unread ones; see config.js for both windows.
      await pruneOldNotifications(env);
    }

    if (event.cron === REVIEW_CRON) {
      // Once/day, at a guest-friendly hour (not 3am) — the "how was your
      // walk?" review-request send (migrations/0026, BUILD §20).
      await sendDailyReviewRequests(env);
      // Piggybacks the SAME guest-friendly hour rather than a 4th cron
      // trigger (migrations/0031, BUILD item 2) — the "your walk is in 2
      // days" reminder.
      await sendDailyWalkReminders(env);
    }
  } catch (err) {
    console.error('scheduled_error', err);
    await captureError(env, err, { cron: event.cron });
  }
}
