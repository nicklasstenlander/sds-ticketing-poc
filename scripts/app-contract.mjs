// Kontraktet mellan servern och Rideau-appen (Rideau 2.0, fas 2). Exakta
// nycklar och typer för app-events, order-status och create-order. Används
// mot exempelfilerna (check-app-contract.mjs) och mot riktiga svar
// (check-app-api-e2e.mjs). Varje funktion returnerar en lista med fel.
import { EVENT_CATEGORIES, categoryLabel } from '../supabase/functions/_shared/eventCategories.ts'

const POSTER_PREFIX = 'https://oyqgxnmwojjjpoubdlfa.supabase.co/storage/v1/object/public/'
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

const text = (v) => typeof v === 'string' && v.length > 0
const nullable = (check) => (v) => v === null || check(v)
const time = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v)
const bool = (v) => typeof v === 'boolean'
const ore = (v) => Number.isInteger(v) && v >= 0
const uuid = (v) => typeof v === 'string' && UUID.test(v)
const oneOf = (...values) => (v) => values.includes(v)
const listOf = (check) => (v) => Array.isArray(v) && v.every(check)
const poster = nullable((v) => typeof v === 'string' && v.startsWith(POSTER_PREFIX))

/** Exakt de nycklar som finns i `shape`, inga fler och inga färre. */
function check(value, shape, path) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${path}: inte ett objekt`]
  const errors = []
  for (const key of Object.keys(value)) if (!(key in shape)) errors.push(`${path}.${key}: okänd nyckel`)
  for (const [key, valid] of Object.entries(shape)) {
    if (!(key in value)) errors.push(`${path}.${key}: saknas`)
    else if (!valid(value[key])) errors.push(`${path}.${key}: ogiltigt värde ${JSON.stringify(value[key])}`)
  }
  return errors
}

const EVENT = {
  slug: text, title: text, organizer_name: text, organizer_slug: text,
  venue: nullable((v) => typeof v === 'string'), starts_at: nullable(time),
  from_price_ore: nullable((v) => ore(v) && v > 0), to_price_ore: nullable(ore), free_ticket_names: listOf(text),
  poster_landscape_url: poster, poster_portrait_url: poster,
  sales_open_at: nullable(time), sales_state: oneOf('upcoming', 'open', 'sold_out', 'ended'), low_stock: bool,
  web_url: (v) => typeof v === 'string' && v.startsWith('https://') && v.includes('/#/kop/'),
  category: nullable(oneOf(...EVENT_CATEGORIES.map((c) => c.code))), category_label: nullable(text),
  city: nullable((v) => text(v) && v.length <= 60 && v === v.trim()), family_friendly: bool,
}
const EVENT_DETAIL = {
  ...EVENT,
  description: nullable((v) => typeof v === 'string'),
  ticket_types: listOf((t) => check(t, { id: uuid, name: text, price_ore: ore }, 't').length === 0),
  max_tickets: (v) => Number.isInteger(v) && v > 0, service_fee_ore: ore,
  terms_url: nullable(text), legal_name: nullable(text), org_number: nullable(text),
}

function eventRules(ev, path) {
  if (!ev || typeof ev !== 'object') return []
  const errors = []
  if (ev.low_stock && ev.sales_state !== 'open') errors.push(`${path}: low_stock bara när sales_state är open`)
  if (ev.from_price_ore !== null && ev.from_price_ore > ev.to_price_ore) errors.push(`${path}: from_price_ore högre än to_price_ore`)
  if (ev.category_label !== categoryLabel(ev.category)) errors.push(`${path}: category_label stämmer inte med category`)
  return errors
}

export function validateEventList(body) {
  const errors = check(body, { events: Array.isArray, server_time: time }, 'svar')
  ;(Array.isArray(body?.events) ? body.events : []).forEach((ev, i) => {
    errors.push(...check(ev, EVENT, `events[${i}]`), ...eventRules(ev, `events[${i}]`))
    if (ev?.sales_state === 'ended') errors.push(`events[${i}]: passerade event finns inte i listan`)
  })
  return errors
}

export function validateEventDetail(body) {
  return [...check(body, { event: (v) => typeof v === 'object', server_time: time }, 'svar'), ...check(body?.event, EVENT_DETAIL, 'event'), ...eventRules(body?.event, 'event')]
}

export function validateOrderStatus(body) {
  const errors = check(body, {
    status: oneOf('pending', 'paid', 'expired', 'cancelled'), ticket_count: nullable(ore), tickets: nullable(Array.isArray),
    event: (v) => typeof v === 'object', related_orders: listOf(uuid),
  }, 'svar')
  if (body?.event) {
    errors.push(...check(body.event, {
      title: text, venue: nullable((v) => typeof v === 'string'), starts_at: nullable(time), slug: text,
      status: oneOf('draft', 'published', 'cancelled'), organizer_name: nullable(text), poster_landscape_url: poster, poster_portrait_url: poster,
    }, 'event'))
  }
  ;(body?.tickets ?? []).forEach((t, i) => errors.push(...check(t, {
    ticket_code: text, qr_url: (v) => typeof v === 'string' && /^https?:\/\/.+\/qr\/.+\.png$/.test(v), id: uuid,
    ticket_type: nullable(text), is_free: nullable(bool), status: oneOf('valid', 'checked_in'),
  }, `tickets[${i}]`)))
  if ((body?.status === 'paid') !== (body?.tickets !== null)) errors.push('tickets finns bara när status är paid')
  if (body?.tickets && body.ticket_count !== body.tickets.length) errors.push('ticket_count stämmer inte med tickets')
  return errors
}

export function validateCreateOrder(body) {
  return check(body, { checkout_url: (v) => typeof v === 'string' && v.startsWith('https://'), order_id: uuid, expires_at: time }, 'svar')
}

/** Alla koder create-order kan svara med. Nya koder läggs till här och i
 * docs/APP_API.md. En kod får aldrig byta betydelse. */
export const CREATE_ORDER_CODES = [
  'INVALID_REQUEST', 'NAME_REQUIRED', 'EMAIL_INVALID', 'CART_EMPTY', 'TOO_MANY_TICKETS', 'TERMS_NOT_ACCEPTED', 'DISCOUNT_INVALID',
  'EVENT_NOT_FOUND', 'TICKET_TYPE_NOT_FOUND', 'SALES_NOT_OPEN', 'EVENT_ENDED', 'SOLD_OUT', 'FREE_NEEDS_PAID', 'FREE_LIMIT',
  'PAYMENTS_UNAVAILABLE', 'PAYMENT_ERROR', 'SERVER_ERROR',
]

export function validateError(body, codes) {
  if (!text(body?.error)) return ['error saknas']
  return codes.includes(body.code) ? [] : [`okänd code ${JSON.stringify(body.code)}`]
}
