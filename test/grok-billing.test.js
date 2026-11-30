import assert from 'node:assert/strict'
import test from 'node:test'
import { GrokProvider, parseGrokBilling, parseGrokSubscription } from '../src/providers/grok.js'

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

const end = '2026-12-05T12:00:00Z'
const paid = { tier: 'SUBSCRIPTION_TIER_SUPER_GROK_PRO', status: 'SUBSCRIPTION_STATUS_ACTIVE', billingPeriodEnd: end }
const inactive = { ...paid, status: 'SUBSCRIPTION_STATUS_INACTIVE', billingPeriodEnd: '2026-10-05T12:00:00Z' }

test('Grok keeps the paid period separate from the quota reset and scheduled cancellation', () => {
  const parse = (...subscriptions) => parseGrokSubscription({ subscriptions }, now)
  assert.deepEqual(parse(inactive, paid), { status: 'active', periodEndsAt: Date.parse(end) })
  assert.deepEqual(parse({ ...paid, cancelAtPeriodEnd: true }), { status: 'expiring', expiresAt: Date.parse(end) })
  assert.deepEqual(parseGrokSubscription({ subscriptions: [paid] }, Date.parse(end)), { status: 'active' })
  assert.deepEqual(parseGrokSubscription({ subscriptions: [{ ...paid, stripe: { cancelAtPeriodEnd: true } }] }, Date.parse(end)), { status: 'expired', expiresAt: Date.parse(end) })
})

test('Grok distinguishes expired history from no paid subscription or unknown data', () => {
  const parse = (...subscriptions) => parseGrokSubscription({ subscriptions }, now)
  assert.deepEqual(parse(inactive), { status: 'expired', expiresAt: Date.parse(inactive.billingPeriodEnd) })
  assert.deepEqual(parse(), { status: 'none' })
  assert.deepEqual(parse({ ...paid, tier: 'SUBSCRIPTION_TIER_FREE' }), { status: 'none' })
  assert.equal(parse({ ...paid, tier: 'SUBSCRIPTION_TIER_NEW_PLAN' }, inactive), undefined)
  assert.equal(parseGrokSubscription({}, now), undefined)
})

test('Grok reports a chat spending block independently of subscription state', async () => {
  const provider = new GrokProvider({})
  provider.session = async (key) => ({ accessToken: 'fake', accountKey: key ?? 'first' })
  let spendingCode = 'other-payment-error'
  provider.fetch = async (url) => {
    if (url === 'https://grok.com/rest/subscriptions') return Response.json({ subscriptions: [paid] })
    if (url.includes('/v1/billing')) return Response.json({ config: { creditUsagePercent: 15 } })
    return Response.json({ code: spendingCode }, { status: 402 })
  }
  const chat = async () => {
    for await (const event of provider.stream({ model: 'test', messages: [] })) return event
  }
  assert.equal((await chat()).code, 'provider_error')
  assert.equal((await provider.usage()).paymentBlocked, undefined)
  spendingCode = 'personal-team-blocked:spending-limit'
  assert.equal((await chat()).code, 'grok_payment_required')
  const usage = await provider.usage()
  assert.equal(usage.paymentBlocked, true)
  assert.equal(usage.subscription.status, 'active')
  assert.equal(usage.windows[0].usedPercent, 15)
  assert.equal((await provider.usage('second')).paymentBlocked, undefined)
})

test('Grok quota and subscription lookups can fail independently', async () => {
  const provider = new GrokProvider({})
  provider.session = async () => ({ accessToken: 'fake', accountKey: 'first' })
  provider.fetch = async (url) => url.includes('/v1/billing')
    ? Response.json({ code: 'personal-team-blocked:spending-limit' }, { status: 402 })
    : Response.json({ subscriptions: [inactive] })
  const blocked = await provider.usage()
  assert.equal(blocked.paymentBlocked, true)
  assert.equal(blocked.subscription.status, 'expired')

  provider.fetch = async (url) => url.includes('/v1/billing')
    ? Response.json({ config: { creditUsagePercent: 15 } })
    : new Response(null, { status: 403 })
  const quota = await provider.usage()
  assert.equal(quota.subscription, undefined)
  assert.equal(quota.windows[0].usedPercent, 15)
})
