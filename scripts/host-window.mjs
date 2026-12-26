// Rolling hosting window for basics-social-videos (Alex 2026-12-08: "Rolling window").
// The video host is a GitHub Pages site; at 9.4 GB its deploys started timing out. It now holds only what posts soon:
//   STAGE    posts dated yesterday .. today+WINDOW whose folder has video_src.txt get the video (+ cover) copied onto the host
//            and a video_url.txt (video_src.txt is removed).
//   DESTAGE  hosted files used only by posts dated after the window move to the vault (VAULT/<brand>/<name>), and those post
//            folders get video_src.txt pointing there instead of video_url.txt. They come back by STAGE when their date nears.
//   SHELVE   hosted files no post uses at all (finished but never scheduled), committed more than KEEP_NEW days ago, move to
//            the vault too (add-short.mjs or a manual video_src.txt can schedule them later).
//   PRUNE    hosted files used only by posts dated before yesterday (already posted; Instagram has its own copy) are removed.
//            The originals stay on the Desktop / PC and in this repo's git history.
// Files committed in the last KEEP_NEW days are never moved or removed (fresh PC deliveries waiting for a post switch).
// Subfolders of <brand>/ (e.g. carousels) are never touched.
// Run: node scripts/host-window.mjs [--dry]   env WINDOW=14 KEEP_NEW=3 VAULT=~/basics-growth-work/video-vault
// Then commit + push basics-social-videos FIRST, then this repo (scripts/host-window.sh does it; launchd runs it daily).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DRY = process.argv.includes('--dry');
const WINDOW = Number(process.env.WINDOW || 14), KEEP_NEW = Number(process.env.KEEP_NEW || 3);
const VAULT = process.env.VAULT || path.join(os.homedir(), 'basics-growth-work/video-vault');
const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const VIDEOS = path.join(path.dirname(REPO), 'basics-social-videos');
const BASE = 'https://alexgateley.github.io/basics-social-videos/';
const SLOTS = ['shorts', 'shorts-pm', 'features', 'shorts-am'];

const chicago = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
const today = chicago(new Date());
const shift = (iso, days) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const last = shift(today, WINDOW), yesterday = shift(today, -1);
const relOf = (url) => (url.startsWith(BASE) ? decodeURIComponent(url.slice(BASE.length)) : null);
const jpg = (rel) => rel.replace(/\.mp4$/, '.jpg');

const inWindow = new Set(), posted = new Set(), future = new Map(); // future: rel -> [post folder]
const toStage = [];
for (const slot of SLOTS) {
  if (!fs.existsSync(path.join(REPO, slot))) continue;
  for (const brand of fs.readdirSync(path.join(REPO, slot))) {
    const sp = path.join(REPO, slot, brand, 'schedule.json');
    if (!fs.existsSync(sp)) continue;
    for (const [date, folder] of Object.entries(JSON.parse(fs.readFileSync(sp, 'utf8')))) {
      const fdir = path.join(REPO, slot, brand, folder);
      const urlFile = path.join(fdir, 'video_url.txt'), srcFile = path.join(fdir, 'video_src.txt');
      const rel = fs.existsSync(urlFile) ? relOf(fs.readFileSync(urlFile, 'utf8').trim()) : null;
      if (date < yesterday) { if (rel) posted.add(rel); continue; }
      if (date <= last) {
        if (rel) inWindow.add(rel);
        else if (fs.existsSync(srcFile)) toStage.push({ date, slot, brand, folder, fdir, urlFile, srcFile });
        continue;
      }
      if (rel) { if (!future.has(rel)) future.set(rel, []); future.get(rel).push(fdir); }
    }
  }
}

