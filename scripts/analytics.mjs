// Nightly analytics for Alex's Instagram accounts (the nine Basics ones, @runonrhea, @thewinerybooks,
// @franchifi, @griptheorywheels) and the YouTube channels in youtube-channels.mjs (@TheRNBasics as account
// "yt", @Rheafi as "yt-rheafi"). Runs ONLY on
// Alex's Mac (launchd/com.icubasics.analytics.plist, 2 AM Pacific): insights are private and this
// repository is public, so nothing here writes into the repository. Credentials come from the login
// keychain (scripts/setup-keychain.sh, scripts/setup-youtube.sh); every API call is a read.
//
//   node scripts/analytics.mjs             # fetch tonight's numbers, then rebuild the dashboard
//   node scripts/analytics.mjs fetch       # fetch only
//   node scripts/analytics.mjs dashboard   # rebuild dashboard.html from what is stored
//   node scripts/analytics.mjs --only instagram      # Instagram only; YouTube calls none and keeps its stored numbers
//   INSIGHTS_DAYS=7 node scripts/analytics.mjs       # ask only about Reels from the last 7 days; older Reels keep their lines
//   FIXTURES=1 ANALYTICS_DIR=/tmp/x node scripts/analytics.mjs   # made-up data, no network (testing)
//
// Store (ANALYTICS_DIR, default ~/basics-growth-work/analytics/):
//   accounts.jsonl   one line per account per day: followers (Instagram followers_count, YouTube subscriberCount).
//                    A second run the same day replaces that day's line. Lines with "estimated": true are
//                    backfilled history (see backfillFollowers), rebuilt on every run and never kept where a
//                    measured line exists for that day.
//   media.jsonl      one line per Reel or video per night with its lifetime totals
//   media-meta.json  per Reel or video: account, posted time, title, permalink, topic, slot
//   state.json       no secrets: per Instagram account the keychain token's last refresh and expiry
//                    (igTokens.<account>.refreshedAt / expiresAt; igRefreshedAt is the older copy of refreshedAt;
//                    a system-user token is recorded as { kind: 'system-user', neverExpires: true } instead)
//                    and how the last fetch went (igAccounts.<account>.status: ok, missing (no token), error)
//   dashboard.html   static page built from the above
//   posthog.jsonl, posthog-state.json   app and website usage, written by scripts/posthog.mjs. This job does not
//                    call PostHog: only a manual Refresh in the Basics Social app does.
//
// Metric names checked against the docs on 2026-11-03:
//   Instagram media insights (graph.instagram.com, Instagram API with Instagram Login, needs
//   instagram_business_manage_insights): views, reach, saved, shares, likes, comments,
//   total_interactions, ig_reels_avg_watch_time, ig_reels_video_view_total_time (both in milliseconds).
//   plays, clips_replays_count, ig_reels_aggregated_all_plays_count and impressions were removed
//   April 21, 2025, video_views January 8, 2025. Insights can lag up to 48 hours and are kept 2 years.
//   The same metric names, media fields (id, caption, media_type, media_product_type, timestamp, permalink), user
//   fields (id, username, followers_count, media_count) and follower_count user insight work on graph.facebook.com
//   with Facebook Login (instagram_basic, instagram_manage_insights, pages_read_engagement), checked 2026-11-18.
//   YouTube Analytics v2 reports, dimension video (needs maxResults ≤ 200 and a sort): views,
//   estimatedMinutesWatched, averageViewDuration (seconds), likes, subscribersGained. These lag 2-3 days.
//   Follower history (2026-11-04): Instagram user insights follower_count (period=day, new followers per day,
//   last 30 days, not the current day) is returned only for accounts with 100+ followers (an account
//   under 100 gets {"data":[]}); YouTube Analytics dimension day with subscribersGained,subscribersLost
//   covers the whole channel history.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readSecret, writeSecret } from './keychain.mjs';
import { CHANNELS } from './youtube-channels.mjs';

const TZ = 'America/Chicago';
// Two kinds of token, as in publish.mjs: Instagram-login tokens (IGAA..., icu, rn, medic, rhea, winery, franchifi,
// gripwheels) use graph.instagram.com and are refreshed here before their 60 days run out; Unified-login system-user
// tokens (EAA..., the Basics Posting app from 2026-11-18: rt, er, ekg, np, pharm, lab) work only on
// graph.facebook.com and never expire, so they are never refreshed.
const IG_GRAPH = 'https://graph.instagram.com/v25.0';
const FB_GRAPH = 'https://graph.facebook.com/v25.0';
const isSystemUser = (token) => String(token || '').startsWith('EAA');
const graphFor = (token) => (isSystemUser(token) ? FB_GRAPH : IG_GRAPH);
const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = process.env.ANALYTICS_DIR || path.join(os.homedir(), 'basics-growth-work/analytics');
const fixtures = process.env.FIXTURES === '1';
// Reels older than this keep their last stored numbers instead of being fetched every night
const INSIGHTS_DAYS = Number(process.env.INSIGHTS_DAYS || 120);
// IG_FOLLOWERS_ONLY=1 (Basics Social nightly.sh, Alex 2026-12-18): one profile call per Instagram account, no Reels,
// insights or follower history; saved Reel lines are kept
const IG_FOLLOWERS_ONLY = process.env.IG_FOLLOWERS_ONLY === '1';
// IG_OFF=1 (Alex 2026-12-22, "stop all auto interactions to our instagrams"): no Instagram call at all, not even followers
const IG_OFF = process.env.IG_OFF === '1';
const REFRESH_DAYS = 7;

