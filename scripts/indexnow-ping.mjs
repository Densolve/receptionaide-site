#!/usr/bin/env node
// Tell Bing (and the other IndexNow engines) about pages that just went live.
// Run by .github/workflows/indexnow.yml on every push to main that touches an
// HTML page. Added 2026-12-15 (Jaron: every Densolv property pings IndexNow on
// publish; Densolve HQ/templates/STANDUP.md, Bing and IndexNow on every publish).
//
// Which pages: those added or changed between BEFORE and AFTER (two commits),
// see changedPages(). index.html maps to /, <dir>/index.html to /<dir>/, other
// .html files keep their name (privacy.html). Or pass URLs as arguments or in URLS.
//
// Waits for the deploy: this site has no build step, so a page is live when the
// served bytes of its changed files equal the files in the AFTER commit. Waits up to 10 minutes, then
// sends one IndexNow request. A URL that never answers 200 is left out. Never
// exits non-zero: a ping must never fail a publish. DRY_RUN=1 skips the send.
//
// The key is public by design: IndexNow checks it against
// https://receptionaide.com/<key>.txt (the <key>.txt file at the repo root).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

const HOST = 'receptionaide.com';
const WAIT_MS = (Number(process.env.WAIT_SECONDS) || 600) * 1000; // 10 minutes; WAIT_SECONDS for tests
const STEP_MS = 15 * 1000;
const DRY = !!process.env.DRY_RUN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const git = (...args) => execFileSync('git', args, { maxBuffer: 64 << 20 });
const warn = (msg) => console.log(`::warning::IndexNow: ${msg}`);

function findKey() {
  for (const f of readdirSync('.')) {
    const m = f.match(/^([0-9a-f]{32})\.txt$/);
    if (m && readFileSync(f, 'utf8').trim() === m[1]) return m[1];
  }
  return '';
}

function toUrl(path) {
  if (path === 'index.html') return `https://${HOST}/`;
  if (path.endsWith('/index.html')) return `https://${HOST}/${path.slice(0, -'index.html'.length)}`;
  return `https://${HOST}/${path}`;
}

// Pages changed between two commits. A changed .html file is its own page; any
// other changed file inside a page's folder (pricing/pricing-data.js) counts as
// a change to that page. Shared files at the root (scroll-story.js, media/) do
// not. Each page carries probes: changed files with the bytes the deploy should
// serve at their URL.
function changedPages() {
  const after = process.env.AFTER || 'HEAD';
  let before = process.env.BEFORE || '';
  try {
    if (!before || /^0+$/.test(before)) throw new Error('no before');
    git('cat-file', '-e', `${before}^{commit}`);
  } catch {
    before = `${after}~1`;
  }
  const pageDirs = new Set(git('ls-tree', '-r', '--name-only', after).toString().split('\n')
    .filter((f) => f.endsWith('/index.html')).map((f) => f.slice(0, -'/index.html'.length)));
  const files = git('diff', '--name-only', '--diff-filter=AMR', before, after)
    .toString().split('\n').map((s) => s.trim()).filter(Boolean)
    .filter((f) => !f.startsWith('.') && !f.startsWith('scripts/'));
  const pages = new Map();
  for (const f of files) {
    let page = '';
    if (f.endsWith('.html')) page = toUrl(f);
    else {
      for (let d = f.split('/').slice(0, -1); d.length; d.pop()) {
        if (pageDirs.has(d.join('/'))) { page = toUrl(`${d.join('/')}/index.html`); break; }
      }
    }
    if (!page) continue;
    const probe = { url: f.endsWith('.html') ? page : `https://${HOST}/${f}`, expect: sha(git('show', `${after}:${f}`)) };
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push(probe);
  }
  console.log(`IndexNow: ${pages.size} page(s) changed between ${before} and ${after}.`);
  return [...pages].map(([url, probes]) => ({ url, probes }));
}

async function fetchPage(url) {
  try {
    const res = await fetch(url, { redirect: 'manual', cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
    return { status: res.status, hash: res.status === 200 ? sha(Buffer.from(await res.arrayBuffer())) : '' };
  } catch {
    return { status: 0, hash: '' };
  }
}

async function main() {
  const key = findKey();
  if (!key) return warn('no <key>.txt at the repo root; nothing sent.');

  const given = [...process.argv.slice(2), ...(process.env.URLS || '').split(/\s+/)]
    .map((u) => u.trim()).filter((u) => u.startsWith(`https://${HOST}/`));
  const pages = given.length ? [...new Set(given)].map((url) => ({ url, probes: [{ url, expect: '' }] })) : changedPages();
  if (pages.length === 0) return console.log('IndexNow: no pages to send.');

  // Wait until each page serves the new commit (or, for given URLs, answers 200).
  const done = new Map();
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline && done.size < pages.length) {
    for (const p of pages) {
      if (done.has(p.url)) continue;
      let ok = true;
      for (const q of p.probes) {
        const r = await fetchPage(q.url);
        if (r.status !== 200 || (q.expect && r.hash !== q.expect)) { ok = false; break; }
      }
      if (ok) done.set(p.url, 'live');
    }
    if (done.size < pages.length) await sleep(STEP_MS);
  }
  // Past the deadline: send anything that answers 200 even if its bytes differ
  // (a newer push may have replaced it); leave out anything that does not.
  for (const p of pages) {
    if (done.has(p.url)) continue;
    const r = await fetchPage(p.url);
    if (r.status === 200) { done.set(p.url, 'stale'); warn(`${p.url} answers 200 but not with this commit's bytes after ${WAIT_MS / 60000} minute(s); sent anyway.`); }
    else warn(`${p.url} answered ${r.status} after ${WAIT_MS / 60000} minute(s); not sent.`);
  }
  const urlList = [...done.keys()];
  if (urlList.length === 0) return;

  if (DRY) {
    console.log(`IndexNow dry run: would send ${urlList.length} URL(s):`);
    for (const u of urlList) console.log(`  ${u}`);
    return;
  }
  try {
    const res = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: HOST, key, keyLocation: `https://${HOST}/${key}.txt`, urlList }),
    });
    console.log(`IndexNow status ${res.status} for ${urlList.length} URL(s) (200 or 202 = accepted)`);
    if (res.status !== 200 && res.status !== 202) warn(`not accepted (status ${res.status}).`);
    for (const u of urlList) console.log(`  ${u}`);
  } catch (e) {
    warn(`request failed: ${e.message}`);
  }
}

main().catch((e) => warn(e.message)).finally(() => process.exit(0));
