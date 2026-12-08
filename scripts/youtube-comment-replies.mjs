// Answers "APP" comments on @TheRNBasics (YouTube). The storybook Shorts end with "Comment APP for the
// app link"; on Instagram comment-replies.mjs sends a DM, and YouTube has no DMs, so this posts one public
// reply with the app link under each new top-level comment that says "app" (Alex chose this 2026-12-08
// over re-rendering a YouTube ending). Runs ONLY on Alex's Mac: comment-replies.mjs (launchd, every 10
// minutes) calls run() at the end, and run() itself does nothing unless EVERY_HOURS have passed since its
// last pass, so the YouTube API is read a few times a day. What was answered is kept outside this public
// repository (YT_COMMENTS_STATE), because it holds commenters' comment ids.
//
//   node scripts/youtube-comment-replies.mjs            # one pass now (ignores the hours gap)
//   DRY_RUN=1 node scripts/youtube-comment-replies.mjs  # read comments and print what it would post
//
// Quota (the shared 10,000-unit project pool): commentThreads.list 1 unit per page, comments.insert 50.
// MAX_REPLIES caps one pass. Credentials: the same keychain entries as youtube-schedule.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSecret } from './keychain.mjs';

const API = 'https://www.googleapis.com/youtube/v3';
const STATE_FILE = process.env.YT_COMMENTS_STATE || path.join(os.homedir(), 'basics-growth-work/analytics/youtube-comment-replies.json');
const EVERY_HOURS = Number(process.env.YT_COMMENTS_EVERY_HOURS || 4);
const MAX_REPLIES = Number(process.env.YT_COMMENTS_MAX || 40);
const DRY = Boolean(process.env.DRY_RUN);
const REPLY = 'Here you go: RN Basics, NCLEX-RN and NCLEX-PN practice 👉 https://rnbasics.com (App Store and Google Play links are in the description too)';

/** A comment asks for the app: the word "app" (or "apps") in a short comment. */
export const wantsApp = (text) => {
  const t = String(text ?? '').replace(/<[^>]*>/g, ' ').trim();
  return t.length <= 80 && /(^|[^a-z])apps?([^a-z]|$)/i.test(t);
};

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { replied: {}, lastRun: null }; } };
const saveState = (s) => {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, STATE_FILE);
};

async function accessToken() {
  const id = process.env.YT_CLIENT_ID || readSecret('YT_CLIENT_ID');
  const secret = process.env.YT_CLIENT_SECRET || readSecret('YT_CLIENT_SECRET');
  const refresh = process.env.YT_REFRESH_TOKEN || readSecret('YT_REFRESH_TOKEN');
  if (!id || !secret || !refresh) throw new Error('no YouTube credentials in the keychain (sh scripts/setup-youtube.sh)');
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: 'refresh_token' }) });
  const j = await res.json();
  if (!res.ok || !j.access_token) throw new Error(`token refresh failed: ${j.error ?? res.status}`);
  return j.access_token;
}

/** One pass. force: ignore the hours gap. Never throws (logs instead), so the Instagram job is never stopped by it. */
export async function run({ force = false } = {}) {
  const state = readState();
  if (!force && state.lastRun && Date.now() - Date.parse(state.lastRun) < EVERY_HOURS * 3600e3) return;
  try {
    const token = await accessToken();
    const get = async (p, q) => { const r = await fetch(`${API}/${p}?${new URLSearchParams(q)}`, { headers: { Authorization: `Bearer ${token}` } }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${j.error?.message ?? r.status}`); return j; };
    const me = (await get('channels', { part: 'id', mine: 'true' })).items?.[0]?.id;
    if (!me) throw new Error('no channel for these credentials');
    // newest threads first; two pages (200 threads) is plenty for a few hours
    const threads = [];
    let pageToken;
    for (let i = 0; i < 2; i++) {
      const j = await get('commentThreads', { part: 'snippet,replies', allThreadsRelatedToChannelId: me, maxResults: '100', order: 'time', textFormat: 'plainText', ...(pageToken && { pageToken }) });
      threads.push(...(j.items ?? []));
      if (!(pageToken = j.nextPageToken)) break;
    }
    let sent = 0;
    for (const t of threads) {
      if (sent >= MAX_REPLIES) break;
      const top = t.snippet?.topLevelComment;
      const s = top?.snippet;
      if (!top || state.replied[top.id] || !wantsApp(s?.textDisplay)) continue;
      if (s.authorChannelId?.value === me) continue;
      if ((t.replies?.comments ?? []).some((c) => c.snippet?.authorChannelId?.value === me)) { state.replied[top.id] = 'already'; continue; }
      if (DRY) { console.log(`would reply on ${t.snippet.videoId}: "${s.textDisplay}"`); continue; }
      const r = await fetch(`${API}/comments?part=snippet`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ snippet: { parentId: top.id, textOriginal: REPLY } }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); console.error(`YouTube reply failed on ${t.snippet.videoId}: ${j.error?.message ?? r.status}`); break; }
      state.replied[top.id] = new Date().toISOString();
      sent++;
    }
    if (!DRY) { state.lastRun = new Date().toISOString(); saveState(state); }
    console.log(`YouTube APP comments: ${threads.length} threads read, ${sent} replies${DRY ? ' (dry run)' : ''}`);
  } catch (e) {
    console.error(`YouTube APP comments: ${e.message}`);
    if (!DRY) { state.lastRun = new Date().toISOString(); saveState(state); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run({ force: true });
