import { createHash, randomBytes } from 'node:crypto'

const ALG = { name: 'ECDSA', namedCurve: 'P-256' }
const SIGN = { name: 'ECDSA', hash: 'SHA-256' }

/** @typedef {{ kty: 'EC', crv: 'P-256', x: string, y: string, d?: string }} DpopJwk */

export function isDpopSession(session) {
  return session?.tokenType === 'DPoP' || String(session?.refreshToken ?? '').startsWith('session_rt_')
}

/** RFC 7638 thumbprint of a P-256 public JWK, matching the Cursor client order. */
export function dpopThumbprint(jwk) {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
  return createHash('sha256').update(canonical).digest('base64url')
}

/** htu is the request URL without query or fragment. */
export function dpopHtu(url) {
  const parsed = new URL(url)
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

export async function createDpopKey() {
  const pair = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify'])
  const publicJwk = publicOnly(await crypto.subtle.exportKey('jwk', pair.publicKey))
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
  return {
    publicJwk,
    privateJwk: { ...publicJwk, d: privateJwk.d },
    thumbprint: dpopThumbprint(publicJwk),
  }
}

/**
 * @param {{ privateJwk: DpopJwk, htm: string, htu: string, accessToken?: string, nowMs?: number, jti?: string }} input
 */
export async function signDpopProof(input) {
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: publicOnly(input.privateJwk) }
  const claims = {
    jti: input.jti || randomBytes(16).toString('base64url'),
    htm: String(input.htm).toUpperCase(),
    htu: dpopHtu(input.htu),
    iat: Math.floor((input.nowMs ?? Date.now()) / 1000),
    ...(input.accessToken ? { ath: createHash('sha256').update(input.accessToken).digest('base64url') } : {}),
  }
  const signingInput = `${b64json(header)}.${b64json(claims)}`
  const key = await crypto.subtle.importKey('jwk', {
    kty: 'EC',
    crv: 'P-256',
    x: input.privateJwk.x,
    y: input.privateJwk.y,
    d: input.privateJwk.d,
  }, ALG, false, ['sign'])
  const signature = Buffer.from(await crypto.subtle.sign(SIGN, key, Buffer.from(signingInput)))
  if (signature.length !== 64) throw new Error(`ES256 signature must be 64 P1363 bytes, got ${signature.length}`)
  return `${signingInput}.${signature.toString('base64url')}`
}

function publicOnly(jwk) {
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }
}

function b64json(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}
