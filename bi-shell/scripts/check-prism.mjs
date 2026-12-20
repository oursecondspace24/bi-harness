import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url));
const sha = (path) => createHash('sha256').update(read(path)).digest('hex');
const dir = 'vendor/prism-design-1.1.0/';
const manifest = dir + 'SHA256SUMS';
assert.equal(sha(manifest), 'a185bfa214fced934c823211abb510e5ba859c95ccdce7f0fe34da6069c0816e');
const hashes = new Map(
  read(manifest)
    .toString()
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).reverse()),
);
const lock = JSON.parse(read('package-lock.json')).packages;
const { dependencies: deps, overrides } = JSON.parse(read('package.json'));
// Viewer and worker must resolve to the same PDF.js version across fresh installs.
assert.equal(lock['node_modules/pdfjs-dist'].version, overrides['pdfjs-dist']);
assert.equal(Object.keys(lock).filter(key => key.endsWith('/pdfjs-dist')).length, 1);
const prefix = '@crackrammer/prism-design-';
const packages = Object.keys(deps).filter((name) => name.startsWith(prefix));
assert(packages.length > 0);
for (const key of Object.keys(lock).filter((key) => key.includes(prefix))) {
  assert(
    packages.some((name) => key === 'node_modules/' + name),
    'Unexpected Prism dependency ' + key,
  );
}
for (const name of packages) {
  const file = name.slice(1).replace('/', '-') + '-1.1.0.tgz';
  assert.equal(sha(dir + file), hashes.get(file), file);
  const pkg = lock['node_modules/' + name];
  assert.equal(deps[name], 'file:' + dir + file);
  assert.equal(pkg.resolved, deps[name]);
  assert.equal(pkg.version, '1.1.0');
}
for (const file of ['LICENSE', 'THIRD_PARTY.md', 'RELEASE.md']) assert.equal(sha(dir + file), hashes.get(file));
console.log('Verified Prism Design 1.1.0 release archives (' + packages.length + ')');
