// Usage: node tools/preview/ui-capture.mjs <baseUrl> <outPrefix> [modes...]
// Captures ?ui=<mode> screens at desktop (1280x720) and phone (390x844).
import { chromium } from 'playwright';
const base = process.argv[2] || 'http://127.0.0.1:5196';
const prefix = process.argv[3] || 'tools/preview/out/ui-v2';
const modes = process.argv.slice(4).length ? process.argv.slice(4) : ['lobby', 'lobby-room', 'hud'];
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--disable-gpu-sandbox', '--ignore-gpu-blocklist', '--use-gl=swiftshader', '--enable-webgl'] });
for (const spec of modes) {
  const [mode, vp = 'desktop'] = spec.split('@');
  const phone = vp === 'phone';
  const page = await browser.newPage(phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  page.on('console', (m) => { if (m.type() === 'error') console.error('PAGE', m.text()); });
  page.on('pageerror', (e) => console.error('PAGEERR', e.message));
  const q = mode.startsWith('invite') ? `?room=KEPL` : mode === 'pause' ? '?ui=hud' : `?ui=${mode}`;
  await page.goto(`${base}/${q}`, { waitUntil: 'load' });
  await page.waitForTimeout(mode === 'hud' ? 6500 : mode.startsWith('end') || mode === 'win' ? 4000 : 4500);
  if (mode === 'pause') await page.evaluate(async () => { const m = await import('/src/main.ts'); m.ui.showPause(); await new Promise((r) => setTimeout(r, 400)); });
  const name = mode === 'lobby-room' ? 'room' : mode;
  const out = `${prefix}-${name}${phone ? '-phone' : ''}.png`;
  await page.screenshot({ path: out });
  console.log('saved', out);
  await page.close();
}
await browser.close();
