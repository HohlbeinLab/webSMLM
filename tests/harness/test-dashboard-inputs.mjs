#!/usr/bin/env node
// The dashboard's inputs for the simulated live experiment (tests/dashboard-server.mjs, tests/dashboard.html): the two scripts
// live:sim-experiment and live:sim-experiment:watch show a seed box and a model dropdown, the seeds the models were trained and tested on
// are warned about with the reason, the values are validated on the server and reach the script as environment variables.
// Server part: no browser. Page part: a real Chrome on the real dashboard; the run request is intercepted, so nothing is started.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPT_INPUTS, resolveScriptInputs, startDashboardServer } from '../dashboard-server.mjs';
import { findModels, repoRootDir } from '../lib/sim-models.mjs';

const NAMES = ['live:sim-experiment', 'live:sim-experiment:watch'];
const fakeModels = [{ path: '/m/rod-bf-unet16-2.0.0.safetensors', rel: 'temp/x/runs/r2/export/rod-bf-unet16-2.0.0.safetensors', version: '2.0.0', run: 'r2' },
  { path: '/m/rod-bf-unet16-1.0.0.safetensors', rel: 'temp/x/runs/r1/export/rod-bf-unet16-1.0.0.safetensors', version: '1.0.0', run: 'r1' }];
let passed = 0;
const ok = (name) => { passed++; console.log(`  ok   ${name}`); };

// --- pure: resolveScriptInputs --------------------------------------------------------------------------------------------------------
{
  const d = resolveScriptInputs(NAMES[0], {}, fakeModels);
  assert.deepEqual(d.env, { WEBSMLM_SIM_SEED: '424242', WEBSMLM_SIM_MODEL: '/m/rod-bf-unet16-2.0.0.safetensors' });
  assert.match(d.summary, /seed 424242, rod-bf-unet16-2\.0\.0\.safetensors \(r2\)/);
  ok('defaults: seed 424242 and the first (newest) model');
  const g = resolveScriptInputs(NAMES[1], { seed: '17', model: fakeModels[1].rel }, fakeModels);
  assert.deepEqual(g.env, { WEBSMLM_SIM_SEED: '17', WEBSMLM_SIM_MODEL: '/m/rod-bf-unet16-1.0.0.safetensors' });
  ok('a given seed and model reach the environment');
  for (const bad of ['3.5', '-1', 'abc', '4294967296']) assert.throws(() => resolveScriptInputs(NAMES[0], { seed: bad }, fakeModels), /Seed must be a whole number from 0 to 4294967295/, bad);
  assert.throws(() => resolveScriptInputs(NAMES[0], { model: '../../etc/passwd' }, fakeModels), /Choose a segmentation model from the list/);
  assert.throws(() => resolveScriptInputs(NAMES[0], { model: 'x' }, []), /No segmentation model is available/);
  assert.deepEqual(resolveScriptInputs(NAMES[0], {}, []).env, { WEBSMLM_SIM_SEED: '424242' }, 'no model file: the script prints SKIP itself');
  assert.deepEqual(resolveScriptInputs('data:list', { seed: 'x' }, fakeModels), { env: {}, summary: '' }, 'other scripts take no inputs');
  ok('a seed that is not a whole number, a model not in the list and a path trick are refused with the sentence to show');
  assert.equal(resolveScriptInputs(NAMES[0], { seed: 20261110 }, fakeModels).env.WEBSMLM_SIM_SEED, '20261110', 'a hint, not a refusal: the page warns, the generator warns');
  ok('seeds 20261110 and 20261111 are allowed (warned about, never refused)');
  // The simulated microscope alone has the same Seed box and no model: the same number reaches all three scripts the same way.
  const m = resolveScriptInputs('live:microscope', { seed: '17' }, fakeModels), w = resolveScriptInputs(NAMES[1], { seed: '17' }, fakeModels);
  assert.deepEqual(m.env, { WEBSMLM_SIM_SEED: '17' }, 'a seed and no model');
  assert.equal(m.env.WEBSMLM_SIM_SEED, w.env.WEBSMLM_SIM_SEED, 'the same number reaches the microscope and the watch run');
  assert.deepEqual(resolveScriptInputs('live:microscope', {}, fakeModels).env, { WEBSMLM_SIM_SEED: '424242' }, 'the same default seed');
  assert.deepEqual(SCRIPT_INPUTS['live:microscope'].map(i => i.id), ['seed']);
  assert.throws(() => resolveScriptInputs('live:microscope', { seed: '1.5' }, fakeModels), /Seed must be a whole number/);
  ok('live:microscope has the Seed box (no model), with the same default and the same validation as the simulated live experiments');
}

