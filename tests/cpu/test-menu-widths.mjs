#!/usr/bin/env node
// Sidebar menus (select.sel) and number boxes have one width, and with text fields and section headers a fixed height, on a desktop and on a phone, and every text of every menu fits its
// closed box: a longer name would only show its beginning. Names of loaded segmentation models end in "…".
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — ${JSON.stringify(got)}`}`); };
const OWN = ['mtMoveStep', 'tableHistCol'];   // menus with a width of their own

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  for (const [name, size, field, header] of [['desktop', null, 24, 24], ['phone', { width: 390, height: 844 }, 30, 26]]) {
    if (size) { await page.setViewportSize(size); await page.waitForTimeout(300); }
    const r = await page.evaluate(own => {
      document.querySelectorAll('.sidebar details').forEach(d => { d.open = true; });
      const heights = sel => [...new Set([...document.querySelectorAll(sel)].map(e => parseFloat(getComputedStyle(e).height)).filter(h => h > 0))];   // NaN: not shown
      const px = e => Math.round(e.getBoundingClientRect().width * 10) / 10, widths = new Set(), long = [], out = [];
      for (const e of document.querySelectorAll('.sidebar .numstep, .sidebar select.sel')) if (px(e) && !own.includes(e.id)) widths.add(px(e));
      // The width a menu takes by itself with one text, against the width it has.
      const p = document.createElement('select'); p.className = 'sel'; p.style.cssText = 'flex:none;width:auto;position:absolute'; document.body.append(p);
      const w = Math.max(...widths);
      for (const s of document.querySelectorAll('.sidebar select.sel')) if (!own.includes(s.id)) for (const o of s.options) { p.replaceChildren(new Option(o.text)); if (px(p) > w) long.push(`${s.id}: ${o.text} (${px(p)} px)`); }
      p.remove();
      for (const row of document.querySelectorAll('.sidebar label.row')) if (row.scrollWidth > row.clientWidth + 1) out.push(row.textContent.trim().slice(0, 40));
      const fields = Object.fromEntries(['input.num', 'select.sel', 'input.txt'].map(s => [s, heights(`.sidebar ${s}`)]));
      return { widths: [...widths], long, out, fields, steppers: heights('.sidebar .numstep'), headers: heights('.sidebar details.sim>summary') };
    }, OWN);
    check(`${name}: one width for menus and number boxes`, r.widths.length === 1, r.widths);
    check(`${name}: number boxes, menus and text fields are ${field} px high`, [...Object.values(r.fields), r.steppers].every(h => h.length === 1 && h[0] === field), { ...r.fields, steppers: r.steppers });
    check(`${name}: section headers are ${header} px high`, r.headers.length === 1 && r.headers[0] === header, r.headers);
    check(`${name}: every menu text fits`, r.long.length === 0, r.long);
    check(`${name}: no row is wider than the sidebar`, r.out.length === 0, r.out);
  }
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-menu-widths', { results });
if (failures.length) { console.error(`Menu widths: ${failures.length} FAILED`); process.exit(1); }
console.log('Menu widths: PASS');
