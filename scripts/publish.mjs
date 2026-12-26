// Publishes today's Question of the Day to Instagram through the Instagram API: the Reel
// (reel.mp4), and on Sundays the weekly recap carousel (recaps/<date>/: a cover plus the week's
// answer slides). Since 2026-10-07 the daily two-slide carousel is no longer posted (Reels get the
// reach; the recap keeps a saveable picture post once a week). Each post has its own marker file,
// so a run posts whichever is still missing.
//
//   node scripts/publish.mjs            # post today's carousel and Reel (from 7 AM America/Chicago)
//   node scripts/publish.mjs refresh    # refresh the long-lived token, write it to new-token.txt
//   node scripts/publish.mjs check      # verify the token, the account and the publishing quota
//   KIND=feature node scripts/publish.mjs   # post today's feature Reel (from 6 PM America/Chicago)
//   KIND=short node scripts/publish.mjs     # post today's explainer short (from noon America/Chicago)
//   KIND=afternoon node scripts/publish.mjs # post today's afternoon explainer short (from 3 PM America/Chicago)
//   KIND=carousel node scripts/publish.mjs  # post today's feature carousel only (the noon short run also posts it)
//
// Environment:
//   IG_ACCESS_TOKEN   long-lived token from the Meta app dashboard (Instagram API with Instagram Login)
//   IG_USER_ID        the Instagram professional account id shown next to the token
//   BRAND             icu (default, posts/ and published/), or rn, medic, rt, er, ekg, np, pharm, lab (posts-<brand>/ and published-<brand>/)
//   PAGES_BASE_URL    where posts/ is served, e.g. https://alexgateley.github.io/icubasics-social
//   POST_DATE         optional YYYY-MM-DD to post a specific day and skip the time-of-day check
//   DRY_RUN           "true" to log what would be posted without calling the API
//   POST_REELS        "false" to post the carousel only
//   KIND              "feature" posts the evening feature Reel from features/<brand>/ (schedule.json maps
//                     each date to a folder with reel.mp4 and caption.txt) instead of the Question of the Day;
//                     "short" posts the explainer short from shorts/<brand>/ the same way (add with add-short.mjs)
import fs from 'node:fs';
import path from 'node:path';

const TZ = 'America/Chicago';
const POST_HOUR = 7;
const token = process.env.IG_ACCESS_TOKEN;
// Two kinds of token: Instagram-login tokens (IGAA..., the ICU Basics app: icu, rn, medic) use
// graph.instagram.com and expire after 60 days; Unified-login system-user tokens (EAA..., the Basics
// Posting app from 2026-11-18: er, rt, ekg, np, pharm, lab) use graph.facebook.com and never expire.
// The publishing calls (media, media_publish, status) are the same on both.
const SYSTEM_USER = (token || '').startsWith('EAA');
const GRAPH = SYSTEM_USER ? 'https://graph.facebook.com/v25.0' : 'https://graph.instagram.com';
const userId = process.env.IG_USER_ID;
const base = (process.env.PAGES_BASE_URL || '').replace(/\/$/, '');
const forcedDate = process.env.POST_DATE || '';
const dryRun = process.env.DRY_RUN === 'true';
const brand = process.env.BRAND || 'icu';
const postsDir = brand === 'icu' ? 'posts' : `posts-${brand}`;
const publishedDir = brand === 'icu' ? 'published' : `published-${brand}`;

const postReels = process.env.POST_REELS !== 'false';
const kind = process.env.KIND || 'qotd';
const FEATURE_HOUR = 18;
const SHORT_HOUR = 12;
const AFTERNOON_HOUR = 15;
const featuresDir = `features/${brand}`;

