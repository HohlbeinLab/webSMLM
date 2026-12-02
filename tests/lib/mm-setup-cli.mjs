#!/usr/bin/env node
// The command line of the Set up flow (tests/lib/mm-setup.mjs); the dashboard runs `apply --yes --digest ...` after the user pressed Accept on the same plan.
//   node tests/lib/mm-setup-cli.mjs plan   [--ids python,sample|all] [--json]     what is missing, in words (changes nothing)
//   node tests/lib/mm-setup-cli.mjs apply  [--ids ...] [--yes] [--digest D]        show the plan, ask, do it, say what was done
//   node tests/lib/mm-setup-cli.mjs undo   [--yes]                                 take back Python, the plugin jar and the profile
//   node tests/lib/mm-setup-cli.mjs status                                         one line per step: present or missing
// Without --yes it asks y/N in a terminal and refuses when there is none. --yes is for the dashboard's Accept button and unattended use:
// the plan is printed first either way, so the log says what was agreed.
import { createInterface } from 'node:readline/promises';
import { applySetup, exitCodeFor, formatPlan, planSetup, setupDeps, setupStatus, undoSetup, SetupError } from './mm-setup.mjs';

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('-') ? args.shift() : 'plan';
const flag = n => args.includes(`--${n}`);
const value = n => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
const ids = (value('ids') || 'all') === 'all' ? null : value('ids').split(',').map(s => s.trim()).filter(Boolean);
const log = l => console.log(l);

async function ask(question) {
  if (flag('yes')) return true;
  if (!process.stdin.isTTY) { console.log('I need a terminal to ask you. Read the plan above, then run again with --yes if you accept it.'); return false; }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

try {
  const d = setupDeps();
  if (cmd === 'plan') {
    const plan = await planSetup(d, { ids });
    console.log(flag('json') ? JSON.stringify(plan, null, 2) : `${formatPlan(plan)}\n(plan ${plan.digest}; nothing was changed)`);
  } else if (cmd === 'apply') {
    const r = await applySetup(d, {
      ids, digest: value('digest'), log,
      confirm: async plan => { console.log(`${formatPlan(plan)}\n(plan ${plan.digest})`); return ask('Do this now?'); },
    });
    process.exitCode = exitCodeFor('apply', r, process.stdin.isTTY);
  } else if (cmd === 'undo') {
    const r = await undoSetup(d, { log, confirm: async p => { console.log(p.lines.map(l => `- ${l}`).join('\n')); return ask('Take this back now?'); } });
    if (r.problems && r.problems.length) console.log(`Not everything was taken back:\n${r.problems.map(p => `- ${p}`).join('\n')}`);
    process.exitCode = exitCodeFor('undo', r, process.stdin.isTTY);
  } else if (cmd === 'status') {
    for (const r of await setupStatus(d)) console.log(`${r.ok ? 'ok     ' : 'MISSING'} ${r.label}: ${r.detail}`);
  } else { console.error(`unknown command "${cmd}" (plan, apply, undo, status)`); process.exitCode = 2; }
} catch (e) {
  console.error(e instanceof SetupError ? `Set up stopped: ${e.message}` : e.stack || e.message);
  process.exitCode = 1;
}
