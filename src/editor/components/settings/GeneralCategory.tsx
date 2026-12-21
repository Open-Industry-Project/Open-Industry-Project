import { useState } from 'react'
import type { ReactElement } from 'react'
import { appearancePref, setAppearancePref, type Appearance } from '../../appearance'
import { browserLanguage, languagePref, ownLanguageName, setLanguagePref, translatorSupported, type LanguagePref } from '../../autoTranslate'
import { resolveShippedLocale, SHIPPED_LOCALES } from '../../locales'
import { getCommand, runCommand } from '../../commands'
import { defineMessages, t, type MessageId } from '../../../core/i18n'
import { Group, hintOf, Row, SM } from './shared'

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
})

const APPEARANCES: { value: Appearance; label: MessageId; hint: MessageId }[] = [
  { value: 'system', label: M.themeSystem, hint: M.themeSystemHint },
  { value: 'light', label: M.themeLight, hint: M.themePanelsHint },
  { value: 'dark', label: M.themeDark, hint: M.themePanelsHint },
]

/** Theme, language and the layout reset. */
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
  )
}