const fail = (msg) => { console.error(`ERROR: ${msg}`); process.exit(1); };
// The Instagram accounts this job posts for (rt is @therespiratorybasics since 2026-12-26; the old @respiratorytherapybasics is gone; er is @theerbasics, added 2026-11-17; ekg @ekgtechbasics, np @npbasics, pharm @pharmtechbasics, lab @medlabbasics, added 2026-11-18)
const BRANDS = ['icu', 'rn', 'medic', 'rt', 'er', 'ekg', 'np', 'pharm', 'lab'];
if (!BRANDS.includes(brand)) fail(`Unknown BRAND '${brand}' (one of ${BRANDS.join(', ')})`);
// Instagram allows at most 5 hashtags per post (since Dec 2025); keep the first 5 if a caption has more
const readCaption = (file) => {
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const last = lines[lines.length - 1];
  if (last.startsWith('#')) lines[lines.length - 1] = last.split(/\s+/).filter((t) => t.startsWith('#')).slice(0, 5).join(' ');
  return lines.join('\n');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(endpoint, params = {}, method = 'POST') {
  const url = new URL(`${GRAPH}/${endpoint}`);
  const body = new URLSearchParams({ ...params, access_token: token });
  const res = method === 'GET'
    ? await fetch(`${url}?${body}`)
    : await fetch(url, { method, body });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`${endpoint}: ${JSON.stringify(json.error ?? json)}`);
  return json;
}

const localParts = (date = new Date()) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hour12: false })
      .formatToParts(date).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
};

async function refreshToken() {
  if (!token) fail('IG_ACCESS_TOKEN is not set');
  if (SYSTEM_USER) { console.log('System-user token: it never expires, nothing to refresh'); return; }
  const res = await fetch(`${GRAPH}/refresh_access_token?grant_type=ig_refresh_token&access_token=${token}`);
  const json = await res.json();
  if (!res.ok || json.error) {
    // Tokens under 24 hours old can't be refreshed yet; that's fine
    console.log(`Token not refreshed: ${JSON.stringify(json.error ?? json)}`);
    return;
  }
  fs.writeFileSync('new-token.txt', json.access_token);
  fs.writeFileSync('new-token-expires-in.txt', String(json.expires_in));
  console.log(`Token refreshed; valid for ${Math.round(json.expires_in / 86400)} more days`);
}

// Read-only: proves the token, the user id and the content-publishing permission all work
async function checkAccess() {
  if (!token || !userId) fail('IG_ACCESS_TOKEN and IG_USER_ID must be set');
  const me = SYSTEM_USER
    ? await api(userId, { fields: 'id,username' }, 'GET').then((r) => ({ username: r.username, user_id: r.id }))
    : await api('me', { fields: 'user_id,username' }, 'GET');
  const limit = await api(`${userId}/content_publishing_limit`, { fields: 'quota_usage,config' }, 'GET');
  const q = limit.data?.[0] ?? {};
  console.log(`Token OK for @${me.username} (${me.user_id}); posts used in the last 24 h: ${q.quota_usage ?? '?'} of ${q.config?.quota_total ?? '?'}`);
}

async function publishToday() {
  const now = localParts();
  const date = forcedDate || now.date;
  // GitHub schedules often fire hours late, so post any time from POST_HOUR onward; the marker in
  // published/ keeps a day from posting twice.
  if (!forcedDate && !dryRun && now.hour < POST_HOUR) {
    console.log(`It is ${now.hour}:00 in ${TZ}; posting happens from ${POST_HOUR}:00. Nothing to do.`);
    return;
  }
  const indexPath = path.join(postsDir, 'index.json');
  const index = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, 'utf8')) : {};
  const folder = index[date];
  if (!folder) {
    console.log(`No ${brand} post prepared for ${date}. Run push-month.sh in the app repo to add more days.`);
    return;
  }
  if (!dryRun && (!token || !userId || !base)) fail('IG_ACCESS_TOKEN, IG_USER_ID and PAGES_BASE_URL must all be set');
  const caption = readCaption(path.join(postsDir, folder, 'caption.txt'));

  // The carousel and the Reel are independent: one failing must not stop the other, and whatever
  // was posted keeps its marker so the next run only retries what is missing
  // Question Reels post on Tuesdays, Thursdays and weekends (explainer shorts take Mon/Wed/Fri; weekends added
  // 2026-11-02 so every account gets at least two videos a day with the 6 PM feature), plus any date listed for this
  // brand in qotd-extra-dates.json (a day whose short is missing). The Sunday recap still posts. A forced POST_DATE
  // posts its Reel on any day. QOTD_DAYS overrides (0 = Sunday). A brand listed in qotd-paused.json posts no
  // question Reels at all (Alex paused them 2026-11-03); delete it from that list to resume.
  const qotdDays = (process.env.QOTD_DAYS || '0,2,4,6').split(',').map(Number);
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  let extraDates = [];
  try { extraDates = JSON.parse(fs.readFileSync('qotd-extra-dates.json', 'utf8'))[brand] ?? []; } catch { /* no extra dates */ }
  let paused = [];
  try { paused = JSON.parse(fs.readFileSync('qotd-paused.json', 'utf8')); } catch { /* nothing paused */ }
  const steps = [['carousel', postCarousel]];
  if (paused.includes(brand) && !forcedDate) console.log(`Question Reels are paused for ${brand} (qotd-paused.json).`);
  else if (forcedDate || qotdDays.includes(weekday) || extraDates.includes(date)) steps.push(['reel', postReel]);
  else console.log(`${date} is not a question day (QOTD_DAYS=${qotdDays.join(',')}); no question Reel today.`);
  const errors = [];
  for (const [name, post] of steps) {
    try {
      await post({ date, folder, caption });
    } catch (e) {
      console.error(`ERROR (${name}): ${e.message}`);
      errors.push(name);
    }
  }
  if (errors.length) process.exit(1);
}

