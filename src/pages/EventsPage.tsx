import { useEffect, useId, useRef, useState } from 'react'
import type { Ref } from 'react'
import { Link, useParams } from 'react-router-dom'
import { supabase } from '../lib/supabaseClient'
import type { EventOrganizerRelation, EventRow, TicketTypeRow } from '../lib/types'
import { Layout } from '../components/Layout'
import { computeCountdown, computeSalesState } from '../lib/salesState'
import { formatStockholmDateTime, formatStockholmDateTimeLocale } from '../lib/stockholmTime'
import { formatKr } from '../lib/formatPrice'
import { monogram } from '../lib/monogram'
import { posterVars } from '../lib/posterVars'
import { POSTER_MAX_SIZE } from '../lib/posterCompression'
import { groupShows, pickFeatured } from '../lib/featuredShow'
import { isLowStock } from '../lib/lowStock'

interface EventWithTicketTypes extends EventRow {
  ticket_types: TicketTypeRow[]
  organizers: EventOrganizer | EventOrganizer[] | null
}

type EventOrganizer = EventOrganizerRelation & { is_demo?: boolean }

function organizerOf(e: EventWithTicketTypes): EventOrganizer | undefined {
  return Array.isArray(e.organizers) ? e.organizers[0] : (e.organizers ?? undefined)
}

// Prisspann över ALLA biljettyper, gratis inkluderat (Nicklas 2026-10-10).
function priceLabel(shows: EventWithTicketTypes[]): string {
  const prices = shows.flatMap((e) => (e.ticket_types ?? []).map((t) => t.price_ore))
  if (prices.length === 0) return ''
  const min = Math.min(...prices)
  const max = Math.max(...prices)
  if (min === max) return min === 0 ? 'Gratis' : `${formatKr(min)} kr`
  return `${formatKr(min)}–${formatKr(max)} kr`
}

// Showinformationen skrivs per tillfälle; rutan visar första ifyllda texten i gruppen.
function descriptionOf(shows: EventWithTicketTypes[]): string | null {
  return shows.find((e) => e.description?.trim())?.description?.trim() ?? null
}

const stockholm = (iso: string, o: Intl.DateTimeFormatOptions) => formatStockholmDateTimeLocale(iso, o)

// "5–6 dec" / "5 dec" / "30 nov–2 dec" - datumet är det första en besökare söker.
function dateRange(shows: EventWithTicketTypes[]): string {
  const dated = shows.filter((e) => e.starts_at).map((e) => e.starts_at as string)
  if (dated.length === 0) return ''
  const first = dated[0]
  const last = dated[dated.length - 1]
  const day = (iso: string) => stockholm(iso, { day: 'numeric' })
  const month = (iso: string) => stockholm(iso, { month: 'short' }).replace('.', '')
  if (day(first) === day(last) && month(first) === month(last)) return `${day(first)} ${month(first)}`
  if (month(first) === month(last)) return `${day(first)}–${day(last)} ${month(last)}`
  return `${day(first)} ${month(first)}–${day(last)} ${month(last)}`
}

function posterUrls(shows: EventWithTicketTypes[]) {
  return {
    landscape: shows.find((e) => e.poster_landscape_url)?.poster_landscape_url ?? null,
    portrait: shows.find((e) => e.poster_portrait_url)?.poster_portrait_url ?? null,
  }
}

