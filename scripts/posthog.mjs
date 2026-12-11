// PostHog numbers for the three Basics apps and the Basics websites (all nine), for the Basics Social app's "App usage" tab.
// Runs ONLY on Alex's Mac: from Basics Social's 2 AM job (helper/nightly.sh, PULL=posthog) or its App data link (usage is metered):
// this repository is public, so nothing here writes into it. Every call is a read (HogQL query API) with a
// read-only personal API key from the login keychain (service icubasics-social, items POSTHOG_PERSONAL_API_KEY
// and POSTHOG_PROJECT_ID; store them with sh scripts/setup-keychain.sh posthog). The key is sent only in the
// Authorization header and never logged.
//
//   node scripts/posthog.mjs                   # fetch: 90 days on the first run, then the last 14 days again
//   node scripts/posthog.mjs --if-stale 3      # only when the last fetch is over 3 hours old (the app's Refresh)
//   POSTHOG_DAYS=90 node scripts/posthog.mjs   # refetch a longer window
//   ANALYTICS_DIR=/tmp/p node --import ./scripts/posthog-fake-api.mjs scripts/posthog.mjs   # made-up answers, no network
//
// What the apps and sites send (QuizApp src/utils/analytics.ts, scripts/sheets/siteAnalytics.ts, checked 2026-11-04):
//   Apps: every event carries brand (icu, rn, medic) and platform (ios, android, web) as super properties. A device
//   is one random distinct_id (no accounts), so active users = distinct ids. app_opened (days_since_install, and on
//   the web from=<site page> when a site link opened the web app), question_answered, quiz_started (mode: mock,
//   qotd, quick10, ...), quiz_completed (mode), mock_completed, onboarding_completed, drill_answered, ...; the phones also send
//   posthog-react-native's lifecycle events (Application Opened, Application Installed, ...). Names starting with $
//   ($exception, $screen) do not count as activity. Application Installed has no brand (it fires before the brand
//   is registered): installs take the brand from its $app_namespace (com.alex.icubasics, .rnbasics, .medicbasics) and
//   the platform from $os. New users are devices seen for the first time (phones and web).
//   Live on 2026-11-04 (first query): web app events since 2026-10-09, phones since 2026-10-19, so the first days
//   count existing users as first seen. quiz_started, days_since_install and the site snippet are in the code
//   (2026-11-03) but not yet in any release or on the live sites: their columns stay 0 until they ship.
//   Sites: $pageview and site_outbound_click (kind app_store, play, app) with $lib basics-site, brand and site
//   (icubasics.com, rnbasics.com, medicbasics.com). The page's address is sent without its query; the source is
//   the utm_source event property when a page view has one (bio and story links carry ?utm_source=instagram...;
//   the site snippet must send it as a property, which it does not yet as of 2026-11-15), else $referring_domain
//   ($direct when there is none). The id is random per page view,
//   so a "visit" here is a page view that came from outside the site (a landing), not a unique visitor.
//   Links pages (<site>/links/, the Instagram bio link, on all nine Basics sites since 2026-11-18): $pageview and
//   links_click (link: app_store, play, website, family_<brand>, ...) with $lib basics-links, brand and site. They are
//   the only tracking on respiratorybasics.com, erbasics.com, ekgtechbasics.com, npbasics.com, pharmtechbasics.com
//   and medlabbasics.com, which have no basics-site snippet yet (checked 2026-11-20). A links page view counts as a
//   page view (linksViews says how many were); its store buttons count as storeClicks, the others as linkClicks.
//
// Store (ANALYTICS_DIR, default ~/basics-growth-work/analytics/):
//   posthog.jsonl        one line per day per app (kind "app": brand, platform; dau, wau, firstSeen = new users,
//                        installs, answers, quizzesDone, mocksDone, onboarded, started, reachedFive, activated, moreStarted, first10, ...;
//                        Pro (since 2026-12-11): checkouts = purchase_started, purchases = purchase_completed,
//                        trials = trial_started, backedOut = purchase_cancelled (closed the store sheet);
//                        leftOut / leftOutOwn = devices left out over the 7 days ending that day, see LEFT_OUT_RULE)
//                        and per site (kind "site"); a refetched day replaces its lines. Every app number leaves out
//                        our own visits and obvious bots (LEFT_OUT_RULE, since 2026-11-24)
//   posthog-state.json   no secrets: when and how the last fetch went, the window, the events seen in the
//                        last 30 days with their counts (n = 30 days, n7 = 7 days, n1 = 24 hours), screens (tab_opened
//                        by tab, same counts; for the PostHog tab's top screens), usage (each usage event by app,
//                        platform and detail: quiz mode, arcade game, Reference page, sheet; with prior-7-day counts,
//                        devices and the average score), and sameHour (today, yesterday and the day before, each up to
//                        the time of the fetch, for "today so far vs yesterday at this hour"), and milestones (devices
//                        per app that answered 50, 100 and 200+ questions in all; kept from the night before if it fails)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSecret } from './keychain.mjs';

