const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

const STAGING = 'special:pi-annotate-staging';
const install = `
  if not hl.window_rule then error("PI_ANNOTATE_NO_WINDOW_RULES", 0) end
  hl.window_rule({name="pi-annotate-float", match={initial_class="^electron$", initial_title="^Annotate (Console|Detail)$"}, float=true, workspace="${STAGING} silent"})
  local surfaces = {
    name="pi-annotate-surfaces",
    match={initial_class="^electron$", initial_title="^Annotate (Capture — display [0-9]+|Highlight|Note)$"},
    float=true, workspace="${STAGING} silent", no_initial_focus=true, suppress_event="maximize fullscreen",
    decorate=false, no_blur=true, no_anim=true, no_dim=true, no_shadow=true,
    border_size=0, rounding=0, opaque=false, force_rgbx=false,
    opacity="1 override 1 override 1 override"
  }
  if hl.plugin and hl.plugin.hyprbars then surfaces["hyprbars:no_bar"]=true end
  hl.window_rule(surfaces)
`;

async function prepareHyprlandSurfaces({ signal, run = exec } = {}) {
  // Reapply after compositor reloads. Named rules replace the same two entries
  // without writing config files. Electron uses a shared Wayland app ID, so
  // require Annotate's specific initial titles as well.
  let reply;
  try {
    reply = (await run('hyprctl', ['eval', install], { signal, timeout: 1500 })).stdout.trim();
  } catch (error) {
    if (!error.stdout || signal?.aborted) throw error;
    reply = error.stdout.trim();
  }
  if (reply === 'ok') return true;
  if (reply === 'error: PI_ANNOTATE_NO_WINDOW_RULES' || /^(invalid|unknown) (command|request)$/i.test(reply)) return false;
  throw new Error(`Could not prepare Annotate capture windows: ${reply}`);
}

module.exports = { STAGING, prepareHyprlandSurfaces };