// --only instagram skips YouTube. Anything else starting with -- stops here, before any call, so a typo can never become a full fetch.
const args = process.argv.slice(2);
const onlyAt = args.indexOf('--only');
const only = onlyAt >= 0 ? args[onlyAt + 1] : null;
const positional = args.filter((_, i) => onlyAt < 0 || (i !== onlyAt && i !== onlyAt + 1));
if ((onlyAt >= 0 && only !== 'instagram') || positional.some((a) => a.startsWith('--'))) {
  console.error('Usage: node scripts/analytics.mjs [fetch|dashboard] [--only instagram]');
  process.exit(2);
}
// A partial run asks about only some Reels or sources, so what it did not ask about (or could not read) must keep its lines.
const partial = Boolean(only) || process.env.INSIGHTS_DAYS !== undefined || IG_FOLLOWERS_ONLY || IG_OFF;

// Keychain names IG_USER_ID<suffix> / IG_ACCESS_TOKEN<suffix> (sh scripts/setup-keychain.sh <account>).
// userId is the account's Instagram user ID (not secret), used when the keychain has a token but no ID.
// Keep in step with info() in setup-keychain.sh.
const IG_ACCOUNTS = [
  { account: 'icu', label: '@icubasics', suffix: '', userId: '17841423460793482' },
  { account: 'rn', label: '@rnbasicsnclex', suffix: '_RN', userId: '17841429422921068' },
  { account: 'medic', label: '@themedicbasics', suffix: '_MEDIC', userId: '17841420840594491' },
  // rt, er, ekg, np, pharm, lab: system-user tokens (EAA...) from the Basics Posting app, read through graph.facebook.com
  { account: 'rt', label: '@respiratorytherapybasics', suffix: '_RT', userId: '17841480403371899' },
  { account: 'er', label: '@theerbasics', suffix: '_ER', userId: '17841479868648523' },
  { account: 'ekg', label: '@ekgtechbasics', suffix: '_EKG', userId: '17841458933751960' },
  { account: 'np', label: '@npbasics', suffix: '_NP', userId: '17841445521547936' },
  { account: 'pharm', label: '@pharmtechbasics', suffix: '_PHARM', userId: '17841455056336896' },
  { account: 'lab', label: '@medlabbasics', suffix: '_LAB', userId: '17841453290927626' },
  // { account: 'rhea', label: '@runonrhea', suffix: '_RHEA', userId: '17841426819974871' }, // off 2026-11-22: login refused, may be blocked (Alex)
  { account: 'winery', label: '@thewinerybooks', suffix: '_WINERY', userId: '17841433053134440' },
  { account: 'franchifi', label: '@franchifi', suffix: '_FRANCHIFI', userId: '17841451921105656' },
  { account: 'gripwheels', label: '@griptheorywheels', suffix: '_GRIPWHEELS', userId: '17841425472380435' },
];
const IG_METRICS = ['views', 'reach', 'saved', 'shares', 'likes', 'comments', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time'];
const YT_METRICS = ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'likes', 'subscribersGained'];
const SLOTS = { reel: '7 AM', morning: '7 AM', short: 'noon', afternoon: '3 PM', feature: '6 PM', recap: 'recap' };
// Evening Reel (publish.mjs eveningHour): 6 PM until 2026-11-17; from 2026-11-18 icu, rn and medic alternate 6 PM (even
// dates) and 8 PM (odd dates), every other brand posts at 8 PM
const eveningSlot = (brand, date) => (date < '2026-11-18' || (['icu', 'rn', 'medic'].includes(brand) && Number(date.slice(8, 10)) % 2 === 0) ? '6 PM' : '8 PM');