const HOST = 'https://us.posthog.com';
const TZ = 'America/Chicago';
const DIR = process.env.ANALYTICS_DIR || path.join(os.homedir(), 'basics-growth-work/analytics');
const FIRST_DAYS = 90;
const RECENT_DAYS = Number(process.env.POSTHOG_DAYS || 14);
const SETUP = 'sh ~/.gemini/antigravity-ide/scratch/icubasics-social-ext/scripts/setup-keychain.sh posthog';
const file = (n) => path.join(DIR, n);
const log = (m) => console.log(`${new Date().toISOString()} posthog: ${m}`);
const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };
const readLines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
// Personal API keys start phx_; never let one reach a log line
const scrub = (s) => String(s).replace(/ph[xc]_[A-Za-z0-9]{10,}/g, '…');
const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Seconds since midnight in Chicago, now */
const secondsNow = () => { const [h, m, sec] = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date()).split(':').map(Number); return h * 3600 + m * 60 + sec; };
const DAY = `toDate(toTimeZone(timestamp, '${TZ}'))`;
// Google Play's pre-launch test devices install every upload (about 5 per app); they are not people
const NOT_ROBOT = `coalesce(properties.$device_name, '') NOT IN ('OnePlus8Pro', 'sdk_gphone_arm64')`;
const APP_BASE = `properties.brand IN ('icu', 'rn', 'medic', 'er', 'rt', 'ekg', 'np', 'pharm', 'lab', 'crna', 'pa', 'grad') AND properties.platform IN ('ios', 'android', 'web') AND event NOT LIKE '$%' AND ${NOT_ROBOT}`;

// Left out of every app number (2026-11-24): our own visits and obvious bots. One rule, per device (distinct_id), over
// its whole history since 2026-06-01. A device is left out when:
//   own:  the device is on ownIds (named by Alex), or any event came from the Claude app's built-in browser ($browser 'Claude', used for previews), or carries
//         internal: true (the web app's flag for our own visits, coming soon; read when present); or
//   bot:  a web-app event (posthog-js, $lib 'web') has no $browser, or its browser or raw user agent names a crawler or
//         an automated browser (CRAWLER_WORDS); or the device is a Linux desktop, or Microsoft Edge on Windows, on the
//         web app and every event it ever sent is one the app sends by itself on load (PASSIVE_EVENTS): no answer, no
//         tap, nothing else in its whole history.
// The phone apps (posthog-react-native) send no $browser and are never web, so only the "own" part can touch them; a
// phone browser ($os iOS or Android) that bounced is kept. The websites' page views (basics-site, basics-links) have
// no browser fields and a new id per page, so they are not touched. leftOutReason() below is the same rule in
// JavaScript, for the tests.
export const LEFT_OUT_RULE = {
  since: '2026-06-01',
  ownBrowsers: ['Claude'],
  ownFlag: 'internal',
  // Devices Alex named as his own test visits (distinct_id). 2026-12-01: his iPhone Chrome on npbasics.com/app, 1:31-2:40 PM PT.
  // 2026-12-07: his test iPhone 16 Pro (TestFlight builds, redeem-code and sandbox purchase tests).
  ownIds: ['01a22f73-d4c8-7178-8515-c0d13fa375a0', '01a154ce-ee79-7251-b27a-0bbadf970d9e'],
  crawlerWords: ['bot/', 'bot;', 'crawl', 'spider', 'slurp', 'headless', 'lighthouse', 'phantomjs', 'puppeteer', 'playwright', 'selenium', 'facebookexternalhit', 'python-requests', 'curl/', 'wget'],
  // [os, browser]; browser null = any browser
  quietDesktops: [['Linux', null], ['Windows', 'Microsoft Edge']],
  passiveEvents: ['app_boot', 'app_opened', 'onboarding_viewed', 'onboarding_step_viewed', 'first_question_viewed', 'storage_persist', 'storage_line_shown'],
};
const sq = (list) => list.map((x) => `'${x}'`).join(', ');
const R = LEFT_OUT_RULE;
// Emulators and simulators (posthog-react-native sets $is_emulator) are test runs, never students (2026-12-07)
const OWN = `(properties.$browser IN (${sq(R.ownBrowsers)}) OR distinct_id IN (${sq(R.ownIds)}) OR coalesce(toString(properties.${R.ownFlag}), '') IN ('true', '1') OR coalesce(toString(properties.$is_emulator), '') IN ('true', '1'))`;
/** Event-level: not flagged internal (for the websites, whose page views have no device to judge) */
const NOT_INTERNAL = `coalesce(toString(properties.${R.ownFlag}), '') NOT IN ('true', '1')`;
const UA = `lower(concat(coalesce(properties.$browser, ''), ' ', coalesce(properties.$raw_user_agent, '')))`;
const CRAWLER = `(${R.crawlerWords.map((w) => `${UA} LIKE '%${w}%'`).join(' OR ')})`;
const QUIET_DESKTOP = `(${R.quietDesktops.map(([os, b]) => (b ? `(properties.$os = '${os}' AND properties.$browser = '${b}')` : `properties.$os = '${os}'`)).join(' OR ')})`;
/** The rule over one device's events, for a query grouped by distinct_id */
export const LEFT_OUT_HAVING = `countIf(${OWN}) > 0
          OR countIf(properties.$lib = 'web' AND (coalesce(properties.$browser, '') = '' OR ${CRAWLER})) > 0
          OR (countIf(properties.$lib = 'web' AND ${QUIET_DESKTOP}) > 0 AND countIf(event NOT IN (${sq(R.passiveEvents)})) = 0)`;
