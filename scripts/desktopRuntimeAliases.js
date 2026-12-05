const desktopRequire = require;
const path = require('node:path');

function createDesktopRuntimeAliases() {
  const markdownCommonJsEntry = desktopRequire.resolve('@lezer/markdown');

  return Object.freeze({
    '@lezer/markdown': path.join(path.dirname(markdownCommonJsEntry), 'index.js'),
    ws: desktopRequire.resolve('ws'),
  });
}

// ws probes its optional native peers (`bufferutil`, `utf-8-validate`) with a
// guarded require while it evaluates. The plugin never ships them, so the probe
// is a failed module resolution on every load, or it loads whatever native
// build an ancestor node_modules holds. ws's documented opt-outs keep its
// JavaScript fallbacks and let the bundle drop the probes.
function createDesktopRuntimeDefines() {
  return Object.freeze({
    'process.env.WS_NO_BUFFER_UTIL': 'true',
    'process.env.WS_NO_UTF_8_VALIDATE': 'true',
  });
}

module.exports = {
  createDesktopRuntimeAliases,
  createDesktopRuntimeDefines,
};
