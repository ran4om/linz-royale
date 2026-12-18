import { chromium } from 'playwright';

const base = process.env.TEST_URL ?? 'http://127.0.0.1:5195';
const launch = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
  args: ['--disable-gpu-sandbox', '--ignore-gpu-blocklist', '--use-gl=swiftshader', '--enable-webgl'],
});
const hostContext = await launch.newContext({ viewport: { width: 1440, height: 900 } });
const guestContext = await launch.newContext({ viewport: { width: 1440, height: 900 } });
const host = await hostContext.newPage();
const guest = await guestContext.newPage();
const errors = [];
const trackPeerConnections = () => {
  const NativePeerConnection = window.RTCPeerConnection;
  window.__linzPeerConnections = [];
  window.RTCPeerConnection = class extends NativePeerConnection {
    constructor(...args) {
      super(...args);
      window.__linzPeerConnections.push(this);
    }
  };
};
await host.addInitScript(trackPeerConnections);
await guest.addInitScript(trackPeerConnections);
for (const [page, name] of [[host, 'host'], [guest, 'guest']]) {
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`${name} console.error: ${message.text()}`);
  });
  page.on('pageerror', (error) => errors.push(`${name} pageerror: ${error.message}`));
}
try {
  await host.goto(`${base}/?transport=peerjs`, { waitUntil: 'domcontentloaded' });
  await host.getByRole('button', { name: /Host room/ }).click();
  await host.waitForSelector('.ticket__code', { timeout: 15000 });
  const code = await host.locator('.ticket__code').textContent();
  if (!code) throw new Error('Host did not render a four-character room code');
  if (!(await host.locator('.ticket__qr svg').count())) throw new Error('Host did not render a QR code');
  for (let i = 0; i < 5; i += 1) await host.locator('[data-bots="-1"]').click();

  await guest.goto(`${base}/?room=${code}&transport=peerjs`, { waitUntil: 'domcontentloaded' });
  await guest.waitForFunction(() => document.querySelectorAll('.roster > li:not(.is-bot):not(.is-empty)').length === 2, null, { timeout: 15000 });
  await host.waitForFunction(() => document.querySelectorAll('.roster > li:not(.is-bot):not(.is-empty)').length === 2, null, { timeout: 15000 });
  const roster = {
    host: await host.locator('.roster > li:not(.is-bot)').count(),
    guest: await guest.locator('.roster > li:not(.is-bot)').count(),
  };
  if (roster.host !== 2 || roster.guest !== 2) throw new Error(`Expected two human roster rows, got ${JSON.stringify(roster)}`);

  await host.getByRole('button', { name: /Start match/ }).click();
  await host.waitForSelector('.hud:not([hidden])', { timeout: 20000 });
  await guest.waitForSelector('.hud:not([hidden])', { timeout: 20000 });
  await host.waitForTimeout(3000);
  await guest.keyboard.down('w');
  await guest.waitForTimeout(1200);
  await guest.keyboard.up('w');
  await host.waitForTimeout(1500);
  const receivedBytes = await guest.evaluate(async () => {
    let total = 0;
    for (const pc of window.__linzPeerConnections ?? []) {
      const stats = await pc.getStats();
      stats.forEach((entry) => {
        if (entry.type === 'data-channel') total += Number(entry.bytesReceived ?? 0);
      });
    }
    return total;
  });
  if (receivedBytes <= 0) throw new Error(`Guest received no WebRTC data-channel bytes (${receivedBytes})`);
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(JSON.stringify({ ok: true, code, qr: true, roster, phases: { host: 'playing', guest: 'playing' }, snapshots: { guestDataChannelBytes: receivedBytes }, errors: [] }, null, 2));
} finally {
  await hostContext.close().catch(() => undefined);
  await guestContext.close().catch(() => undefined);
  await launch.close().catch(() => undefined);
}
