import { useId } from 'react'
import { EVENT_CATEGORIES } from '../../../supabase/functions/_shared/eventCategories.ts'

export interface EventDetailsValue {
  category: string // '' = inte vald
  city: string
  familyFriendly: boolean
}

/** Kategori, ort och "Passar barn" (Rideau 2.0, fas 3B). Samma fält när ett
 * event skapas och redigeras. Servern avgör vad som är giltigt. */
export function EventDetailsFields({
  value,
  onChange,
  citySuggestions,
  required = false,
}: {
  value: EventDetailsValue
  onChange: (patch: Partial<EventDetailsValue>) => void
  citySuggestions: string[]
  required?: boolean
}) {
  const listId = useId()
  const hintId = useId()
  return (
    <>
      <label className="block">
        <span className="block text-sm font-medium mb-2 text-[var(--text)]">Kategori</span>
        <select
          required={required}
          value={value.category}
          onChange={(e) => onChange({ category: e.target.value })}
          className="field"
        >
          <option value="">Välj kategori</option>
          {EVENT_CATEGORIES.map((c) => (
            <option key={c.code} value={c.code}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <label className="block">
        <span className="block text-sm font-medium mb-2 text-[var(--text)]">Ort</span>
        <input
          required={required}
          maxLength={60}
          list={listId}
          autoComplete="off"
          value={value.city}
          onChange={(e) => onChange({ city: e.target.value })}
          placeholder="t.ex. Sollentuna"
          className="field"
        />
        <datalist id={listId}>
          {citySuggestions.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </label>
      <div>
        <label className="flex items-center gap-2 text-sm text-[var(--text)]">
          <input
            type="checkbox"
            checked={value.familyFriendly}
            onChange={(e) => onChange({ familyFriendly: e.target.checked })}
            aria-describedby={hintId}
          />
          Passar barn
        </label>
        <p id={hintId} className="text-xs text-[var(--text-muted)] mt-2">
          Kategori, ort och Passar barn hjälper besökare att hitta rätt i Rideau-appen.
          {!required && ' Kategori och ort krävs för att publicera.'}
        </p>
      </div>
    </>
  )
}
