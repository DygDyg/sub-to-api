import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, openSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { format } from 'node:util'
import { fileURLToPath } from 'node:url'
import { isSea } from 'node:sea'
import { hostFor, lanAddresses, normalizeExposure, normalizeSettingsKeyScope, publicAddresses, settingsExposureOf, widerExposure } from './network.js'
import { clearRuntime, writeRuntime } from './runtime.js'
import { APP_DIR, Store } from './storage/store.js'
import { ProviderRegistry } from './gateway/registry.js'
import { GatewayService } from './gateway/service.js'
import { createAppServer } from './http/server.js'
import { Updater } from './update.js'
import { CodexProvider } from './providers/codex.js'
import { ClaudeProvider } from './providers/claude.js'
import { GrokProvider } from './providers/grok.js'
import { GrokBotProvider } from './providers/grokbot.js'
import { CursorProvider } from './providers/cursor.js'
import { CopilotProvider } from './providers/copilot.js'
import { AntigravityProvider } from './providers/antigravity.js'
import { QwenCodeProvider } from './providers/qwen-code.js'

// Параметры запуска:
//   --console  показать окно консоли с логом (портативная сборка собрана без консоли)
//   --no-tray  не создавать иконку в трее
// Те же флаги можно задать переменными SUB_TO_API_CONSOLE=1 и SUB_TO_API_NO_TRAY=1.
const launchArgs = new Set(process.argv.slice(2))
const options = {
  console: launchArgs.has('--console') || process.env.SUB_TO_API_CONSOLE === '1',
  tray: !launchArgs.has('--no-tray') && process.env.SUB_TO_API_NO_TRAY !== '1',
}
const RESTART_ARGS = ['--console', '--no-tray'].filter((flag) => launchArgs.has(flag))
// Портативный exe собран без консоли. Если её нет, лог пишется в файл и показывается в отдельном окне.
const consoleWindow = options.console && !process.stdout.isTTY ? openConsoleWindow() : undefined

