// Översättning av admit_group()-nekanden (migrationen 20261207124330) till
// HTTP-status + läsbar text. Egen fil, skild från index.ts, så den går att
// testa utan att köra Deno.serve (se scripts/check-admit-group.test.mjs).
export const ADMIT_GROUP_DENIALS: Record<string, { status: number; error: string }> = {
  TICKET_NOT_FOUND: { status: 404, error: 'Biljetten hittades inte.' },
  WRONG_EVENT: { status: 409, error: 'Biljetten gäller en annan föreställning.' },
  ARCHIVED: { status: 409, error: 'Ordern eller föreställningen är arkiverad.' },
  EVENT_CANCELLED: { status: 409, error: 'Föreställningen är inställd.' },
  ORDER_CANCELLED: { status: 409, error: 'Ordern är avbokad.' },
  TICKET_VOID: { status: 409, error: 'Biljetten är makulerad.' },
  NOT_CHECKED_IN: { status: 409, error: 'Den skannade biljetten är inte incheckad.' },
}

export function denialResponse(code: string): { status: number; body: { error: string; code: string } } {
  const known = ADMIT_GROUP_DENIALS[code]
  // En okänd kod (borde inte förekomma) nekas hellre än att tolkas som lyckad.
  return {
    status: known?.status ?? 409,
    body: { error: known?.error ?? 'Gruppen kunde inte släppas in.', code },
  }
}
