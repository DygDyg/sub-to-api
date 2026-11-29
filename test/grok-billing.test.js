import assert from 'node:assert/strict'
import test from 'node:test'
import { parseGrokBilling } from '../src/providers/grok.js'

const now = Date.parse('2026-11-29T12:00:00.000Z')

test('proto3 omission of creditUsagePercent is zero for an active weekly period', () => {
  const snapshot = parseGrokBilling({
    config: {
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: '2026-11-29T08:37:11.407055+00:00',
        end: '2026-12-06T08:37:11.407055+00:00',
      },
      onDemandCap: { val: 0 },
      onDemandUsed: { val: 0 },
      isUnifiedBillingUser: true,
      prepaidBalance: { val: 0 },
      billingPeriodStart: '2026-11-29T08:37:11.407055+00:00',
      billingPeriodEnd: '2026-12-06T08:37:11.407055+00:00',
    },
  }, { now })

  assert.equal(snapshot.supported, true)
  assert.equal(snapshot.windows.length, 1)
  assert.equal(snapshot.windows[0].kind, 'weekly')
  assert.equal(snapshot.windows[0].usedPercent, 0)
  assert.equal(snapshot.windows[0].resetsAt, Date.parse('2026-12-06T08:37:11.407055+00:00'))
  assert.equal(snapshot.balance, undefined)
})

test('explicit creditUsagePercent wins and prepaid balance is surfaced', () => {
  const snapshot = parseGrokBilling({
    subscriptionTier: 'SuperGrok',
    config: {
      creditUsagePercent: 42.5,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-29T00:00:00Z', end: '2026-12-06T00:00:00Z' },
      prepaidBalance: { val: 12.5 },
    },
  }, { now })
  assert.equal(snapshot.plan, 'SuperGrok')
  assert.equal(snapshot.windows[0].usedPercent, 42.5)
  assert.deepEqual(snapshot.balance, { amount: 12.5, currency: 'USD' })
})

test('legacy monthlyLimit/used and on-demand ratios are fallbacks', () => {
  assert.equal(parseGrokBilling({
    config: { monthlyLimit: 100, used: 25, billingPeriodEnd: '2026-12-01T00:00:00Z' },
  }, { now }).windows[0].usedPercent, 25)

  assert.equal(parseGrokBilling({
    config: { onDemandCap: { val: 40 }, onDemandUsed: { val: 10 } },
  }, { now }).windows[0].usedPercent, 25)
})

test('period outside now without percent stays empty', () => {
  const snapshot = parseGrokBilling({
    config: {
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: '2026-10-01T00:00:00Z',
        end: '2026-10-08T00:00:00Z',
      },
    },
  }, { now })
  assert.deepEqual(snapshot.windows, [])
})