// STAGE
let staged = 0;
for (const p of process.argv.includes('--no-stage') ? [] : toStage) {
  const src = JSON.parse(fs.readFileSync(p.srcFile, 'utf8'));
  if (!fs.existsSync(src.video)) { console.error(`MISSING source for ${p.slot}/${p.brand}/${p.folder} (${p.date}): ${src.video}`); continue; }
  let name = src.name || `${p.folder}.mp4`;
  const dest = path.join(VIDEOS, p.brand, name);
  if (fs.existsSync(dest) && fs.statSync(dest).size !== fs.statSync(src.video).size) name = name.replace(/\.mp4$/, `-${p.slot}.mp4`);
  const rel = `${p.brand}/${name}`;
  console.log(`stage   ${p.date} ${p.slot}/${p.brand}/${p.folder} -> ${rel}`);
  inWindow.add(rel); staged++;
  if (DRY) continue;
  fs.mkdirSync(path.join(VIDEOS, p.brand), { recursive: true });
  fs.copyFileSync(src.video, path.join(VIDEOS, rel));
  const cover = src.cover && fs.existsSync(src.cover) ? src.cover : path.join(p.fdir, 'cover.jpg');
  if (fs.existsSync(cover)) fs.copyFileSync(cover, path.join(VIDEOS, jpg(rel)));
  fs.writeFileSync(p.urlFile, BASE + `${p.brand}/${encodeURIComponent(name)}\n`);
  fs.rmSync(p.srcFile);
}

// Last commit time of every tracked file, in one git call
const lastCommit = new Map();
{ const out = execFileSync('git', ['-C', VIDEOS, 'log', '--format=@%ct', '--name-only'], { maxBuffer: 1 << 28 }).toString();
  let t = 0; for (const line of out.split('\n')) { if (line.startsWith('@')) t = Number(line.slice(1)); else if (line && !lastCommit.has(line)) lastCommit.set(line, t); } }
const cutoff = Date.now() / 1000 - KEEP_NEW * 86400;

const used = new Set([...inWindow].flatMap((r) => [r, jpg(r)]));
const remove = [], vault = [];
const bytes = { prune: 0, destage: 0, shelve: 0 };
for (const brand of fs.readdirSync(VIDEOS)) {
  const bdir = path.join(VIDEOS, brand);
  if (brand.startsWith('.') || !fs.statSync(bdir).isDirectory()) continue;
  for (const f of fs.readdirSync(bdir)) {
    if (!f.endsWith('.mp4')) continue;
    const rel = `${brand}/${f}`, p = path.join(VIDEOS, rel);
    if (!fs.statSync(p).isFile() || used.has(rel)) continue;
    const t = lastCommit.get(rel);
    if (t === undefined || t > cutoff) continue;
    const size = fs.statSync(p).size + (fs.existsSync(path.join(VIDEOS, jpg(rel))) ? fs.statSync(path.join(VIDEOS, jpg(rel))).size : 0);
    if (future.has(rel)) { vault.push({ rel, kind: 'destage', posts: future.get(rel) }); bytes.destage += size; }
    else if (posted.has(rel)) { remove.push(rel); bytes.prune += size; }
    else { vault.push({ rel, kind: 'shelve', posts: [] }); bytes.shelve += size; }
  }
}
const gb = (b) => (b / 1e9).toFixed(2) + ' GB';
console.log(`today ${today} (Chicago), window to ${last}: staged ${staged}; prune ${remove.length} posted (${gb(bytes.prune)}); ` +
  `destage ${vault.filter((v) => v.kind === 'destage').length} later posts (${gb(bytes.destage)}); shelve ${vault.filter((v) => v.kind === 'shelve').length} unscheduled (${gb(bytes.shelve)})`);
if (DRY) { for (const r of remove) console.log('  prune  ', r); for (const v of vault) console.log(`  ${v.kind.padEnd(7)}`, v.rel); process.exit(0); }

const gone = [];
for (const v of vault) {
  for (const r of [v.rel, jpg(v.rel)]) {
    const from = path.join(VIDEOS, r); if (!fs.existsSync(from)) continue;
    const to = path.join(VAULT, r); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); gone.push(r);
  }
  for (const fdir of v.posts) {
    fs.writeFileSync(path.join(fdir, 'video_src.txt'), JSON.stringify({ video: path.join(VAULT, v.rel), cover: path.join(VAULT, jpg(v.rel)), name: path.basename(v.rel) }, null, 1) + '\n');
    fs.rmSync(path.join(fdir, 'video_url.txt'));
  }
}
for (const r of remove) for (const x of [r, jpg(r)]) if (fs.existsSync(path.join(VIDEOS, x))) gone.push(x);
for (let i = 0; i < gone.length; i += 200) execFileSync('git', ['-C', VIDEOS, 'rm', '-q', '--', ...gone.slice(i, i + 200)]);
console.log(`moved ${vault.length} videos to ${VAULT}, removed ${remove.length} posted videos from the host`);
