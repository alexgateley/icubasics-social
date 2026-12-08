#!/usr/bin/env node
// Checks every video scheduled in the next few days, before its posting day (Alex 2026-11-29: "I shouldn't have to
// press retry"). On Nov 29 the RT anaphylaxis short had been saved corrupted on Nov 19; Instagram took the upload but
// never finished processing it, so every retry failed the same way. This finds that kind of file days ahead.
//
// For each slot (features, shorts, shorts-am, shorts-pm), brand and date from today through DAYS ahead:
//   - the folder in schedule.json exists and has its caption
//   - the video exists: reel.mp4 in this repo, or the file video_url.txt points to (read from the local
//     basics-social-videos clone when the URL is on it, else downloaded once)
//   - the video decodes from start to finish with ffmpeg, and is portrait with sound
//   - the hosted copy is reachable and the same size as the local one (a file fixed locally but never pushed)
// Writes the report to OUT (default: Basics Social's saved folder, video-check.json); Basics Social turns each problem
// into a Warning. Exit code 1 when there are problems. Run: node scripts/check-videos.mjs   (DAYS=7 by default)
// Network: one HEAD request per hosted video, nothing to Instagram.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAYS = Number(process.env.DAYS ?? 7);
const OUT = process.env.OUT ?? path.join(os.homedir(), 'Library/Application Support/BasicsSocial/video-check.json');
const VIDEOS_CLONE = process.env.VIDEOS_CLONE ?? path.join(os.homedir(), '.gemini/antigravity-ide/scratch/basics-social-videos');
const VIDEOS_BASE = 'https://alexgateley.github.io/basics-social-videos/';
const PAGES_BASE = 'https://alexgateley.github.io/icubasics-social/';
const SLOTS = { features: 'evening feature', shorts: 'noon short', 'shorts-am': 'morning short', 'shorts-pm': 'afternoon short' };
const TZ = 'America/Chicago';

const dateIn = (offset) => {
  const d = new Date(Date.now() + offset * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
};
const dates = Array.from({ length: DAYS + 1 }, (_, i) => dateIn(i));

/** The errors a command writes to stderr (ffmpeg reports bad frames there and still exits 0). */
const stderrOf = (cmd, args) => new Promise((resolve) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => resolve({ code, err }));
  p.on('error', (e) => resolve({ code: -1, err: e.message }));
});

/** Problems with one video file; empty when it is portrait, has sound and decodes cleanly from start to finish. */
export async function decodeProblems(file) {
  const out = [];
  try {
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const v = probe.streams?.find((s) => s.codec_type === 'video');
    if (!v) out.push('no video track');
    else if (v.height <= v.width) out.push(`not portrait (${v.width}x${v.height})`);
    if (!probe.streams?.some((s) => s.codec_type === 'audio')) out.push('no sound track');
    const dur = Number(probe.format?.duration ?? 0);
    if (dur < 3 || dur > 180) out.push(`length ${dur.toFixed(1)} s is outside 3-180 s`);
  } catch (e) {
    return [`ffprobe could not read it (${String(e.message).split('\n')[0]})`];
  }
  const { code, err } = await stderrOf('ffmpeg', ['-v', 'error', '-hwaccel', 'videotoolbox', '-i', file, '-f', 'null', '-']);
  const lines = err.split('\n').filter(Boolean);
  if (lines.length) out.push(`damaged video data (${lines.length} decode errors, first: ${lines[0].replace(/^\[[^\]]+\]\s*/, '')})`);
  else if (code !== 0) out.push(`ffmpeg stopped with code ${code}`);
  return out;
}

async function hostedSize(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
    if (!r.ok) return { error: `the hosted copy answers HTTP ${r.status}` };
    return { size: Number(r.headers.get('content-length')) };
  } catch (e) {
    return { error: `the hosted copy could not be reached (${e.message})` };
  }
}

