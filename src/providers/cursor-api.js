import { cursorApiId, instanceLabel } from './instances.js'

export class CursorApiProvider {
  loginKind = 'alias'
  alias = true

  /** @param {import('./cursor.js').CursorProvider} parent */
  constructor(parent) {
    this.parent = parent
    this.store = parent.store
    this.id = cursorApiId(parent.id)
    this.label = instanceLabel('cursor', this.id)
    this.kind = 'cursor'
  }

  async beginLogin() {
    throw Object.assign(new Error(`${this.label}: вход общий с ${this.parent.label}`), { status: 400 })
  }

  async completeLogin() {
    throw Object.assign(new Error(`${this.label}: вход общий с ${this.parent.label}`), { status: 400 })
  }

  cancelLogin() {}

  listAccounts() { return this.parent.listAccounts() }
  async removeAccount() {
    throw Object.assign(new Error(`Выйдите из аккаунта на карточке ${this.parent.label}`), { status: 400 })
  }
  async setDefaultAccount() {}

  listModels(account, signal) { return this.parent.listModels(account, signal, 'api') }
  usage(account, signal) { return this.parent.usage(account, signal, 'api') }
  stream(request, accountKey) { return this.parent.stream(request, accountKey) }
}