// "Around the World" -> "AW". Används när ingen affisch finns, så ytan inte
// upprepar titeln som redan står bredvid.
// Affischen är ett slutet objekt: arrangören styr inte hur den ser ut, så den
// visas alltid HEL (aldrig beskuren) i en ram med fast format. En kraftigt
// suddad kopia fyller ytan bakom, och en hårfin kant skiljer den från sidan -
// då fungerar ljusa, mörka, mättade och felformaterade affischer lika bra.
// Hero: liggande på smal skärm, stående på bred (om båda finns). Ruta i
// "Fler föreställningar": liggande när rutnätet har en kolumn, stående
// från två kolumner (640px, samma brytpunkt som .show-grid).
function Poster({ shows, variant }: { shows: EventWithTicketTypes[]; variant: 'hero' | 'tile' }) {
  const first = shows[0]
  const { landscape, portrait } = posterUrls(shows)
  // Hela klassnamn, inte ihopsatta av variant: Tailwind rensar annars bort
  // klasserna ur CSS:en eftersom den inte hittar dem som strängar i koden.
  const frameClass =
    variant === 'hero'
      ? 'poster-frame-hero'
      : landscape || !portrait
        ? 'poster-frame-tile poster-frame-tile-landscape'
        : 'poster-frame-tile'
  if (landscape || portrait) {
    const alt = `Affisch: ${first.title}`
    // width/height = uppladdningsmåtten, ger proportionen innan bilden
    // laddats. Storleken på sidan styrs av .poster-frame-CSS:en.
    const portraitDims = { width: POSTER_MAX_SIZE.portrait.w, height: POSTER_MAX_SIZE.portrait.h }
    const imgDims = landscape ? { width: POSTER_MAX_SIZE.landscape.w, height: POSTER_MAX_SIZE.landscape.h } : portraitDims
    return (
      <div className={`poster poster-frame ${frameClass}`} style={posterVars(landscape, portrait)}>
        {variant === 'hero' ? (
          // Heron ligger överst på sidan - laddas direkt (inte lazy), annars
          // blir den största bilden på sidan sist att visas.
          <picture>
            {landscape && portrait && <source media="(min-width: 900px)" srcSet={portrait} {...portraitDims} />}
            <img src={landscape ?? portrait ?? ''} alt={alt} {...imgDims} />
          </picture>
        ) : (
          <picture>
            {landscape && portrait && <source media="(min-width: 640px)" srcSet={portrait} {...portraitDims} />}
            <img src={landscape ?? portrait ?? ''} alt={alt} loading="lazy" decoding="async" {...imgDims} />
          </picture>
        )}
      </div>
    )
  }
  // Ingen affisch uppladdad: en yta i varumärkets färger med monogram, så
  // rutnätet inte får ett tomt hål.
  return (
    <div className={`poster poster-frame ${frameClass} poster-fallback`} aria-hidden="true">
      <span className="poster-monogram">{monogram(first.title)}</span>
    </div>
  )
}

function ClockIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  )
}

// Försäljningsstart som en notis (inte en knappliknande pill) med nedräkning i
// hela dagar när det är minst två dagar kvar.
function SalesNotice({ opens }: { opens: string }) {
  const { days } = computeCountdown(opens, 0)
  return (
    <div className="sales-notice">
      <ClockIcon />
      <p>
        <strong>Biljetterna släpps {formatStockholmDateTime(opens)}</strong>
        {days >= 2 && <span className="sales-notice-count"> · om {days} dagar</span>}
      </p>
    </div>
  )
}

// Försäljningsläget inkl. 'ended' (starts_at har passerat) - en enda plats så
// att alla beslut på sidan (chip, köpbar, gruppordning) är konsekventa.
function stateOf(e: EventWithTicketTypes) {
  return computeSalesState({
    salesOpenAt: e.sales_open_at,
    startsAt: e.starts_at,
    soldCount: e.sold_count,
    capacity: e.capacity,
  })
}

const isEnded = (e: EventWithTicketTypes) => stateOf(e) === 'ended'

