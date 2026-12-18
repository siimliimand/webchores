/**
 * Which column of a Sheet each value goes to (simplify-saving-data, design decision 7). One component for the
 * "Save data" card and for the workflow's page: both show the Sheet's real names, suggest a match and let the user
 * change it. The names are shown here and nowhere else; they never reach a document, a backup or an AI request.
 */

import { plainName } from '../../../google/columns'
import { matchingState, missingColumnNote, unusableNote } from '../saving-logic'

export interface ColumnMatchingProps {
  /** The step's own column names, in order. */
  values: readonly string[]
  /** The first row of the Sheet. */
  header: readonly string[]
  matching: Readonly<Record<string, string>>
  onChange(next: Record<string, string>): void
  /** Reads the names again, after the user added a column in the Sheet. */
  onReread?(): void
  disabled?: boolean
}

export function ColumnMatching({ values, header, matching, onChange, onReread, disabled = false }: ColumnMatchingProps) {
  const named = header.filter((name) => name.trim() !== '')
  if (named.length === 0) return <p className="muted" data-matching-empty>The Sheet has no column names yet, so it gets the names above in its first row.</p>
  const state = matchingState(values, header, matching)
  const twiceKeys = new Set(state.unusable.map(plainName))
  const usable = named.filter((name) => !twiceKeys.has(plainName(name)))
  return (
    <div className="matching" data-column-matching>
      <p className="muted">Choose the column of the Sheet for each value.</p>
      <ul className="matching__list">
        {values.map((value) => (
          <li key={value} className="matching__row">
            <label>
              <span className="matching__value">{value}</span>
              <select
                className="field-input"
                data-match={value}
                disabled={disabled}
                value={matching[value] ?? ''}
                onChange={(event) => {
                  const next = { ...matching }
                  if (event.target.value === '') delete next[value]
                  else next[value] = event.target.value
                  onChange(next)
                }}
              >
                <option value="">Choose a column</option>
                {usable.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {state.open.includes(value) && matching[value] === undefined && (
              <span className="muted" data-no-column>
                {missingColumnNote(value)}
              </span>
            )}
          </li>
        ))}
      </ul>
      {state.twice.length > 0 && (
        <p className="notice notice--warn" role="alert" data-twice>
          Two values go to the column {state.twice.map((name) => `“${name}”`).join(', ')}. Each column can hold one value.
        </p>
      )}
      {state.unusable.length > 0 && (
        <p className="notice notice--warn" role="alert" data-unusable>
          {unusableNote(state.unusable)}
        </p>
      )}
      {onReread !== undefined && (
        <button type="button" className="btn btn--small" data-reread disabled={disabled} onClick={onReread}>
          Read the names again
        </button>
      )}
    </div>
  )
}