const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const file = (name) => path.join(DIR, name);
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const readLines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const chicagoHour = (iso) => Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hour12: false }).format(new Date(iso))) % 24;
// Errors can echo request URLs, which carry the Instagram token; strip anything token-like before logging
const scrub = (s) => String(s).replace(/access_token=[^&\s"]+/g, 'access_token=…').replace(/\b(IG|EA)[A-Za-z0-9_-]{40,}/g, '…');

// ---------- Instagram ----------

async function ig(token, endpoint, params = {}) {
  const GRAPH = graphFor(token);
  const url = endpoint.startsWith('https://') ? new URL(endpoint) : new URL(`${GRAPH}/${endpoint}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('access_token', token);
  const res = await fetch(url);
  const json = await res.json();
  if (!res.ok || json.error) {
    const e = new Error(`${endpoint.split('?')[0].replace(GRAPH, '')}: ${json.error?.message ?? res.status}`);
    e.code = json.error?.code;
    throw e;
  }
  return json;
}
// Missing permission (10, 200) or a bad token (190): asking metric by metric would only fail nine more times
const PERMISSION_CODES = [10, 190, 200];

/** Refreshes the keychain copy of a long-lived token once a week so it never reaches its 60 days. */
async function maybeRefresh(acct, token, state) {
  // A system-user token never expires and has no refresh call: record that, so the Basics Social app shows no expiry
  if (isSystemUser(token)) {
    (state.igTokens ??= {})[acct.account] = { kind: 'system-user', neverExpires: true, checkedAt: new Date().toISOString() };
    if (state.igRefreshedAt) delete state.igRefreshedAt[acct.account];
    return token;
  }
  const last = state.igTokens?.[acct.account]?.refreshedAt ?? state.igRefreshedAt?.[acct.account];
  if (last && Date.now() - Date.parse(last) < REFRESH_DAYS * 86400000) return token;
  try {
    const json = await ig(token, 'refresh_access_token', { grant_type: 'ig_refresh_token' });
    writeSecret(`IG_ACCESS_TOKEN${acct.suffix}`, json.access_token);
    const at = new Date();
    (state.igRefreshedAt ??= {})[acct.account] = at.toISOString();
    (state.igTokens ??= {})[acct.account] = { refreshedAt: at.toISOString(), expiresAt: new Date(at.getTime() + (json.expires_in || 60 * 86400) * 1000).toISOString() };
    log(`${acct.label}: keychain token refreshed (${Math.round(json.expires_in / 86400)} days)`);
    return json.access_token;
  } catch (e) {
    // A token under 24 hours old cannot be refreshed yet; keep using it
    log(`${acct.label}: token not refreshed (${scrub(e.message)})`);
    return token;
  }
}

/** One Reel's insights; if the combined request fails, asks metric by metric so one bad name costs only itself. */
async function reelInsights(token, id) {
  const read = (data) => Object.fromEntries((data ?? []).map((m) => [m.name, m.values?.[0]?.value ?? m.total_value?.value ?? null]));
  try {
    return { metrics: read((await ig(token, `${id}/insights`, { metric: IG_METRICS.join(',') })).data), errors: [] };
  } catch (e) {
    if (PERMISSION_CODES.includes(e.code)) return { metrics: {}, errors: [scrub(e.message)] };
    const metrics = {};
    const errors = [];
    for (const m of IG_METRICS) {
      try { Object.assign(metrics, read((await ig(token, `${id}/insights`, { metric: m })).data)); } catch (e) { errors.push(`${m}: ${scrub(e.message)}`); }
    }
    return { metrics, errors };
  }
}

/** Records how an account's last fetch went, for the Basics Social app's "needs setup" list. */
function status(state, acct, value, message) {
  const at = new Date().toISOString();
  const okAt = value === 'ok' ? at : state.igAccounts?.[acct.account]?.okAt;
  (state.igAccounts ??= {})[acct.account] = { label: acct.label, status: value, checkedAt: at, message, ...(okAt && { okAt }) };
}

async function fetchInstagram(acct, state) {
  const userId = readSecret(`IG_USER_ID${acct.suffix}`) || acct.userId;
  let token = readSecret(`IG_ACCESS_TOKEN${acct.suffix}`);
  if (!token) {
    log(`${acct.label}: no token in the keychain (sh scripts/setup-keychain.sh ${acct.account}); skipped`);
    status(state, acct, 'missing', `no token in the keychain: sh scripts/setup-keychain.sh ${acct.account}`);
    return null;
  }
  if (!userId) {
    log(`${acct.label}: no Instagram user ID in the keychain (sh scripts/setup-keychain.sh ${acct.account}); skipped`);
    status(state, acct, 'missing', `no user ID in the keychain: sh scripts/setup-keychain.sh ${acct.account}`);
    return null;
  }
  token = await maybeRefresh(acct, token, state);
  // Always the account's own ID, never `me` (a system-user token's `me` is the system user, not the Instagram account)
  const profile = await ig(token, userId, { fields: 'id,username,followers_count,media_count' });
  if (IG_FOLLOWERS_ONLY) {
    log(`${acct.label}: ${profile.followers_count} followers (followers only)`);
    status(state, acct, 'ok', 'followers only');
    return { account: { date: today, platform: 'instagram', account: acct.account, followers: profile.followers_count, mediaCount: profile.media_count }, rows: [], metas: {}, history: [] };
  }
  const cutoff = Date.now() - INSIGHTS_DAYS * 86400000;
  const reels = [];
  let next = `${userId}/media`;
  let params = { fields: 'id,caption,media_type,media_product_type,timestamp,permalink', limit: '50' };
  while (next) {
    const page = await ig(token, next, params);
    params = {};
    for (const m of page.data ?? []) if (m.media_product_type === 'REELS' && Date.parse(m.timestamp) >= cutoff) reels.push(m);
    const last = page.data?.[page.data.length - 1];
    next = last && Date.parse(last.timestamp) >= cutoff ? page.paging?.next?.replace(/&?access_token=[^&]+/, '') : null;
  }
  const rows = [];
  const metas = {};
  let failed = 0;
  for (const m of reels) {
    const { metrics, errors } = await reelInsights(token, m.id);
    if (errors.length) { failed++; if (failed <= 3) log(`${acct.label} ${m.id}: ${errors.join('; ')}`); }
    rows.push({ date: today, platform: 'instagram', account: acct.account, id: m.id, ...metrics });
    metas[m.id] = { platform: 'instagram', account: acct.account, posted: m.timestamp, permalink: m.permalink, title: (m.caption ?? '').split('\n')[0].slice(0, 120) };
  }
  log(`${acct.label}: ${profile.followers_count} followers, ${reels.length} Reels from the last ${INSIGHTS_DAYS} days${failed ? `, ${failed} with missing metrics` : ''}`);
  status(state, acct, 'ok', `${reels.length} Reels${failed ? `, ${failed} with missing metrics` : ''}`);
  let history = [];
  try { history = await igHistory(acct, token, userId, profile.followers_count); } catch (e) { log(`${acct.label}: no follower history (${scrub(e.message)})`); }
  return { account: { date: today, platform: 'instagram', account: acct.account, followers: profile.followers_count, mediaCount: profile.media_count }, rows, metas, history };
}

// ---------- follower history ----------

/** Reconstructs end-of-day totals backwards from today's total: total(D) = now − net gains on the days after D.
 *  gains: [[YYYY-MM-DD, net]]. Returns [{ date, followers }] for every day from `from` (or the first gain day)
 *  to yesterday. Days the API has not reported yet count as 0, so the latest jump lands on the last days. */
function backCount(now, gains, from) {
  const net = Object.fromEntries(gains);
  const start = from ?? gains.map((g) => g[0]).sort()[0];
  if (!start) return [];
  const out = [];
  let total = now;
  for (let d = today; d > start;) {
    total -= net[d] ?? 0;
    d = new Date(Date.parse(`${d}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
    out.push({ date: d, followers: Math.max(0, total) });
  }
  return out.reverse();
}

/** Instagram: new followers per day for the last 30 days (100+ followers only). follower_count counts follows, not
 *  unfollows, so the reconstructed totals are estimates. */
async function igHistory(acct, token, userId, followers) {
  const until = Math.floor(Date.now() / 1000);
  const json = await ig(token, `${userId}/insights`, { metric: 'follower_count', period: 'day', since: String(until - 30 * 86400), until: String(until) });
  const values = json.data?.[0]?.values ?? [];
  if (!values.length) { log(`${acct.label}: no follower history from Instagram (it needs 100+ followers; ${followers} now)`); return []; }
  // end_time is the end of the day the value covers (midnight Pacific, the following date in UTC)
  const gains = values.map((v) => [new Date(Date.parse(v.end_time) - 12 * 3600000).toISOString().slice(0, 10), Number(v.value) || 0]);
  return backCount(followers, gains, gains[0][0]);
}

// ---------- YouTube ----------

// Store tag per channel: @TheRNBasics keeps "yt" from before Rheafi existed
const ytAccount = (channel) => (channel.key === 'rn' ? 'yt' : `yt-${channel.key}`);

async function ytToken(channel) {
  const [id, secret, refresh] = ['YT_CLIENT_ID', 'YT_CLIENT_SECRET', channel.tokenAccount].map(readSecret);
  if (!id || !secret || !refresh) return null;
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: 'refresh_token' }) });
  const json = await res.json();
  if (!json.access_token) throw new Error(`YouTube token refresh failed: ${json.error ?? res.status} (rerun ${channel.setup})`);
  return json.access_token;
}

