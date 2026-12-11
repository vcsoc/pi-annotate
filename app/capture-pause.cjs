const { createConnection } = require('node:net');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

const PAUSED = new Error('Capture paused while Alt is held');
const DOWN = 'error: PI_ANNOTATE_ALT_DOWN';
const UNSUPPORTED = 'error: PI_ANNOTATE_ALT_UNSUPPORTED';
// XKB keycodes for the physical left and right Alt keys (including AltGr).
const QUERY = `/eval if not hl.is_key_down then error("PI_ANNOTATE_ALT_UNSUPPORTED",0) end; if hl.is_key_down(64) or hl.is_key_down(108) then error("PI_ANNOTATE_ALT_DOWN",0) end`;

function hyprlandAltReader({ XDG_RUNTIME_DIR, HYPRLAND_INSTANCE_SIGNATURE } = process.env) {
  if (!XDG_RUNTIME_DIR || !HYPRLAND_INSTANCE_SIGNATURE) return;
  const path = join(XDG_RUNTIME_DIR, 'hypr', HYPRLAND_INSTANCE_SIGNATURE, '.socket.sock');
  return signal => new Promise((resolve, reject) => {
    const socket = createConnection({ path, signal }, () => socket.write(QUERY));
    socket.setEncoding('utf8');
    socket.setTimeout(1000, () => socket.destroy(new Error('Timed out checking Alt with Hyprland')));
    let reply = '';
    socket.on('data', chunk => {
      reply += chunk;
      if (reply.length > 1024) socket.destroy(new Error('Invalid Alt state reply from Hyprland'));
    });
    socket.once('error', reject);
    socket.once('end', () => {
      const state = reply.trim();
      if (state === DOWN) resolve(true);
      else if (state === 'ok') resolve(false);
      // Older Hyprland versions can still capture without the Alt feature.
      else if (state === UNSUPPORTED || /^(invalid|unknown) command$/i.test(state)) resolve(null);
      else reject(new Error(`Could not check Alt with Hyprland: ${state}`));
    });
  });
}

async function withCapturePause(readAlt, signal, run, { interval = 20, settle = 34 } = {}) {
  const noPause = () => signal.throwIfAborted();
  if (!readAlt) return run(signal, noPause, false);
  let held = await readAlt(signal);
  if (held === null) return run(signal, noPause, false);
  let resumed = false;
  for (;;) {
    if (held) {
      resumed = true;
      // Allow an Alt-modified click to finish before remapping the selector.
      do {
        while (held) {
          await wait(interval, undefined, { signal });
          held = await readAlt(signal);
          if (held === null) throw new Error('Hyprland no longer reports Alt state. Try Capture again.');
        }
        await wait(settle, undefined, { signal });
        held = await readAlt(signal);
        if (held === null) throw new Error('Hyprland no longer reports Alt state. Try Capture again.');
      } while (held);
    }
    signal.throwIfAborted();
    const attempt = new AbortController();
    const active = AbortSignal.any([signal, attempt.signal]);
    const checkpoint = async () => {
      active.throwIfAborted();
      const down = await readAlt(active);
      active.throwIfAborted();
      if (down === null) throw new Error('Hyprland no longer reports Alt state. Try Capture again.');
      if (down) attempt.abort(PAUSED);
      active.throwIfAborted();
    };
    const monitor = (async () => {
      while (!active.aborted) {
        await wait(interval, undefined, { signal: active });
        await checkpoint();
      }
    })().catch(error => { if (!active.aborted) attempt.abort(error); });
    try {
      const result = await run(active, checkpoint, true, resumed);
      await checkpoint();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt.signal.reason !== PAUSED) throw attempt.signal.reason || error;
      // Wait for one quiet interval after release before starting a fresh attempt.
      held = true;
    } finally {
      attempt.abort();
      await monitor;
    }
  }
}

module.exports = { hyprlandAltReader, withCapturePause };