function writeMarker(marker, data) {
  fs.mkdirSync(publishedDir, { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ ...data, postedAt: new Date().toISOString() }, null, 2) + '\n');
}

async function assertReachable(url) {
  const head = await fetch(url, { method: 'HEAD' });
  if (!head.ok) throw new Error(`Not reachable (${head.status}): ${url}. Has GitHub Pages finished deploying?`);
}

/** Waits until Instagram has processed a media container. */
async function waitForContainer(creationId, attempts, delayMs) {
  for (let i = 0; i < attempts; i++) {
    const { status_code: status } = await api(creationId, { fields: 'status_code' }, 'GET');
    if (status === 'FINISHED') return;
    if (status === 'ERROR' || status === 'EXPIRED') throw new Error(`Instagram reported ${status} while processing the upload`);
    await sleep(delayMs);
  }
  throw new Error('Instagram did not finish processing the upload in time');
}

async function postCarousel({ date }) {
  const recapDir = path.join(postsDir, 'recaps', date);
  if (!fs.existsSync(path.join(recapDir, 'slides.json'))) {
    console.log(`No weekly recap for ${date} (recaps post on Sundays).`);
    return;
  }
  const marker = path.join(publishedDir, `${date}.json`);
  if (fs.existsSync(marker)) {
    console.log(`${date} weekly recap was already posted (${marker}).`);
    return;
  }
  const caption = readCaption(path.join(recapDir, 'caption.txt'));
  const slides = JSON.parse(fs.readFileSync(path.join(recapDir, 'slides.json'), 'utf8'))
    .map((f) => `${base}/${postsDir}/recaps/${date}/${f}`);
  console.log(`Posting ${brand} ${date} weekly recap (${slides.length} slides)`);
  slides.forEach((s) => console.log(`  ${s}`));
  if (dryRun) { console.log('DRY RUN: not calling the API.'); return; }

  // Make sure the images are actually reachable before creating containers
  for (const s of slides) await assertReachable(s);
  const children = [];
  for (const image_url of slides) {
    const { id } = await api(`${userId}/media`, { image_url, is_carousel_item: 'true' });
    children.push(id);
  }
  const { id: creationId } = await api(`${userId}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption });
  await waitForContainer(creationId, 20, 3000);
  const { id: mediaId } = await api(`${userId}/media_publish`, { creation_id: creationId });
  writeMarker(marker, { date, mediaId, kind: 'recap' });
  console.log(`Published weekly recap: media id ${mediaId}`);
}

async function postReel({ date, folder, caption }) {
  if (!postReels) return;
  if (!fs.existsSync(path.join(postsDir, folder, 'reel.mp4'))) {
    console.log(`No Reel prepared for ${date} (${folder}/reel.mp4).`);
    return;
  }
  const marker = path.join(publishedDir, `${date}-reel.json`);
  if (fs.existsSync(marker)) {
    console.log(`${date} Reel was already posted (${marker}).`);
    return;
  }
  const video_url = `${base}/${postsDir}/${folder}/reel.mp4`;
  // The carousel's caption tells people to swipe; the video shows the answer itself
  const reelCaption = caption.replace(/^Swipe for the answer and the rationale.*$/m, 'Pause it, pick your answer, then hear why ⏱️');
  console.log(`Posting ${brand} ${date} Reel\n  ${video_url}`);
  if (dryRun) { console.log('DRY RUN: not calling the API.'); return; }

  await assertReachable(video_url);
  const { id: creationId } = await api(`${userId}/media`, { media_type: 'REELS', video_url, caption: reelCaption, share_to_feed: 'true' });
  // Video is transcoded before it can be published, which takes longer than images
  await waitForContainer(creationId, 60, 5000);
  const { id: mediaId } = await api(`${userId}/media_publish`, { creation_id: creationId });
  writeMarker(marker, { date, folder, mediaId, kind: 'reel' });
  console.log(`Published Reel: media id ${mediaId}`);
}

// Reels posted from a dated schedule: the evening feature Reel (a short screen recording of one app
// feature, from 6 PM) and the explainer short (Mon/Wed/Fri from noon, since 2026-10-30). Each lives in
// <dir>/<brand>/<folder>/ with reel.mp4, caption.txt and optionally cover.jpg; <dir>/<brand>/schedule.json
// maps each date to a folder.
const SCHEDULED = {
  feature: { dir: 'features', hour: FEATURE_HOUR, label: 'feature Reel' },
  short: { dir: 'shorts', hour: SHORT_HOUR, label: 'explainer short' },
  // A second explainer series from 3 PM Chicago (Alex, 2026-11-02: two video series at once), from shorts-pm/<brand>/
  afternoon: { dir: 'shorts-pm', hour: AFTERNOON_HOUR, label: 'afternoon explainer short' },
  // Morning educational short from 7 AM Chicago, from shorts-am/<brand>/ (Alex, 2026-11-03: two education clips a day,
  // one in the morning and one at noon, in place of the paused question Reels). It runs inside the qotd kick.
  morning: { dir: 'shorts-am', hour: POST_HOUR, label: 'morning explainer short' },
};

// Evening slot (Fable posting-time review, Alex 2026-11-18): the new accounts post their evening Reel from 8 PM;
// icu, rn and medic alternate 6 PM (even dates) and 8 PM (odd dates) for a few weeks to test which works better.
const EVENING_TEST_BRANDS = ['icu', 'rn', 'medic'];
const eveningHour = (date) => (EVENING_TEST_BRANDS.includes(brand) && Number(date.slice(8, 10)) % 2 === 0 ? FEATURE_HOUR : 20);

function postingAllowed(kindName, folder) {
  try {
    const w = JSON.parse(fs.readFileSync('posting-window.json', 'utf8'));
    return w.brands.includes(brand) && w.kinds.includes(kindName) && !folder.startsWith('new-');
  } catch { return false; }
}

async function publishScheduled(kindName) {
  const { dir, label } = SCHEDULED[kindName];
  const now = localParts();
  const date = forcedDate || now.date;
  const hour = kindName === 'feature' ? eveningHour(date) : SCHEDULED[kindName].hour;
  if (!forcedDate && !dryRun && now.hour < hour) {
    console.log(`It is ${now.hour}:00 in ${TZ}; ${label}s post from ${hour}:00. Nothing to do.`);
    return;
  }
  // Feature Reels post automatically; Alex may re-post some with music from the Desktop folder (2026-10-21)
  const brandDir = `${dir}/${brand}`;
  const schedulePath = path.join(brandDir, 'schedule.json');
  if (!fs.existsSync(schedulePath)) { console.log(`No ${label}s prepared for ${brand}.`); return; }
  const folder = JSON.parse(fs.readFileSync(schedulePath, 'utf8'))[date];
  if (!folder) { console.log(`No ${brand} ${label} scheduled for ${date}.`); return; }
  // Only the accounts and slots in posting-window.json may post (Alex 2026-12-25)
  if (!dryRun && !postingAllowed(kindName, folder)) { console.log(`${brand} ${kindName} ${date} (${folder}) is not allowed by posting-window.json; nothing posted.`); return; }
  const marker = path.join(publishedDir, `${date}-${kindName}.json`);
  if (fs.existsSync(marker)) { console.log(`${date} ${label} was already posted (${marker}).`); return; }
  if (!dryRun && (!token || !userId || !base)) fail('IG_ACCESS_TOKEN, IG_USER_ID and PAGES_BASE_URL must all be set');
  const caption = readCaption(path.join(brandDir, folder, 'caption.txt'));
  // A folder may hold video_url.txt instead of reel.mp4: the video then lives in another public repo (this repo is
  // near GitHub's 5 GB guideline; Alex 2026-11-18), and only the caption and cover stay here.
  const urlFile = path.join(brandDir, folder, 'video_url.txt');
  const video_url = fs.existsSync(urlFile) ? fs.readFileSync(urlFile, 'utf8').trim() : `${base}/${brandDir}/${folder}/reel.mp4`;
  const params = { media_type: 'REELS', video_url, caption, share_to_feed: 'true' };
  if (fs.existsSync(path.join(brandDir, folder, 'ai.txt'))) params.is_ai_generated = 'true'; // Instagram's AI label
  // Cover: this repo's own Pages site stopped deploying on Nov 28 (over 12 GB), so a cover added since then is not
  // online here. Use the cover hosted beside the video (<video>.jpg in basics-social-videos) when there is one, then
  // this repo's copy; if neither answers, post without a cover (Instagram picks a frame) rather than fail the post.
  if (fs.existsSync(path.join(brandDir, folder, 'cover.jpg'))) {
    const candidates = [fs.existsSync(urlFile) ? video_url.replace(/\.mp4$/, '.jpg') : null, `${base}/${brandDir}/${folder}/cover.jpg`].filter(Boolean);
    for (const c of candidates) {
      if (dryRun) { params.cover_url = c; break; }
      const head = await fetch(c, { method: 'HEAD' }).catch(() => null);
      if (head?.ok) { params.cover_url = c; break; }
    }
    if (!params.cover_url) console.log(`::warning::No cover online for ${folder}; posting without one.`);
  }
  console.log(`Posting ${brand} ${date} ${label} (${folder})\n  ${video_url}`);
  if (dryRun) { console.log(`DRY RUN: not calling the API.\n${caption}`); return; }

  await assertReachable(video_url);
  const { id: creationId } = await api(`${userId}/media`, params);
  await waitForContainer(creationId, 60, 5000);
  const { id: mediaId } = await api(`${userId}/media_publish`, { creation_id: creationId });
  writeMarker(marker, { date, folder, mediaId, kind: kindName });
  console.log(`Published ${label}: media id ${mediaId}`);
}

// Feature carousels (Alex 2026-12-11): Sunday and Wednesday from noon Chicago, from carousels/<brand>/. schedule.json maps
// a date to a folder with caption.txt and slides.txt (one image URL per line, 1080x1350 JPEGs hosted in
// basics-social-videos, since this repo's Pages site no longer deploys). They post inside the noon short run, so no
// extra workflow runs or API jobs; KIND=carousel posts one on its own (manual runs).
// Since 2026-12-26: three a week (Sunday, Wednesday, Friday) from 3 PM Chicago, in the scheduled runs of post.yml.
const CAROUSEL_HOUR = 15;
async function publishCarousel() {
  const now = localParts();
  const date = forcedDate || now.date;
  if (!forcedDate && !dryRun && now.hour < CAROUSEL_HOUR) { console.log(`It is ${now.hour}:00 in ${TZ}; carousels post from ${CAROUSEL_HOUR}:00. Nothing to do.`); return; }
  const brandDir = `carousels/${brand}`;
  const schedulePath = path.join(brandDir, 'schedule.json');
  if (!fs.existsSync(schedulePath)) { console.log(`No carousels prepared for ${brand}.`); return; }
  const folder = JSON.parse(fs.readFileSync(schedulePath, 'utf8'))[date];
  if (!folder) { console.log(`No ${brand} carousel scheduled for ${date}.`); return; }
  if (!dryRun && !postingAllowed('carousel', folder)) { console.log(`${brand} carousel ${date} (${folder}) is not allowed by posting-window.json; nothing posted.`); return; }
  const marker = path.join(publishedDir, `${date}-carousel.json`);
  if (fs.existsSync(marker)) { console.log(`${date} carousel was already posted (${marker}).`); return; }
  if (!dryRun && (!token || !userId)) fail('IG_ACCESS_TOKEN and IG_USER_ID must both be set');
  const caption = readCaption(path.join(brandDir, folder, 'caption.txt'));
  const slides = fs.readFileSync(path.join(brandDir, folder, 'slides.txt'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  if (slides.length < 2 || slides.length > 10) fail(`${folder}: a carousel needs 2 to 10 slides, found ${slides.length}`);
  console.log(`Posting ${brand} ${date} carousel (${folder}, ${slides.length} slides)`);
  slides.forEach((s) => console.log(`  ${s}`));
  if (dryRun) {
    // A dry run still checks the images are online (plain HEAD requests, no Instagram API calls)
    for (const s of slides) await assertReachable(s);
    console.log(`All ${slides.length} slides are online.\nDRY RUN: not calling the API.\n${caption}`);
    return;
  }
  for (const s of slides) await assertReachable(s);
  const children = [];
  for (const image_url of slides) {
    const { id } = await api(`${userId}/media`, { image_url, is_carousel_item: 'true' });
    children.push(id);
  }
  const { id: creationId } = await api(`${userId}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption });
  await waitForContainer(creationId, 20, 3000);
  const { id: mediaId } = await api(`${userId}/media_publish`, { creation_id: creationId });
  writeMarker(marker, { date, folder, mediaId, kind: 'carousel' });
  console.log(`Published carousel: media id ${mediaId}`);
}