async function yt(token, url, params) {
  const res = await fetch(`${url}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${token}` } });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`${url.split('/').pop()}: ${json.error?.message ?? res.status}`);
  return json;
}

const isoSeconds = (d = '') => { const m = d.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) ?? []; return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0); };

async function fetchYouTube(channel) {
  const token = await ytToken(channel);
  if (!token) { log(`YouTube ${channel.handle}: not in the keychain (${channel.setup}); skipped`); return null; }
  const account = ytAccount(channel);
  const V3 = 'https://www.googleapis.com/youtube/v3';
  const ch = (await yt(token, `${V3}/channels`, { part: 'snippet,statistics,contentDetails', mine: 'true' })).items?.[0];
  if (!ch || !channel.matches(ch)) throw new Error(`the ${channel.tokenAccount} sign-in is not ${channel.handle} (got ${ch?.snippet?.title ?? 'no channel'})`);
  const ids = [];
  let pageToken = '';
  do {
    const page = await yt(token, `${V3}/playlistItems`, { part: 'contentDetails', playlistId: ch.contentDetails.relatedPlaylists.uploads, maxResults: '50', ...(pageToken && { pageToken }) });
    ids.push(...page.items.map((i) => i.contentDetails.videoId));
    pageToken = page.nextPageToken;
  } while (pageToken);
  const videos = {};
  for (let i = 0; i < ids.length; i += 50) {
    const page = await yt(token, `${V3}/videos`, { part: 'snippet,contentDetails,statistics,status', id: ids.slice(i, i + 50).join(','), maxResults: '50' });
    for (const v of page.items) videos[v.id] = v;
  }
  const report = await yt(token, 'https://youtubeanalytics.googleapis.com/v2/reports', {
    ids: 'channel==MINE', startDate: ch.snippet.publishedAt.slice(0, 10), endDate: today,
    metrics: YT_METRICS.join(','), dimensions: 'video', sort: '-views', maxResults: '200',
  });
  const cols = report.columnHeaders.map((h) => h.name);
  const stats = Object.fromEntries((report.rows ?? []).map((r) => [r[0], Object.fromEntries(cols.slice(1).map((c, i) => [c, r[i + 1]]))]));
  const rows = [];
  const metas = {};
  for (const [id, v] of Object.entries(videos)) {
    const s = stats[id] ?? {};
    rows.push({
      date: today, platform: 'youtube', account, id,
      views: s.views ?? 0, liveViews: Number(v.statistics?.viewCount ?? 0), minutesWatched: s.estimatedMinutesWatched ?? 0,
      avgViewDuration: s.averageViewDuration ?? 0, likes: s.likes ?? Number(v.statistics?.likeCount ?? 0), subscribersGained: s.subscribersGained ?? 0,
    });
    const seconds = isoSeconds(v.contentDetails?.duration);
    metas[id] = {
      platform: 'youtube', account, posted: v.status?.publishAt ?? v.snippet.publishedAt, title: v.snippet.title,
      permalink: seconds <= 180 ? `https://youtube.com/shorts/${id}` : `https://youtu.be/${id}`, format: seconds <= 180 ? 'short' : 'long', privacy: v.status?.privacyStatus,
    };
  }
  log(`YouTube ${ch.snippet.title}: ${ch.statistics.subscriberCount} subscribers, ${ids.length} videos`);
  const followers = Number(ch.statistics.subscriberCount);
  // Subscriber history: net subscribers per day since the channel began, counted back from today's total
  let history = [];
  try {
    const daily = await yt(token, 'https://youtubeanalytics.googleapis.com/v2/reports', {
      ids: 'channel==MINE', startDate: ch.snippet.publishedAt.slice(0, 10), endDate: today,
      metrics: 'subscribersGained,subscribersLost', dimensions: 'day', sort: 'day',
    });
    history = backCount(followers, (daily.rows ?? []).map(([day, gained, lost]) => [day, gained - lost]), ch.snippet.publishedAt.slice(0, 10));
  } catch (e) { log(`YouTube ${channel.handle}: no subscriber history (${scrub(e.message)})`); }
  return { account: { date: today, platform: 'youtube', account, followers, mediaCount: Number(ch.statistics.videoCount) }, rows, metas, history };
}