/** The ids of the devices left out (a subquery, so no extra query is asked) */
export const LEFT_OUT_IDS = `SELECT distinct_id FROM events WHERE timestamp >= toDateTime('${R.since} 00:00:00') AND ${APP_BASE}
        GROUP BY distinct_id HAVING ${LEFT_OUT_HAVING}`;
export const NOT_LEFT_OUT = `distinct_id NOT IN (${LEFT_OUT_IDS})`;
const APP = `${APP_BASE} AND ${NOT_LEFT_OUT}`;

/** The rule above for one device's events ({ event, $browser, $lib, $os, $raw_user_agent }): 'own', 'bot' or ''. */
export function leftOutReason(events, id = '') {
  if (R.ownIds.includes(id)) return 'own';
  const web = events.filter((e) => e.$lib === 'web');
  const ua = (e) => `${e.$browser ?? ''} ${e.$raw_user_agent ?? ''}`.toLowerCase();
  if (events.some((e) => R.ownBrowsers.includes(e.$browser) || [true, 'true', 1, '1'].includes(e[R.ownFlag]) || [true, 'true', 1, '1'].includes(e.$is_emulator))) return 'own';
  if (web.some((e) => !e.$browser || R.crawlerWords.some((w) => ua(e).includes(w)))) return 'bot';
  const quiet = web.some((e) => R.quietDesktops.some(([os, b]) => e.$os === os && (!b || e.$browser === b)));
  if (quiet && events.every((e) => R.passiveEvents.includes(e.event))) return 'bot';
  return '';
}
// Referrer → source. Android apps arrive as android-app://<package> (TikTok's is com.zhiliaoapp.musically).
// A tagged link's utm_source ("instagram", "tiktok", "youtube") wins over the referrer, which in-app browsers often leave out.
export const SITE_SOURCE_INPUT = `lower(coalesce(nullIf(properties.utm_source, ''), properties.$referring_domain, ''))`;
export const SOURCE = `multiIf(
  r = '' OR r = '$direct', 'direct',
  r = site OR r = concat('www.', site), 'internal',
  r LIKE '%instagram%', 'instagram',
  r LIKE '%tiktok%' OR r LIKE '%musically%', 'tiktok',
  r LIKE '%youtube%' OR r LIKE '%youtu.be%', 'youtube',
  r LIKE '%google%' OR r LIKE '%bing.%' OR r LIKE '%duckduckgo%' OR r LIKE '%yahoo%' OR r LIKE '%ecosia%' OR r LIKE '%search.brave%' OR r LIKE '%yandex%' OR r LIKE '%baidu%', 'search',
  'other')`;

// What an event is about, for the usage breakdowns. A website sheet page is /sheets/<id>.html; a PDF from it will be
// sheet_pdf_opened with $lib basics-site and sheet_id once the site sends it (not yet on 2026-11-23)
export const DETAIL = `multiIf(
  event = 'tab_opened', coalesce(properties.tab, ''),
  event IN ('quiz_started', 'quiz_completed', 'mock_completed'), coalesce(properties.mode, ''),
  event IN ('arcade_game_started', 'arcade_game_completed', 'arcade_result_shared'), coalesce(properties.game, ''),
  event = 'reference_opened', concat(coalesce(properties.kind, ''), '/', coalesce(properties.id, '')),
  event IN ('sheet_pdf_opened', 'sheet_shared'), coalesce(properties.sheet_id, ''),
  event IN ('drill_started', 'drill_completed'), coalesce(properties.drill_id, ''),
  event = '$pageview' AND properties.$lib = 'basics-site' AND properties.$pathname LIKE '%/sheets/%.html', replaceRegexpAll(properties.$pathname, '^.*/sheets/|[.]html$', ''),
  '')`;

// The first run, three numbers (2026-11-24, approved by Alex). Since 2026-11-21 (live on the web 11-23) the first run is
// 10 questions, 5 then "5 more to finish your first 10", and onboarding_completed fires only after question 10 or Skip,
// so "onboarded" fell by design and is not compared across that change. Counted as devices:
//   started      (per day) answered or skipped question 1: any onboarding_check_answered, or onboarding_skipped at index 1+
//   reached five (per day) answered check question 5 or later (index >= 5), or sent onboarding_first5_done (coming)
//   activated    (per first-seen day, in newUsers) answered 10 or more questions on its first day (Chicago)
// Detail: more_started = started question 6 (onboarding_more_started), first10 = answered question 10; stopped at 6-9 =
// more_started - first10. The web's coming events onboarding_engaged, onboarding_left and onboarding_resumed are counted
// when present (0 until then); run_length and first_run_version are not needed for these.
export const STARTED = `(event = 'onboarding_check_answered' OR (event = 'onboarding_skipped' AND toFloat(properties.index) >= 1))`;
export const REACHED5 = `((event = 'onboarding_check_answered' AND toFloat(properties.index) >= 5) OR event = 'onboarding_first5_done')`;

