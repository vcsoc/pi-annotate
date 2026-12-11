import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
const { withCapturePause } = createRequire(import.meta.url)('../app/capture-pause.cjs');

const options = { interval: 2, settle: 5 };
function deferred() { return Promise.withResolvers(); }

test('Alt held before selection prevents it from starting until release', async () => {
  let down = true, starts = 0;
  const probed = deferred();
  const readAlt = async () => { probed.resolve(); return down; };
  const result = withCapturePause(readAlt, new AbortController().signal, async () => ++starts, options);
  await probed.promise;
  await wait(10);
  assert.equal(starts, 0);
  down = false;
  assert.equal(await result, 1);
});

test('Alt aborts an active selection and re-arms only after cleanup and release', async () => {
  let down = false, starts = 0;
  const firstStarted = deferred(), firstStopped = deferred();
  const result = withCapturePause(async () => down, new AbortController().signal, async (signal, _checkpoint, _canPause, resumed) => {
    if (++starts === 1) {
      assert.equal(resumed, false);
      firstStarted.resolve();
      try { await wait(1000, undefined, { signal }); }
      finally { firstStopped.resolve(); }
      assert.fail('the first attempt must be discarded');
    }
    assert.equal(resumed, true, 'the restarted attempt must preserve the pre-selector frame');
    return 'new selection';
  }, options);
  await firstStarted.promise;
  down = true;
  await firstStopped.promise;
  await wait(10);
  assert.equal(starts, 1);
  down = false;
  assert.equal(await result, 'new selection');
  assert.equal(starts, 2);
});

test('checkpoint blocks a screenshot if Alt goes down between monitor polls', async () => {
  let down = false, shots = 0, starts = 0;
  const blocked = deferred();
  const result = withCapturePause(async () => down, new AbortController().signal, async (_signal, checkpoint) => {
    if (++starts === 1) {
      down = true;
      try { await checkpoint(); } finally { blocked.resolve(); }
    }
    return ++shots;
  }, options);
  await blocked.promise;
  assert.equal(shots, 0);
  down = false;
  assert.equal(await result, 1);
  assert.equal(starts, 2);
});

test('cancelling while Alt is held does not re-arm capture', async () => {
  const controller = new AbortController(), probed = deferred();
  const result = withCapturePause(async () => { probed.resolve(); return true; }, controller.signal, () => assert.fail('capture must not run'), options);
  await probed.promise;
  controller.abort(new Error('Capture cancelled'));
  await assert.rejects(result, /aborted|Capture cancelled/);
});

test('desktops without Alt state retain existing capture behavior', async () => {
  const { signal } = new AbortController();
  for (const readAlt of [undefined, async () => null]) {
    const result = await withCapturePause(readAlt, signal, async (active, checkpoint, canPause) => {
      assert.equal(active, signal);
      assert.equal(canPause, false);
      await checkpoint();
      return 'selection';
    });
    assert.equal(result, 'selection');
  }
});

test('frame taken while Alt is held is used after release, so menus and tooltips survive', async () => {
  let down = true, shots = 0;
  const shotTaken = deferred();
  const snapshot = async () => { shots++; shotTaken.resolve(); return `frame-${shots}`; };
  const result = withCapturePause(async () => down, new AbortController().signal, async (_signal, _checkpoint, _canPause, resumed, frame) => ({ resumed, frame }), { ...options, snapshot, snapshotDelay: 1, snapshotGap: 2 });
  await shotTaken.promise; await wait(10);
  down = false;
  const { resumed, frame } = await result;
  assert.equal(resumed, true);
  assert.match(frame, /^frame-\d+$/);
});

test('a frame finished after Alt was released is discarded', async () => {
  let down = true;
  const started = deferred(), finish = deferred();
  const snapshot = async () => { started.resolve(); await finish.promise; return 'late'; };
  const result = withCapturePause(async () => down, new AbortController().signal, async (_s, _c, _p, _r, frame) => frame, { ...options, snapshot, snapshotDelay: 1 });
  await started.promise;
  down = false; finish.resolve();
  assert.equal(await result, undefined);
});

test('without a held frame the capture falls back to snapshotting after release', async () => {
  const result = await withCapturePause(async () => false, new AbortController().signal, async (_s, _c, _p, resumed, frame) => [resumed, frame], { ...options, snapshot: async () => 'never' });
  assert.deepEqual(result, [false, undefined]);
});
