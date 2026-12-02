// A mock Micro-Manager for the simulated live experiment: a WebSocket server (tests/lib/mini-ws-server.mjs, the REAL wire
// protocol webSMLM's Connect button speaks and the Java plugin plays) that streams the frames of a movie as binary
// TIFF messages at a chosen rate and reads back the page's {"cmd":"ack"} / {"cmd":"stopAck"} replies.
//
// Two clocks: the frames/second here is the PLAYBACK clock; the biology clock (minutes between two frames of the movie, and
// `stride` movie frames per streamed frame) belongs to the movie and is only reported (bioMin). The mock has no
// backpressure, like the plugin: frames go out on schedule whether or not the page keeps up, and queue depth (sent minus
// acked) is recorded at every send. What it does NOT test is the Java plugin itself (see live-hardware-checklist.mjs).
import { performance } from 'node:perf_hooks';
import { startMiniWsServer } from './mini-ws-server.mjs';
import { encodeSingleFrameTiff16 } from './mini-tiff.mjs';
import { frameHash, perturbFrame } from './sim-movie.mjs';

// opts: {movie, indices (movie frame numbers to stream, in order), fps, perturb, onSend(record)}. onSend runs synchronously at the
// send, with {i, frame, name, bytes (the TIFF sent), image (uint16 as sent), labels (ground truth or null), sentAt, hash (of the pixels sent)}.
export async function startMockMM({ movie, indices, fps = 2, perturb = {}, onSend = () => {} }) {
  let conn = null, connWaiters = [];
  const sent = [], skipped = [];
  let i = 0, anchorMs = 0, anchorI = 0, rate = fps, p = { ...perturb }, paused = true, stopped = false, gate = null;
  let stopAckResolve = null, ackCount = 0, doneResolve, started = false;
  const done = new Promise(r => { doneResolve = r; });
  const server = await startMiniWsServer({ onConnection: c => {
    conn = c;
    c.onMessage((payload, isBinary) => {
      if (isBinary) return;
      let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
      if (msg.cmd === 'ack') { const r = sent[ackCount++]; if (r) { r.ackAt = performance.now(); r.ack = msg; } }
      else if (msg.cmd === 'stopAck' && stopAckResolve) { stopAckResolve(msg); stopAckResolve = null; }
    });
    for (const w of connWaiters) w(c);
    connWaiters = [];
  } });
  const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)));
  const bioMin = () => (movie.meta.dtMin == null ? null : (indices[Math.min(i, indices.length) - 1] ?? 0) * movie.meta.dtMin);

  async function pump() {
    while (i < indices.length && !stopped) {
      if (paused) { await new Promise(r => { gate = r; }); continue; }
      const wait = anchorMs + (i - anchorI) * 1000 / rate - performance.now();
      if (wait > 1) { await sleep(wait); if (paused || stopped) continue; }
      const idx = indices[i], f = movie.frame(idx);
      if (f.image === null && (p.noiseSd || p.brightnessDriftPct || p.flickerPct || p.blurSigmaPx)) throw new Error('a frame can only be perturbed when it is an uncompressed single-channel TIFF (this movie\'s frames are not)');
      const image = f.image === null ? null : perturbFrame(f.image, movie.w, movie.h, p, { frameIdx: idx, nFrames: movie.n, offset: movie.meta.offset, bits: movie.meta.bits });
      const bytes = image === f.image ? f.tiff : Buffer.from(encodeSingleFrameTiff16(image, movie.w, movie.h));   // 16-bit out; an 8-bit frame, perturbed, goes out as 16-bit
      // sentEpoch: the same instant on the wall clock (ms since 1970), which the page's own performance.timeOrigin + performance.now() shares.
      const rec = { i, frame: idx, name: f.name, bytes, image, labels: f.labels, sentAt: performance.now(), sentEpoch: performance.timeOrigin + performance.now(), queue: sent.length - ackCount, ackAt: null, ack: null, perturb: { ...p }, hash: image ? frameHash(image) : null };
      sent.push(rec);
      conn.sendBinary(bytes);
      i++;
      onSend(rec);
    }
    doneResolve({ sent: sent.length, skipped: skipped.length });
  }

  const api = {
    port: server.port, url: `ws://127.0.0.1:${server.port}`, sent, skipped, done,
    waitConnected: (ms = 30000) => (conn ? Promise.resolve(conn) : new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('the page did not connect to the mock Micro-Manager')), ms);
      connWaiters.push(c => { clearTimeout(t); res(c); });
    })),
    start() { if (started) return; started = true; paused = false; anchorMs = performance.now(); anchorI = i; pump(); },
    pause() { paused = true; },
    resume() { if (!started) return api.start(); if (!paused) return; paused = false; anchorMs = performance.now(); anchorI = i; if (gate) { const g = gate; gate = null; g(); } },
    setFps(x) { rate = Math.max(0.01, +x); anchorMs = performance.now(); anchorI = i; },
    skip(n) { const k = Math.max(0, Math.min(n | 0, indices.length - i)); for (let j = 0; j < k; j++) skipped.push(indices[i + j]); i += k; anchorMs = performance.now(); anchorI = i; },
    setPerturb(q) { p = { ...q }; },
    state: () => ({ i, n: indices.length, paused, fps: rate, sent: sent.length, acked: ackCount, queue: sent.length - ackCount, skipped: skipped.length, perturb: { ...p }, bioMin: bioMin(), frame: indices[Math.min(i, indices.length - 1)] }),
    // Ends the session as the plugin does ({"cmd":"stop"}) and waits for the page's stopAck.
    async stop(ms = 60000) {
      stopped = true; paused = false; if (gate) { const g = gate; gate = null; g(); }
      if (!conn) return null;
      const ack = new Promise((res, rej) => { stopAckResolve = res; setTimeout(() => rej(new Error('no stopAck from the page')), ms); });
      conn.sendText(JSON.stringify({ cmd: 'stop' }));
      return ack.catch(() => null);
    },
    close() { try { conn && conn.close(); } catch { /* gone */ } server.close(); },
  };
  return api;
}
