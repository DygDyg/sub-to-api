import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isSea } from 'node:sea'
import { APP_VERSION } from './version.js'

export const UPDATE_REPO = 'DygDyg/sub-to-api'
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
export const FIRST_CHECK_DELAY_MS = 30_000
const MIN_RECHECK_MS = 10 * 60 * 1000
const SUMS_NAME = 'SHA256SUMS.txt'

/** @param {NodeJS.Platform} [platform] */
export function updatePlatform(platform = process.platform) {
  if (platform === 'linux') return 'linux'
  if (platform === 'win32') return 'win'
  return 'unsupported'
}

/** @param {NodeJS.Platform} [platform] */
export function assetPattern(platform = process.platform) {
  if (updatePlatform(platform) === 'linux') return /^SubToAPI-.+-linux-x64\.tar\.gz$/
  return /^SubToAPI-.+-win-x64\.zip$/
}

/** Файлы, без которых портативный архив этой платформы не принимается. */
export function packageFiles(platform = process.platform) {
  if (updatePlatform(platform) === 'linux') return ['sub-to-api', 'updater.sh', 'start.sh']
  return ['sub-to-api.exe', 'updater.exe', 'tray.ps1', 'update.ps1']
}

/** @deprecated используйте packageFiles(); оставлено для совместимости тестов Windows. */
export const PACKAGE_FILES = packageFiles('win32')

export function updaterArgs({ pid, source, target, port, settings, launchArgs = [] }) {
  return [
    '--server-pid', String(pid),
    '--source', source,
    '--target', target,
    '--port', String(port),
    '--settings', settings,
    ...launchArgs.flatMap((arg) => ['--app-arg', arg]),
  ]
}

/**
 * Linux updater must leave the systemd service cgroup, otherwise
 * KillMode=control-group kills it when the main process exits cleanly.
 * @param {{ script: string, args: string[], source: string, env?: NodeJS.ProcessEnv, systemdRun?: string }} options
 */
export function linuxUpdaterCommand({ script, args, source, env = process.env, systemdRun = '/usr/bin/systemd-run' }) {
  const underSystemd = Boolean(env.INVOCATION_ID) || env.SUB_TO_API_SYSTEMD === '1'
  if (underSystemd && existsSync(systemdRun)) {
    return { command: systemdRun, args: ['--collect', '--quiet', '--working-directory', source, 'bash', script, ...args] }
  }
  return { command: 'bash', args: [script, ...args] }
}

/** Bash fails on CRLF scripts packaged on Windows runners. */
export function unixText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** После распаковки Windows-сборки: LF у shell-файлов и права на запуск. */
export async function prepareLinuxPackage(source) {
  for (const name of ['updater.sh', 'start.sh', 'sub-to-api.service']) {
    const path = join(source, name)
    if (!existsSync(path)) continue
    await writeFile(path, unixText(await readFile(path, 'utf8')), 'utf8')
  }
  for (const name of ['sub-to-api', 'updater.sh', 'start.sh']) {
    const path = join(source, name)
    if (existsSync(path)) await chmod(path, 0o755)
  }
}

/** Разбирает версию вида 1.2.3 или v1.2.3. Пре-релизы возвращают prerelease = true. */
export function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(String(value ?? '').trim())
  if (!match) return undefined
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: Boolean(match[4]) }
}

/** @returns {number} -1, 0 или 1; некорректная версия считается самой старой. */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left && !right) return 0
  if (!left) return -1
  if (!right) return 1
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] > right.parts[index] ? 1 : -1
  }
  if (left.prerelease === right.prerelease) return 0
  return left.prerelease ? -1 : 1
}

/** @param {{ assets?: unknown }} release @param {NodeJS.Platform} [platform] */
export function pickAssets(release, platform = process.platform) {
  const assets = Array.isArray(release?.assets) ? release.assets : []
  const pattern = assetPattern(platform)
  return {
    archive: assets.find((asset) => pattern.test(asset?.name ?? '')),
    sums: assets.find((asset) => asset?.name === SUMS_NAME),
  }
}