async function main() {
  const store = new Store()
  await store.ensureApiKey()
  const state = await store.read()
  const exposure = normalizeExposure(process.env.SUB_TO_API_EXPOSURE || state.settings.exposure)
  const settingsExposure = settingsExposureOf(state.settings)
  const host = process.env.SUB_TO_API_HOST || hostFor(widerExposure(exposure, settingsExposure))
  const configuredPort = Number(process.env.SUB_TO_API_PORT || state.settings.port || 8787)
  const registry = new ProviderRegistry([
    new CodexProvider(store),
    new ClaudeProvider(store),
    new GrokProvider(store),
    new GrokBotProvider(store),
    new CursorProvider(store),
    new CopilotProvider(store),
    new AntigravityProvider(store),
    new QwenCodeProvider(store),
  ])
  const service = new GatewayService(store, registry)
  await service.reloadCustom()
  const runtime = {
    host,
    port: configuredPort,
    configuredPort,
    exposure,
    settingsExposure,
    settingsKey: state.settings.settingsKey || '',
    settingsKeyScope: normalizeSettingsKeyScope(state.settings.settingsKeyScope),
  }
  let tray
  let server
  const shutdown = async () => {
    updater.stop()
    tray?.kill()
    consoleWindow?.removeAllListeners('exit')
    consoleWindow?.kill()
    await clearRuntime().catch(() => undefined)
    server.closeAllConnections?.()
    server.close()
    process.exit(0)
  }
  const updater = new Updater({
    dir: APP_DIR,
    enabled: async () => (await store.read()).settings.updateCheck !== false,
    launchArgs: RESTART_ARGS,
  })
  server = createAppServer(service, store, runtime, {
    updater,
    exit: shutdown,
    rebind: async ({ port, host: nextHost, exposure: nextExposure }) => {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
      runtime.host = nextHost
      runtime.exposure = nextExposure
      runtime.port = await listen(server, port, nextHost)
      tray?.kill()
      tray = startTray(runtime.port)
      await writeRuntime({ pid: process.pid, trayPid: tray?.pid, host: runtime.host, port: runtime.port, configuredPort: port })
      printAddresses(runtime.host, runtime.port)
    },
  })

  runtime.port = await listen(server, configuredPort, host)
  if (runtime.port !== configuredPort) {
    console.error(`Порт ${configuredPort} занят. Сервер запущен на ${runtime.port}; смените порт в настройках.`)
  }
  printAddresses(host, runtime.port)
  console.log('OpenAI base URL: /v1')

  tray = startTray(runtime.port)
  await writeRuntime({ pid: process.pid, trayPid: tray?.pid, host, port: runtime.port, configuredPort })
  updater.start()
  // Закрытие окна консоли останавливает сервер, как у обычного консольного приложения.
  consoleWindow?.once('exit', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

function printAddresses(host, port) {
  const local = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  console.log(`SubToAPI: http://${local}:${port}`)
  if (local !== host) {
    for (const ip of lanAddresses()) console.log(`SubToAPI (сеть): http://${ip}:${port}`)
    for (const ip of publicAddresses()) console.log(`SubToAPI (внешний): http://${ip}:${port}`)
  }
}

function openConsoleWindow() {
  if (process.platform !== 'win32') return undefined
  const logPath = join(APP_DIR, 'console.log')
  try {
    mkdirSync(APP_DIR, { recursive: true })
    writeFileSync(logPath, '')
  } catch {
    return undefined
  }
  const write = (...args) => {
    try { appendFileSync(logPath, `${format(...args)}\n`) } catch { /* log is best-effort */ }
  }
  console.log = write
  console.info = write
  console.warn = write
  console.error = write
  process.on('uncaughtExceptionMonitor', (error) => write(error?.stack || String(error)))
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const viewer = spawn(existsSync(powershell) ? powershell : 'powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    "$Host.UI.RawUI.WindowTitle = 'SubToAPI'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Content -LiteralPath $env:SUB_TO_API_CONSOLE_LOG -Wait -Encoding UTF8",
  ], { windowsHide: false, stdio: 'ignore', env: { ...process.env, SUB_TO_API_CONSOLE_LOG: logPath } })
  viewer.on('error', (error) => write(`Не удалось открыть консоль: ${error.message}`))
  return viewer
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('error', onError)
      if (error?.code !== 'EADDRINUSE') reject(error)
      else server.listen(0, host, () => resolve(server.address().port))
    }
    server.once('error', onError)
    server.listen(port, host, () => {
      server.removeListener('error', onError)
      resolve(port)
    })
  })
}

function startTray(port) {
  if (!options.tray || process.platform !== 'win32') return undefined
  const script = isSea()
    ? join(dirname(process.execPath), 'tray.ps1')
    : join(dirname(fileURLToPath(import.meta.url)), '../scripts/tray.ps1')
  const logDir = APP_DIR
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, 'tray.log')
  if (!existsSync(script)) {
    appendFileSync(logPath, `${new Date().toISOString()} tray script not found: ${script}\n`)
    return undefined
  }
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const executable = existsSync(powershell) ? powershell : 'powershell.exe'
  appendFileSync(logPath, `${new Date().toISOString()} spawning tray ${script}\n`)
  const log = openSync(logPath, 'a')
  // Do not create the process hidden. On Windows 10 the shell ignores a tray icon
  // from a process started with SW_HIDE or -WindowStyle Hidden. tray.ps1 hides its
  // console after the icon is registered.
  const tray = spawn(executable, [
    '-NoProfile', '-STA', '-WindowStyle', 'Minimized', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Port', String(port), '-ServerPid', String(process.pid),
  ], { windowsHide: false, stdio: ['ignore', log, log] })
  tray.on('error', (error) => {
    try { appendFileSync(logPath, `${new Date().toISOString()} tray spawn failed: ${error.message}\n`) } catch { /* log is best-effort */ }
  })
  tray.on('exit', (code) => {
    if (code) {
      try { appendFileSync(logPath, `${new Date().toISOString()} tray exited ${code}\n`) } catch { /* log is best-effort */ }
    }
  })
  return tray
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(message)
  if (isSea()) {
    try {
      mkdirSync(APP_DIR, { recursive: true })
      appendFileSync(join(APP_DIR, 'startup.log'), `${new Date().toISOString()} ${message}\n`)
    } catch { /* the console is hidden in the portable build */ }
  }
  process.exitCode = 1
})
