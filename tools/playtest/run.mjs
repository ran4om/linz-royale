import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5197';
const OUT = new URL('./out/', import.meta.url).pathname;
fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(OUT)) fs.unlinkSync(`${OUT}/${f}`);

const browser = await chromium.launch({
  headless: true,
  executablePath: '/usr/bin/chromium',
  args: ['--disable-gpu-sandbox', '--ignore-gpu-blocklist', '--use-gl=swiftshader', '--enable-webgl'],
});
const report = { startedAt: new Date().toISOString(), tests: [], logs: {}, screenshots: [] };
const contexts = [];

function contextFor(name) {
  const ctx = browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  contexts.push(ctx);
  return ctx;
}
async function newPage(ctx, name) {
  const page = await ctx.newPage();
  report.logs[name] = { console: [], pageErrors: [], requestsFailed: [] };
  page.on('console', (m) => report.logs[name].console.push({ type: m.type(), text: m.text() }));
  page.on('pageerror', (e) => report.logs[name].pageErrors.push(e.message));
  page.on('requestfailed', (r) => report.logs[name].requestsFailed.push({ url: r.url(), failure: r.failure()?.errorText ?? 'unknown' }));
  return page;
}
function check(test, name, pass, detail = '') {
  test.checks.push({ name, pass: !!pass, detail });
  if (!pass) test.failures.push(`${name}${detail ? `: ${detail}` : ''}`);
}
async function gotoLobby(page, url = BASE) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('.lobby:not([hidden])', { timeout: 60000 });
  await page.waitForSelector('.picker__card', { timeout: 60000 });
}
async function waitPlaying(page, timeout = 90000) {
  await page.waitForSelector('[aria-label="Match HUD"]:not([hidden])', { timeout });
  await page.waitForFunction(() => {
    const c = document.querySelector('.countdown');
    return !c || c.getAttribute('hidden') !== null;
  }, { timeout }).catch(() => {});
}
function visible(locator) { return locator.count().then(async n => n > 0 && await locator.first().isVisible().catch(() => false)); }
function errorSummary(name) {
  const l = report.logs[name];
  return { pageErrors: l.pageErrors.slice(), consoleErrors: l.console.filter(x => x.type === 'error'), consoleWarnings: l.console.filter(x => x.type === 'warning'), requestsFailed: l.requestsFailed.slice() };
}

// Test 1. Lobby, ability picker, room creation and QR.
{
  const test = { id: 'qa-01', title: 'Lobby, ability picker and QR join', checks: [], failures: [] };
  report.tests.push(test);
  const ctx = await contextFor('lobby');
  const page = await newPage(ctx, 'lobby');
  try {
    await gotoLobby(page);
    check(test, 'lobby renders', await visible(page.locator('.lobby')));
    const ability = page.locator('.picker__card[data-ability="fork_bomb"]');
    await ability.click();
    const starter = await page.locator('pre[aria-label="Starter patch"]').innerText();
    check(test, 'ability picker changes selection', await ability.getAttribute('aria-checked') === 'true');
    check(test, 'starter patch updates to selected ability', starter.includes('FORK_BOMB'), starter.slice(0, 100));
    await page.locator('button[data-primary]').click();
    await page.waitForSelector('.ticket[aria-label^="Join ticket"]', { timeout: 60000 });
    const code = await page.locator('.ticket__code').innerText();
    const joinUrl = await page.locator('.ticket__link code').innerText();
    const qr = page.locator('.ticket__qr svg');
    check(test, 'room code is four letters', /^[A-Z]{4}$/.test(code), code);
    check(test, 'QR code SVG renders cleanly', await qr.count() === 1 && (await qr.getAttribute('viewBox'))?.split(' ').length === 4, await page.locator('.ticket__qr').innerHTML());
    check(test, 'join URL carries room code', joinUrl.includes(`room=${code}`), joinUrl);
    await page.screenshot({ path: `${OUT}/qa-01-lobby-qr.png`, fullPage: true });
    report.screenshots.push(`${OUT}/qa-01-lobby-qr.png`);
    report.qa01RoomCode = code;
  } catch (e) { test.failures.push(`exception: ${e.message}`); }
  test.logs = errorSummary('lobby');
}