// The noon run posts the explainer short and then the carousel; one failing does not stop the other
async function publishNoon() {
  let failed = false;
  try { await publishScheduled('short'); } catch (e) { console.error(`ERROR (short): ${e.message}`); failed = true; }
  if (process.env.CAROUSELS_ON === '1') try { await publishCarousel(); } catch (e) { console.error(`ERROR (carousel): ${e.message}`); failed = true; }
  if (failed) process.exit(1);
}

// The 7 AM slot is RETIRED (Alex 2026-11-27: "the 7 am slot I dont want anymore, no question reels"): no morning short,
// no question Reel and no Sunday recap. GitHub's backup cron still runs kind=qotd by default, so this must stay a no-op.
// To bring it back, set QOTD_RETIRED=false (and reload the com.icubasics.qotd launch agent from LaunchAgents/disabled/).
const QOTD_RETIRED = process.env.QOTD_RETIRED !== 'false';

// The 7 AM run posts the morning short and then the question Reel and recap; one failing does not stop the other
async function publishMorningAndToday() {
  if (QOTD_RETIRED) { console.log('The 7 AM slot is retired (question Reels, Sunday recap, morning short); nothing to post.'); return; }
  let failed = false;
  try { await publishScheduled('morning'); } catch (e) { console.error(`ERROR (morning short): ${e.message}`); failed = true; }
  await publishToday();
  if (failed) process.exit(1);
}

const mode = process.argv[2] ?? 'post';
// Question posts stay off (Alex 2026-12-22, restated 2026-12-25); carousels are back on since 2026-12-26 (posting-window.json)
if (mode === 'post' && !dryRun && !SCHEDULED[kind] && kind !== 'carousel') { console.log(`${kind} posting is off.`); process.exit(0); }
(mode === 'refresh' ? refreshToken() : mode === 'check' ? checkAccess() : kind === 'short' ? publishNoon() : kind === 'carousel' ? publishCarousel() : SCHEDULED[kind] ? publishScheduled(kind) : publishMorningAndToday()).catch((e) => fail(e.message));
