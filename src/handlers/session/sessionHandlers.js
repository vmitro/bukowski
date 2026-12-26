/**
 * Session management handlers - save, quit, passthrough, help
 */

// What <C-Space> H prints. Keep in step with InputRouter's prefix and layout
// tables (smoke 18 checks every action listed there has a handler).
const HELP = [
  '--- <C-Space> keys ---',
  '  n i v V ^V   normal / insert / visual / line / block mode',
  '  1-9 [ ]      show agent N / previous / next',
  '  w            window submap (below)',
  '  c            chat pane          d   dashboard',
  '  s S          FIPA inform / request (uses selection)',
  '  / ?          search forward / backward',
  '  m            release / take mouse',
  '  :            command line (:w save, :sessions, :q)',
  '  L            list saved sessions',
  '  H            this help          q Q quit / force quit',
  '--- <C-Space> w ---',
  '  h j k l      focus left / down / up / right',
  '  w W          focus next / previous',
  '  s v          split h / v        c o close / close others',
  '  z            zoom               =   equalize',
  '  + -          taller / shorter   > < wider / narrower',
  '  x            swap with neighbour',
  '  r            rotate the split',
  '----------------------'
];

/** Write text into the focused agent's terminal, else flash its first line. */
function writeFocused(ctx, lines) {
  const pane = ctx.layoutManager.getFocusedPane();
  const agent = pane ? ctx.session.getAgent(pane.agentId) : null;
  if (agent?.terminal) agent.terminal.write(`\r\n${lines.join('\r\n')}\r\n`);
  else ctx.compositor.showStatusMessage(lines[0], 3000);
}

const sessionHandlers = {
  show_help(ctx, _result) {
    writeFocused(ctx, HELP);
  },

  // A running instance cannot swap its session in place; list what is saved
  // and point at the restart that loads one.
  load_session(ctx, _result) {
    ctx.onExecuteCommand('sessions');
    ctx.compositor.showStatusMessage('load one: bukowski --restore <name>', 4000);
  },

  save_session(ctx, _result) {
    ctx.session.save(undefined, ctx.fipaHub.conversations).then(_filepath => {
      // Flash message would go here
    }).catch(() => {});
  },

  quit_force(ctx, _result) {
    ctx.terminal.cleanup();
    if (ctx.ipcHub) ctx.ipcHub.stop();
    ctx.session.destroy();
    process.exit(0);
  },

  quit_confirm(ctx, _result) {
    // For now, just quit
    ctx.terminal.cleanup();
    if (ctx.ipcHub) ctx.ipcHub.stop();
    ctx.session.destroy();
    process.exit(0);
  },

  passthrough(ctx, _result) {
    // Already written to agent in InputRouter
    ctx.compositor.resetCursorBlink();
  }
};

module.exports = { sessionHandlers };
