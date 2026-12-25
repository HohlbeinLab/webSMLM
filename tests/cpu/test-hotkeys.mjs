#!/usr/bin/env node
// Alt+Shift+digit opens the sidebar sections in on-screen order (webSMLM.html, MODULE: pipeline HOTKEY_SECTIONS), one digit
// each; every section's "more info…" opens its own help.
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';

const { browser, page } = await launchPage({ headless: true });
try {
  const s = await page.evaluate(() => ({ keys: HOTKEY_SECTIONS, digits: HOTKEY_DIGITS.length, codes: HOTKEY_CODES.length,
    shown: [...document.querySelectorAll('details.sim')].filter(d => !d.parentElement.closest('details')).map(d => d.id) }));
  assert.deepEqual(s.keys, s.shown, 'the hotkey order is the sidebar order');
  assert.ok(s.digits === s.keys.length && s.codes === s.keys.length, JSON.stringify(s));
  for (let i = 0; i < s.keys.length; i++) {
    const open = () => page.evaluate(id => $(id).open, s.keys[i]), before = await open();
    await page.keyboard.press(`Alt+Shift+Digit${(i + 1) % 10}`);
    assert.equal(await open(), !before, `Alt+Shift+${(i + 1) % 10} toggles ${s.keys[i]}`);
  }
  const help = await page.evaluate(() => { const b = $('calibBox').querySelectorAll('.infobtn'); b[0].click(); const t = $('infoModalBody').textContent; $('infoClose').click(); return { n: b.length, both: t.includes('PCFO') && t.includes('bead z-stack') }; });
  assert.deepEqual(help, { n: 1, both: true }, 'one help text covers the gain/offset estimate and the 3D calibration');
  console.log(`Section hotkeys: PASS (${s.keys.length} sections)`);
} finally { await browser.close(); }
