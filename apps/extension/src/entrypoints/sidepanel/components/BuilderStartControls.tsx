/**
 * The guided-builder START controls, shared by the build view and the edit
 * view (add-guided-builder tasks 4.1/4.4 + the session/protocol contract):
 * the route picker (hosted + own key ONLY — routes C and D never appear),
 * the hosted-trial line (fed from the plan cache's optional trial field),
 * the key settings (per-provider guide, the REAL key test through
 * `drafting-test-key` beside the tested-model warning, save/remove), and
 * the standing-question radio group.
 *
 * No session state lives here — every control is a dumb renderer over
 * props + the api calls its buttons make.
 */

import { useCallback, useEffect, useState } from 'react'
import { isTestedModel, type DraftingProviderId } from '@bwa/drafting'
import type { NothingFoundAction, SeveralAction } from '@bwa/workflow-schema'
import type { DraftingKeyStore } from '../../../drafting/keys'
import * as api from '../api'
import {
  BUILDER_ROUTE_OPTIONS,
  MODEL_TESTED_LINE,
  MODEL_UNTESTED_LINE,
  builderTrialView,
  keyGuideLines,
  modelCheckResult,
} from '../builder-logic'
import { NOTHING_FOUND_OPTIONS, SEVERAL_OPTIONS, UNTESTED_MODEL_WARNING, hostedRouteVisible } from '../drafting-logic'
import { UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'
import type { Feedback } from './BuilderSessionPane'

/** The start form's route choice (hosted or an own-key provider — nothing else). */
export type BuilderRouteChoice = 'hosted' | DraftingProviderId

/* ------------------------------------------------------------------ */
/* The key store read (both views' pickers need it before any id exists) */
/* ------------------------------------------------------------------ */

/** The per-provider key entries via `api.readDraftingKeys`, reloaded after save/remove. */
export function useDraftingKeys(): { keys: DraftingKeyStore | null; reload: () => Promise<void> } {
  const [keys, setKeys] = useState<DraftingKeyStore | null>(null)
  const reload = useCallback(async (): Promise<void> => {
    setKeys(await api.readDraftingKeys())
  }, [])
  useEffect(() => {
    void reload()
  }, [reload])
  return { keys, reload }
}

/* ------------------------------------------------------------------ */
/* The route picker + the trial line                                   */
/* ------------------------------------------------------------------ */

export interface BuilderRoutePickerProps {
  route: BuilderRouteChoice | null
  setRoute: (value: BuilderRouteChoice) => void
  keys: DraftingKeyStore | null
  plan: PlanPanelState | null
  busy: boolean
}

export function BuilderRoutePicker({ route, setRoute, keys, plan, busy }: BuilderRoutePickerProps) {
  const trial = builderTrialView(plan)
  // The hosted entry hides only on a KNOWN backend "off" answer — the same
  // rule the drafting picker uses. A free account's trial never hides it.
  const routeOptions = BUILDER_ROUTE_OPTIONS.filter((option) => option.value !== 'hosted' || hostedRouteVisible(plan?.hostedAiAvailable ?? true))
  return (
    <>
      <div className="drafting-routes" data-builder-routes>
        {routeOptions.map((option) => {
          const keyMissing = option.keyProvider !== null && (keys === null || keys[option.keyProvider] === undefined)
          return (
            <label key={option.value} className={`drafting-route${keyMissing ? ' drafting-route--unavailable' : ''}`}>
              <input
                type="radio"
                name="builder-route"
                value={option.value}
                checked={route === option.value}
                disabled={keyMissing || busy}
                onChange={() => setRoute(option.value)}
              />
              <span>
                <strong>{option.label}</strong>
                <br />
                <span className="muted">{keyMissing ? `${option.label} needs a key — add one in Key settings below.` : option.hint}</span>
              </span>
            </label>
          )
        })}
      </div>
      <p className="builder-trial muted" data-trial-line data-trial-kind={trial.kind}>
        {trial.line}
        {trial.costLine !== null && <> {trial.costLine}</>}
        {trial.kind === 'used' && trial.upgradeUrl !== null && (
          <>
            {' '}
            <a href={trial.upgradeUrl} target="_blank" rel="noreferrer">
              {UPGRADE_LINK_LABEL}
            </a>
          </>
        )}
      </p>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* The key settings (guide + the REAL key test + save/remove)          */
/* ------------------------------------------------------------------ */

export interface BuilderKeySettingsProps {
  keys: DraftingKeyStore | null
  keyProvider: DraftingProviderId
  setKeyProvider: (value: DraftingProviderId) => void
  apiKeyInput: string
  setApiKeyInput: (value: string) => void
  modelInput: string
  setModelInput: (value: string) => void
  keyNotice: Feedback | null
  setKeyNotice: (notice: Feedback | null) => void
  busy: boolean
  /** Save/remove go through the parent (they reload the key store). */
  onSaveKey: () => void
  onRemoveKey: (provider: DraftingProviderId) => void
}

export function BuilderKeySettings(props: BuilderKeySettingsProps) {
  // The REAL key test (contract item 5): `drafting-test-key` sends the
  // STORED key's credentials through the background; the pure tested-model
  // warning stays beside it. No local key value ever exists to test — the
  // form's input is only saved, never sent.
  const [testState, setTestState] = useState<Feedback | null>(null)
  const testKey = async (): Promise<void> => {
    const model = props.modelInput.trim()
    if (model === '') {
      setTestState({ kind: 'error', text: 'Type the model id first — the test sends it with the stored key.' })
      return
    }
    setTestState({ kind: 'info', text: 'Testing the stored key against the provider…' })
    const reply = await api.draftingTestKey(props.keyProvider, model)
    if (reply === null) {
      setTestState({ kind: 'error', text: 'The background did not answer — the key was not tested.' })
      return
    }
    if (!reply.ok) {
      setTestState({ kind: 'error', text: reply.error ?? 'The key test failed.' })
      return
    }
    const untested = modelCheckResult(props.keyProvider, reply.model ?? model) === 'untested'
    setTestState({
      kind: 'info',
      text: `The stored key works${reply.model !== undefined ? ` — the provider answered for model ${reply.model}` : ''}.${untested ? ` ${MODEL_UNTESTED_LINE}` : ` ${MODEL_TESTED_LINE}`}`,
    })
  }
  return (
    <details className="drafting-settings">
      <summary>Key settings</summary>
      {props.keys !== null && (
        <ul className="drafting-keys">
          {(['anthropic', 'google'] as const).map((provider) => {
            const entry = props.keys?.[provider]
            if (entry === undefined) return null
            const tested = isTestedModel(provider, entry.model)
            return (
              <li key={provider} className="drafting-key">
                <p>
                  {provider === 'anthropic' ? 'Anthropic' : 'Google'} — model <code>{entry.model}</code>{' '}
                  {tested ? (
                    <span className="chip chip--approved">tested</span>
                  ) : (
                    <span className="notice notice--warn drafting-inline-warn">{UNTESTED_MODEL_WARNING}</span>
                  )}
                </p>
                <div className="actions">
                  <button type="button" className="btn btn--small" onClick={() => props.onRemoveKey(provider)} disabled={props.busy}>
                    Remove key
                  </button>
                </div>
                <p className="muted">Removing the key also releases the {provider} site permission.</p>
              </li>
            )
          })}
        </ul>
      )}
      <div className="drafting-key-form">
        <p className="muted">Add a key (stored on this device only; never shown again after saving):</p>
        <select className="field-input" aria-label="Key provider" value={props.keyProvider} onChange={(event) => props.setKeyProvider(event.target.value as DraftingProviderId)}>
          <option value="anthropic">Anthropic</option>
          <option value="google">Google</option>
        </select>
        <ol className="builder-key-guide">
          {keyGuideLines(props.keyProvider).map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ol>
        <input
          type="password"
          className="field-input"
          placeholder="API key"
          aria-label="API key"
          autoComplete="off"
          value={props.apiKeyInput}
          onChange={(event) => props.setApiKeyInput(event.target.value)}
        />
        <input
          type="text"
          className="field-input"
          placeholder="Model id, e.g. claude-sonnet-5-5"
          aria-label="Model"
          value={props.modelInput}
          onChange={(event) => {
            props.setKeyNotice(null)
            setTestState(null)
            props.setModelInput(event.target.value)
          }}
        />
        <div className="actions">
          <button type="button" className="btn btn--small" data-check-model onClick={() => void testKey()} disabled={props.busy}>
            Test the key
          </button>
          <button
            type="button"
            className="btn btn--small btn--primary"
            onClick={props.onSaveKey}
            disabled={props.busy || props.apiKeyInput.trim() === '' || props.modelInput.trim() === ''}
          >
            Save key
          </button>
        </div>
        {testState !== null && (
          <p className={`notice notice--${testState.kind === 'error' ? 'error' : 'ok'}`} role="status" data-key-test>
            {testState.text}
          </p>
        )}
        {props.keyNotice !== null && (
          <p className={`notice notice--${props.keyNotice.kind === 'error' ? 'error' : 'ok'}`} role="status">
            {props.keyNotice.text}
          </p>
        )}
      </div>
    </details>
  )
}

/* ------------------------------------------------------------------ */
/* One standing-question radio group (the drafting view's shape)       */
/* ------------------------------------------------------------------ */

export function StandingChoice<V extends string>({
  view,
  chosen,
  onChoose,
}: {
  view: { name: string; legend: string; options: ReadonlyArray<{ value: V; label: string }> }
  chosen: V | '' | null
  onChoose: (value: V) => void
}) {
  return (
    <fieldset className="drafting-standing">
      <legend>{view.legend}</legend>
      {view.options.map((option) => (
        <label key={option.value} className="drafting-option">
          <input type="radio" name={`builder-${view.name}`} value={option.value} checked={chosen === option.value} onChange={() => onChoose(option.value)} />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  )
}

/** Both questions in render order (each view owns its chosen state). */
export function BuilderStandingChoices({
  nothingFound,
  several,
  onNothingFound,
  onSeveral,
}: {
  nothingFound: NothingFoundAction | null
  several: SeveralAction | null
  onNothingFound: (value: NothingFoundAction) => void
  onSeveral: (value: SeveralAction) => void
}) {
  return (
    <>
      <StandingChoice<NothingFoundAction>
        view={{ name: 'nothingFound', legend: 'What should happen when nothing is found on the page?', options: NOTHING_FOUND_OPTIONS }}
        chosen={nothingFound}
        onChoose={onNothingFound}
      />
      <StandingChoice<SeveralAction>
        view={{ name: 'several', legend: 'What should happen when several items match?', options: SEVERAL_OPTIONS }}
        chosen={several}
        onChoose={onSeveral}
      />
    </>
  )
}
