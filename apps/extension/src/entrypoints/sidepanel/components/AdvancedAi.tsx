import { useEffect, useState } from 'react'
import type { DraftingProviderId } from '@bwa/drafting'
import { resolveAiChoice, type AiChoice } from '../../../drafting/aiChoice'
import { loadSettings, updateSettings } from '../../../lib/stores'
import * as api from '../api'
import { BuilderKeySettings, useDraftingKeys } from './BuilderStartControls'
import type { Feedback } from './BuilderSessionPane'

const CHOICES: ReadonlyArray<{ value: AiChoice; label: string; keyProvider: DraftingProviderId | null }> = [
  { value: 'hosted', label: 'The WebChores AI', keyProvider: null },
  { value: 'anthropic', label: 'My own Anthropic key', keyProvider: 'anthropic' },
  { value: 'google', label: 'My own Google key', keyProvider: 'google' },
]

/** Settings, "Advanced" (add-ai-led-building 3.1): own keys and which AI is used. */
export function AdvancedAi() {
  const { keys, reload } = useDraftingKeys()
  const [choice, setChoice] = useState<AiChoice | undefined>(undefined)
  const [keyProvider, setKeyProvider] = useState<DraftingProviderId>('anthropic')
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [modelInput, setModelInput] = useState('')
  const [keyNotice, setKeyNotice] = useState<Feedback | null>(null)

  useEffect(() => {
    let cancelled = false
    void loadSettings().then((settings) => {
      if (!cancelled) setChoice(settings.aiChoice)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const shown = keys === null ? null : resolveAiChoice(choice === undefined ? {} : { aiChoice: choice }, keys)

  const choose = async (value: AiChoice): Promise<void> => {
    setChoice(value)
    await updateSettings({ aiChoice: value })
  }

  // The permission prompt needs the click itself, so it is asked before anything else is awaited.
  const saveKey = async (): Promise<void> => {
    const provider = keyProvider
    const model = modelInput.trim()
    setKeyNotice(null)
    const granted = await api.requestProviderOriginPermission(provider)
    const reply = await api.draftingConfigureKey(provider, apiKeyInput, model)
    if (reply === null || !reply.ok) {
      setKeyNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the key was not saved.' })
      return
    }
    setApiKeyInput('')
    setKeyNotice(
      (reply.originGranted ?? granted)
        ? { kind: 'info', text: `Key saved for ${provider} — model ${model}.` }
        : { kind: 'error', text: 'Key saved, but the site permission for the provider was NOT granted — remove the key or grant the permission and save again.' },
    )
    await reload()
    // Saving a key is choosing it.
    await choose(provider)
  }

  const removeKey = async (provider: DraftingProviderId): Promise<void> => {
    setKeyNotice(null)
    const reply = await api.draftingRemoveKey(provider)
    if (reply === null || !reply.ok) {
      setKeyNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the key was not removed.' })
      return
    }
    setKeyNotice({ kind: 'info', text: `Key removed — the ${provider} site permission was released with it.` })
    await reload()
    if (choice === provider) await choose('hosted')
  }

  return (
    <details className="settings-advanced" data-advanced>
      <summary>Advanced</summary>
      <fieldset className="drafting-standing">
        <legend>Which AI builds and repairs your workflows?</legend>
        {CHOICES.map((option) => (
          <label key={option.value} className="drafting-option">
            <input
              type="radio"
              name="ai-choice"
              value={option.value}
              checked={shown === option.value}
              disabled={option.keyProvider !== null && keys?.[option.keyProvider] === undefined}
              onChange={() => void choose(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </fieldset>
      <BuilderKeySettings
        keys={keys}
        keyProvider={keyProvider}
        setKeyProvider={setKeyProvider}
        apiKeyInput={apiKeyInput}
        setApiKeyInput={setApiKeyInput}
        modelInput={modelInput}
        setModelInput={setModelInput}
        keyNotice={keyNotice}
        setKeyNotice={setKeyNotice}
        busy={false}
        onSaveKey={() => void saveKey()}
        onRemoveKey={(provider) => void removeKey(provider)}
      />
    </details>
  )
}
