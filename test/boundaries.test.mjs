import test from 'node:test'
import assert from 'node:assert/strict'
import { globSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

test('config and core modules load independently and have no host imports', async () => {
  const core = globSync('src/core/**/*.js')
  assert.ok(core.length >= 9)
  for (const file of [...core, 'src/config.js']) {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"`](?:@deepseek-ai\/|(?:\.\.\/)+host\/)/, file)
    await import(pathToFileURL(resolve(file)))
  }
})

test('manifest exports installed entry points, bilingual detail and an optional host contract', () => {
  const pkg = JSON.parse(readFileSync('package.json'))
  assert.equal(pkg.main, 'src/index.js')
  assert.equal(pkg.version, '0.4.0-alpha.5+dsh.0.4.0')
  const lock = JSON.parse(readFileSync('package-lock.json'))
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[''].version, pkg.version)
  assert.equal(pkg.engines.dsh, '>=0.4.0-rc.1 <0.5.0')
  for (const key of ['engines', 'devDependencies', 'peerDependencies', 'peerDependenciesMeta']) {
    assert.deepEqual(lock.packages[''][key], pkg[key])
  }
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '~4.3.0')
  assert.equal(pkg.peerDependencies['@deepseek-ai/schemastery'], '~3.21.0')
  assert.equal(pkg.devDependencies['@deepseek-ai/schemastery'], '~3.21.0')
  for (const [name, version] of Object.entries(pkg.peerDependencies)) {
    assert.equal(pkg.peerDependenciesMeta[name].optional, true)
    if (name.includes('/dsh-')) assert.equal(version, pkg.engines.dsh)
  }
  for (const spec of Object.values(pkg.exports)) assert.ok(statSync(spec).isFile())
  assert.ok(statSync(pkg.icon).size <= 4096)
  for (const lang of ['zh', 'en']) {
    const { meta } = JSON.parse(readFileSync(pkg.exports['./locale/' + lang + '.json']))
    assert.ok(meta.title && meta.description)
    assert.equal(meta.detail, 'docs/DETAIL.' + lang + '.md')
    assert.ok(statSync(meta.detail).isFile())
  }
})
