import { useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { appearancePref, setAppearancePref, type Appearance } from '../../appearance'
import { browserLanguage, languagePref, ownLanguageName, setLanguagePref, translatorSupported, type LanguagePref } from '../../autoTranslate'
import { resolveShippedLocale, SHIPPED_LOCALES } from '../../locales'
import { onUpdateNotice, setAutomaticUpdates, updateNotice } from '../../desktop/desktopUpdate'
import { getCommand, runCommand } from '../../commands'
import { defineMessages, t, type MessageId } from '../../../core/i18n'
import { Group, hintOf, Row, SM, Switch } from './shared'

const M = defineMessages('settings', {
  themeSystem: 'System',
  themeSystemHint: "follows this computer's light or dark setting",
  themeLight: 'Light',
  themeDark: 'Dark',
  themePanelsHint: 'panels and editors; the 3D view keeps its own lighting',
  appearance: 'Appearance',
  theme: 'Theme',
  language: 'Language',
  languageAuto: 'Automatic ({language})',
  languageEnglish: 'English',
  languageBundledHint: 'Uses the built-in translation. Tags, programs and part names stay as written.',
  languageAutoHint: 'Your browser translates the editor on this device. Tags, programs and part names stay as written.',
  languageNoTranslator: 'This browser has no built-in translator, so the editor stays in English.',
  languageBrowserEnglish: "Your browser's language is English.",
  languageReloadNote: 'The language changes on the next load.',
  resetLayoutHint: 'docks, panel sizes and tabs back to their defaults',
  reset: 'Reset',
  updates: 'Updates',
  automaticUpdates: 'Install updates automatically',
  automaticUpdatesOn: 'New versions download by themselves and install when you close the app.',
  automaticUpdatesOff: 'The app tells you about a new version and installs it only when you choose Update.',
})

const APPEARANCES: { value: Appearance; label: MessageId; hint: MessageId }[] = [
  { value: 'system', label: M.themeSystem, hint: M.themeSystemHint },
  { value: 'light', label: M.themeLight, hint: M.themePanelsHint },
  { value: 'dark', label: M.themeDark, hint: M.themePanelsHint },
]

/** Only for a copy that installs its own updates: not a browser, a local build, Linux or a copy for all users. */
function UpdatesGroup(): ReactElement | null {
  const { state } = useSyncExternalStore(onUpdateNotice, updateNotice)
  if (!state?.replaces) return null
  return (
    <Group title={t(M.updates)}>
      <Row label={t(M.automaticUpdates)} hint={t(state.automatic ? M.automaticUpdatesOn : M.automaticUpdatesOff)}>
        <Switch
          testId="setting-automatic-updates"
          checked={state.automatic}
          onChange={(on) => void setAutomaticUpdates(on).catch((e: unknown) => console.warn('[oip] update', e))}
        />
      </Row>
    </Group>
  )
}

/** Theme, language, the layout reset and the desktop app's updates. */
export function GeneralCategory(): ReactElement {
  // applies live: it is only CSS (appearance.ts)
  const [appearance, setAppearance] = useState<Appearance>(() => appearancePref())
  // applies on the next load, like the graphics prefs: a mounted tree keeps the strings it rendered
  const [language, setLanguage] = useState<LanguagePref>(() => languagePref())
  const [bootLanguage] = useState<LanguagePref>(() => languagePref())
  const browserLang = browserLanguage()
  const usesBundled = language !== 'auto' && language !== 'en' ? true : language === 'auto' && resolveShippedLocale(browserLang) !== null
  const languageHint =
    language === 'en'
      ? undefined
      : usesBundled
        ? t(M.languageBundledHint)
        : !translatorSupported()
          ? t(M.languageNoTranslator)
          : browserLang === null
            ? t(M.languageBrowserEnglish)
            : t(M.languageAutoHint)
  return (
    <>
      <Group title={t(M.appearance)}>
        <Row label={t(M.theme)} hint={hintOf(APPEARANCES.find((a) => a.value === appearance)?.hint)}>
          <select
            className="setting-select"
            data-testid="setting-theme"
            value={appearance}
            onChange={(e) => {
              const v = e.target.value as Appearance
              setAppearance(v)
              setAppearancePref(v)
            }}
          >
            {APPEARANCES.map((a) => (
              <option key={a.value} value={a.value}>
                {t(a.label)}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t(M.language)} hint={languageHint}>
          <select
            className="setting-select"
            data-testid="setting-language"
            value={language}
            onChange={(e) => {
              const v = e.target.value as LanguagePref
              setLanguage(v)
              setLanguagePref(v)
            }}
          >
            <option value="auto">{t(M.languageAuto, { language: browserLang ? ownLanguageName(browserLang) : t(M.languageEnglish) })}</option>
            <option value="en">{t(M.languageEnglish)}</option>
            {SHIPPED_LOCALES.map((loc) => (
              <option key={loc.tag} value={loc.tag}>
                {loc.label}
              </option>
            ))}
          </select>
        </Row>
        {language !== bootLanguage && (
          <div className="settings-note" role="status">
            {t(M.languageReloadNote)}
            <button type="button" className="settings-note-action" onClick={() => location.reload()}>
              {t(SM.reloadNow)}
            </button>
          </div>
        )}
        {/* The browser has no View menu, so the reset needs a home a mouse can find. It runs the command so the
            palette and the desktop menu share its behaviour. */}
        <Row label={getCommand('view.resetLayout')?.label ?? ''} hint={t(M.resetLayoutHint)}>
          <button type="button" className="setting-button" data-testid="setting-reset-layout" onClick={() => runCommand('view.resetLayout')}>
            {t(M.reset)}
          </button>
        </Row>
      </Group>
      {window.__oipNative && <UpdatesGroup />}
    </>
  )
}
