const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function entries(directory) {
  return fs.existsSync(directory) ? fs.readdirSync(directory).sort().reverse() : [];
}

const npmCache = path.join(os.homedir(), '.npm', '_npx');
const playwright = process.env.SONORA_PLAYWRIGHT || entries(npmCache)
  .map(name => path.join(npmCache, name, 'node_modules', 'playwright'))
  .find(candidate => fs.existsSync(candidate));
if (!playwright) throw new Error('Install Playwright or set SONORA_PLAYWRIGHT to its module directory.');

function chromiumPath() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  return process.env.SONORA_CHROMIUM || entries(cache)
    .filter(name => /^chromium-/.test(name))
    .flatMap(name => ['chrome-linux64/chrome', 'chrome-linux/chrome'].map(suffix => path.join(cache, name, suffix)))
    .find(candidate => fs.existsSync(candidate));
}

module.exports = { chromium: require(playwright).chromium, chromiumPath };