// Test 2. Host + guest via invite URL, roster sync, match sync.
{
  const test = { id: 'qa-02', title: 'Live two-tab WebRTC multiplayer', checks: [], failures: [] };
  report.tests.push(test);
  const ctxA = await contextFor('host');
  const ctxB = await contextFor('guest');
  const host = await newPage(ctxA, 'host');
  const guest = await newPage(ctxB, 'guest');
  try {
    await gotoLobby(host);
    await host.locator('.picker__card[data-ability="kernel_shield"]').click();
    await host.locator('button[data-primary]').click();
    await host.waitForSelector('.ticket__code', { timeout: 60000 });
    const code = await host.locator('.ticket__code').innerText();
    check(test, 'host room code available', /^[A-Z]{4}$/.test(code), code);

    await guest.goto(`${BASE}/?room=${code}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await guest.waitForSelector('.lobby:not([hidden])', { timeout: 60000 });
    check(test, 'guest invite auto-selects room code', await guest.locator('[data-join-input]').inputValue() === code);
    await guest.waitForFunction(() => document.querySelector('.lr-status')?.textContent?.includes('Connected to host'), { timeout: 60000 }).catch(() => {});
    await host.waitForFunction(() => {
      const rows = [...document.querySelectorAll('.roster li')].map(e => e.textContent || '');
      return rows.filter(x => /dev_|you/i.test(x) && !/AUTO|open slot/i.test(x)).length >= 2;
    }, { timeout: 60000 }).catch(() => {});
    const hostRows = await host.locator('.roster li').allTextContents();
    const guestRows = await guest.locator('.roster li').allTextContents();
    const hostHumans = hostRows.filter(x => !/AUTO|open slot/i.test(x));
    const guestHumans = guestRows.filter(x => !/AUTO|open slot/i.test(x));
    check(test, 'guest reports connected to host', (await guest.locator('.lr-status').innerText()).includes('Connected to host'), await guest.locator('.lr-status').innerText());
    check(test, 'host roster shows two human players', hostHumans.length >= 2, hostRows.join(' | '));
    check(test, 'guest roster shows two human players', guestHumans.length >= 2, guestRows.join(' | '));

    await host.locator('button[data-primary]').click();
    await waitPlaying(host, 90000);
    await waitPlaying(guest, 90000);
    check(test, 'host enters 3D playing phase', await visible(host.locator('[aria-label="Match HUD"]')));
    check(test, 'guest enters 3D playing phase', await visible(guest.locator('[aria-label="Match HUD"]')));
    const hostHud = await host.locator('[aria-label="Match HUD"]').innerText();
    const guestHud = await guest.locator('[aria-label="Match HUD"]').innerText();
    check(test, 'host HUD has campus combat state', /ALIVE|SIG 556|COMPILER/.test(hostHud), hostHud.slice(-500));
    check(test, 'guest HUD has campus combat state', /ALIVE|SIG 556|COMPILER/.test(guestHud), guestHud.slice(-500));
    check(test, 'guest remains connected after match start', !((await guest.locator('.lobby').getAttribute('hidden')) === null), await guest.locator('.lobby').getAttribute('hidden'));
    await host.screenshot({ path: `${OUT}/qa-02-multiplayer-live.png`, fullPage: true });
    report.screenshots.push(`${OUT}/qa-02-multiplayer-live.png`);
  } catch (e) { test.failures.push(`exception: ${e.message}`); }
  test.logs = { host: errorSummary('host'), guest: errorSummary('guest') };
}

// Test 3. Solo gameplay, combat controls, view toggle, Patch Deck, NPC bridge.
{
  const test = { id: 'qa-03-05', title: 'Solo gameplay, combat, Patch Deck and NPC bridge', checks: [], failures: [] };
  report.tests.push(test);
  const ctx = await contextFor('solo');
  const page = await newPage(ctx, 'solo');
  try {
    await gotoLobby(page);
    await page.locator('.picker__card[data-ability="swarm"]').click();
    await page.locator('button[data-solo]').click();
    await waitPlaying(page, 120000);
    check(test, 'solo enters playing phase', await visible(page.locator('[aria-label="Match HUD"]')));
    await page.screenshot({ path: `${OUT}/qa-03-gameplay-fp.png`, fullPage: true });
    report.screenshots.push(`${OUT}/qa-03-gameplay-fp.png`);
    const hudFp = await page.locator('[aria-label="Match HUD"]').innerText();
    check(test, 'first-person HUD shows weapon and ability', /SIG 556|SWARM.EXE|COMPILER/.test(hudFp), hudFp.slice(-1000));

    await page.keyboard.down('w');
    await page.keyboard.down('shift');
    await page.waitForTimeout(500);
    await page.keyboard.up('shift');
    await page.keyboard.up('w');
    await page.mouse.click(720, 450);
    await page.mouse.down();
    await page.waitForTimeout(450);
    await page.mouse.up();
    await page.keyboard.press('q');
    await page.waitForTimeout(450);
    check(test, 'WASD movement, firing and Q ability execute without page errors', report.logs.solo.pageErrors.length === 0, JSON.stringify(report.logs.solo.pageErrors));

    await page.keyboard.press('v');
    await page.waitForTimeout(500);
    const hudTp = await page.locator('[aria-label="Match HUD"]').innerText();
    check(test, 'V toggles to third-person view', hudTp.includes('1ST PERSON'), hudTp.match(/V\s+[^\n]+PERSON/)?.[0] ?? hudTp.slice(-400));
    await page.screenshot({ path: `${OUT}/qa-04-gameplay-tp.png`, fullPage: true });
    report.screenshots.push(`${OUT}/qa-04-gameplay-tp.png`);

    await page.keyboard.press('c');
    await page.waitForSelector('[aria-label="Patch Deck"].is-open', { timeout: 10000 });
    const pdk = page.locator('[aria-label="Patch Deck"].is-open');
    check(test, 'C opens Patch Deck', await pdk.count() === 1);
    const cpuBefore = await pdk.locator('.pdk__mode').innerText();
    const recipe = pdk.locator('.pdk__chip').first();
    check(test, 'recipe chip is available', await recipe.count() === 1, await pdk.locator('.pdk__chips').innerText());
    await recipe.click();
    await page.waitForTimeout(300);
    const deploy = pdk.locator('.pdk__deploy');
    check(test, 'selected recipe compiles', !(await deploy.isDisabled()), await deploy.innerText());
    await deploy.click();
    await page.waitForTimeout(500);
    const cpuAfter = await pdk.locator('.pdk__mode').innerText();
    check(test, 'compile/deploy updates CPU load', cpuAfter !== cpuBefore && /CPU\s+\d+/.test(cpuAfter), `${cpuBefore} -> ${cpuAfter}`);
    await page.screenshot({ path: `${OUT}/qa-05-patch-deck.png`, fullPage: true });
    report.screenshots.push(`${OUT}/qa-05-patch-deck.png`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    check(test, 'Escape closes Patch Deck', await page.locator('[aria-label="Patch Deck"].is-open').count() === 0);

    await page.waitForFunction(() => !!window.JKU_NPC_BRIDGE, { timeout: 60000 });
    const initialCd = await page.evaluate(() => window.JKU_NPC_BRIDGE.tipCooldown());
    await page.evaluate(async () => { await window.JKU_NPC_BRIDGE.bridge.ask('tip', 'prof_compiler'); });
    await page.waitForTimeout(1000);
    const afterFirst = await page.evaluate(() => window.JKU_NPC_BRIDGE.tipCooldown());
    await page.evaluate(async () => { await window.JKU_NPC_BRIDGE.bridge.ask('tip', 'prof_compiler'); });
    await page.waitForTimeout(600);
    const afterSecond = await page.evaluate(() => window.JKU_NPC_BRIDGE.tipCooldown());
    const weather = await page.evaluate(() => window.JKU_NPC_BRIDGE.weather());
    check(test, 'NPC bridge is installed', initialCd && typeof initialCd.allowed === 'boolean');
    check(test, 'Prof. Compiler first tip succeeds', initialCd.allowed && afterFirst.unlocked === initialCd.unlocked + 1, JSON.stringify({ initialCd, afterFirst }));
    check(test, 'Prof. Compiler second tip enforces cooldown', !afterSecond.allowed && afterSecond.remainingSec >= 299, JSON.stringify(afterSecond));
    check(test, 'weather query returns in-game Linz weather', typeof weather.condition === 'string' && typeof weather.flavorText === 'string', JSON.stringify(weather));
  } catch (e) { test.failures.push(`exception: ${e.message}`); }
  test.logs = errorSummary('solo');
}

report.finishedAt = new Date().toISOString();
report.summary = {
  totalChecks: report.tests.reduce((n, t) => n + t.checks.length, 0),
  passed: report.tests.reduce((n, t) => n + t.checks.filter(c => c.pass).length, 0),
  failed: report.tests.reduce((n, t) => n + t.failures.length, 0),
};
fs.writeFileSync(new URL('./report.json', import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
for (const ctx of contexts) await (await ctx).close();
await browser.close();
