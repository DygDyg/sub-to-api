import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const releaseDir = join(root, 'release')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const version = String(pkg.version)
const required = [
  `SubToAPI-${version}-win-x64.zip`,
  `SubToAPI-${version}-linux-x64.tar.gz`,
]

const present = new Set(await readdir(releaseDir))
const missing = required.filter((name) => !present.has(name))
if (missing.length) {
  throw new Error(`Missing release archives for ${version}: ${missing.join(', ')}`)
}

const lines = []
for (const name of required) {
  const hash = createHash('sha256').update(await readFile(join(releaseDir, name))).digest('hex')
  lines.push(`${hash}  ${name}`)
}

await writeFile(join(releaseDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8')
await writeFile(join(releaseDir, 'RELEASE_NOTES.txt'), `SubToAPI ${version}

Портативные сборки:
- Windows: SubToAPI-${version}-win-x64.zip — распакуйте и запустите start.bat. Node.js не нужен.
- Linux: SubToAPI-${version}-linux-x64.tar.gz — распакуйте и запустите ./start.sh или systemd unit. Node.js не нужен.

Папка settings в архив не входит: токены создаются локально при первом запуске.
Каждая платформа обновляется своим архивом из одного GitHub Release; контрольные суммы — в SHA256SUMS.txt.
`, 'utf8')

console.log(`SHA256SUMS.txt for ${version}:`)
for (const line of lines) console.log(line)
