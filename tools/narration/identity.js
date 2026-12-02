const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const config = require('./config');

const root = path.resolve(__dirname, '../..');
const dataDirectory = path.resolve(process.env.SONORA_DATA || path.join(root, '.runtime'));
const modelFiles = ['config.json', 'kokoro-v1_0.pth', ...config.voices.map(voice => `voices/${voice.id}.pt`)];
const buildFiles = [
  'package.json', 'server.js', 'public/text.js',
  'tools/books/http.js', 'tools/books/jobs.js', 'tools/books/storage.js',
  ...['audio_cache.py', 'backend.js', 'cache.js', 'config.js', 'extension-access.js', 'identity.js', 'requirements.lock', 'requirements-gpu.lock', 'worker.py']
    .map(name => `tools/narration/${name}`)
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const build = digest(JSON.stringify(buildFiles.map(file => [file, digest(fs.readFileSync(path.join(root, file)))])));

async function fingerprintAssets(signal) {
  const hashes = [];
  for (const file of modelFiles) {
    const hash = createHash('sha256');
    for await (const bytes of fs.createReadStream(path.join(config.modelDir, file), { highWaterMark: 1024 * 1024, signal })) hash.update(bytes);
    hashes.push([file, hash.digest('hex')]);
  }
  return digest(JSON.stringify([config.revision, config.device, dataDirectory, hashes]));
}

module.exports = { build, dataDirectory, fingerprintAssets, modelFiles, backendHeader: 'x-sonora-backend-instance' };