// --- the server -------------------------------------------------------------------------------------------------------------------------
const dashboard = await startDashboardServer({ port: 0, open: false });
const api = (path, options = {}) => fetch(`${dashboard.url}${path}`, options);
try {
  const state = await (await api('/api/state')).json();
  for (const name of NAMES) {
    const s = state.scripts.find(x => x.name === name);
    assert.ok(s, `${name} is listed`);
    assert.equal(s.kind, 'benchmark');
    assert.match(s.description, /20261110/); assert.match(s.description, /20261111/); assert.match(s.description, /training and validation scenes/); assert.match(s.description, /test scenes/);
    assert.match(s.description, /in the REAL Micro-Manager as a simulated microscope/, `${name} says which Micro-Manager is used and what it shows`);
    assert.match(s.description, /Nothing to click: the run opens Micro-Manager with the simulated microscope itself \(it never closes it/); assert.match(s.description, /waits up to 5 minutes and then reports SKIP/);
    assert.doesNotMatch(s.description, /frame player script running once|Script Panel/, `${name} no longer asks for a script to be run by hand`);
    assert.match(s.description, /Stop /, `${name} says what Stop does`);
    assert.deepEqual(s.inputs.map(i => i.id), ['seed', 'model']);
    assert.equal(s.inputs[0].default, 424242);
    assert.equal(s.group, 'live');
  }
  const micro = state.scripts.find(x => x.name === 'live:microscope');
  assert.deepEqual(micro.inputs.map(i => i.id), ['seed'], 'the microscope alone has a Seed box and no model');
  assert.match(micro.description, /20261110/); assert.match(micro.description, /same seed gives exactly the same cells/);
  assert.match(micro.description, /npm --prefix tools run live:microscope:uninstall/, 'the run\'s description says how to take its install back');
  const undo = state.scripts.find(x => x.name === 'live:microscope:uninstall'), real = state.scripts.find(x => x.name === 'livestream:test:sim-mm-start');
  assert.ok(undo && real, 'the undo command and the real Micro-Manager start check are listed');
  assert.deepEqual([undo.manual, real.manual], [true, true], 'both need a person (Micro-Manager closed, a window opened)');
  assert.match(undo.description, /Refuses while Micro-Manager is open/);
  assert.equal(state.scripts.find(x => x.name === NAMES[1]).manual, true, 'watch needs a human');
  assert.equal(state.scripts.find(x => x.name === NAMES[0]).manual, false);
  assert.ok(state.scripts.find(x => x.name === 'data:list').inputs === null, 'other scripts have no inputs');
  assert.deepEqual(state.inputOptions.models.map(m => m.id), findModels().map(m => m.rel));
  assert.ok(state.inputOptions.models.every(m => / — [0-9a-f]{8}$/.test(m.label)), 'each label ends with the first 8 hex of the model\'s own sha256, so two files of one version differ');
  assert.equal(new Set(state.inputOptions.models.map(m => m.label)).size, state.inputOptions.models.length, 'no two labels are the same');
  ok('both scripts are listed with a label, a description naming the seeds to avoid and why, a seed and a model input; the models are the files of this checkout');

  const post = body => api('/api/run', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dashboard-token': dashboard.token }, body: JSON.stringify(body) });
  const badSeed = await post({ scripts: [NAMES[0]], inputs: { [NAMES[0]]: { seed: '1.5' } } });
  assert.equal(badSeed.status, 400);
  assert.match((await badSeed.json()).error, /Seed must be a whole number/);
  const badModel = await post({ scripts: [NAMES[0]], inputs: { [NAMES[0]]: { model: 'nope.safetensors' } } });
  assert.equal(badModel.status, 400);
  assert.match((await badModel.json()).error, /model/i);
  ok('the run request refuses a bad seed or model with 400 and a sentence, and starts nothing');

  // --- the page ---------------------------------------------------------------------------------------------------------------------------
  const { chromium } = createRequire(pathToFileURL(join(repoRootDir, 'tools', 'package.json')))('playwright');
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }); } catch { browser = await chromium.launch({ headless: true }); }
  try {
    const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
    const requests = [];
    await page.route('**/api/run', route => { requests.push(JSON.parse(route.request().postData() || '{}')); route.fulfill({ status: 202, contentType: 'application/json', body: '{"ok":true}' }); });
    await page.goto(dashboard.url);
    await page.waitForSelector('[data-script="live:sim-experiment"]');
    const seed = page.locator('[data-input="seed"][data-for="live:sim-experiment"]'), warn = page.locator('[data-warn-for="live:sim-experiment"]');
    assert.equal(await seed.inputValue(), '424242');
    assert.equal(await warn.isVisible(), false);
    const models = findModels();
    if (models.length) {
      const select = page.locator('[data-input="model"][data-for="live:sim-experiment"]');
      assert.equal(await select.inputValue(), models[0].rel, 'the newest model is the default');
      assert.deepEqual(await select.locator('option').evaluateAll(o => o.map(x => x.value)), models.map(m => m.rel));
      assert.equal(models[0].version.split('.')[0] >= models.at(-1).version.split('.')[0], true);
    }
    await seed.fill('20261110');
    assert.equal(await warn.isVisible(), true);
    const text = await warn.textContent();
    assert.match(text, /20261110/); assert.match(text, /20261111/); assert.match(text, /flattered/);
    await seed.fill('20261111');
    assert.equal(await warn.isVisible(), true);
    await seed.fill('424243');
    assert.equal(await warn.isVisible(), false);
    ok('the page shows the seed box (424242) and the model dropdown (newest first, the default), and warns, with the reason, on 20261110 and 20261111 only');

    await page.check('[data-script="live:sim-experiment"]');
    assert.equal(await seed.inputValue(), '424243', 'selecting the script does not reset the box');
    await page.click('#run-selected');
    await page.waitForFunction(() => true);
    for (let i = 0; i < 50 && !requests.length; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].scripts, ['live:sim-experiment']);
    assert.equal(requests[0].inputs['live:sim-experiment'].seed, '424243');
    if (models.length) assert.equal(requests[0].inputs['live:sim-experiment'].model ?? models[0].rel, models[0].rel);
    ok('Run sends the chosen seed and model with the script');

    await page.reload();
    await page.waitForSelector('[data-input="seed"]');
    assert.equal(await page.locator('[data-input="seed"][data-for="live:sim-experiment"]').inputValue(), '424243', 'the value is remembered by the page');
    ok('the value is remembered across a reload');
    assert.ok(SCRIPT_INPUTS['live:sim-experiment'] === SCRIPT_INPUTS['live:sim-experiment:watch']);
  } finally { await browser.close(); }
} finally { dashboard.close?.(); }

console.log(`\n${passed} checks passed.`);
process.exit(0);