/** Разбирает вывод sha256sum: «<hex>  <имя>» или «<hex> *<имя>». */
export function parseSums(text) {
  const result = new Map()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line.trim())
    if (match) result.set(match[2], match[1].toLowerCase())
  }
  return result
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export class Updater {
  /**
   * @param {{
   *   dir: string,
   *   appDir?: string,
   *   currentVersion?: string,
   *   repo?: string,
   *   supported?: boolean,
   *   fetch?: typeof fetch,
   *   enabled?: () => Promise<boolean>,
   *   launchArgs?: string[],
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    this.dir = options.dir
    this.appDir = options.appDir ?? (isSea() ? dirname(process.execPath) : undefined)
    this.currentVersion = options.currentVersion ?? APP_VERSION
    this.repo = options.repo ?? UPDATE_REPO
    this.platform = options.platform ?? process.platform
    const portable = updatePlatform(this.platform) !== 'unsupported'
    this.supported = options.supported ?? (isSea() && portable)
    this.fetch = options.fetch ?? globalThis.fetch
    this.enabled = options.enabled ?? (async () => true)
    /** Флаги запуска, с которыми приложение перезапустится после обновления. */
    this.launchArgs = options.launchArgs ?? []
    this.now = options.now ?? Date.now
    this.cachePath = join(this.dir, 'update.json')
    this.workDir = join(this.dir, 'update')
    /** @type {'idle' | 'checking' | 'downloading' | 'installing' | 'error'} */
    this.state = 'idle'
    this.error = ''
    this.release = undefined
    this.checkedAt = 0
    this.loaded = false
    this.checking = undefined
    this.timer = undefined
  }

  async #load() {
    if (this.loaded) return
    this.loaded = true
    try {
      const saved = JSON.parse(await readFile(this.cachePath, 'utf8'))
      this.checkedAt = Number(saved.checkedAt) || 0
      this.release = saved.release
    } catch { /* нет кеша — проверим заново */ }
  }

  async #save() {
    await mkdir(this.dir, { recursive: true })
    await writeFile(this.cachePath, JSON.stringify({ checkedAt: this.checkedAt, release: this.release }, null, 2))
  }

  async status() {
    await this.#load()
    const latest = this.release?.version
    return {
      supported: this.supported,
      platform: updatePlatform(this.platform),
      current: this.currentVersion,
      latest: latest ?? null,
      available: Boolean(latest && compareVersions(latest, this.currentVersion) > 0 && this.release?.archive),
      notes: this.release?.notes ?? '',
      url: this.release?.url ?? `https://github.com/${this.repo}/releases`,
      publishedAt: this.release?.publishedAt ?? null,
      checkedAt: this.checkedAt || null,
      state: this.state,
      error: this.error,
    }
  }

  /** @param {{ force?: boolean }} [options] */
  async check({ force = false } = {}) {
    await this.#load()
    if (!force && this.checkedAt && this.now() - this.checkedAt < MIN_RECHECK_MS) return this.status()
    if (this.checking) return this.checking
    this.checking = this.#check().finally(() => { this.checking = undefined })
    return this.checking
  }

  async #check() {
    if (this.state === 'downloading' || this.state === 'installing') return this.status()
    this.state = 'checking'
    try {
      const response = await this.fetch(`https://api.github.com/repos/${this.repo}/releases/latest`, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': `sub-to-api/${this.currentVersion}`,
          'x-github-api-version': '2022-11-28',
        },
        signal: AbortSignal.timeout(15_000),
      })
      if (response.status === 404) throw new Error('Релизы не найдены')
      if (response.status === 403 || response.status === 429) throw new Error('GitHub ограничил число запросов, попробуйте позже')
      if (!response.ok) throw new Error(`GitHub ответил ${response.status}`)
      const release = await response.json()
      const version = String(release.tag_name ?? '').replace(/^v/, '')
      if (!parseVersion(version)) throw new Error(`Непонятная версия релиза: ${release.tag_name}`)
      const { archive, sums } = pickAssets(release, this.platform)
      this.release = {
        version,
        tag: release.tag_name,
        notes: String(release.body ?? '').slice(0, 4000),
        url: release.html_url,
        publishedAt: release.published_at,
        prerelease: Boolean(release.prerelease),
        archive: archive ? { name: archive.name, url: archive.browser_download_url, size: archive.size, digest: archive.digest } : undefined,
        sums: sums ? { name: sums.name, url: sums.browser_download_url } : undefined,
      }
      this.error = ''
      this.state = 'idle'
    } catch (error) {
      this.error = error instanceof Error ? (error.name === 'TimeoutError' ? 'GitHub не ответил' : error.message) : String(error)
      this.state = 'error'
    }
    this.checkedAt = this.now()
    await this.#save().catch(() => undefined)
    return this.status()
  }

  /** Фоновая проверка: первая через 30 с, дальше раз в 6 ч. */
  start() {
    if (!this.supported || this.timer) return
    const tick = async () => {
      try {
        if (await this.enabled()) await this.check()
      } catch { /* фоновая проверка не должна ронять сервер */ }
    }
    const first = setTimeout(() => {
      tick()
      this.timer = setInterval(tick, CHECK_INTERVAL_MS)
      this.timer.unref?.()
    }, FIRST_CHECK_DELAY_MS)
    first.unref?.()
    this.timer = first
  }

  stop() {
    clearTimeout(this.timer)
    clearInterval(this.timer)
    this.timer = undefined
  }

  async #download(url, accept = 'application/octet-stream') {
    const response = await this.fetch(url, {
      headers: { accept, 'user-agent': `sub-to-api/${this.currentVersion}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(5 * 60_000),
    })
    if (!response.ok) throw new Error(`Не удалось скачать ${url}: ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
  }

  async #expectedHash(archive, sums) {
    if (sums?.url) {
      const list = parseSums((await this.#download(sums.url, 'text/plain')).toString('utf8'))
      const hash = list.get(archive.name)
      if (hash) return hash
    }
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(archive.digest ?? '')
    if (digest) return digest[1].toLowerCase()
    throw new Error('В релизе нет контрольной суммы архива')
  }

  /**
   * Скачивает и распаковывает релиз, затем запускает платформенный updater и вызывает exit().
   * @param {{ pid: number, port: number, exit: () => void | Promise<void> }} options
   */
  async install({ pid, port, exit }) {
    if (!this.supported) throw Object.assign(new Error('Обновление работает только в портативной сборке'), { status: 400 })
    if (this.state === 'downloading' || this.state === 'installing') throw Object.assign(new Error('Обновление уже идёт'), { status: 409 })
    const status = await this.check()
    if (!status.available) throw Object.assign(new Error(status.error || 'Новой версии нет'), { status: 409 })
    const { archive, sums } = this.release
    this.state = 'downloading'
    this.error = ''
    try {
      await rm(this.workDir, { recursive: true, force: true })
      await mkdir(this.workDir, { recursive: true })
      const expected = await this.#expectedHash(archive, sums)
      const bytes = await this.#download(archive.url)
      const actual = sha256(bytes)
      if (actual !== expected) throw new Error('Контрольная сумма архива не совпала')
      const archivePath = join(this.workDir, archive.name)
      await writeFile(archivePath, bytes)
      const extractDir = join(this.workDir, 'extract')
      await mkdir(extractDir, { recursive: true })
      const tar = this.#tarExecutable()
      const unpacked = spawnSync(tar, ['-xf', archivePath, '-C', extractDir], { windowsHide: true })
      if (unpacked.status !== 0) throw new Error(`Не удалось распаковать архив: ${unpacked.stderr?.toString() || unpacked.status}`)
      const source = join(extractDir, 'SubToAPI')
      for (const name of packageFiles(this.platform)) {
        if (!existsSync(join(source, name))) throw new Error(`В архиве нет ${name}`)
      }
      if (updatePlatform(this.platform) === 'linux') await prepareLinuxPackage(source)
      this.state = 'installing'
      await mkdir(this.dir, { recursive: true })
      await this.#launchUpdater(source, pid, port)
      setTimeout(() => { Promise.resolve(exit()).catch(() => process.exit(0)) }, 300).unref?.()
      return { ok: true, version: this.release.version }
    } catch (error) {
      this.state = 'error'
      this.error = error instanceof Error ? error.message : String(error)
      throw Object.assign(new Error(this.error), { status: 500 })
    }
  }

  #tarExecutable() {
    if (process.platform !== 'win32') return 'tar'
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    return existsSync(tar) ? tar : 'tar.exe'
  }

  async #launchUpdater(source, pid, port) {
    const args = updaterArgs({
      pid,
      source,
      target: this.appDir,
      port,
      settings: this.dir,
      launchArgs: this.launchArgs,
    })
    const platform = updatePlatform(this.platform)
    if (platform === 'linux') {
      const script = join(source, 'updater.sh')
      await appendFile(join(this.dir, 'update.log'), `${new Date().toISOString()} launching updater.sh\n`, 'utf8')
      const launched = linuxUpdaterCommand({ script, args, source })
      const child = spawn(launched.command, launched.args, { detached: true, stdio: 'ignore', cwd: source, env: process.env })
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', reject)
      })
      child.unref()
      return
    }
    await appendFile(join(this.dir, 'update.log'), `${new Date().toISOString()} launching updater.exe\n`, 'utf8')
    const executable = join(source, 'updater.exe')
    const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: source })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.unref()
  }
}
