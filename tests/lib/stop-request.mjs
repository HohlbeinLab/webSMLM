// A script that can end gracefully when the dashboard's Stop is pressed. tests/dashboard-server.mjs gives every script it starts the path WEBSMLM_STOP_FILE and creates that file on
// the first Stop; the script then stops what it started (Micro-Manager's Live off, the webSMLM session ended with its data kept) instead of being killed together with everything it
// opened (the webSMLM window and the data in it). A second Stop kills the script's whole process tree as before.
import { existsSync } from 'node:fs';

export const stopFile = (env = process.env) => env.WEBSMLM_STOP_FILE || null;
export const stopRequested = (env = process.env) => { const f = stopFile(env); return !!f && existsSync(f); };
// Calls fn() once, when a stop is requested; returns the function that cancels the watch. Never keeps the process alive by itself.
export function onStopRequest(fn, { ms = 400, env = process.env } = {}) {
  const t = setInterval(() => { if (stopRequested(env)) { clearInterval(t); fn(); } }, ms);
  if (t.unref) t.unref();
  return () => clearInterval(t);
}
