// Schedules an explainer short on the Basics Instagram accounts (icu, rn, medic, rt, er, ekg, np, pharm, lab). Copies each brand's video from a
// topic folder in ~/Desktop/Social Media Uploads/ (short - <Brand> Basics.mp4), takes that brand's
// "INSTAGRAM REELS" caption from "short - captions and tags.txt", converts short - cover.png to a
// JPEG cover, and adds the date to shorts/<brand>/schedule.json. A brand without a video (for
// example Vasopressors has no Medic version) is skipped. Commit and push afterwards; the workflow
// posts it with kind=short from noon Chicago on that date.
//
//   node scripts/add-short.mjs "<topic folder>" <YYYY-MM-DD> [slug]
//   SLOT=pm node scripts/add-short.mjs ...   # the afternoon series instead (shorts-pm/, posts from 3 PM Chicago)
//   SLOT=am is retired (Alex 2026-11-27: no 7 AM slot); use noon, SLOT=pm or SLOT=evening
//   SLOT=evening node scripts/add-short.mjs ... # the 6 PM slot (features/, posts from 6 PM Chicago in place of a feature Reel)
//   ONLY=icu,rn node scripts/add-short.mjs ...   # only these brands (each brand can have its own date)
//
// The video goes to ../basics-social-videos/<brand>/<slug>.mp4 with video_url.txt here, never reel.mp4 in this repo
// (2026-11-29: this repo's Pages site passed 12 GB and stopped deploying on Nov 28, so new reel.mp4 files never went
// online). Commit and push basics-social-videos FIRST, then this repo.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [folderArg, date, slugArg] = process.argv.slice(2);
const ROOT = { pm: 'shorts-pm', am: 'shorts-am', evening: 'features' }[process.env.SLOT] ?? 'shorts';
if (process.env.SLOT === 'am') { console.error('The 7 AM slot is retired (Alex 2026-11-27). Use the noon slot, SLOT=pm or SLOT=evening.'); process.exit(1); }
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
if (!folderArg || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) {
  console.error('Usage: node scripts/add-short.mjs "<topic folder>" <YYYY-MM-DD> [slug]');
  process.exit(1);
}
const src = path.isAbsolute(folderArg) ? folderArg : path.join(process.env.HOME, 'Desktop/Social Media Uploads', folderArg);
const slug = slugArg || path.basename(src).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const text = fs.readFileSync(path.join(src, 'short - captions and tags.txt'), 'utf8');

const BRANDS = { rn: 'RN', icu: 'ICU', medic: 'MEDIC', rt: 'RT', er: 'ER', ekg: 'EKG', np: 'NP', pharm: 'PHARM', lab: 'LAB' };
const NAMES = { rn: 'RN Basics', icu: 'ICU Basics', medic: 'Medic Basics', rt: 'RT Basics', er: 'ER Basics', ekg: 'EKG Tech Basics', np: 'NP Basics', pharm: 'Pharm Tech Basics', lab: 'MedLab Basics' };

// The section headers as the video pipeline writes them ("════ EKG TECH BASICS ════"), plus the short forms
const HEADERS = { ekg: ['EKG TECH', 'EKG'], pharm: ['PHARM TECH', 'PHARM'], lab: ['MEDLAB', 'LAB'] };

/** The Instagram caption inside one brand's section of the captions file. */
function caption(brand) {
  const sections = text.split(/^═+ ([A-Z][A-Z ]*?) BASICS ═+$/m);
  const names = HEADERS[brand] ?? [BRANDS[brand]];
  // Odd indexes are the captured header names, each followed by its section
  const i = sections.findIndex((s, j) => j % 2 === 1 && names.includes(s));
  if (i < 0) return null;
  const lines = sections[i + 1].split('\n');
  const start = lines.findIndex((l) => l.startsWith('INSTAGRAM REELS'));
  if (start < 0 || !lines[start + 1]?.startsWith('Caption:')) return null;
  const out = [];
  for (const l of lines.slice(start + 2)) {
    if (!l.trim()) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

for (const brand of Object.keys(BRANDS)) {
  if (ONLY && !ONLY.includes(brand)) continue;
  const video = path.join(src, `short - ${NAMES[brand]}.mp4`);
  if (!fs.existsSync(video)) { console.log(`${brand}: no video in ${src}; skipped`); continue; }
  const cap = caption(brand);
  if (!cap) { console.log(`${brand}: no INSTAGRAM REELS caption found; skipped`); continue; }
  const dest = path.join(ROOT, brand, slug);
  fs.mkdirSync(dest, { recursive: true });
  // Rolling window (2026-12-08): a post dated more than WINDOW days ahead is not uploaded yet. Its folder gets video_src.txt
  // (the Desktop source) and scripts/host-window.mjs copies it onto the host when the date comes within the window.
  const WINDOW = Number(process.env.WINDOW || 14);
  const chicagoToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const lastDay = new Date(chicagoToday + 'T12:00:00Z'); lastDay.setUTCDate(lastDay.getUTCDate() + WINDOW);
  const later = date > lastDay.toISOString().slice(0, 10);
  // Host the video in basics-social-videos; a different video already under this slug gets the slot in its name
  const VIDEOS = path.join(path.dirname(path.dirname(path.dirname(new URL(import.meta.url).pathname))), 'basics-social-videos');
  const sha = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
  let name = `${slug}.mp4`;
  if (fs.existsSync(path.join(VIDEOS, brand, name)) && sha(path.join(VIDEOS, brand, name)) !== sha(video)) name = `${slug}-${ROOT}.mp4`;
  if (later) {
    fs.writeFileSync(path.join(dest, 'video_src.txt'), JSON.stringify({ video, name: `${slug}.mp4` }, null, 1) + '\n');
    fs.rmSync(path.join(dest, 'video_url.txt'), { force: true });
  } else {
    fs.mkdirSync(path.join(VIDEOS, brand), { recursive: true });
    fs.copyFileSync(video, path.join(VIDEOS, brand, name));
    fs.writeFileSync(path.join(dest, 'video_url.txt'), `https://alexgateley.github.io/basics-social-videos/${brand}/${encodeURIComponent(name)}\n`);
  }
  fs.rmSync(path.join(dest, 'reel.mp4'), { force: true });
  fs.writeFileSync(path.join(dest, 'caption.txt'), cap + '\n');
  const cover = path.join(src, 'short - cover.png');
  if (fs.existsSync(cover)) {
    execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', cover, '--out', path.join(dest, 'cover.jpg')], { stdio: 'ignore' });
    // This repo's Pages site no longer deploys (Nov 28), so the cover is also hosted beside the video; publish.mjs uses that copy
    if (!later) fs.copyFileSync(path.join(dest, 'cover.jpg'), path.join(VIDEOS, brand, name.replace(/\.mp4$/, '.jpg')));
  }
  const schedulePath = path.join(ROOT, brand, 'schedule.json');
  const schedule = fs.existsSync(schedulePath) ? JSON.parse(fs.readFileSync(schedulePath, 'utf8')) : {};
  schedule[date] = slug;
  const sorted = Object.fromEntries(Object.entries(schedule).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(schedulePath, JSON.stringify(sorted, null, 2) + '\n');
  console.log(`${brand}: ${date} → ${dest}${later ? ' (uploaded later by host-window.mjs)' : ''}`);
}