export const queries = (days) => {
  const from = addDays(today, -days + 1);
  const since = `timestamp >= toDateTime('${addDays(from, -1)} 00:00:00')`;
  return {
    daily: `SELECT ${DAY} AS day, properties.brand AS brand, properties.platform AS platform,
        count(DISTINCT distinct_id) AS dau,
        countIf(event = 'app_opened') AS opens,
        countIf(event = 'question_answered') AS answers,
        countIf(event = 'quiz_started') AS quizzes,
        countIf(event = 'quiz_completed') AS quizzes_done,
        countIf(event = 'quiz_started' AND properties.mode = 'mock') AS mocks,
        countIf(event = 'mock_completed') AS mocks_done,
        countIf(event = 'onboarding_completed') AS onboarded,
        count(DISTINCT if(${STARTED}, distinct_id, NULL)) AS started,
        count(DISTINCT if(${REACHED5}, distinct_id, NULL)) AS reached_five,
        count(DISTINCT if(event = 'onboarding_more_started', distinct_id, NULL)) AS more_started,
        count(DISTINCT if(event = 'onboarding_check_answered' AND toFloat(properties.index) >= 10, distinct_id, NULL)) AS first10,
        count(DISTINCT if(event = 'onboarding_engaged', distinct_id, NULL)) AS engaged,
        count(DISTINCT if(event = 'onboarding_left', distinct_id, NULL)) AS left_run,
        count(DISTINCT if(event = 'onboarding_resumed', distinct_id, NULL)) AS resumed,
        countIf(event = 'drill_answered') AS drills,
        countIf(event = 'app_opened' AND coalesce(properties.from, '') != '') AS from_site,
        countIf(event = 'rate_link_opened') AS rate_links,
        countIf(event LIKE '%review_prompt%') AS review_prompts,
        countIf(event LIKE '%paywall%') AS paywall,
        countIf(event = 'purchase_started') AS checkouts,
        countIf(event = 'purchase_completed') AS purchases,
        countIf(event = 'trial_started') AS trials,
        countIf(event = 'purchase_cancelled') AS backed_out,
        countIf(event = 'arcade_game_started') AS arcade_plays,
        countIf(event = 'arcade_game_completed') AS arcade_done,
        countIf(event = 'reference_opened') AS reference_views,
        countIf(event = 'reference_opened' AND properties.kind IN ('sheet', 'guide')) AS sheet_views,
        countIf(event = 'sheet_pdf_opened') AS sheet_pdfs,
        countIf(event = 'sheet_shared') AS sheet_shares
      FROM events WHERE ${since} AND ${APP}
      GROUP BY day, brand, platform HAVING day >= toDate('${from}') ORDER BY day LIMIT 50000`,
    // Each event counts toward its own day and the six after it: distinct devices over the 7 days ending on `day`
    // Since 2026-11-24 it also counts the devices left out (LEFT_OUT_RULE) over the same 7 days, and how many of them
    // were our own (Claude browser): the "left out" line on the Apps and PostHog tabs
    weekly: `SELECT day, brand, platform, count(DISTINCT if(lo = 0, id, NULL)) AS wau,
        count(DISTINCT if(lo = 1, id, NULL)) AS left_out, count(DISTINCT if(lo = 1 AND own = 1, id, NULL)) AS left_out_own
      FROM (SELECT addDays(${DAY}, n) AS day, properties.brand AS brand, properties.platform AS platform, distinct_id AS id,
          if(distinct_id IN (${LEFT_OUT_IDS}), 1, 0) AS lo, if(${OWN}, 1, 0) AS own
        FROM events ARRAY JOIN [0, 1, 2, 3, 4, 5, 6] AS n
        WHERE timestamp >= toDateTime('${addDays(from, -7)} 00:00:00') AND ${APP_BASE})
      WHERE day >= toDate('${from}') AND day <= toDate('${today}')
      GROUP BY day, brand, platform ORDER BY day LIMIT 50000`,
    // A device's first event ever; "new" when its app_opened that day says days_since_install 0 (devices from before
    // analytics was switched on have older installs, so they are first_seen but not new). The same pass gives the
    // first-run funnel (2026-11-23, PostHog tab): first_quiz = of those devices, how many ever answered a question or
    // started a quiz; day2 = how many came back the next calendar day (Chicago)
    newUsers: `SELECT toDate(toTimeZone(first, '${TZ}')) AS day, brand, platform, count() AS first_seen, countIf(fresh > 0) AS new_users,
        countIf(quizzed > 0) AS first_quiz, countIf(has(days, addDays(toDate(toTimeZone(first, '${TZ}')), 1))) AS day2,
        countIf(arrayCount(x -> x = toDate(toTimeZone(first, '${TZ}')), answer_days) >= 10) AS activated
      FROM (SELECT distinct_id, min(timestamp) AS first, argMin(properties.brand, timestamp) AS brand, argMin(properties.platform, timestamp) AS platform,
          countIf(event = 'app_opened' AND toFloat(properties.days_since_install) = 0) AS fresh,
          countIf(event IN ('question_answered', 'quiz_started')) AS quizzed,
          groupUniqArray(${DAY}) AS days, groupArrayIf(${DAY}, event = 'question_answered') AS answer_days, if(${LEFT_OUT_HAVING}, 1, 0) AS lo
        FROM events WHERE timestamp >= toDateTime('${R.since} 00:00:00') AND ${APP_BASE} GROUP BY distinct_id)
      WHERE day >= toDate('${from}') AND lo = 0 GROUP BY day, brand, platform ORDER BY day LIMIT 50000`,
    // Left-out devices (LEFT_OUT_RULE) are flagged in this same per-device pass (lo) rather than with NOT IN: on
    // 2026-11-24 PostHog refused a NOT IN subquery inside this grouped subquery, while the other queries took it.
    // The query above without the funnel, asked only if that one fails, so new users never go missing for a night
    newUsersPlain: `SELECT toDate(toTimeZone(first, '${TZ}')) AS day, brand, platform, count() AS first_seen, countIf(fresh > 0) AS new_users
      FROM (SELECT distinct_id, min(timestamp) AS first, argMin(properties.brand, timestamp) AS brand, argMin(properties.platform, timestamp) AS platform,
          countIf(event = 'app_opened' AND toFloat(properties.days_since_install) = 0) AS fresh, if(${LEFT_OUT_HAVING}, 1, 0) AS lo
        FROM events WHERE timestamp >= toDateTime('${R.since} 00:00:00') AND ${APP_BASE} GROUP BY distinct_id)
      WHERE day >= toDate('${from}') AND lo = 0 GROUP BY day, brand, platform ORDER BY day LIMIT 50000`,
    // posthog-react-native's first launch after an install. It fires before the brand is registered, so the brand
    // comes from the app's bundle id ($app_namespace) and the platform from $os (iOS and iPadOS are ios)
    installs: `SELECT ${DAY} AS day,
        multiIf(properties.$app_namespace LIKE '%icubasics%', 'icu', properties.$app_namespace LIKE '%rnbasics%', 'rn', properties.$app_namespace LIKE '%medicbasics%', 'medic', properties.$app_namespace LIKE '%erbasics%', 'er', properties.$app_namespace LIKE '%respiratorybasics%', 'rt', properties.$app_namespace LIKE '%ekgtechbasics%', 'ekg', properties.$app_namespace LIKE '%npbasics%', 'np', properties.$app_namespace LIKE '%pharmtechbasics%', 'pharm', properties.$app_namespace LIKE '%medlabbasics%', 'lab', properties.$app_namespace LIKE '%crnabasics%', 'crna', properties.$app_namespace LIKE '%pabasics%', 'pa', properties.$app_namespace LIKE '%gradschoolbasics%', 'grad', '') AS brand,
        if(properties.$os = 'Android', 'android', 'ios') AS platform, count() AS installs
      FROM events WHERE ${since} AND event = 'Application Installed' AND ${NOT_ROBOT} AND ${NOT_LEFT_OUT}
      GROUP BY day, brand, platform HAVING day >= toDate('${from}') AND brand != '' ORDER BY day LIMIT 50000`,
    // kind: site_outbound_click's kind; links_click's link (app_store, play, website, family_<brand>, ...); 'links' for a
    // page view of a /links page (basics-links), so those can be told apart from the rest of the site
    sites: `SELECT day, site, brand, event, kind, source, count() AS n FROM (
        SELECT ${DAY} AS day, properties.site AS site, properties.brand AS brand, event,
          if(event = '$pageview', if(properties.$lib = 'basics-links', 'links', ''), coalesce(nullIf(properties.kind, ''), properties.link, '')) AS kind,
          ${SITE_SOURCE_INPUT} AS r, ${SOURCE} AS source
        FROM events WHERE ${since} AND properties.$lib IN ('basics-site', 'basics-links') AND event IN ('$pageview', 'site_outbound_click', 'links_click') AND ${NOT_INTERNAL})
      WHERE day >= toDate('${from}') GROUP BY day, site, brand, event, kind, source ORDER BY day LIMIT 50000`,
    // Today, yesterday and the day before, each counted only up to the current time of day (Chicago), so today so far
    // can be compared with yesterday at the same hour
    sameHour: `SELECT ${DAY} AS day, properties.brand AS brand, properties.platform AS platform,
        count(DISTINCT distinct_id) AS dau,
        countIf(event = 'question_answered') AS answers,
        countIf(event = 'quiz_completed') AS quizzes_done,
        countIf(event = 'mock_completed') AS mocks_done,
        countIf(event = 'onboarding_completed') AS onboarded
      FROM events WHERE timestamp >= toDateTime('${addDays(today, -3)} 00:00:00') AND ${APP}
        AND toHour(toTimeZone(timestamp, '${TZ}')) * 3600 + toMinute(toTimeZone(timestamp, '${TZ}')) * 60 + toSecond(toTimeZone(timestamp, '${TZ}')) <= ${secondsNow()}
      GROUP BY day, brand, platform HAVING day >= toDate('${addDays(today, -2)}') ORDER BY day LIMIT 1000`,
    // Question milestones (2026-11-30, Basics Social's PostHog tab): devices per app that have answered 50, 100 and 200
    // or more questions in all, counted since the left-out rule's start (analytics began in 2026). One id per phone or
    // browser, our own devices and bots left out like every other app number (flagged in this per-device pass, as in
    // newUsers, since PostHog refused NOT IN inside a grouped subquery)
    milestones: `SELECT brand, countIf(n > 0) AS devices, countIf(n >= 50) AS q50, countIf(n >= 100) AS q100, countIf(n >= 200) AS q200
      FROM (SELECT distinct_id, argMax(properties.brand, timestamp) AS brand, countIf(event = 'question_answered') AS n,
          if(${LEFT_OUT_HAVING}, 1, 0) AS lo
        FROM events WHERE timestamp >= toDateTime('${R.since} 00:00:00') AND ${APP_BASE} GROUP BY distinct_id)
      WHERE lo = 0 GROUP BY brand ORDER BY brand LIMIT 100`,
    // Every event in the last 30 days by app and platform, with 7-day, prior-7-day and 24-hour counts, devices, and a
    // detail for the usage events (Basics Social's PostHog tab, "How people use the app"): tab_opened's tab, a quiz's
    // mode, an arcade game, a Reference page (kind/id), a sheet id (PDF, share), a drill id, and a website sheet page
    events: `SELECT event, coalesce(properties.platform, if(properties.$lib = 'basics-site', 'site', '')) AS platform,
        coalesce(properties.brand, '') AS brand, ${DETAIL} AS detail,
        count() AS n, countIf(timestamp >= now() - INTERVAL 7 DAY) AS n7,
        countIf(timestamp >= now() - INTERVAL 14 DAY AND timestamp < now() - INTERVAL 7 DAY) AS p7,
        countIf(timestamp >= now() - INTERVAL 1 DAY) AS n1,
        count(DISTINCT distinct_id) AS users, count(DISTINCT if(timestamp >= now() - INTERVAL 7 DAY, distinct_id, NULL)) AS users7,
        avg(if(event IN ('arcade_game_completed', 'quiz_completed', 'mock_completed', 'drill_completed'), toFloat(properties.score), NULL)) AS avg_score
      FROM events WHERE timestamp >= now() - INTERVAL 30 DAY AND ${NOT_LEFT_OUT} GROUP BY event, platform, brand, detail ORDER BY n DESC LIMIT 5000`,
    // The events query as it was before the usage detail, asked only if that one fails
    eventsPlain: `SELECT event, coalesce(properties.platform, if(properties.$lib = 'basics-site', 'site', '')) AS platform,
        if(event = 'tab_opened', coalesce(properties.tab, ''), '') AS detail,
        count() AS n, countIf(timestamp >= now() - INTERVAL 7 DAY) AS n7, countIf(timestamp >= now() - INTERVAL 1 DAY) AS n1
      FROM events WHERE timestamp >= now() - INTERVAL 30 DAY AND ${NOT_LEFT_OUT} GROUP BY event, platform, detail ORDER BY n DESC LIMIT 600`,
  };
};

