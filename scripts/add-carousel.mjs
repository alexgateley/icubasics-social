#!/usr/bin/env node
// Schedules a rendered feature carousel (Alex 2026-12-11: Sunday and Wednesday from noon Chicago).
//   node scripts/add-carousel.mjs <brand> <date YYYY-MM-DD> <post> <slide count> <caption file>
// Writes carousels/<brand>/<post>/caption.txt and slides.txt (URLs in basics-social-videos/carousels/<brand>/<post>/<n>.jpg,
// which must be pushed there first) and adds the date to carousels/<brand>/schedule.json.
import fs from 'node:fs';
import path from 'node:path';
const [brand, date, post, count, captionFile] = process.argv.slice(2);
if (!brand || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !post || !(+count >= 2 && +count <= 10) || !captionFile) {
  console.error('usage: add-carousel.mjs <brand> <YYYY-MM-DD> <post> <2-10 slides> <caption file>'); process.exit(1);
}
const dir = path.join('carousels', brand, post);
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(captionFile, path.join(dir, 'caption.txt'));
const base = `https://alexgateley.github.io/basics-social-videos/carousels/${brand}/${post}`;
fs.writeFileSync(path.join(dir, 'slides.txt'), Array.from({ length: +count }, (_, i) => `${base}/${i + 1}.jpg`).join('\n') + '\n');
const schedFile = path.join('carousels', brand, 'schedule.json');
const sched = fs.existsSync(schedFile) ? JSON.parse(fs.readFileSync(schedFile, 'utf8')) : {};
if (sched[date] && sched[date] !== post) console.log(`Replacing ${sched[date]} on ${date}`);
sched[date] = post;
fs.writeFileSync(schedFile, JSON.stringify(Object.fromEntries(Object.entries(sched).sort()), null, 2) + '\n');
console.log(`${brand} ${date}: ${post} (${count} slides)`);
