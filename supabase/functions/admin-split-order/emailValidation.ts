// Samma strikta kontroll som admin-resend-tickets/emailValidation.ts
// (EN enda adress, inget listliknande) - egen kopia här så att funktionen
// kan deployas utan att röra admin-resend-tickets.
const SINGLE_EMAIL_PATTERN = /^[^\s,;<>]+@[^\s,;<>]+\.[^\s,;<>]+$/

export function isSingleValidEmail(value: string): boolean {
  return SINGLE_EMAIL_PATTERN.test(value)
}
