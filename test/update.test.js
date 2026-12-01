import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PACKAGE_FILES, Updater, assetPattern, compareVersions, linuxUpdaterCommand, packageFiles, parseSums, pickAssets, prepareLinuxPackage, unixText, updaterArgs } from '../src/update.js'

function release(tag, assets = []) {
  return {
    tag_name: tag,
    body: 'notes',
    html_url: `https://github.com/DygDyg/sub-to-api/releases/tag/${tag}`,
    published_at: '2026-11-15T00:00:00Z',
    assets,
  }
}

const zipAsset = (version) => ({ name: `SubToAPI-${version}-win-x64.zip`, browser_download_url: `https://example.test/${version}.zip`, size: 10 })
const linuxAsset = (version) => ({ name: `SubToAPI-${version}-linux-x64.tar.gz`, browser_download_url: `https://example.test/${version}.tar.gz`, size: 10 })
const sumsAsset = { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.test/SHA256SUMS.txt' }

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('Linux package text is normalized to LF and made executable', async () => {
  assert.equal(unixText('set -eu\r\nlog() {\r\n'), 'set -eu\nlog() {\n')
  const dir = await mkdtemp(join(tmpdir(), 'sub-to-api-linux-package-'))
  const { access, constants, writeFile } = await import('node:fs/promises')
  await writeFile(join(dir, 'updater.sh'), '#!/bin/bash\r\nset -eu\r\n', 'utf8')
  await writeFile(join(dir, 'start.sh'), '#!/bin/bash\r\necho hi\r\n', 'utf8')
  await writeFile(join(dir, 'sub-to-api.service'), '[Service]\r\nKillMode=process\r\n', 'utf8')
  await writeFile(join(dir, 'sub-to-api'), 'binary', { mode: 0o644 })
  await prepareLinuxPackage(dir)
  assert.equal(await readFile(join(dir, 'updater.sh'), 'utf8'), '#!/bin/bash\nset -eu\n')
  assert.equal(await readFile(join(dir, 'start.sh'), 'utf8'), '#!/bin/bash\necho hi\n')
  assert.equal(await readFile(join(dir, 'sub-to-api.service'), 'utf8'), '[Service]\nKillMode=process\n')
  await access(join(dir, 'sub-to-api'), constants.X_OK)
  await access(join(dir, 'updater.sh'), constants.X_OK)
})

test('Linux updater escapes the systemd cgroup via systemd-run', () => {
  const script = '/tmp/source/updater.sh'
  const args = ['--server-pid', '1']
  const source = '/tmp/source'
  assert.deepEqual(
    linuxUpdaterCommand({ script, args, source, env: { SUB_TO_API_SYSTEMD: '1' }, systemdRun: process.execPath }),
    { command: process.execPath, args: ['--collect', '--quiet', '--working-directory', source, 'bash', script, ...args] },
  )
  assert.deepEqual(
    linuxUpdaterCommand({ script, args, source, env: {}, systemdRun: process.execPath }),
    { command: 'bash', args: [script, ...args] },
  )
  assert.deepEqual(
    linuxUpdaterCommand({ script, args, source, env: { INVOCATION_ID: 'abc' }, systemdRun: '/no/such/systemd-run' }),
    { command: 'bash', args: [script, ...args] },
  )
})

test('portable package requires updater.exe and passes updater arguments separately', () => {
  assert.deepEqual(PACKAGE_FILES, ['sub-to-api.exe', 'updater.exe', 'tray.ps1', 'update.ps1'])
  assert.deepEqual(packageFiles('linux'), ['sub-to-api', 'updater.sh', 'start.sh'])
  assert.match('SubToAPI-0.4.24-linux-x64.tar.gz', assetPattern('linux'))
  assert.doesNotMatch('SubToAPI-0.4.24-win-x64.zip', assetPattern('linux'))
  assert.deepEqual(updaterArgs({
    pid: 123,
    source: 'C:\\Temp Folder\\extract\\SubToAPI',
    target: 'D:\\SubToAPI',
    port: 8787,
    settings: 'D:\\SubToAPI\\settings',
    launchArgs: ['--console', '--no-tray'],
  }), [
    '--server-pid', '123',
    '--source', 'C:\\Temp Folder\\extract\\SubToAPI',
    '--target', 'D:\\SubToAPI',
    '--port', '8787',
    '--settings', 'D:\\SubToAPI\\settings',
    '--app-arg', '--console',
    '--app-arg', '--no-tray',
  ])
})

test('versions compare by numbers and prereleases are older', () => {
  assert.equal(compareVersions('0.2.10', '0.2.9'), 1)
  assert.equal(compareVersions('v1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('0.3.0', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1)
  assert.equal(compareVersions('dev', '0.0.1'), -1)
})

test('release assets and checksum list are recognised', () => {
  const assets = [{ name: 'other.txt' }, zipAsset('0.3.0'), linuxAsset('0.3.0'), sumsAsset]
  const { archive, sums } = pickAssets(release('v0.3.0', assets), 'win32')
  assert.equal(archive.name, 'SubToAPI-0.3.0-win-x64.zip')
  assert.equal(sums.name, 'SHA256SUMS.txt')
  assert.equal(pickAssets(release('v0.3.0', assets), 'linux').archive.name, 'SubToAPI-0.3.0-linux-x64.tar.gz')
  const hash = 'a'.repeat(64)
  const list = parseSums(`${hash}  SubToAPI-0.3.0-win-x64.zip\r\n${'B'.repeat(64)} *other.zip\nbroken line\n`)
  assert.equal(list.get('SubToAPI-0.3.0-win-x64.zip'), hash)
  assert.equal(list.get('other.zip'), 'b'.repeat(64))
  assert.equal(list.size, 2)
})

test('update status reports the portable platform', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sub-to-api-update-platform-'))
  const linux = new Updater({ dir, appDir: dir, currentVersion: '0.2.1', supported: true, platform: 'linux', fetch: async () => jsonResponse(200, release('v0.3.0')) })
  assert.equal((await linux.status()).platform, 'linux')
  const windows = new Updater({ dir, appDir: dir, currentVersion: '0.2.1', supported: true, platform: 'win32', fetch: async () => jsonResponse(200, release('v0.3.0')) })
  assert.equal((await windows.status()).platform, 'win')
})

test('updater reports a newer release and caches the check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sub-to-api-update-'))
  let calls = 0
  const updater = new Updater({
    dir,
    appDir: dir,
    currentVersion: '0.2.1',
    supported: true,
    fetch: async (url) => {
      calls += 1
      assert.match(String(url), /\/repos\/DygDyg\/sub-to-api\/releases\/latest$/)
      return jsonResponse(200, release('v0.3.0', [zipAsset('0.3.0'), sumsAsset]))
    },
  })
  const status = await updater.check({ force: true })
  assert.equal(status.available, true)
  assert.equal(status.latest, '0.3.0')
  assert.equal(status.current, '0.2.1')
  await updater.check()
  assert.equal(calls, 1, 'repeated checks within the cooldown reuse the cache')
  const saved = JSON.parse(await readFile(join(dir, 'update.json'), 'utf8'))
  assert.equal(saved.release.version, '0.3.0')

  const reloaded = new Updater({ dir, appDir: dir, currentVersion: '0.3.0', supported: true, fetch: async () => { throw new Error('no network') } })
  assert.equal((await reloaded.status()).available, false, 'the same version is not offered again')
})

