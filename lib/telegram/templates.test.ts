import { describe, expect, it } from 'vitest';
import {
  languageName,
  renderLanguagePicker,
  renderLanguageSaved,
  renderSettings,
} from './templates';

describe('language picker', () => {
  it('marks the current language and sends one callback per option', () => {
    const picker = renderLanguagePicker('en');
    const buttons = picker.keyboard.inline_keyboard.flat();

    expect(buttons.map((button) => button.callback_data)).toEqual(['lang:en', 'lang:ta']);
    expect(buttons[0].text).toBe('✅ English');
    expect(buttons[1].text).toBe('தமிழ்');

    const tamilPicker = renderLanguagePicker('ta');
    const tamilButtons = tamilPicker.keyboard.inline_keyboard.flat();
    expect(tamilButtons[0].text).toBe('English');
    expect(tamilButtons[1].text).toBe('✅ தமிழ்');
  });

  it('names languages in their own script', () => {
    expect(languageName('en')).toBe('English');
    expect(languageName('ta')).toBe('தமிழ்');
  });

  it('confirms the saved language in that language', () => {
    expect(renderLanguageSaved('en')).toContain('Language set to English');
    expect(renderLanguageSaved('ta')).toContain('தமிழ்');
  });

  it('shows a human-readable language in /settings', () => {
    const settings = {
      radiusM: 15000,
      notificationsEnabled: true,
      digestMode: true,
      quietStart: null,
      quietEnd: null,
      pausedUntil: null,
      language: 'en' as const,
      linked: true,
    };
    expect(renderSettings(settings, 'en')).toContain(
      'Language: English · /language to change',
    );
  });
});