async function query(project, key, name, sql) {
  const res = await fetch(`${HOST}/api/projects/${project}/query/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query: sql }, name: `basics-social ${name}` }),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`${name}: HTTP ${res.status} ${text.slice(0, 200)}`); }
  if (!res.ok || json.error) throw new Error(`${name}: HTTP ${res.status} ${json.detail ?? json.error ?? ''}`.trim());
  const cols = json.columns ?? [];
  return (json.results ?? []).map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
}

const num = (v) => Number(v) || 0;

/** One milestones row: devices that answered any question, and those at 50, 100 and 200 or more. */
export const milestoneRow = (r) => ({ brand: String(r.brand ?? ''), devices: num(r.devices), q50: num(r.q50), q100: num(r.q100), q200: num(r.q200) });

/** Query rows → store lines for the days fetched. */
export function toLines({ daily, weekly, newUsers, installs, sites }) {
  const apps = new Map();
  const app = (r) => {
    const k = `${String(r.day).slice(0, 10)}|${r.brand}|${r.platform}`;
    if (!apps.has(k)) apps.set(k, { date: String(r.day).slice(0, 10), kind: 'app', brand: r.brand, platform: r.platform, dau: 0, wau: 0, leftOut: 0, leftOutOwn: 0, newUsers: 0, firstSeen: 0, firstQuiz: 0, day2: 0, installs: 0, opens: 0, answers: 0, quizzes: 0, quizzesDone: 0, mocks: 0, mocksDone: 0, onboarded: 0, started: 0, reachedFive: 0, activated: 0, moreStarted: 0, first10: 0, engaged: 0, leftRun: 0, resumed: 0, drills: 0, fromSite: 0, rateLinks: 0, reviewPrompts: 0, paywall: 0, checkouts: 0, purchases: 0, trials: 0, backedOut: 0, arcadePlays: 0, arcadeDone: 0, referenceViews: 0, sheetViews: 0, sheetPdfs: 0, sheetShares: 0 });
    return apps.get(k);
  };
  for (const r of daily) Object.assign(app(r), { dau: num(r.dau), opens: num(r.opens), answers: num(r.answers), quizzes: num(r.quizzes), quizzesDone: num(r.quizzes_done), mocks: num(r.mocks), mocksDone: num(r.mocks_done), onboarded: num(r.onboarded), started: num(r.started), reachedFive: num(r.reached_five), moreStarted: num(r.more_started), first10: num(r.first10), engaged: num(r.engaged), leftRun: num(r.left_run), resumed: num(r.resumed), drills: num(r.drills), fromSite: num(r.from_site), rateLinks: num(r.rate_links), reviewPrompts: num(r.review_prompts), paywall: num(r.paywall), checkouts: num(r.checkouts), purchases: num(r.purchases), trials: num(r.trials), backedOut: num(r.backed_out), arcadePlays: num(r.arcade_plays), arcadeDone: num(r.arcade_done), referenceViews: num(r.reference_views), sheetViews: num(r.sheet_views), sheetPdfs: num(r.sheet_pdfs), sheetShares: num(r.sheet_shares) });
  for (const r of weekly ?? []) Object.assign(app(r), { wau: num(r.wau), leftOut: num(r.left_out), leftOutOwn: num(r.left_out_own) });
  for (const r of newUsers ?? []) Object.assign(app(r), { newUsers: num(r.new_users), firstSeen: num(r.first_seen), firstQuiz: num(r.first_quiz), day2: num(r.day2), activated: num(r.activated) });
  for (const r of installs ?? []) app(r).installs = num(r.installs);
  const siteMap = new Map();
  for (const r of sites) {
    const date = String(r.day).slice(0, 10);
    const k = `${date}|${r.site}`;
    if (!siteMap.has(k)) siteMap.set(k, { date, kind: 'site', site: r.site, brand: r.brand, pageviews: 0, landings: 0, instagram: 0, tiktok: 0, youtube: 0, search: 0, direct: 0, other: 0, storeClicks: 0, appClicks: 0, linksViews: 0, linkClicks: 0 });
    const s = siteMap.get(k);
    const n = num(r.n);
    if (r.event === '$pageview') {
      s.pageviews += n;
      if (r.kind === 'links') s.linksViews += n;
      if (r.source !== 'internal') { s.landings += n; s[r.source] = (s[r.source] ?? 0) + n; }
    } else if (r.kind === 'app') s.appClicks += n;
    else if (r.kind === 'app_store' || r.kind === 'play') s.storeClicks += n;
    // the rest of a /links page's buttons: the brand's site (website), a sister app's links (family_<brand>), ...
    else if (r.event === 'links_click') s.linkClicks += n;
  }
  return [...apps.values(), ...siteMap.values()];
}

/** The events query's rows → the event list (by event and platform), the screens (tab_opened by tab and platform) and
 * the usage rows (every row with a detail, by app and platform) for the PostHog tab. Counts add up; devices do not, so
 * `users` is kept per row only. */
export function eventLists(rows) {
  const ev = new Map(), sc = new Map();
  const usage = [];
  for (const r of rows) {
    const platform = r.platform || '';
    const detail = r.detail ?? r.tab ?? '';
    const k = `${r.event}|${platform}`;
    if (!ev.has(k)) ev.set(k, { event: r.event, platform, count: 0, n7: 0, n1: 0 });
    const e = ev.get(k);
    e.count += num(r.n); e.n7 += num(r.n7); e.n1 += num(r.n1);
    if (r.event === 'tab_opened' && detail) {
      const sk = `${detail}|${platform}`;
      if (!sc.has(sk)) sc.set(sk, { tab: detail, platform, count: 0, n7: 0, n1: 0 });
      const x = sc.get(sk); x.count += num(r.n); x.n7 += num(r.n7); x.n1 += num(r.n1);
    }
    if (detail && 'brand' in r) {
      const u = { event: r.event, detail, brand: r.brand || '', platform, n: num(r.n), n7: num(r.n7), p7: num(r.p7), n1: num(r.n1), users: num(r.users), users7: num(r.users7) };
      if (r.avg_score !== null && r.avg_score !== undefined && Number.isFinite(Number(r.avg_score))) u.avgScore = Math.round(Number(r.avg_score) * 10) / 10;
      usage.push(u);
    }
  }
  return { events: [...ev.values()].sort((a, b) => b.count - a.count), screens: [...sc.values()].sort((a, b) => b.count - a.count), usage };
}

const BACKFILL = 'left-out-2026-11-24';
const BACKFILL_DAYS = 63;
// The fields each extra query fills: when one is not answered, the refetched days keep their saved values
const FIELDS_OF = { weekly: ['wau', 'leftOut', 'leftOutOwn'], newUsers: ['newUsers', 'firstSeen', 'firstQuiz', 'day2', 'activated'], installs: ['installs'] };
/** New lines, with the saved values of a query that failed tonight carried over (instead of zeros). Pure. */
export function keepSaved(lines, saved, missed) {
  if (!missed.length) return lines;
  const old = new Map(saved.filter((r) => r.kind === 'app').map((r) => [`${r.date}|${r.brand}|${r.platform}`, r]));
  return lines.map((l) => {
    const o = l.kind === 'app' && old.get(`${l.date}|${l.brand}|${l.platform}`);
    if (!o) return l;
    const c = { ...l };
    for (const name of missed) for (const f of FIELDS_OF[name] ?? []) if (f in o) c[f] = o[f];
    return c;
  });
}

function save(lines, from, state) {
  fs.mkdirSync(DIR, { recursive: true });
  const kept = readLines(file('posthog.jsonl')).filter((r) => r.date < from);
  const all = [...kept, ...lines].sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind) || String(a.brand ?? a.site).localeCompare(String(b.brand ?? b.site)) || String(a.platform ?? '').localeCompare(String(b.platform ?? '')));
  fs.writeFileSync(file('posthog.jsonl'), all.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(file('posthog-state.json'), JSON.stringify(state, null, 2) + '\n');
}

export async function fetchPostHog() {
  const state = readJson(file('posthog-state.json'), {});
  const fake = process.env.POSTHOG_FAKE === '1';
  const key = fake ? 'fake' : readSecret('POSTHOG_PERSONAL_API_KEY');
  const project = (fake ? '636811' : readSecret('POSTHOG_PROJECT_ID')) || '636811';
  const done = (status, message, extra = {}) => {
    Object.assign(state, { status, message, checkedAt: new Date().toISOString(), project, ...extra });
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file('posthog-state.json'), JSON.stringify(state, null, 2) + '\n');
  };
  if (!key) { log(`no key in the keychain (${SETUP}); skipped`); done('missing', `no PostHog key in the keychain: ${SETUP}`); return 0; }
  const first = !fs.existsSync(file('posthog.jsonl'));
  // Once after the left-out rule (2026-11-24): refetch BACKFILL_DAYS so the 8-week day-of-week view is filtered too.
  // Same 7 queries, a wider window; marked done only when every app query worked
  const backfill = !first && state.backfill !== BACKFILL;
  const days = first ? FIRST_DAYS : backfill ? Math.max(RECENT_DAYS, BACKFILL_DAYS) : RECENT_DAYS;
  const from = addDays(today, -days + 1);
  const q = queries(days);
  // Ask for the left-out ids once and write them into every query as a list (2026-11-28): as a subquery inside each
  // query, daily kept hitting PostHog's max execution time (HTTP 504 most nights since 11-22); with the list it takes
  // about a second. If the ids query fails, the queries keep the subquery
  try {
    const ids = (await query(project, key, 'leftOutIds', LEFT_OUT_IDS)).map((r) => `'${String(r.distinct_id).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
    const list = ids.length ? ids.join(', ') : `''`;
    for (const name of Object.keys(q)) q[name] = q[name].split(LEFT_OUT_IDS).join(list);
  } catch (e) { log(`left-out ids: ${scrub(e.message)}; queries keep the subquery`); }
  try {
    const rows = {};
    const missed = [];
    for (const name of ['daily', 'weekly', 'newUsers', 'installs', 'sites']) {
      try { rows[name] = await query(project, key, name, q[name]); } catch (e) {
        // The funnel columns are new (2026-11-23): if that query fails, ask the plain one once so new users stay
        if (name === 'newUsers') {
          log(`${scrub(e.message)}; asking new users without the funnel`);
          try { rows[name] = await query(project, key, 'newUsersPlain', q.newUsersPlain); continue; } catch (e2) { e = e2; }
        }
        // WAU and new users are extras: keep the daily numbers when one of them fails
        if (name === 'weekly' || name === 'newUsers' || name === 'installs') { log(`${scrub(e.message)}; ${name} left out`); rows[name] = []; missed.push(name); } else throw e;
      }
    }
    let events = state.events ?? [];
    let screens = state.screens ?? [];
    let usage = state.usage ?? [];
    try { ({ events, screens, usage } = eventLists(await query(project, key, 'events', q.events))); } catch (e) {
      // The usage detail is new (2026-11-23): if that query fails, ask the plain list once and keep the old usage rows
      log(`events list: ${scrub(e.message)}; asking the plain list`);
      try { ({ events, screens } = eventLists(await query(project, key, 'eventsPlain', q.eventsPlain))); } catch (e2) { log(`events list: ${scrub(e2.message)}`); }
    }
    let sameHour = null;
    try {
      const asOf = new Date().toISOString();
      sameHour = { asOf, rows: (await query(project, key, 'sameHour', q.sameHour)).map((r) => ({ date: String(r.day).slice(0, 10), brand: r.brand, platform: r.platform, dau: num(r.dau), answers: num(r.answers), quizzesDone: num(r.quizzes_done), mocksDone: num(r.mocks_done), onboarded: num(r.onboarded) })) };
    } catch (e) { log(`same-hour comparison: ${scrub(e.message)}`); }
    // Kept from the night before when the query fails, so the card never goes blank for a night
    let milestones = state.milestones ?? null;
    try {
      milestones = { asOf: new Date().toISOString(), since: R.since, rows: (await query(project, key, 'milestones', q.milestones)).map(milestoneRow) };
    } catch (e) { log(`question milestones: ${scrub(e.message)}; last saved tally kept`); }
    const lines = keepSaved(toLines(rows), readLines(file('posthog.jsonl')), missed);
    if (backfill && !missed.length) state.backfill = BACKFILL;
    Object.assign(state, { status: 'ok', message: `${lines.length} lines for ${from} to ${today}${missed.length ? `; ${missed.join(', ')} not answered tonight, saved numbers kept` : ''}`, checkedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), from, to: today, project, events, screens, usage, sameHour, milestones, fake: fake || undefined });
    save(lines, from, state);
    log(`${lines.filter((l) => l.kind === 'app').length} app lines, ${lines.filter((l) => l.kind === 'site').length} site lines, ${from} to ${today}${first ? ' (first run)' : ''}`);
    return 0;
  } catch (e) {
    const msg = scrub(e.message);
    log(`ERROR ${msg}`);
    done('error', /HTTP (401|403)/.test(msg) ? `PostHog refused the key (${msg}); store a new read-only key: ${SETUP}` : msg);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const i = process.argv.indexOf('--if-stale');
  if (i > 0) {
    const hours = Number(process.argv[i + 1] || 3);
    const st = readJson(file('posthog-state.json'), {});
    const last = Date.parse(st.checkedAt ?? '');
    if (last && Date.now() - last < hours * 3600000) { log(`last fetch ${st.checkedAt}, under ${hours} h ago; skipped`); process.exit(0); }
  }
  process.exit(await fetchPostHog());
}