// ---------- topics and slots from the repository's markers ----------

/** mediaId / videoId → { kind, folder, brand } from the published markers on origin/main (read through git; the checkout is untouched)
 *  and the YouTube scheduler's state file. */
function markerIndex() {
  const git = (args, input) => execFileSync('git', ['-C', REPO_DIR, ...args], { encoding: 'utf8', input, maxBuffer: 64 << 20, stdio: ['pipe', 'pipe', 'ignore'] });
  try { git(['fetch', '-q', 'origin', 'main']); } catch { log('git fetch failed; using the last fetched origin/main'); }
  const paths = git(['ls-tree', '-r', '--name-only', 'origin/main', '--', 'published', 'published-rn', 'published-medic', 'published-rt', 'published-er', 'published-ekg', 'published-np', 'published-pharm', 'published-lab'])
    .split('\n').filter((p) => p.endsWith('.json'));
  const out = Buffer.from(git(['cat-file', '--batch'], paths.map((p) => `origin/main:${p}`).join('\n') + '\n'), 'utf8');
  const index = {};
  // --batch prints "<sha> blob <size>\n<content>\n" per object; size is in bytes
  let at = 0;
  for (const p of paths) {
    const nl = out.indexOf(10, at);
    const size = Number(out.subarray(at, nl).toString().split(' ')[2]);
    const body = out.subarray(nl + 1, nl + 1 + size).toString('utf8');
    at = nl + 1 + size + 1;
    try {
      const m = JSON.parse(body);
      const brand = p.startsWith('published-rn') ? 'rn' : p.startsWith('published-medic') ? 'medic' : p.startsWith('published-rt') ? 'rt' : p.startsWith('published-er') ? 'er' : p.startsWith('published-ekg') ? 'ekg' : p.startsWith('published-np') ? 'np' : p.startsWith('published-pharm') ? 'pharm' : p.startsWith('published-lab') ? 'lab' : 'icu';
      if (m.mediaId) index[m.mediaId] = { kind: m.kind, folder: m.folder, brand, date: m.date };
    } catch { /* not a marker */ }
  }
  // YouTube videos uploaded by youtube-schedule.mjs: the day folder's topic ("Heart Failure"); others fall back to the title
  const yt = readJson(process.env.YT_STATE || path.join(os.homedir(), 'basics-growth-work/youtube/uploaded.json'), {});
  for (const k of Object.values(yt.kits ?? {})) if (k.videoId) index[k.videoId] = { kind: k.type === 'LONG' ? 'long' : 'shorts', folder: k.topic, brand: 'yt' };
  return index;
}