// Tre tydliga tillstånd: till salu (fylld), släpps snart (streckad kant +
// klocka), slutsålt (överstruken).
// cta: gruppens enda speltid går att köpa - knappen säger då "Köp biljetter"
// med tiden under, så det inte behövs någon gissning om vad knappen gör.
function Showtime({ event, timeOnly = false, cta = false }: { event: EventWithTicketTypes; timeOnly?: boolean; cta?: boolean }) {
  const types = event.ticket_types ?? []
  const salesState = stateOf(event)
  const time = event.starts_at
    ? stockholm(event.starts_at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    : null
  const label = event.starts_at
    ? timeOnly
      ? (time as string)
      : `${stockholm(event.starts_at, { weekday: 'short' }).replace('.', '')} ${stockholm(event.starts_at, { day: 'numeric', month: 'short' }).replace('.', '')} · ${time}`
    : 'Datum saknas'
  // Har ägt rum: överstruken och grå, inte klickbar (samma stil som
  // time-chip-off). Ingen "Få biljetter kvar" här.
  if (salesState === 'ended') {
    return (
      <li>
        <span className="time-chip time-chip-off time-chip-sold">
          <span className="time-chip-label first-letter:uppercase">{label}</span>
          <small>Har ägt rum</small>
        </span>
      </li>
    )
  }
  // Slutsålt med väntelista påslagen (2026-11): tiden leder till köpsidan,
  // där väntelisteformuläret visas.
  if (salesState === 'sold_out' && types.length > 0 && event.waitlist_enabled) {
    return (
      <li>
        <Link to={`/kop/${event.slug}`} className="time-chip time-chip-waitlist">
          <span className="time-chip-label first-letter:uppercase">{label}</span>
          <small>Slutsålt · väntelista</small>
        </Link>
      </li>
    )
  }
  if (salesState === 'sold_out' || types.length === 0) {
    const soldOut = salesState === 'sold_out'
    return (
      <li>
        <span className={`time-chip time-chip-off ${soldOut ? 'time-chip-sold' : ''}`}>
          <span className="time-chip-label first-letter:uppercase">{label}</span>
          <small>{types.length === 0 ? 'Ej till salu ännu' : 'Slutsålt'}</small>
        </span>
      </li>
    )
  }
  if (salesState === 'upcoming') {
    return (
      <li>
        <span className="time-chip time-chip-off time-chip-soon">
          <ClockIcon />
          <span className="time-chip-label first-letter:uppercase">{label}</span>
          <span className="sr-only">, släpps snart</span>
        </span>
      </li>
    )
  }
  // Exakt antal sålda visas inte för besökare (önskemål 2026-10-04) - bara
  // "Få biljetter kvar" från 75% sålda (se lib/lowStock).
  const lowStock = isLowStock(event.capacity, event.sold_count)
  return (
    <li>
      <Link to={`/kop/${event.slug}`} className={`time-chip ${cta ? 'time-chip-cta' : ''}`}>
        {cta ? (
          <>
            <span className="time-chip-label">Köp biljetter</span>
            <small className="first-letter:uppercase">
              {label}
              {lowStock ? ' · få kvar' : ''}
            </small>
          </>
        ) : (
          <>
            <span className="time-chip-label first-letter:uppercase">{label}</span>
            {lowStock && <small>Få biljetter kvar</small>}
          </>
        )}
      </Link>
    </li>
  )
}

function isBuyable(e: EventWithTicketTypes): boolean {
  return (
    (e.ticket_types ?? []).length > 0 &&
    stateOf(e) === 'open'
  )
}

// Stor bokstav i dagnamnet ("lördag" -> "Lördag"). first-letter-varianten
// fungerar inte på inline-element som de två dagetiketterna.
const capitalize = (text: string) => text.charAt(0).toLocaleUpperCase('sv-SE') + text.slice(1)

// Speltiderna grupperade per dag ("Lördag 5 december": 10:00, 13:00, 16:00).
function dayGroups(group: EventWithTicketTypes[]) {
  const byDay = new Map<string, { label: string; short: string; events: EventWithTicketTypes[] }>()
  for (const e of group) {
    const key = e.starts_at ? stockholm(e.starts_at, { year: 'numeric', month: '2-digit', day: '2-digit' }) : 'saknas'
    const label = e.starts_at ? stockholm(e.starts_at, { weekday: 'long', day: 'numeric', month: 'long' }) : 'Datum saknas'
    const short = e.starts_at
      ? `${stockholm(e.starts_at, { weekday: 'short' }).replace('.', '')} ${stockholm(e.starts_at, { day: 'numeric', month: 'short' }).replace('.', '')}`
      : 'Datum saknas'
    const entry = byDay.get(key) ?? { label, short, events: [] }
    entry.events.push(e)
    byDay.set(key, entry)
  }
  return [...byDay.entries()].map(([key, value]) => ({ key, ...value }))
}

function Feature({
  group,
  headingRef,
  showOrganizer,
}: {
  group: EventWithTicketTypes[]
  headingRef: Ref<HTMLHeadingElement>
  showOrganizer: boolean
}) {
  const first = group[0]
  const organizer = organizerOf(first)
  const live = group.filter((e) => !isEnded(e))
  const allUpcoming = live.length > 0 && live.every((e) => stateOf(e) === 'upcoming')
  const opens = live
    .map((e) => e.sales_open_at)
    .filter((x): x is string => Boolean(x))
    .sort()[0]
  const price = priceLabel(group)
  const buyable = group.filter(isBuyable)
  return (
    <div className="feature">
      <div className="arch arch-wide">
        <Poster shows={group} variant="hero" />
      </div>
      <div className="feature-info">
        <div className="min-w-0">
          {/* Datumet som en rad ovanför titeln - titeln är det man ser först,
              datumet det andra (designöversynen 2026-11). */}
          <p className="show-date">{dateRange(group)}</p>
          <h2 ref={headingRef} tabIndex={-1} className="feature-title">
            {first.title}
          </h2>
          <div className="feature-line">
            <span className="feature-meta">
              {[first.venue, showOrganizer ? organizer?.name : null].filter(Boolean).join(' · ')}
            </span>
            {price && <span className="show-price">{price}</span>}
          </div>
        </div>
        {/* Tiderna före beskrivningen (2026-11): det man kommer för att göra
            ska ligga på första skärmen, inte under en lång text. */}
        <div className="feature-times">
          {allUpcoming && opens && <SalesNotice opens={opens} />}
          {buyable.length > 0 && (
            <div className="times-intro">
              {buyable.length > 1 && <p className="times-label">Välj tid och köp biljetter</p>}
              <p className="times-help">
                {/* Sammanfattning som Showtics "66 kommande speltillfällen" -
                    bara när föreställningen har fler än en speltid. */}
                {group.length > 1 && `${group.length} speltider · `}
                Antal biljetter väljer du i nästa steg.
              </p>
            </div>
          )}
          {dayGroups(group).map((day) => (
            <div key={day.key} className="show-day-group">
              {/* Lång dag över tiderna på mobilen, kort dag till vänster om
                  dem på bredare skärm - då blir dagarna en tabell. */}
              <p className="show-day">
                <span className="show-day-long">{capitalize(day.label)}</span>
                <span className="show-day-short">{capitalize(day.short)}</span>
              </p>
              <ul className="time-chips">
                {day.events.map((event) => (
                  <Showtime key={event.id} event={event} timeOnly cta={buyable.length === 1 && isBuyable(event)} />
                ))}
              </ul>
            </div>
          ))}
        </div>
        {descriptionOf(group) && <ClampedText text={descriptionOf(group) as string} />}
      </div>
    </div>
  )
}

// Showinformationen kortas till fyra rader med "Läs mer" - knappen visas bara
// när texten faktiskt är längre än så.
function ClampedText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const ref = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => {
      if (!open) setOverflows(el.scrollHeight > el.clientHeight + 1)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [text, open])
  const id = useId()
  return (
    <div className="feature-description">
      <p ref={ref} id={id} className={`whitespace-pre-line ${open ? '' : 'line-clamp-4'}`}>
        {text}
      </p>
      {(overflows || open) && (
        <button type="button" className="read-more" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
          {open ? 'Visa mindre' : 'Läs mer'}
        </button>
      )}
    </div>
  )
}

