#!/usr/bin/env node
// Moves the reel.mp4 of every post scheduled from today on into the basics-social-videos repo and writes video_url.txt
// in its place (2026-11-29). This repo's GitHub Pages site passed 12 GB and has not deployed since Nov 28 (Pages
// refuses sites that large), so a reel.mp4 added here after that is never online and its post fails. Videos already
// online stay where they are. Same layout as scripts/stage-hosted.py: ../basics-social-videos/<brand>/<slug>.mp4.
// Run: node scripts/host-scheduled-videos.mjs [--dry]. Then commit and push basics-social-videos FIRST, then this repo.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIDEOS = path.join(path.dirname(REPO), 'basics-social-videos');
const BASE = 'https://alexgateley.github.io/basics-social-videos';
const dry = process.argv.includes('--dry');
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const sha = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');

let moved = 0;
for (const dir of ['features', 'shorts', 'shorts-am', 'shorts-pm']) {
  for (const brand of fs.readdirSync(path.join(REPO, dir)).filter((b) => !b.startsWith('.'))) {
    const schedFile = path.join(REPO, dir, brand, 'schedule.json');
    if (!fs.existsSync(schedFile)) continue;
    for (const [date, folder] of Object.entries(JSON.parse(fs.readFileSync(schedFile, 'utf8')))) {
      if (date < today) continue;
      const fdir = path.join(REPO, dir, brand, folder);
      const reel = path.join(fdir, 'reel.mp4');
      if (fs.existsSync(path.join(fdir, 'video_url.txt')) || !fs.existsSync(reel)) continue;
      const res = await fetch(`https://alexgateley.github.io/icubasics-social/${dir}/${brand}/${folder}/reel.mp4`, { method: 'HEAD' });
      if (res.ok) continue; // already online from an earlier deploy
      let name = `${folder}.mp4`;
      let target = path.join(VIDEOS, brand, name);
      // Same slug already hosted for this brand: reuse it when identical, else take a dated name
      if (fs.existsSync(target) && sha(target) !== sha(reel)) { name = `${folder}-${dir}.mp4`; target = path.join(VIDEOS, brand, name); }
      console.log(`${date} ${dir}/${brand}/${folder} -> ${brand}/${name}`);
      if (dry) { moved++; continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (!fs.existsSync(target)) fs.copyFileSync(reel, target);
      fs.writeFileSync(path.join(fdir, 'video_url.txt'), `${BASE}/${brand}/${encodeURIComponent(name)}\n`);
      fs.rmSync(reel);
      moved++;
    }
  }
}
console.log(`${dry ? 'Would move' : 'Moved'} ${moved} video(s).`);