/** Topic and slot for each Reel or video: from its marker when there is one, else from the posting hour. */
function label(metas, index) {
  for (const [id, m] of Object.entries(metas)) {
    const mk = index[id];
    if (m.platform === 'youtube') {
      m.slot = 'YouTube';
      m.topic = mk?.folder ?? m.title.replace(/\s*#shorts\s*$/i, '');
      continue;
    }
    if (mk?.kind === 'reel') m.topic = 'Question of the Day';
    else if (mk?.folder) m.topic = mk.folder;
    else m.topic = m.title || '(no caption)';
    if (mk?.kind === 'feature') m.slot = eveningSlot(mk.brand, mk.date ?? (m.posted ? new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(m.posted)) : today));
    else if (mk?.kind && SLOTS[mk.kind]) m.slot = SLOTS[mk.kind];
    else { const h = chicagoHour(m.posted); m.slot = h < 10 ? '7 AM' : h < 14 ? 'noon' : h < 17 ? '3 PM' : h < 20 ? '6 PM' : '8 PM'; }
  }
}

// ---------- store ----------

/** One line per account per day, sorted: measured lines win (the later one if a day has two); the fetched accounts'
 *  old estimated lines are replaced by tonight's backfill, which fills only days with no measured line. */
function followerLines(lines, results) {
  const key = (r) => `${r.platform}:${r.account}`;
  const rebuilt = new Set(results.filter((r) => r.history?.length).map((r) => key(r.account)));
  const byDay = new Map();
  for (const r of lines) {
    if (r.estimated && rebuilt.has(key(r))) continue;
    const k = `${key(r)}|${r.date}`;
    const had = byDay.get(k);
    if (!had || had.estimated || !r.estimated) byDay.set(k, r);
  }
  for (const res of results) {
    for (const h of res.history ?? []) {
      const k = `${key(res.account)}|${h.date}`;
      if (!byDay.has(k)) byDay.set(k, { date: h.date, platform: res.account.platform, account: res.account.account, followers: h.followers, estimated: true });
    }
  }
  return [...byDay.values()].sort((a, b) => key(a).localeCompare(key(b)) || a.date.localeCompare(b.date));
}

// Written whole and then renamed, so the Basics Social app can read these at any moment during a daytime pull.
function writeWhole(f, text) {
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, f);
}

/** Replaces tonight's lines for the accounts that were fetched (a second run the same night overwrites).
 *  A partial run replaces only the lines of Reels it read today: a Reel outside its window, or one whose views could
 *  not be read, keeps the line it has, even one written earlier today. */
