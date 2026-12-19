const { app, BrowserWindow, desktopCapturer, screen, globalShortcut, ipcMain, session, nativeImage, dialog, systemPreferences, shell } = require('electron');
const { join } = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const { randomUUID } = require('node:crypto');
const { TOOLBAR_WIDTH, TOOLBAR_HEIGHT, geometry, windowBoxes, selectRegion, nativeChoices, workAreas, ownedWindowBounds, enforceFloating } = require('./capture-adapters.cjs');
const workflow = import('./workflow.mjs');
const { loadBounds, saveBounds } = require('./console-size.cjs');
const { consolePlacement } = require('./console-placement.cjs');
const { PILL_SIZES, TIMELINE_MIN, DETAIL_SIZE, layoutBounds, besideBounds } = require('./console-layout.cjs');
const { accelerator: hyprlandAccelerator, registerShortcut: registerHyprlandShortcut } = require('./hyprland-shortcut.cjs');
const { nativeWindows, sourceForWindow } = require('./native-windows.cjs');
const { captureMacWindow, captureMacRegion } = require('./capture-macos.cjs');
const { hyprlandAltReader, withCapturePause } = require('./capture-pause.cjs');
const { prepareHyprlandSurfaces } = require('./hyprland-surfaces.cjs');
const { selection: desktopMark, pointsInApp } = require('./desktop-selection.cjs');
const selectors = new Map(), paintedSelectors = new Set();
// Annotate's own version (app.getVersion() can report Electron's when launched as app/main.cjs).
const appVersion = require('../package.json').version;
const { waitForCapture, snapshotDesktop, readDisplayBounds, layoutKey } = require('./capture-wlroots.cjs');
const { DEFAULTS, validateSettings, loadSettings, saveSettings } = require('./settings.cjs');
let settings = { ...DEFAULTS }, lastNotice = '', captureLayout;
let finishDesktop, cancelDesktop, desktopKind, desktopBackdrop, desktopCanPause;
app.setName('Pi Annotate');
app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');
const base = process.env.PI_ANNOTATE_URL, token = process.env.PI_ANNOTATE_TOKEN;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base || '') || !/^[a-f0-9]{64}$/.test(token || '')) process.exit(1);
delete process.env.PI_ANNOTATE_TOKEN;
const { runtimeFor } = require('./runtime.cjs');
let runtime;
try { runtime = runtimeFor(process.platform, process.env); }
catch (error) { console.error(error.message); process.exit(1); }
const { wayland, backend, ozone } = runtime;
const readCaptureAlt = backend === 'hyprland' ? hyprlandAltReader() : undefined;
if (ozone) app.commandLine.appendSwitch('ozone-platform', ozone);
// GTK text-scaling-factor was leaking into Electron's Wayland surface DPR
// (0.90625 on the reported desktop), leaving an unpainted strip inside the WM
// bounds. Use compositor logical units for these positioned wlroots surfaces.
// This is local to the companion; desktop font/monitor settings are untouched.
if (backend || (process.platform === 'linux' && !wayland)) app.commandLine.appendSwitch('force-device-scale-factor', '1');
const windows = new Set(), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let consoleState, initialConsoleBounds, closingConsole = false, shortcutOwner, updatingShortcut = false, recordingShortcut = false;
// Command pill size state (collapsed bar, open tray or settings) and the timeline's detail popup.
let pillMode = 'collapsed', detailWindow, detailId, timelineSize;
// Last mark tool (Area/Freehand); the keyboard shortcut and the on-screen selector reuse it.
let captureKind = 'freehand';
// Drafts keep an unmarked `base` screenshot in memory so marks can be redrawn; it is never sent.
const wire = list => list.map(({ base, ...item }) => item);
const marksOf = item => item.marks?.length ? item.marks : [{ kind: item.kind, points: item.points, comment: item.comment }];
const consoleLimits = () => settings.consoleLayout === 'pill' ? { fixed: true, min: PILL_SIZES[pillMode] } : { min: TIMELINE_MIN };
const boundsFile = () => join(app.getPath('userData'), 'console-size.json');
const defaultShortcut = () => info.shortcut || 'CommandOrControl+Shift+A';
const captureShortcut = (preferences = settings) => preferences.captureShortcut || defaultShortcut();
const shortcutReady = () => Boolean(shortcutOwner && !shortcutOwner.error);
function shortcutIdentity(value, global = true) {
  if (!global) return 'console:' + keyIdentity(value);
  if (backend === 'hyprland') return hyprlandAccelerator(value).chord;
  return keyIdentity(value);
}
function keyIdentity(value) {
  const modifiers = new Map([
    ['ctrl', 'control'], ['cmd', 'command'], ['option', 'alt'], ['meta', 'super'],
    ['cmdorctrl', process.platform === 'darwin' ? 'command' : 'control'],
    ['commandorcontrol', process.platform === 'darwin' ? 'command' : 'control'],
  ]);
  const parts = value.toLowerCase().split('+').map(part => part.trim());
  const key = parts.pop();
  return [...parts.map(part => modifiers.get(part) || part).sort(), key].join('+');
}
async function registerCaptureShortcut(value, global = settings.globalShortcut) {
  const owner = { identity: shortcutIdentity(value, global), global };
  // A candidate cannot capture until registration and the settings write both succeed.
  // While the Settings field records a new combination the old one must not capture.
  const trigger = () => { if (shortcutOwner === owner && !owner.error && !recordingShortcut) void capture({ delayMs: 0 }); };
  owner.trigger = trigger;
  if (!global) {
    // Console-only: the renderer reports matching key presses while it has focus.
    keyIdentity(value);
    owner.stop = () => {};
  } else if (backend === 'hyprland') {
    owner.stop = (await registerHyprlandShortcut(value, trigger, error => {
      owner.error = error;
      if (shortcutOwner === owner && !quitting) { status(error.message); changed(); }
    })).stop;
  } else {
    let registered;
    try { registered = globalShortcut.register(value, trigger); }
    catch { throw new Error(`Invalid capture shortcut: ${value}. Use a modifier and key, e.g. CommandOrControl+Alt+A.`); }
    if (!registered) throw new Error(`Cannot register ${value}. It may be invalid, reserved or already in use. Choose another capture shortcut.`);
    owner.stop = () => { if (!owner.paused) globalShortcut.unregister(value); };
    // Release the OS grab while recording so the same keys can be pressed into the field.
    owner.pause = () => { if (!owner.paused) { globalShortcut.unregister(value); owner.paused = true; } };
    owner.resume = () => {
      if (!owner.paused) return;
      owner.paused = false;
      let restored = false;
      try { restored = globalShortcut.register(value, trigger); } catch { /* reported below */ }
      if (!restored) { owner.error = new Error(`Cannot re-register ${value}. Choose another capture shortcut.`); status(owner.error.message); changed(); }
    };
  }
  return owner;
}
async function releaseShortcut(owner) {
  try { await owner?.stop(); }
  catch (error) { console.error('Could not release Annotate shortcut:', error.message); }
}
let routeState, refreshingTargets = false;
async function refreshTargets() {
  if (refreshingTargets || quitting || !info?.targetId) return;
  refreshingTargets = true;
  try {
    const next = await api('/targets');
    if (routeState && next.revision < routeState.revision) return;
    if (JSON.stringify(next) !== JSON.stringify(routeState)) {
      routeState = next; info.project = next.selected.project; changed();
    }
  } finally { refreshingTargets = false; }
}
let toolbar, overlay, noteWindow, markWindow, captureWindow, sourceWindow, info, frozen, sourceChoices = [], chooseSource, cancelSource, cancelPortal;
let drafts = [], selectedId, batchId = randomUUID(), sending = false, capturing = false, saving = false, quitting = false, captureAbort;
const busy = () => quitting || closingConsole || sending || capturing || updatingShortcut || Boolean(frozen);
async function consoleAreas() {
  if (backend) return workAreas(backend);
  const preferred = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  return [preferred.workArea, ...screen.getAllDisplays().filter(d => d.id !== preferred.id).map(d => d.workArea)];
}
async function api(path, body) {
  const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const value = await response.json(); if (!response.ok) throw new Error(value.error || `Pi bridge returned ${response.status}`); return value;
}
function changed() { for (const win of [toolbar, detailWindow]) if (win && !win.isDestroyed()) win.webContents.send('state-changed'); }
function closeDetail() { const win = detailWindow; detailWindow = detailId = undefined; if (win && !win.isDestroyed()) win.destroy(); }
async function relayoutConsole() {
  if (!consoleState) return;
  const now = await consoleState.remember();
  await consoleState.resize(layoutBounds(now, await consoleAreas(), settings.consoleLayout, { mode: pillMode, size: timelineSize }));
}
function status(message) { lastNotice = String(message); if (toolbar && !toolbar.isDestroyed()) toolbar.webContents.send('notice', message); }
function windowFor(page, title, bounds = { width: TOOLBAR_WIDTH, height: TOOLBAR_HEIGHT }, passive = false) {
  const combined = page === 'note' && Boolean(frozen?.combinedBounds);
  const transparent = passive || combined || page === 'desktop';
  const consoleWindow = page === 'toolbar';
  const inactiveSelector = process.platform === 'darwin' && page === 'desktop';
  if (consoleWindow) bounds = initialConsoleBounds;
  // On wlroots, map with fixed-size hints so the Console never joins the tiling
  // layout. The placement controller restores interactive resizing after float.
  const fixed = !consoleWindow || Boolean(backend) || settings.consoleLayout === 'pill';
  const win = new BrowserWindow({ ...bounds, ...(process.platform === 'linux' ? { type: 'dialog' } : process.platform === 'darwin' ? { type: 'panel', acceptFirstMouse: true } : {}), useContentSize: true, minWidth: fixed ? bounds.width : Math.min(320, bounds.width), minHeight: fixed ? bounds.height : Math.min(360, bounds.height), ...(fixed ? { maxWidth: bounds.width, maxHeight: bounds.height } : {}), frame: false, show: false, enableLargerThanScreen: combined || page === 'desktop', resizable: !fixed, maximizable: false, fullscreenable: false, alwaysOnTop: true, transparent: Boolean(backend) || transparent, backgroundColor: transparent ? '#00000000' : '#161b26', hasShadow: false, focusable: !passive && !inactiveSelector, skipTaskbar: passive || page === 'desktop', autoHideMenuBar: true, title, webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  windows.add(win);
  if (consoleWindow) {
    consoleState = consolePlacement(win, {
      bounds, backend, areas: consoleAreas,
      readBounds: () => ownedWindowBounds(win, backend, process.pid),
      float: placement => enforceFloating(win, backend, process.pid, placement),
      save: placement => {
        // Remember the user's timeline size so a trip to the pill design does not reset it.
        if (settings.consoleLayout === 'timeline') timelineSize = { width: placement.width, height: placement.height };
        saveBounds(boundsFile(), { ...placement, layout: settings.consoleLayout }, consoleLimits().min);
      },
      report: error => { console.error('Console positioning:', error.message); status(`Console positioning: ${error.message}`); },
      snap: () => settings.consoleLayout === 'timeline',
      // Docking snaps to the edge only; a resized size is kept and persisted.
      dock: { keepHeight: true },
      limits: consoleLimits,
    });
  }
  win.on('closed', () => windows.delete(win));
  win.on('page-title-updated', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  // Panels must retain this level when the note gains focus in a fullscreen Space.
  const level = process.platform === 'darwin' ? 'screen-saver' : 'floating';
  win.setAlwaysOnTop(true, level);
  win.on('focus', () => { if (!win.isDestroyed()) win.setAlwaysOnTop(true, level); });
  if (!consoleWindow) win.on('show', () => {
    if (page === 'desktop' && !backend) win.setBounds(bounds, false);
    const focus = !passive && (page !== 'desktop' || screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id === screen.getDisplayMatching(bounds).id);
    void enforceFloating(win, backend, process.pid, { ...bounds, focus: backend === 'hyprland' && focus }).catch(error => { if (!win.isDestroyed() && win.isVisible()) status(`Window positioning: ${error.message}`); });
  });
  if (process.platform === 'darwin' && ['toolbar', 'desktop', 'mark', 'note', 'popup'].includes(page)) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (passive) win.setIgnoreMouseEvents(true);
  win.once('ready-to-show', () => {
    if (win.isDestroyed() || (page === 'desktop' && desktopBackdrop)) return;
    if (consoleWindow) { if (!busy()) void consoleState.show(); }
    else if (passive || inactiveSelector || backend === 'hyprland') win.showInactive();
    else { win.show(); win.focus(); }
  });
  win.loadFile(join(__dirname, 'index.html'), { query: combined ? { page, combined: '1' } : { page } });
  return win;
}
function authorize(event) { if (![...windows].some(win => !win.isDestroyed() && win.webContents === event.sender && event.senderFrame === win.webContents.mainFrame)) throw new Error('Untrusted window'); }
function handle(name, fn) { ipcMain.handle(name, async (event, ...args) => { authorize(event); return fn(event, ...args); }); }
function showToolbar() { if (!quitting && toolbar && !toolbar.isDestroyed()) { if (consoleState) void consoleState.show(); else { toolbar.show(); toolbar.focus(); } } }
function finishCapture(message) {
  frozen = undefined; saving = false;
  const closing = [overlay, noteWindow, markWindow]; overlay = noteWindow = markWindow = undefined;
  for (const win of closing) if (win && !win.isDestroyed()) win.destroy();
  changed(); showToolbar(); if (message) status(message);
}
function fit(image) {
  const size = image.getSize(); if (!size.width || !size.height) throw new Error('Capture is empty. Check screen recording permissions.');
  if (Math.max(size.width, size.height) > 1920) image = image.resize({ width: Math.round(size.width * 1920 / Math.max(size.width, size.height)), height: Math.round(size.height * 1920 / Math.max(size.width, size.height)) });
  while (image.toPNG().length > 2 * 1024 * 1024 && image.getSize().width > 640) image = image.resize({ width: Math.round(image.getSize().width * .8) });
  return image;
}
function openEditor() {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  overlay = windowFor('overlay', 'Annotate Capture', { width: Math.min(1200, area.width), height: Math.min(850, area.height) });
  const win = overlay; win.on('closed', () => { if (overlay === win) finishCapture('Capture cancelled. Existing annotations were kept.'); });
}
async function openLiveNote(region) {
  const { placeNote } = await workflow;
  const areas = backend ? await workAreas(backend) : screen.getAllDisplays().map(d => d.workArea);
  if (quitting || captureAbort?.signal.aborted) throw new Error('Capture cancelled');
  frozen.noteBounds = placeNote(region, areas);
  frozen.markBounds = region;
  // Separate always-on-top surfaces can map in either order on Wayland.
  // When they overlap, keep the highlight behind the form in one renderer.
  const note = frozen.noteBounds;
  const x = Math.min(region.x, note.x), y = Math.min(region.y, note.y);
  const width = Math.max(region.x + region.width, note.x + note.width) - x;
  const height = Math.max(region.y + region.height, note.y + note.height) - y;
  if (width < region.width + note.width && height < region.height + note.height) {
    frozen.combinedBounds = { x, y, width, height };
  } else {
    markWindow = windowFor('mark', 'Annotate Highlight', region, true);
  }
  noteWindow = windowFor('note', 'Annotate Note', frozen.combinedBounds || note);
  const win = noteWindow; win.on('closed', () => { if (noteWindow === win) finishCapture('Capture cancelled. Existing annotations were kept.'); });
}
async function selectOnDesktop(kind, backdrop, { signal = captureAbort.signal, canPause = false } = {}) {
  const areas = backdrop ? backdrop.areas : backend ? await workAreas(backend) : screen.getAllDisplays().map(d => d.bounds);
  signal.throwIfAborted();
  if (quitting) throw new Error('Capture cancelled');
  if (!areas.length) throw new Error('No displays are available');
  desktopKind = kind; desktopBackdrop = backdrop; desktopCanPause = canPause;
  return new Promise((resolve, reject) => {
    const abort = () => finish(new Error('Capture cancelled'));
    let escapeRegistered = false;
    const timer = setTimeout(() => finish(new Error('Capture selection timed out')), 120000);
    const finish = (error, result) => {
      if (finishDesktop !== finish) return;
      finishDesktop = cancelDesktop = desktopBackdrop = desktopCanPause = undefined; clearTimeout(timer);
      if (escapeRegistered) globalShortcut.unregister('Escape');
      signal.removeEventListener('abort', abort);
      const closing = [...selectors.keys()]; selectors.clear(); paintedSelectors.clear();
      for (const win of closing) if (!win.isDestroyed()) win.destroy();
      if (error) reject(error); else resolve(result);
    };
    finishDesktop = finish; cancelDesktop = abort;
    signal.addEventListener('abort', abort, { once: true });
    try {
      // Non-key macOS panels receive mouse input without activating Annotate.
      // They cannot receive keyboard Escape, so own it only during selection.
      if (process.platform === 'darwin') {
        escapeRegistered = globalShortcut.register('Escape', abort);
        if (!escapeRegistered) throw new Error('Cannot register Escape for non-activating capture. Release the conflicting shortcut and retry.');
      }
      for (const [i, bounds] of areas.entries()) {
        const win = windowFor('desktop', `Annotate Capture — display ${i + 1}`, bounds);
        selectors.set(win, bounds);
        win.once('closed', () => { if (selectors.has(win)) abort(); });
        win.webContents.once('render-process-gone', abort);
      }
    } catch (error) { finish(error); }
  });
}
function selectorFor(event) { return [...selectors.keys()].find(w => w.webContents === event.sender); }
handle('desktop-ready', event => {
  const win = selectorFor(event);
  if (!win || !desktopBackdrop) return;
  paintedSelectors.add(win);
  if (paintedSelectors.size === selectors.size) {
    for (const selector of selectors.keys()) if (!selector.isDestroyed()) selector.showInactive();
    if (backend !== 'hyprland' && !win.isDestroyed()) win.focus();
  }
});
handle('desktop-config', event => {
  const win = selectorFor(event); if (!win) throw new Error('No desktop selection');
  const bounds = selectors.get(win);
  return { bounds, kind: desktopKind, canPause: desktopCanPause, background: desktopBackdrop?.preview(bounds) };
});
handle('desktop-kind', (event, kind) => {
  // Switch between Area and Freehand while marking on the live application.
  if (!selectorFor(event)) throw new Error('No desktop selection');
  if (!['rectangle', 'freehand'].includes(kind)) throw new Error('Invalid mark tool');
  desktopKind = captureKind = kind;
  for (const win of selectors.keys()) if (!win.isDestroyed()) win.webContents.send('desktop-kind', kind);
  changed();
});
handle('capture-kind', (event, kind) => {
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can choose the mark tool');
  if (!['rectangle', 'freehand'].includes(kind)) throw new Error('Invalid mark tool');
  captureKind = kind;
});
handle('desktop-mark', (event, points, complete) => {
  if (!selectorFor(event)) throw new Error('No desktop selection');
  if (typeof complete !== 'boolean') throw new Error('Invalid selection completion');
  const mark = desktopMark(desktopKind, points, [...selectors.values()]);
  if (complete) finishDesktop?.(null, mark);
  else for (const win of selectors.keys()) if (!win.isDestroyed()) win.webContents.send('desktop-progress', mark);
});
async function pickDesktopSource() {
  const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 360, height: 220 }, fetchWindowIcons: false });
  sourceChoices = nativeChoices(sources).sort((a, b) => Number(a.type === 'screen') - Number(b.type === 'screen'));
  if (!sourceChoices.length) throw new Error('No apps are available. Check screen recording permissions.');
  return new Promise((resolve, reject) => {
    const finish = (error, id) => {
      chooseSource = cancelSource = undefined;
      const win = sourceWindow; sourceWindow = undefined;
      if (win && !win.isDestroyed()) win.destroy();
      if (error) reject(error); else resolve(id);
    };
    chooseSource = id => finish(null, id); cancelSource = () => finish(new Error('Capture cancelled'));
    sourceWindow = windowFor('sources', 'Annotate Sources');
    sourceWindow.once('closed', () => { if (sourceWindow) cancelSource?.(); });
  });
}
async function portalCapture() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Screen picker timed out. Try Capture again.')), 120000);
    const finish = (error, result) => {
      clearTimeout(timer); cancelPortal = undefined; ipcMain.removeHandler('portal-result');
      const win = captureWindow; captureWindow = undefined;
      if (win && !win.isDestroyed()) win.destroy();
      if (error) reject(error); else resolve(result);
    };
    cancelPortal = () => finish(new Error('Capture cancelled'));
    ipcMain.handle('portal-result', (event, result) => {
      authorize(event); if (event.sender !== captureWindow?.webContents) throw new Error('Unexpected capture sender');
      if (result.error) finish(new Error(result.error));
      else if (typeof result.image !== 'string' || result.image.length > 32 * 1024 * 1024) finish(new Error('Invalid screenshot'));
      else finish(null, { image: nativeImage.createFromDataURL(result.image), source: result.surface === 'window' ? 'System-selected application' : 'System-selected display', needsAppBounds: result.surface !== 'window' });
    });
    captureWindow = windowFor('portal', 'Annotate Capture — system picker');
    captureWindow.once('closed', () => { if (captureWindow) cancelPortal?.(); });
  });
}
// Marks that cross the app edge follow Settings: trimmed to the app, or the capture extends.
const overflowLabel = (choice, app) => choice.adjusted === 'extended' ? `${app.label} · whole application + marked surroundings` : `${app.label} · whole application${choice.adjusted === 'clipped' ? ' (mark trimmed to the app)' : ''}`;
async function markPoints(choice, kind, convert) {
  const { validateMark, clampPoints } = await workflow;
  const relative = convert(choice.target);
  return validateMark(kind, choice.adjusted === 'clipped' ? clampPoints(relative) : relative);
}
// Windows/X11: crop an extended capture from the display that contains it.
async function captureScreenRect(rect) {
  const display = screen.getDisplayMatching(rect), b = display.bounds;
  if (rect.x < b.x || rect.y < b.y || rect.x + rect.width > b.x + b.width || rect.y + rect.height > b.y + b.height) throw new Error('The extended capture spans several displays. Keep the mark on one display, or choose Trim in Settings.');
  const scale = display.scaleFactor || 1;
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(b.width * scale), height: Math.round(b.height * scale) } });
  const source = sources.find(s => String(s.display_id) === String(display.id)) || (sources.length === 1 && sources[0]);
  if (!source) throw new Error('The display for the extended capture is not available. Check screen recording permission.');
  const ratio = source.thumbnail.getSize().width / b.width;
  return source.thumbnail.crop({ x: Math.round((rect.x - b.x) * ratio), y: Math.round((rect.y - b.y) * ratio), width: Math.round(rect.width * ratio), height: Math.round(rect.height * ratio) });
}
async function captureOnWlroots(signal, checkpoint, canPause, resumed, heldFrame) {
  const kind = captureKind;
  const { targetForMark, relativeMark } = await workflow;
  const overflow = { overflow: settings.markOverflow };
  const boxes = await windowBoxes(backend, process.pid);
  if (!boxes.length) throw new Error('No application windows are available. Bring the app onscreen.');
  captureLayout = layoutKey(await readDisplayBounds(backend, { signal }));
  if (settings.captureMode === 'preserved' || resumed) {
    // Preserve menus before the selector (including slurp) can take focus.
    // After an Alt pause, prefer the frame taken while Alt was still held: releasing
    // Alt can close context menus and tooltips before a new frame could be taken.
    const frame = heldFrame || await snapshotDesktop(backend, { decode: buffer => nativeImage.createFromBuffer(buffer), signal, checkpoint });
    captureLayout = layoutKey(frame.areas);
    const marked = await selectOnDesktop(kind, frame, { signal, canPause });
    const { region } = marked;
    const choice = targetForMark(region, boxes, { ...overflow, start: marked.points[0] });
    const points = await markPoints(choice, marked.kind, target => pointsInApp(marked.points, target));
    return { kind: marked.kind, region, liveMarkPoints: pointsInApp(marked.points, region), image: frame.crop(choice.target), source: `${overflowLabel(choice, choice.app)} (preserved before marking)`, needsAppBounds: false, points };
  }
  // Live is the default: take evidence after marking, not before.
  let region, marked;
  await checkpoint();
  if (kind === 'rectangle') {
    try { region = await selectRegion(boxes, { signal }); }
    catch (error) { if (error.code === 'ENOENT') throw new Error('Install slurp to mark directly on the live desktop.'); throw error; }
  } else {
    marked = await selectOnDesktop(kind, undefined, { signal, canPause });
    region = marked.region;
  }
  const choice = targetForMark(region, await windowBoxes(backend, process.pid), { ...overflow, start: marked?.points[0] || [region.x, region.y] });
  const points = await markPoints(choice, marked?.kind || kind, target => marked ? pointsInApp(marked.points, target) : relativeMark(region, target));
  await waitForCapture(150, signal); // Remove selector surfaces before taking the evidence image.
  await checkpoint();
  const shot = await exec('grim', ['-s', '1', '-g', geometry(choice.target), '-'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 15000, signal });
  return { kind: marked?.kind || kind, region, liveMarkPoints: marked && pointsInApp(marked.points, region), image: nativeImage.createFromBuffer(shot.stdout), source: overflowLabel(choice, choice.app), needsAppBounds: false, points };
}
async function capture(options = {}) {
  if (busy()) return;
  capturing = true; captureAbort = new AbortController(); changed();
  try {
    const { replaceId, copyId, kind = captureKind } = options || {};
    if (!['rectangle', 'freehand'].includes(kind) || (replaceId && copyId)) throw new Error('Invalid capture request');
    captureKind = kind;
    const previous = (replaceId || copyId) && drafts.find(d => d.id === (replaceId || copyId));
    if ((replaceId || copyId) && !previous) throw new Error('Annotation no longer exists');
    if (!replaceId && drafts.length >= settings.maxAnnotations) throw new Error(`Send or remove some annotations first (${settings.maxAnnotations} per batch).`);
    if (backend === 'hyprland') await prepareHyprlandSurfaces({ signal: captureAbort.signal });
    closeDetail();
    if (consoleState) await consoleState.hide(); else toolbar.hide();
    if (quitting || captureAbort.signal.aborted) throw new Error('Capture cancelled');
    await waitForCapture(options.delayMs || 0, captureAbort.signal);
    // macOS selector is non-activating; no screenshot or hide-settle wait
    // is needed before showing it. Other compositors retain their settle time.
    if (process.platform !== 'darwin') await delay(350);
    if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'denied') throw new Error('Allow Pi Annotate/Electron in System Settings → Privacy & Security → Screen Recording, then restart /annotate.');
    let result, region, liveMarkPoints;
    if (backend) {
      result = await withCapturePause(readCaptureAlt, captureAbort.signal, captureOnWlroots, {
        snapshot: signal => snapshotDesktop(backend, { decode: buffer => nativeImage.createFromBuffer(buffer), signal }),
      });
      ({ region, liveMarkPoints } = result);
    } else {
      if (wayland && !backend) throw new Error('This Wayland compositor does not expose the window geometry/overlay placement needed for direct desktop marking. A compositor integration is required; Annotate will not silently switch to a different editor workflow.');
      // Resolve permission and window availability before covering the desktop.
      if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
        await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
        if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') throw new Error('Grant Screen Recording to Pi Annotate/Electron, then restart the companion.');
      }
      const candidates = await nativeWindows(process.platform, process.pid, screen, captureAbort.signal);
      if (!candidates.length) throw new Error('No application windows are available. Check capture permission and bring the app onscreen.');
      const marked = await selectOnDesktop(kind);
      const { targetForMark } = await workflow;
      const choice = targetForMark(marked.region, candidates, { overflow: settings.markOverflow, start: marked.points[0] });
      const target = choice.app;
      region = marked.region;
      const points = await markPoints(choice, marked.kind, box => pointsInApp(marked.points, box));
      liveMarkPoints = pointsInApp(marked.points, region);
      await delay(250); // Remove every selector before capturing the application.
      let image;
      const current = await nativeWindows(process.platform, process.pid, screen, captureAbort.signal);
      const same = current.find(w => w.nativeId === target.nativeId);
      if (!same || ['x', 'y', 'width', 'height'].some(key => Math.abs(same[key] - target[key]) > 1)) throw new Error('The marked application moved or closed during selection. Capture again.');
      if (choice.adjusted === 'extended') {
        image = process.platform === 'darwin' ? nativeImage.createFromBuffer(await captureMacRegion(choice.target, captureAbort.signal)) : await captureScreenRect(choice.target);
      } else if (process.platform === 'darwin') {
        image = nativeImage.createFromBuffer(await captureMacWindow(target.nativeId, captureAbort.signal));
      } else {
        const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1920, height: 1920 } });
        image = sourceForWindow(sources, target).thumbnail;
      }
      result = { kind: marked.kind, image, source: overflowLabel(choice, target), needsAppBounds: false, points };
    }
    if (captureAbort.signal.aborted) throw new Error('Capture cancelled');
    if (!quitting) {
      const image = fit(result.image);
      frozen = { image: image.toDataURL(), size: image.getSize(), source: result.source.slice(0, 200), needsAppBounds: result.needsAppBounds, kind: result.kind || kind, points: result.points, liveMarkPoints, replaceId, comment: previous?.comment || '' };
      await openLiveNote(region);
    }
  } catch (error) { finishCapture(error.message); }
  finally { capturing = false; captureAbort = undefined; captureLayout = undefined; changed(); }
}
handle('portal-ready', async event => { if (event.sender !== captureWindow?.webContents) throw new Error('Unexpected capture sender'); captureWindow.hide(); await delay(500); });
handle('sources', event => { if (event.sender !== sourceWindow?.webContents) throw new Error('No source picker'); return sourceChoices; });
handle('choose-source', (event, id) => { if (event.sender !== sourceWindow?.webContents || !sourceChoices.some(s => s.id === id)) throw new Error('Invalid capture source'); chooseSource?.(id); });
handle('target', async (event, id) => {
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can change destination');
  requireIdle();
  const next = await api('/target', { id });
  routeState = { ...routeState, ...next, available: true }; info.project = next.selected.project; changed();
  await refreshTargets();
});
handle('state', () => ({ version: appVersion, settings: { ...settings }, preservedCaptureAvailable: Boolean(backend), notice: lastNotice, project: info.project, destinationId: routeState?.selected.id || '', destinations: routeState?.targets || [{ id: '', project: info.project, session: info.session || '', name: 'current session' }], destinationAvailable: routeState?.available !== false, shortcut: captureShortcut(), defaultShortcut: defaultShortcut(), shortcutReady: shortcutReady(), shortcutGlobal: Boolean(shortcutOwner?.global), updatingShortcut, selectedId, detailId, pillMode, sending, capturing: capturing || Boolean(frozen), backend: backend || (wayland ? 'portal' : 'native'), captureKind, drafts: drafts.map(({ image, base, ...item }) => ({ ...item, marks: marksOf(item), ready: marksOf(item).every(mark => mark.comment.trim()), preview: nativeImage.createFromDataURL('data:image/png;base64,' + image).resize({ width: 700 }).toDataURL() })) }));
handle('settings', async (event, value) => {
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can change settings');
  requireIdle();
  const next = validateSettings({ ...settings, ...value });
  if (next.maxAnnotations < drafts.length) throw new Error(`There are ${drafts.length} unsent annotations. Send or remove some before lowering the limit.`);
  const proposed = captureShortcut(next);
  const file = join(app.getPath('userData'), 'settings.json');
  let candidate;
  try {
    // Unrelated settings can still be saved when the current shortcut is unavailable.
    if (next.captureShortcut !== settings.captureShortcut || next.globalShortcut !== settings.globalShortcut) {
      const identity = shortcutIdentity(proposed, next.globalShortcut);
      if (!shortcutReady() || identity !== shortcutOwner.identity) {
        updatingShortcut = true; changed();
        if (shortcutOwner?.error) await releaseShortcut(shortcutOwner);
        candidate = await registerCaptureShortcut(proposed, next.globalShortcut);
        if (candidate.error) throw candidate.error;
        if (quitting || closingConsole) throw new Error('The Console is closing. Settings were not changed.');
      }
    }
    const layoutChanged = next.consoleLayout !== settings.consoleLayout;
    if (next.markTool !== settings.markTool) captureKind = next.markTool;
    settings = saveSettings(file, next);
    if (layoutChanged) { pillMode = 'collapsed'; closeDetail(); await relayoutConsole().catch(error => status(`Console positioning: ${error.message}`)); }
    if (candidate) {
      const previous = shortcutOwner;
      shortcutOwner = candidate; candidate = undefined;
      await releaseShortcut(previous);
      // Still recording in Settings: keep the new OS binding paused until the field loses focus.
      if (recordingShortcut && shortcutOwner.global) shortcutOwner.pause?.();
    }
    status('Settings saved.'); return settings;
  } finally {
    if (candidate) await releaseShortcut(candidate);
    updatingShortcut = false; changed();
  }
});
handle('shortcut-recording', (event, active) => {
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can record shortcuts');
  recordingShortcut = active === true;
  if (shortcutOwner?.global) recordingShortcut ? shortcutOwner.pause?.() : shortcutOwner.resume?.();
});
handle('shortcut-capture', event => {
  // Console-only shortcut: pressed while the Console window has keyboard focus.
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can use the Console shortcut');
  if (!shortcutOwner || shortcutOwner.global || busy()) return false;
  shortcutOwner.trigger(); return true;
});
handle('developer-page', event => {
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can open this link');
  return shell.openExternal('https://github.com/vcsoc');
});
handle('capture', (_event, options) => { void capture({ ...options, delayMs: settings.countdownSeconds * 1000 }); });
handle('frozen', event => { if (![overlay?.webContents, noteWindow?.webContents, markWindow?.webContents].includes(event.sender)) throw new Error('No annotation in this window'); return frozen; });
handle('crop-app', async (event, points) => {
  if (event.sender !== overlay?.webContents || !frozen?.needsAppBounds) throw new Error('No application boundary to select');
  const { cropRectangle } = await import('./geometry.mjs');
  const image = nativeImage.createFromDataURL(frozen.image), rect = cropRectangle(points, image.getSize().width, image.getSize().height);
  const cropped = fit(image.crop(rect));
  frozen = { ...frozen, image: cropped.toDataURL(), source: `${frozen.source.replace(/ · whole application$/, '')} · manually bounded whole app`.slice(0, 200), size: cropped.getSize(), needsAppBounds: false, points: undefined };
  return frozen;
});
handle('mark', async (event, kind, points) => {
  if (event.sender !== overlay?.webContents || !frozen || frozen.needsAppBounds) throw new Error('Identify the whole application before marking an area');
  frozen.points = (await workflow).validateMark(kind, points); frozen.kind = kind;
  return frozen;
});
handle('cancel', event => {
  if (selectorFor(event)) return cancelDesktop?.();
  if (event.sender === sourceWindow?.webContents) return cancelSource?.();
  if (event.sender === captureWindow?.webContents) return cancelPortal?.();
  if ([overlay?.webContents, noteWindow?.webContents].includes(event.sender)) finishCapture('Capture cancelled. Existing annotations were kept.');
});
handle('add', async (event, item) => {
  if (![overlay?.webContents, noteWindow?.webContents].includes(event.sender) || !frozen || frozen.needsAppBounds || !frozen.points) throw new Error('Mark an area within the complete application first');
  if (sending || saving) throw new Error('Save or Send already in progress');
  const pending = frozen;
  saving = true;
  try {
    if (typeof item?.image !== 'string' || item.image.length > 4 * 1024 * 1024) throw new Error('Screenshot is too large');
    const [{ validateBatch, MAX_BODY }, { commitEntry }] = await Promise.all([import('../bridge.mjs'), workflow]);
    if (frozen !== pending || quitting) throw new Error('Capture changed before saving. Nothing was replaced.');
    const valid = validateBatch({ id: batchId, items: [{ image: item.image, comment: item.comment, kind: pending.kind, points: pending.points, source: pending.source }] }).items[0];
    if (valid.width !== pending.size.width || valid.height !== pending.size.height) throw new Error('The screenshot must include the complete app, not a cropped mark');
    const replacing = Boolean(pending.replaceId);
    if (!replacing && drafts.length >= settings.maxAnnotations) throw new Error(`Batch limit reached (${settings.maxAnnotations} annotations).`);
    const entry = { ...valid, marks: [{ kind: valid.kind, points: valid.points, comment: valid.comment }], base: pending.image.replace(/^data:image\/png;base64,/, '') };
    const next = commitEntry(drafts, entry, pending.replaceId, randomUUID());
    if (Buffer.byteLength(JSON.stringify({ id: batchId, items: wire(next) })) > MAX_BODY - 1024) throw new Error('This batch is at its size limit. Send existing annotations before adding more.');
    selectedId = pending.replaceId || next.at(-1).id;
    drafts = next; batchId = randomUUID();
    // Let the renderer receive its save acknowledgment before destroying its IPC frame.
    setImmediate(() => { if (frozen === pending) finishCapture(`${replacing ? 'Replaced' : 'Saved'} annotation. The full app and highlighted area are together in one image. Nothing sent yet.`); });
    return { count: drafts.length };
  } catch (error) { if (frozen === pending) saving = false; throw error; }
});
function requireIdle() { if (busy()) throw new Error('Finish the current capture or send first'); }
handle('remove', (_event, id) => {
  requireIdle();
  const index = drafts.findIndex(d => d.id === id);
  drafts = drafts.filter(d => d.id !== id);
  if (selectedId === id) selectedId = drafts[Math.min(index, drafts.length - 1)]?.id;
  if (detailId === id) { if (selectedId) detailId = selectedId; else closeDetail(); }
  batchId = randomUUID(); changed();
});
handle('console-size', async (event, mode) => {
  // Command pill only: the renderer asks for one of the fixed sizes, never arbitrary bounds.
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can resize itself');
  if (settings.consoleLayout !== 'pill' || !Object.hasOwn(PILL_SIZES, mode)) throw new Error('Invalid Console size');
  if (pillMode === mode) return;
  pillMode = mode; await relayoutConsole();
});
handle('detail-open', async (event, id, top) => {
  if (event.sender !== toolbar?.webContents) throw new Error('Only the Console can open annotation details');
  requireIdle();
  if (!drafts.some(d => d.id === id)) throw new Error('Annotation no longer exists');
  const anchor = await consoleState.remember();
  const bounds = besideBounds(anchor, await consoleAreas(), { top: Number.isFinite(top) ? Math.max(0, Math.min(top, anchor.height)) : 0, size: DETAIL_SIZE });
  if (!bounds) throw new Error('No display work area is available');
  const { side, ...placement } = bounds;
  detailId = selectedId = id;
  if (detailWindow && !detailWindow.isDestroyed()) {
    detailWindow.setBounds(placement);
    await enforceFloating(detailWindow, backend, process.pid, placement).catch(error => status(`Window positioning: ${error.message}`));
    detailWindow.focus(); changed(); return;
  }
  detailWindow = windowFor('popup', 'Annotate Detail', placement);
  const opened = detailWindow;
  opened.on('closed', () => { if (detailWindow === opened) detailWindow = detailId = undefined; });
  changed();
});
handle('detail', event => {
  if (event.sender !== detailWindow?.webContents) throw new Error('No annotation detail in this window');
  return { id: detailId };
});
handle('detail-edit', event => {
  // Unmarked screenshot and numbered marks for the popup's mark editor.
  if (event.sender !== detailWindow?.webContents) throw new Error('No annotation detail in this window');
  const item = drafts.find(d => d.id === detailId);
  if (!item) throw new Error('Annotation no longer exists');
  return { id: item.id, base: item.base ? 'data:image/png;base64,' + item.base : undefined, width: item.width, height: item.height, marks: marksOf(item) };
});
handle('detail-save', async (event, id, value) => {
  // Save numbered marks (and, when marks were added/removed, the recomposited image).
  if (event.sender !== detailWindow?.webContents) throw new Error('No annotation detail in this window');
  requireIdle();
  const item = drafts.find(d => d.id === id);
  if (!item?.base) throw new Error('This annotation cannot be edited. Retake it to add marks.');
  const { validateMark } = await workflow;
  if (!Array.isArray(value?.marks) || !value.marks.length || value.marks.length > 20) throw new Error('Use 1–20 marks per annotation');
  const marks = value.marks.map(mark => {
    if (typeof mark?.comment !== 'string' || mark.comment.length > 8000) throw new Error('Invalid comment');
    return { kind: mark.kind, points: validateMark(mark.kind, mark.points), comment: mark.comment };
  });
  const { validateBatch, markComments, MAX_BODY } = await import('../bridge.mjs');
  const comment = markComments(marks.map(mark => ({ ...mark, comment: mark.comment || ' ' }))).trim() || ' ';
  let image = item.image;
  if (value.image !== undefined) {
    const valid = validateBatch({ id: batchId, items: [{ image: value.image, comment, kind: marks[0].kind, points: marks[0].points, source: item.source }] }).items[0];
    if (valid.width !== item.width || valid.height !== item.height) throw new Error('The edited screenshot must keep the complete app');
    image = valid.image;
  }
  const updated = { ...item, image, marks, kind: marks[0].kind, points: marks[0].points, comment: markComments(marks.map(mark => ({ ...mark, comment: mark.comment.trim() || '…' }))) };
  if (marks.length === 1) updated.comment = marks[0].comment;
  const next = drafts.map(d => d.id === id ? updated : d);
  if (Buffer.byteLength(JSON.stringify({ id: batchId, items: wire(next) })) > MAX_BODY - 1024) throw new Error('This batch is at its size limit. Remove a mark or send existing annotations first.');
  drafts = next; batchId = randomUUID();
  // The popup keeps its own editing state; the Console refreshes.
  if (toolbar && !toolbar.isDestroyed()) toolbar.webContents.send('state-changed');
  return { count: marks.length };
});
handle('detail-show', (event, id) => {
  if (event.sender !== detailWindow?.webContents) throw new Error('No annotation detail in this window');
  if (!drafts.some(d => d.id === id)) throw new Error('Annotation no longer exists');
  detailId = selectedId = id; changed();
});
handle('detail-close', event => {
  if (![toolbar?.webContents, detailWindow?.webContents].includes(event.sender)) throw new Error('No annotation detail to close');
  closeDetail();
});
handle('comment', (event, id, comment) => {
  requireIdle(); if (typeof comment !== 'string' || comment.length > 8000) throw new Error('Invalid comment');
  const item = drafts.find(d => d.id === id);
  if (!item) return;
  if (item.marks?.length > 1) throw new Error('This annotation has numbered marks. Edit each comment in the annotation popup.');
  item.comment = comment; if (item.marks?.length) item.marks[0].comment = comment;
  selectedId = id; batchId = randomUUID();
  // The typing window keeps its own state; the other (Console or detail popup) refreshes.
  for (const win of [toolbar, detailWindow]) if (win && !win.isDestroyed() && win.webContents !== event.sender) win.webContents.send('state-changed');
});
handle('select', (_event, id) => { if (drafts.some(d => d.id === id)) selectedId = id; });
handle('clear', async () => {
  requireIdle();
  const result = await dialog.showMessageBox(toolbar, { type: 'question', message: 'Discard all unsent annotations?', buttons: ['Keep', 'Discard'], defaultId: 0, cancelId: 0 });
  if (result.response === 1 && !busy()) { drafts = []; selectedId = undefined; batchId = randomUUID(); changed(); }
});
handle('send', async (_event, expectedDestination, deliverAs = settings.defaultDeliverAs) => {
  requireIdle(); if (!drafts.length) throw new Error('No annotations ready');
  const missing = drafts.findIndex(d => !marksOf(d).every(mark => mark.comment.trim()));
  if (missing >= 0) throw new Error(`Annotation ${missing + 1} has a numbered mark without a comment.`);
  if (drafts.length > settings.maxAnnotations) throw new Error('Batch exceeds the configured annotation limit');
  if (!['followUp', 'steer'].includes(deliverAs)) throw new Error('Invalid delivery mode');
  const targetId = routeState?.selected.id;
  if (targetId && expectedDestination !== targetId) throw new Error('Destination changed. Review the project dropdown and Send again.');
  if (routeState?.available === false) throw new Error('Selected Pi session is offline. Choose an active destination.');
  sending = true; changed();
  try {
    if (consoleState) await consoleState.remember();
    const result = await api('/submit', { id: batchId, items: wire(drafts), targetId, deliverAs });
    drafts = []; selectedId = undefined; batchId = randomUUID();
    // Keep controls locked and acknowledge Send before closing its IPC window.
    setImmediate(() => { quitting = true; app.quit(); });
    return result;
  } catch (error) { sending = false; changed(); throw error; }
});
handle('quit', () => toolbar.close());
app.whenReady().then(async () => {
  settings = loadSettings(join(app.getPath('userData'), 'settings.json'));
  captureKind = settings.markTool;
  info = await api('/session');
  await refreshTargets();
  const cancelChangedDisplay = async () => {
    const active = captureAbort, expected = captureLayout;
    if (!active) return;
    if (backend) {
      // Wayland window mapping can emit Electron display events without a real
      // monitor change. Verify compositor geometry before cancelling selection.
      if (!expected) return;
      try {
        const actual = layoutKey(await readDisplayBounds(backend, { signal: active.signal }));
        if (captureAbort !== active || captureLayout !== expected || actual === expected) return;
      } catch { if (captureAbort !== active) return; }
    }
    active.abort(); cancelDesktop?.();
  };
  screen.on('display-added', cancelChangedDisplay);
  screen.on('display-removed', cancelChangedDisplay);
  screen.on('display-metrics-changed', (_event, _display, metrics) => {
    // Work-area changes caused by hiding/showing windows are not monitor changes.
    if (metrics.some(metric => ['bounds', 'scaleFactor', 'rotation'].includes(metric))) cancelChangedDisplay();
  });
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => callback(wc === captureWindow?.webContents && permission === 'display-capture'));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => wc === captureWindow?.webContents && permission === 'display-capture');
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!captureWindow || request.frame !== captureWindow.webContents.mainFrame) { callback({}); return; }
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
      if (sources.length !== 1) { callback({}); status('The desktop portal must select one app or screen. Check your portal backend.'); return; }
      callback({ video: sources[0] });
    } catch { callback({}); }
  }, { useSystemPicker: true });
  const areas = await consoleAreas(), stored = loadBounds(boundsFile(), areas, consoleLimits().min);
  // Timeline windows keep user-resized bounds; the pill always starts collapsed.
  // Bounds saved before designs existed (no layout) get the new default placement.
  const { layout: storedLayout, ...storedBounds } = stored;
  if (storedLayout === 'timeline') timelineSize = { width: storedBounds.width, height: storedBounds.height };
  initialConsoleBounds = storedLayout === 'timeline' && settings.consoleLayout === 'timeline' ? storedBounds : layoutBounds(storedBounds, areas, settings.consoleLayout, { initial: !storedLayout });
  let shortcutError;
  try { shortcutOwner = await registerCaptureShortcut(captureShortcut()); }
  catch (error) { shortcutError = error.message; }
  if (quitting) { await releaseShortcut(shortcutOwner); return; }
  if (backend === 'hyprland') await prepareHyprlandSurfaces().catch(error => console.error(error.message));
  toolbar = windowFor('toolbar', 'Annotate Console');
  toolbar.on('close', async event => {
    if (quitting) return;
    event.preventDefault();
    if (sending) { status('Sending annotations… The Console will close when delivery succeeds.'); return; }
    if (closingConsole) return;
    closingConsole = true;
    try {
      if (drafts.length || frozen || capturing) {
        const result = await dialog.showMessageBox(toolbar, { type: 'question', message: 'Close Annotate Console and discard unsent annotations?', buttons: ['Keep working', 'Discard and close'], defaultId: 0, cancelId: 0 });
        if (result.response !== 1) return;
      }
      await consoleState.remember();
      quitting = true; app.quit();
    } finally { closingConsole = false; }
  });
  if (shortcutError) status(shortcutError);
  await api('/status', { message: shortcutReady() ? `Annotate Console ready. Mark an app area with ${captureShortcut()}${shortcutOwner.global ? '' : ' (while the Console is focused)'}` : `Annotate Console ready. Use Capture; shortcut ${captureShortcut()} is unavailable.${shortcutError ? ` ${shortcutError}` : ''}` });
  const destinations = setInterval(() => { void refreshTargets().catch(error => status(`Destinations: ${error.message}`)); }, 1000); destinations.unref();
  const watchdog = setInterval(() => api('/session').catch(() => { quitting = true; app.quit(); }), 5000); watchdog.unref();
}).catch(error => { dialog.showErrorBox('Annotate Console', error.message); app.exit(1); });
app.on('before-quit', () => { quitting = true; void releaseShortcut(shortcutOwner); consoleState?.dispose(); captureAbort?.abort(); cancelDesktop?.(); cancelSource?.(); cancelPortal?.(); });
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
process.on('SIGTERM', async () => { quitting = true; if (consoleState) await consoleState.remember(); app.quit(); });
