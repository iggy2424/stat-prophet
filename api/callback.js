import axios from 'axios'
import jwt from 'jsonwebtoken'
import { serialize, parse } from 'cookie'

const COOKIE_NAME    = 'whop_session'
const MAX_AGE        = 60 * 60 * 24 * 7  // 7 days
const JWT_SECRET     = process.env.JWT_SECRET
const CLIENT_ID      = process.env.WHOP_CLIENT_ID
const CLIENT_SECRET  = process.env.WHOP_CLIENT_SECRET
const COMPANY_KEY    = process.env.WHOP_COMPANY_KEY
const REDIRECT_URI   = 'https://app.trendbet.ai/api/callback'
const COMPANY_ID     = process.env.WHOP_COMPANY_ID || 'biz_lfkZhb6PwlNsUN'
const WHOP_API_VERSION = '2026-08-21-1'
// `completed` = a one-time purchase (no renewals), which Whop's old v2 `valid=true` counted.
const ACCESS_STATUSES  = ['active', 'trialing', 'past_due', 'completed']
const PRODUCT_IDS    = new Set([
  'prod_sjZuDJVjBjx67',
  'prod_M1dvuYwoKXS3p',
  'prod_XQt15k4DIescc',
  'prod_AGqdHQTNUD8Ep',
])

async function exchangeCode(code, codeVerifier) {
  const res = await axios.post('https://api.whop.com/oauth/token', {
    grant_type:    'authorization_code',
    code,
    client_id:     CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri:  REDIRECT_URI,
    code_verifier: codeVerifier,
  })
  return res.data
}

async function getUserId(accessToken) {
  const res = await axios.get('https://api.whop.com/oauth/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  return res.data?.sub
}

// Whop retired API v2 on 13 Nov 2026. v1 needs the company (account) id on every
// list call and has no `valid` filter, so we ask for the statuses that grant access.
async function checkMembership(userId) {
  const res = await axios.get('https://api.whop.com/api/v1/memberships', {
    headers: {
      Authorization:      `Bearer ${COMPANY_KEY}`,
      'Api-Version-Date': WHOP_API_VERSION,
    },
    params: {
      account_id: COMPANY_ID,
      user_id:    userId,
      statuses:   ACCESS_STATUSES,
      first:      100,
    },
  })
  const memberships = res.data?.data || []
  return memberships.some(m => PRODUCT_IDS.has(m.product_id) || PRODUCT_IDS.has(m.product?.id))
}

export default async function handler(req, res) {
  const { code, error } = req.query || {}

  if (error) {
    const { error_description } = req.query || {}
    return res.redirect(`/login?error=whop_denied&detail=${encodeURIComponent(error_description || error)}`)
  }

  if (!code) {
    return res.redirect(`/login?error=no_code`)
  }

  // Retrieve PKCE code_verifier from cookie
  const cookies      = parse(req.headers.cookie || '')
  const codeVerifier = cookies['whop_cv']
  if (!codeVerifier) {
    return res.redirect(`/login?error=token_exchange&detail=missing_code_verifier`)
  }

  let tokens
  try {
    tokens = await exchangeCode(code, codeVerifier)
  } catch (err) {
    const detail = err?.response?.data
      ? JSON.stringify(err.response.data).slice(0, 120)
      : err.message?.slice(0, 120)
    console.error('Token exchange failed:', detail)
    return res.redirect(`/login?error=token_exchange&detail=${encodeURIComponent(detail)}`)
  }

  const { access_token, refresh_token, expires_in = 3600 } = tokens

  let hasAccess, userId
  try {
    userId = await getUserId(access_token)
    if (!userId) throw new Error('no user id from userinfo')
    if (!COMPANY_KEY) throw new Error('WHOP_COMPANY_KEY env var is not set')
    hasAccess = await checkMembership(userId)
  } catch (err) {
    const detail = err?.response?.data
      ? JSON.stringify(err.response.data).slice(0, 200)
      : err.message?.slice(0, 200)
    const status = err?.response?.status
    console.error('Membership check failed status:', status, 'detail:', detail)
    return res.redirect(`/login?error=membership_check&detail=${encodeURIComponent(detail)}`)
  }

  if (!hasAccess) {
    // Diagnostic: show the Whop user id and that user's memberships in any status, so a
    // "no membership" for someone who has a plan can be traced.
    let detail = `user ${userId}`
    try {
      const all = await axios.get('https://api.whop.com/api/v1/memberships', {
        headers: { Authorization: `Bearer ${COMPANY_KEY}`, 'Api-Version-Date': WHOP_API_VERSION },
        params:  { account_id: COMPANY_ID, user_id: userId, first: 20 },
      })
      const found = (all.data?.data || []).map(m => `${m.status}:${m.product_id}`)
      detail += found.length ? ` has ${found.join(', ')}` : ' has no memberships'
    } catch (err) {
      detail += ` (lookup failed: ${err?.response?.status || err.message})`
    }
    console.error('No membership:', detail)
    return res.redirect(`/login?error=no_membership&detail=${encodeURIComponent(detail)}`)
  }

  const session = {
    token:        access_token,
    refreshToken: refresh_token,
    expires_at:   Date.now() + expires_in * 1000,
    lastChecked:  Date.now(),
  }

  const jwtToken = jwt.sign(session, JWT_SECRET, { expiresIn: `${MAX_AGE}s` })

  const cookie = serialize(COOKIE_NAME, jwtToken, {
    httpOnly: true,
    secure:   true,
    sameSite: 'lax',
    path:     '/',
    maxAge:   MAX_AGE,
  })

  const clearVerifier = serialize('whop_cv', '', { maxAge: 0, path: '/' })
  res.setHeader('Set-Cookie', [cookie, clearVerifier])
  res.redirect('/')
}
