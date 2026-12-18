import { chromium } from 'playwright';
const base=process.argv[2]||'http://127.0.0.1:5198';
const shots=['map-01-aerial','map-02-science-park','map-03-jku-pond','map-04-campus-plaza'];
const browser=await chromium.launch({headless:true,executablePath:'/usr/bin/chromium',args:['--disable-gpu-sandbox','--ignore-gpu-blocklist','--use-gl=swiftshader','--enable-webgl']});
const page=await browser.newPage({viewport:{width:1280,height:720},deviceScaleFactor:1});
page.on('console',m=>{if(m.type()==='error') console.error('PAGE',m.text())});
await page.goto(`${base}/tools/preview/map-preview.html`,{waitUntil:'networkidle'}); await page.waitForFunction(()=>window.mapPreviewReady===true,{timeout:120000});
for(const shot of shots){await page.evaluate(s=>window.setShot(s),shot); await page.waitForTimeout(1200); await page.screenshot({path:`tools/preview/out/${shot}.png`});}
await browser.close();
