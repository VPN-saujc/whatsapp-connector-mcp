'use strict';
// Run in a disposable container with --network none. No WhatsApp client or profile.
const puppeteer = require('puppeteer');

async function main() {
  const args = ['--disable-dev-shm-usage'];
  if (process.env.WA_DISABLE_CHROMIUM_SANDBOX === '1') {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  const browser = await puppeteer.launch({ headless: true, args, timeout: 15000 });
  try {
    const page = await browser.newPage();
    await page.setContent('<title>offline</title>');
    if (await page.title() !== 'offline') throw new Error('Browser smoke test failed');
    console.log('Offline browser check passed:', await browser.version());
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