async function main() {
  const checked = new Map(); // file -> Promise of problems, so a video scheduled in two places is decoded once
  const pending = []; // [where, file, url] waiting for their decode
  const problems = [];
  let count = 0;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-videos-'));

  for (const [dir, slot] of Object.entries(SLOTS)) {
    const slotDir = path.join(REPO, dir);
    if (!fs.existsSync(slotDir)) continue;
    for (const brand of fs.readdirSync(slotDir).filter((b) => !b.startsWith('.'))) {
      const schedFile = path.join(slotDir, brand, 'schedule.json');
      if (!fs.existsSync(schedFile)) continue;
      const schedule = JSON.parse(fs.readFileSync(schedFile, 'utf8'));
      for (const date of dates) {
        const folder = schedule[date];
        if (!folder) continue;
        count++;
        const where = { date, brand, slot, dir, folder };
        const add = (problem, extra = {}) => problems.push({ ...where, problem, ...extra });
        const fdir = path.join(slotDir, brand, folder);
        if (!fs.existsSync(fdir)) { add(`the scheduled folder ${dir}/${brand}/${folder} is missing`); continue; }
        if (!fs.existsSync(path.join(fdir, 'caption.txt'))) add('caption.txt is missing');
        const urlFile = path.join(fdir, 'video_url.txt');
        // Rolling window (2026-12-08): a later post holds video_src.txt until host-window.mjs uploads it; check the source file instead
        const srcFile = path.join(fdir, 'video_src.txt');
        if (!fs.existsSync(urlFile) && fs.existsSync(srcFile)) {
          const src = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
          if (!fs.existsSync(src.video)) { add(`video_src.txt points at a missing file: ${src.video}`); continue; }
          if (!checked.has(src.video)) checked.set(src.video, null);
          pending.push({ where, local: src.video, url: null });
          continue;
        }
        const url = fs.existsSync(urlFile) ? fs.readFileSync(urlFile, 'utf8').trim() : `${PAGES_BASE}${dir}/${brand}/${folder}/reel.mp4`;
        let local = fs.existsSync(urlFile) ? null : path.join(fdir, 'reel.mp4');
        if (!local && url.startsWith(VIDEOS_BASE)) {
          const p = path.join(VIDEOS_CLONE, decodeURIComponent(url.slice(VIDEOS_BASE.length)));
          if (fs.existsSync(p)) local = p;
        }
        const hosted = await hostedSize(url);
        if (hosted.error) add(hosted.error, { url });
        if (!local || !fs.existsSync(local)) {
          if (hosted.error) continue;
          local = path.join(tmp, `${checked.size}.mp4`);
          try { execFileSync('curl', ['-sSfL', '-o', local, url]); } catch { add('the video could not be downloaded', { url }); continue; }
        } else if (hosted.size && hosted.size !== fs.statSync(local).size) {
          add(`the hosted copy (${hosted.size} bytes) differs from the local file (${fs.statSync(local).size} bytes): push the fixed file`, { url, file: local });
        }
        if (!checked.has(local)) checked.set(local, null);
        pending.push({ where, local, url });
      }
    }
  }
  // Decode each distinct file once, 4 at a time
  const files = [...checked.keys()];
  const results = new Map();
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (files.length) { const f = files.shift(); results.set(f, await decodeProblems(f)); }
  }));
  for (const { where, local, url } of pending) {
    for (const p of results.get(local) ?? []) problems.push({ ...where, problem: p, url, file: local.startsWith(tmp) ? null : local });
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  const report = { checkedAt: new Date().toISOString(), from: dates[0], to: dates[dates.length - 1], scheduled: count, videos: checked.size, problems };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
  console.log(`check-videos: ${count} scheduled posts ${dates[0]} to ${dates[dates.length - 1]}, ${checked.size} videos decoded, ${problems.length} problem(s)`);
  for (const p of problems) console.log(`  ${p.date} ${p.brand} ${p.slot} (${p.folder}): ${p.problem}`);
  process.exitCode = problems.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main();
