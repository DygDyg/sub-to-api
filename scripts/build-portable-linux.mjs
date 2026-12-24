import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = join(root, 'dist-linux')
const outputDir = join(root, 'release', 'SubToAPI-linux')
const executable = join(outputDir, 'sub-to-api')
const require = createRequire(import.meta.url)
const NODE_MAJOR = 22

function run(command, args, opts = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...opts })
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? 1}`)
}

await rm(buildDir, { recursive: true, force: true })
await rm(outputDir, { recursive: true, force: true })
await mkdir(buildDir, { recursive: true })
await mkdir(outputDir, { recursive: true })

const esbuild = require('esbuild')
const version = await archiveVersion()
const nodeVersion = await resolveNodeVersion()
console.log(`Linux SEA: Node ${nodeVersion}, app ${version}`)

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ['src/cli.js'],
  outfile: join(buildDir, 'app.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['node:sea'],
  legalComments: 'none',
  define: { __APP_VERSION__: JSON.stringify(version) },
})

const config = {
  main: 'dist-linux/app.cjs',
  output: 'dist-linux/sea.blob',
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  assets: {
    'index.html': 'web/index.html',
    'app.js': 'web/app.js',
    'icon.png': 'web/icon.png',
    'providers/antigravity.png': 'web/providers/antigravity.png',
    'providers/claude.png': 'web/providers/claude.png',
    'providers/codex.png': 'web/providers/codex.png',
    'providers/copilot.png': 'web/providers/copilot.png',
    'providers/grok.png': 'web/providers/grok.png',
    'providers/grokbot.png': 'web/providers/grokbot.png',
    'providers/cursor.png': 'web/providers/cursor.png',
    'bootstrap.min.css': 'web/bootstrap.min.css',
  },
}
await writeFile(join(root, 'sea-config-linux.json'), JSON.stringify(config, null, 2))
run(process.execPath, ['--experimental-sea-config', 'sea-config-linux.json'])

const nodeBinary = await downloadLinuxNode(nodeVersion)
await copyFile(nodeBinary, executable)
await chmod(executable, 0o755)

const postject = require.resolve('postject/dist/cli.js')
run(process.execPath, [
  postject,
  executable,
  'NODE_SEA_BLOB',
  join(buildDir, 'sea.blob'),
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  '--overwrite',
])
await chmod(executable, 0o755)

await writeUnixText(join(root, 'scripts', 'updater.sh'), join(outputDir, 'updater.sh'), 0o755)
await writeUnixText(join(root, 'scripts', 'portable-start.sh'), join(outputDir, 'start.sh'), 0o755)
await writeUnixText(join(root, 'scripts', 'sub-to-api.service'), join(outputDir, 'sub-to-api.service'))
await copyFile(join(root, 'THIRD_PARTY_NOTICES.md'), join(outputDir, 'THIRD_PARTY_NOTICES.md'))
await writeFile(join(outputDir, 'README.txt'), `SubToAPI ${version} (linux-x64)
========

Run: ./start.sh
Or:  ./sub-to-api --no-tray
UI:  http://127.0.0.1:8787
API: http://127.0.0.1:8787/v1

systemd example unit: sub-to-api.service (install under /etc/systemd/system/).
Settings and tokens live in ./settings next to the binary.
Updates use updater.sh; progress is logged to settings/update.log.
Do not place this under /usr/local/x-ui or share ports 443/2096/5555 with x-ui.
`, 'utf8')

const archive = await tarPortable(version)
const archiveHash = createHash('sha256').update(await readFile(archive)).digest('hex')
await writeFile(join(root, 'release', 'SHA256SUMS-linux.txt'), `${archiveHash}  ${basename(archive)}\n`, 'utf8')
await writeFile(join(root, 'release', 'RELEASE_NOTES-linux.txt'), `Portable Linux build ${version}.

Extract and run ./start.sh. Node.js is bundled. settings/ is created on first run.
Keep the install outside x-ui paths. Default port 8787.
`, 'utf8')
console.log(`Done: ${outputDir}`)
console.log(`Archive: ${archive}`)

/** Copies a text file with LF endings so bash scripts survive a Windows package build. */
async function writeUnixText(from, to, mode) {
  const text = (await readFile(from, 'utf8')).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  await writeFile(to, text, { encoding: 'utf8', mode })
  if (mode !== undefined) await chmod(to, mode)
}

async function archiveVersion() {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const tagged = process.env.SUB_TO_API_VERSION?.trim().replace(/^v/, '')
  if (tagged && tagged !== pkg.version) {
    throw new Error(`Tag v${tagged} does not match package.json (${pkg.version})`)
  }
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(pkg.version)) throw new Error(`Bad version: ${pkg.version}`)
  return pkg.version
}

async function resolveNodeVersion() {
  if (process.env.SUB_TO_API_NODE_VERSION) return process.env.SUB_TO_API_NODE_VERSION.replace(/^v/, '')
  const local = process.versions.node
  if (Number(local.split('.')[0]) >= NODE_MAJOR) return local
  return `${NODE_MAJOR}.13.1`
}

async function downloadLinuxNode(nodeVersion) {
  const cacheDir = join(root, 'release', '.cache')
  await mkdir(cacheDir, { recursive: true })
  const marker = join(cacheDir, `node-v${nodeVersion}-linux-x64`)
  const cached = join(marker, 'bin', 'node')
  if (existsSync(cached)) return cached

  const url = `https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-linux-x64.tar.gz`
  console.log(`Downloading ${url}`)
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to download Node ${nodeVersion}: ${response.status}`)
  const tarGz = join(cacheDir, `node-v${nodeVersion}-linux-x64.tar.gz`)
  await writeFile(tarGz, Buffer.from(await response.arrayBuffer()))

  await rm(marker, { recursive: true, force: true })
  const extractRoot = join(cacheDir, `extract-${nodeVersion}`)
  await rm(extractRoot, { recursive: true, force: true })
  await mkdir(extractRoot, { recursive: true })
  const tar = process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  run(existsSync(tar) ? tar : 'tar', ['-xzf', tarGz, '-C', extractRoot])
  const unpacked = join(extractRoot, `node-v${nodeVersion}-linux-x64`)
  if (!existsSync(join(unpacked, 'bin', 'node'))) throw new Error('Linux node binary missing after extract')
  await rename(unpacked, marker)
  await rm(extractRoot, { recursive: true, force: true })
  return join(marker, 'bin', 'node')
}

async function tarPortable(version) {
  const stageRoot = join(root, 'release', '.stage-linux')
  const stage = join(stageRoot, 'SubToAPI')
  const archive = join(root, 'release', `SubToAPI-${version}-linux-x64.tar.gz`)
  await rm(stageRoot, { recursive: true, force: true })
  await rm(archive, { force: true })
  await mkdir(stage, { recursive: true })
  for (const name of ['sub-to-api', 'updater.sh', 'start.sh', 'sub-to-api.service', 'README.txt', 'THIRD_PARTY_NOTICES.md']) {
    await copyFile(join(outputDir, name), join(stage, name))
  }
  const tar = process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  run(existsSync(tar) ? tar : 'tar', ['-czf', archive, '-C', stageRoot, 'SubToAPI'])
  await rm(stageRoot, { recursive: true, force: true })
  return archive
}