function save(results) {
  fs.mkdirSync(DIR, { recursive: true });
  const fetched = new Set(results.map((r) => `${r.account.platform}:${r.account.account}`));
  const keep = (row) => !(row.date === today && fetched.has(`${row.platform}:${row.account}`));
  const write = (name, rows) => writeWhole(file(name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const newRows = results.flatMap((r) => r.rows).filter((r) => !partial || r.platform !== 'instagram' || r.views != null);
  const newIds = new Set(newRows.map((r) => r.id));
  const keepMedia = partial ? (row) => !(row.date === today && newIds.has(row.id)) : keep;
  write('accounts.jsonl', followerLines([...readLines(file('accounts.jsonl')).filter(keep), ...results.map((r) => r.account)], results));
  write('media.jsonl', [...readLines(file('media.jsonl')).filter(keepMedia), ...newRows]);
  const metas = { ...readJson(file('media-meta.json'), {}) };
  for (const r of results) Object.assign(metas, r.metas);
  return metas;
}

async function fetchAll() {
  const state = readJson(file('state.json'), {});
  const results = [];
  let errors = 0;
  for (const acct of IG_OFF ? [] : IG_ACCOUNTS) {
    try { const r = await fetchInstagram(acct, state); if (r) results.push(r); } catch (e) { errors++; log(`ERROR ${acct.label}: ${scrub(e.message)}`); status(state, acct, 'error', scrub(e.message)); }
  }
  for (const channel of only === 'instagram' ? [] : Object.values(CHANNELS)) {
    try { const r = await fetchYouTube(channel); if (r) results.push(r); } catch (e) { errors++; log(`ERROR YouTube ${channel.handle}: ${scrub(e.message)}`); }
  }
  const metas = save(results);
  // label() rewrites what it is given in place; a partial run gives it only what it fetched, so the rest stays as stored
  const toLabel = partial ? Object.fromEntries(results.flatMap((r) => Object.keys(r.metas)).map((id) => [id, metas[id]])) : metas;
  try { label(toLabel, markerIndex()); } catch (e) { log(`Could not read markers (${e.message}); topics come from captions`); label(toLabel, {}); }
  writeWhole(file('media-meta.json'), JSON.stringify(metas, null, 2) + '\n');
  writeWhole(file('state.json'), JSON.stringify(state, null, 2) + '\n');
  return errors;
}

// ---------- made-up data for testing the store and the dashboard without any network ----------

function writeFixtures() {
  fs.mkdirSync(DIR, { recursive: true });
  const topics = ['sodium', 'potassium', 'heparin-antidotes', 'sepsis', 'abg-rome', 'stemi-reciprocal', 'Question of the Day', 'rhythm-drill', 'dka-vs-hhs', 'types-of-shock'];
  const slots = ['noon', 'noon', 'noon', 'noon', 'noon', '7 AM', '7 AM', '6 PM', 'noon', '3 PM'];
  // FIXTURE_ACCOUNTS=icu,rn,rhea limits the made-up Instagram accounts (to see the app's "needs setup" list)
  const only = process.env.FIXTURE_ACCOUNTS?.split(',');
  const igFixture = IG_ACCOUNTS.filter((a) => !only || only.includes(a.account));
  const accounts = [...igFixture.map((a) => ({ platform: 'instagram', account: a.account })), { platform: 'youtube', account: 'yt' }];
  const baseFollowers = { icu: 420, rn: 1350, medic: 260, rt: 30, er: 10, ekg: 10, np: 10, pharm: 10, lab: 10, rhea: 610, winery: 180, franchifi: 95, gripwheels: 40, yt: 85 };
  const growth = { icu: 6, rn: 14, medic: 4, rt: 1, er: 1, ekg: 1, np: 1, pharm: 1, lab: 1, rhea: 5, winery: 2, franchifi: 1, gripwheels: 1, yt: 3 };
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const acc = [];
  const media = [];
  const metas = {};
  for (let d = 30; d >= 0; d--) {
    const date = new Date(Date.parse(`${today}T12:00:00Z`) - d * 86400000).toISOString().slice(0, 10);
    accounts.forEach((a, ai) => {
      acc.push({ date, ...a, followers: Math.round(baseFollowers[a.account] + (30 - d) * growth[a.account] + rand() * 5), mediaCount: 60 + 30 - d });
      topics.forEach((t, ti) => {
        const id = `${a.account}-${ti}`;
        const age = 30 - d - ti * 3;
        if (age < 0) return;
        const v = Math.round(Math.min(age, 6) * (200 + 90 * ((ti * 7 + ai) % 5)) * (1 + rand() * 0.1));
        const row = a.platform === 'youtube'
          ? { views: v, liveViews: v + 40, minutesWatched: Math.round(v * 0.6), avgViewDuration: 31 + ti, likes: Math.round(v / 25), subscribersGained: Math.round(v / 300) }
          : { views: v, reach: Math.round(v * 0.7), saved: Math.round(v / 40), shares: Math.round(v / 60), likes: Math.round(v / 20), comments: Math.round(v / 200), total_interactions: Math.round(v / 12), ig_reels_avg_watch_time: 9000 + ti * 800, ig_reels_video_view_total_time: v * 9000 };
        media.push({ date, ...a, id, ...row });
        metas[id] = { platform: a.platform, account: a.account, posted: new Date(Date.parse(`${today}T17:00:00Z`) - (30 - ti * 3) * 86400000).toISOString(), title: ['icu', 'rn', 'medic', 'yt'].includes(a.account) ? `${t} (fixture)` : `${a.account} post ${ti + 1} (fixture)`, permalink: 'https://example.com/', topic: ['icu', 'rn', 'medic', 'yt'].includes(a.account) ? t : `${a.account} post ${ti + 1}`, slot: a.platform === 'youtube' ? 'YouTube' : slots[ti] };
      });
    });
  }
  fs.writeFileSync(file('accounts.jsonl'), acc.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(file('media.jsonl'), media.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(file('media-meta.json'), JSON.stringify(metas, null, 2) + '\n');
  // Token state as analytics.mjs records it: a refresh four days ago for each made-up account
  const state = {};
  const at = Date.parse(`${today}T09:05:00Z`) - 4 * 86400000;
  // The Basics Posting app's accounts have system-user tokens, recorded as never expiring
  const systemUser = ['rt', 'er', 'ekg', 'np', 'pharm', 'lab'];
  for (const a of IG_ACCOUNTS) {
    if (igFixture.includes(a) && systemUser.includes(a.account)) {
      (state.igTokens ??= {})[a.account] = { kind: 'system-user', neverExpires: true, checkedAt: new Date(at).toISOString() };
      status(state, a, 'ok', `${topics.length} Reels (fixture)`);
    } else if (igFixture.includes(a)) {
      (state.igRefreshedAt ??= {})[a.account] = new Date(at).toISOString();
      (state.igTokens ??= {})[a.account] = { refreshedAt: new Date(at).toISOString(), expiresAt: new Date(at + 60 * 86400000).toISOString() };
      status(state, a, 'ok', `${topics.length} Reels (fixture)`);
    } else status(state, a, 'missing', `no token in the keychain: sh scripts/setup-keychain.sh ${a.account}`);
  }
  fs.writeFileSync(file('state.json'), JSON.stringify(state, null, 2) + '\n');
  log(`Wrote fixture data to ${DIR}`);
}

// ---------- dashboard ----------

const ACCOUNT_LABELS = { ...Object.fromEntries(IG_ACCOUNTS.map((a) => [a.account, a.label])), ...Object.fromEntries(Object.values(CHANNELS).map((c) => [ytAccount(c), `YouTube ${c.handle}`])) };

/** Each Reel or video with its latest totals and the totals about a week earlier (for "this week"). */
function buildData() {
  const metas = readJson(file('media-meta.json'), {});
  const byId = {};
  for (const r of readLines(file('media.jsonl'))) (byId[r.id] ??= []).push(r);
  const lastDate = Object.values(byId).flat().reduce((m, r) => (r.date > m ? r.date : m), '');
  const weekAgo = lastDate && new Date(Date.parse(`${lastDate}T12:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  const media = Object.entries(byId).map(([id, rows]) => {
    rows.sort((a, b) => a.date.localeCompare(b.date));
    const latest = rows[rows.length - 1];
    const m = metas[id] ?? {};
    const before = [...rows].reverse().find((r) => r.date <= weekAgo);
    // No snapshot a week back: new this week counts from zero; older ones count from their first snapshot
    const base = before ?? (m.posted && m.posted.slice(0, 10) > weekAgo ? {} : rows[0]);
    const { date, platform, account, id: _, ...totals } = latest;
    return { id, platform, account, date, ...m, totals, weekViews: (latest.views ?? 0) - (base.views ?? 0), weekExact: Boolean(before) };
  });
  const followers = {};
  for (const r of readLines(file('accounts.jsonl'))) (followers[r.account] ??= []).push([r.date, r.followers]);
  for (const s of Object.values(followers)) s.sort((a, b) => a[0].localeCompare(b[0]));
  return { generatedAt: new Date().toISOString(), lastDate, labels: ACCOUNT_LABELS, followers, media };
}

function writeDashboard() {
  const template = fs.readFileSync(path.join(REPO_DIR, 'scripts/dashboard-template.html'), 'utf8');
  const data = JSON.stringify(buildData()).replace(/</g, '\\u003c');
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(file('dashboard.html'), template.replace('/*DATA*/null', data));
  log(`Dashboard: ${file('dashboard.html')}`);
}

const mode = positional[0] ?? 'all';
let errors = 0;
if (fixtures) writeFixtures();
else if (mode !== 'dashboard') errors = await fetchAll();
if (mode !== 'fetch') writeDashboard();
if (errors) process.exit(1);