export function EventsPage() {
  const { slug } = useParams()
  const [events, setEvents] = useState<EventWithTicketTypes[] | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    let cancelled = false
    async function load() {
      const { data, error } = await supabase
        .from('events')
        .select('*, ticket_types(*), organizers(name, slug, is_demo)')
        .order('starts_at', { ascending: true })
      if (cancelled) return
      if (error) setError(true)
      // Demoarrangörens event nås bara via sin direktlänk till köpsidan.
      else setEvents((data as unknown as EventWithTicketTypes[]).filter((e) => !organizerOf(e)?.is_demo))
    }
    load()
    return () => {
      cancelled = true
    }
  }, [])

  const { featured, rest, notFound } = pickFeatured(
    // Föreställningar där alla tider har ägt rum hamnar sist (stabil
    // sortering), så att kommande syns först.
    groupShows(events ?? []).sort((a, b) => Number(a.every(isEnded)) - Number(b.every(isEnded))),
    slug,
  )

  // Byte av stor föreställning (klick i "Fler föreställningar" eller
  // bakåt/framåt i webbläsaren): till toppen, och fokus till rubriken så att
  // tangentbord och skärmläsare följer med - den klickade rutan finns inte
  // kvar i listan. Inte vid första laddningen.
  const featureHeading = useRef<HTMLHeadingElement>(null)
  const previousSlug = useRef(slug)
  useEffect(() => {
    if (previousSlug.current === slug) return
    previousSlug.current = slug
    window.scrollTo(0, 0)
    featureHeading.current?.focus({ preventScroll: true })
  }, [slug])
  // Köpvillkor-länk i footern bara när alla föreställningar tillhör SAMMA
  // arrangör (annars vore det oklart vems villkor länken gäller).
  const slugs = new Set((events ?? []).map((e) => organizerOf(e)?.slug).filter((s): s is string => Boolean(s)))
  const termsSlug = slugs.size === 1 ? [...slugs][0] : undefined
  // En enda arrangör på sidan: namnet står en gång i rubriken i stället för
  // på varje föreställning.
  const organizerNames = new Set((events ?? []).map((e) => organizerOf(e)?.name).filter((n): n is string => Boolean(n)))
  const soleOrganizer = organizerNames.size === 1 ? [...organizerNames][0] : null

  return (
    <Layout
      wide="xl"
      dark
      heroLabel="Utvald föreställning"
      termsSlug={termsSlug}
      backdrop={featured ? posterUrls(featured) : undefined}
      hero={
        <>
          {/* Synlig, liten rubrik: första skärmen säger vad sidan är (biljetter
              till kommande föreställningar) innan affischen tar över. */}
          <h1 className={events && events.length > 0 ? 'stage-eyebrow' : 'sr-only'}>
            Biljetter · {soleOrganizer ?? 'kommande föreställningar'}
          </h1>
          {error && (
            <p role="alert" className="text-[var(--danger)] text-lg">
              Vi kunde inte hämta föreställningarna just nu. Försök igen om en stund.
            </p>
          )}
          {events === null && !error && <p className="text-[var(--text-muted)] text-lg">Hämtar föreställningar…</p>}
          {events !== null && events.length === 0 && (
            <p className="feature-title">Inga föreställningar just nu. Titta in igen snart.</p>
          )}
          {events !== null && notFound && (
            <p role="status" className="text-[var(--text-muted)] text-lg mb-6">
              Vi hittade inte den föreställningen. Här är alla kommande.
            </p>
          )}
          {featured && <Feature group={featured} headingRef={featureHeading} showOrganizer={!soleOrganizer} />}
        </>
      }
    >
      {rest.length > 0 && (
        <section aria-labelledby="more-shows">
          <h2 id="more-shows" className="more-title">
            Fler föreställningar
          </h2>
          <ul className={`show-grid ${rest.length <= 2 ? 'show-grid-wide' : ''}`}>
            {rest.map((group) => {
              const first = group[0]
              const organizer = organizerOf(first)
              const live = group.filter((e) => !isEnded(e))
              const allUpcoming = live.length > 0 && live.every((e) => stateOf(e) === 'upcoming')
              const opens = live
                .map((e) => e.sales_open_at)
                .filter((x): x is string => Boolean(x))
                .sort()[0]
              const price = priceLabel(group)
              const buyable = group.filter(isBuyable)
              return (
                <li key={first.id} className="show-tile">
                  <Poster shows={group} variant="tile" />
                  <div className="show-body">
                    <div className="show-date">{dateRange(group)}</div>
                    {/* Länken täcker hela rutan (.show-tile-link::after), så
                        affisch och datum också går att klicka på. Speltiderna
                        ligger ovanpå och leder fortfarande direkt till köp. */}
                    <h3 className="show-title">
                      <Link to={`/evenemang/${first.slug}`} className="show-tile-link">
                        {first.title}
                      </Link>
                    </h3>
                    <p className="show-meta">
                      <span>{[first.venue, soleOrganizer ? null : organizer?.name].filter(Boolean).join(' · ')}</span>
                      {price && <span className="show-price">{price}</span>}
                    </p>
                    {allUpcoming && opens && <SalesNotice opens={opens} />}
                    <ul className="time-chips">
                      {group.map((event) => (
                        <Showtime key={event.id} event={event} cta={buyable.length === 1 && isBuyable(event)} />
                      ))}
                    </ul>
                    {descriptionOf(group) && (
                      <p className="whitespace-pre-line line-clamp-4 mt-4 text-sm text-[var(--text-muted)]">
                        {descriptionOf(group)}
                      </p>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </Layout>
  )
}