test('release without the portable archive is not offered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sub-to-api-update-'))
  const updater = new Updater({ dir, appDir: dir, currentVersion: '0.2.1', supported: true, fetch: async () => jsonResponse(200, release('v0.3.0')) })
  assert.equal((await updater.check({ force: true })).available, false)
})

test('network and rate-limit errors are reported without throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sub-to-api-update-'))
  const offline = new Updater({ dir, appDir: dir, currentVersion: '0.2.1', supported: true, fetch: async () => { throw new TypeError('fetch failed') } })
  const status = await offline.check({ force: true })
  assert.equal(status.state, 'error')
  assert.equal(status.available, false)
  assert.match(status.error, /fetch failed/)

  const limited = new Updater({ dir, appDir: dir, currentVersion: '0.2.1', supported: true, fetch: async () => jsonResponse(403, {}) })
  assert.match((await limited.check({ force: true })).error, /ограничил/)
})

test('install is refused outside the portable build', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sub-to-api-update-'))
  const updater = new Updater({ dir, currentVersion: '0.2.1', supported: false, fetch: async () => jsonResponse(200, release('v0.3.0')) })
  await assert.rejects(updater.install({ pid: 1, port: 1, exit: () => undefined }), /портативной сборке/)
})

test('install refuses an archive with a wrong checksum', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sub-to-api-update-'))
  let exited = false
  const updater = new Updater({
    dir,
    appDir: dir,
    currentVersion: '0.2.1',
    supported: true,
    fetch: async (url) => {
      const href = String(url)
      if (href.includes('/releases/latest')) return jsonResponse(200, release('v0.3.0', [zipAsset('0.3.0'), sumsAsset]))
      if (href.endsWith('SHA256SUMS.txt')) return new Response(`${'0'.repeat(64)}  SubToAPI-0.3.0-win-x64.zip\n`)
      return new Response('not a zip')
    },
  })
  await assert.rejects(updater.install({ pid: 1, port: 1, exit: () => { exited = true } }), /Контрольная сумма/)
  assert.equal(exited, false)
  assert.equal((await updater.status()).state, 'error')
})
