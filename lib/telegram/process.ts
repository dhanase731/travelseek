import { sql } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  isLinkCode,
  languageFromLocale,
  parseCommand,
  parseLanguage,
  parseRadiusKm,
} from './commands';
import { sendMessage, answerCallbackQuery, editMessageText } from './api';
import { confirmLinkCode, bindPendingLink, getChatConnection, unlinkDevice } from './link';
import { evaluateAndSendTelegramDigest } from './notify';
import {
  renderAskCode,
  renderBadCode,
  renderHelp,
  renderLanguageNeedsLink,
  renderLanguagePicker,
  renderLanguageSaved,
  renderLinked,
  renderLinkExpired,
  renderNearbyPrompt,
  renderNoPlaces,
  renderPlanningMode,
  renderRadiusNoPlaces,
  renderSettings,
  renderUnlinked,
  renderWelcome,
} from './templates';
import type { Language } from '@/lib/taxonomy';
import { decodeGeohash } from '@/lib/geo';
import { getPlaceIdBySlug, insertSuppressedPlace } from '@/db/queries/telegram';
import {
  ensurePreference,
  getPreferenceForTelegram,
  getPreferences,
  type PreferenceRow,
  updatePreferences,
} from '@/db/queries/preferences';
import { stopLocationSession, touchLocationSession } from '@/db/queries/location';
import { insertTelegramCorrection } from '@/db/queries/corrections';
import type { TelegramUpdate } from './update';
import { chatIdOf, isPrivateChat } from './update';

const send = async (
  chatId: string,
  text: string,
  keyboard?: Parameters<typeof sendMessage>[0]['replyMarkup'],
): Promise<void> => {
  await sendMessage({ chatId, text, replyMarkup: keyboard });
};

const languageOf = (preference: { language: Language } | null): Language =>
  preference?.language ?? 'ta';

const LAST_SEARCH_TTL_MS = 24 * 60 * 60 * 1000;

/** Uses the saved last search point; ignored after 24 hours. */
const lastSearchCenter = (
  preference: PreferenceRow | null,
): { lat: number; lon: number } | null => {
  if (!preference?.last_search_geohash5 || !preference.last_search_at) return null;
  const searchedAt = new Date(preference.last_search_at).getTime();
  if (!Number.isFinite(searchedAt) || Date.now() - searchedAt > LAST_SEARCH_TTL_MS) {
    return null;
  }
  return decodeGeohash(preference.last_search_geohash5);
};

export const processTelegramUpdate = async (update: TelegramUpdate): Promise<void> => {
  if (!isPrivateChat(update)) {
    await markProcessed(update.update_id);
    return;
  }

  const chatId = chatIdOf(update);
  if (!chatId) {
    await markProcessed(update.update_id);
    return;
  }

  if (update.callback_query) {
    await handleCallback(
      chatId,
      update.callback_query.id,
      update.callback_query.data ?? '',
      update.callback_query.message?.message_id,
    );
    await markProcessed(update.update_id);
    return;
  }

  const isEdited = Boolean(update.edited_message && !update.message);
  const message = update.message ?? update.edited_message;
  if (!message) {
    await markProcessed(update.update_id);
    return;
  }
  const telegramLanguage = languageFromLocale(message.from?.language_code);

  if (message.location) {
    await handleLocation(
      chatId,
      message.location.latitude,
      message.location.longitude,
      message.location.live_period,
      isEdited,
      telegramLanguage,
    );
    await markProcessed(update.update_id);
    return;
  }

  const text = message.text?.trim() ?? '';
  if (!text) {
    await markProcessed(update.update_id);
    return;
  }

  const command = parseCommand(text);

  if (command?.name === 'start') {
    await handleStart(chatId, command.args[0], telegramLanguage);
    await markProcessed(update.update_id);
    return;
  }

  if (isLinkCode(text)) {
    await handleCode(chatId, text, telegramLanguage);
    await markProcessed(update.update_id);
    return;
  }

  if (!command) {
    const connection = await getChatConnection(chatId);
    const preference = connection
      ? await getPreferenceForTelegram(connection.deviceId)
      : null;
    await send(
      chatId,
      connection
        ? renderHelp(preference ? languageOf(preference) : telegramLanguage)
        : renderWelcome(telegramLanguage),
    );
    await markProcessed(update.update_id);
    return;
  }

  const connection = await getChatConnection(chatId);
  const preference = connection
    ? await getPreferenceForTelegram(connection.deviceId)
    : null;
  const lang = preference ? languageOf(preference) : telegramLanguage;

  switch (command.name) {
    case 'help':
      await send(chatId, renderHelp(lang));
      break;
    case 'nearby': {
      if (!connection) {
        await send(chatId, renderWelcome(lang));
        break;
      }
      const prompt = renderNearbyPrompt(lang);
      await send(chatId, prompt.text, prompt.keyboard);
      break;
    }
    case 'language':
    case 'lang': {
      await handleLanguageCommand(chatId, command.args[0], connection, lang);
      break;
    }
    case 'radius': {
      if (!connection) {
        await send(chatId, renderWelcome(lang));
        break;
      }
      const radius = parseRadiusKm(command.args[0]);
      if (!radius) {
        await send(chatId, renderHelp(lang));
        break;
      }
      await ensurePreference(connection.deviceId, lang);
      const updated = await updatePreferences(connection.deviceId, { radiusM: radius });
      if (updated.status !== 'ok') break;

      // Re-run the last shared location at the new radius instead of sending
      // only a settings confirmation. The cell is coarse (~5 km) and short-lived.
      const preference = await getPreferenceForTelegram(connection.deviceId);
      const lastSearch = lastSearchCenter(preference);
      if (lastSearch) {
        const result = await evaluateAndSendTelegramDigest({
          deviceId: connection.deviceId,
          chatId,
          lat: lastSearch.lat,
          lon: lastSearch.lon,
          source: 'TELEGRAM',
          explicitNearby: true,
          trigger: 'SEARCH',
          radiusM: radius,
        });
        if (result.sent) break;
        if (result.reason === 'NO_PLACES' || result.reason === 'OUTSIDE_RADIUS') {
          await send(chatId, renderRadiusNoPlaces(radius, lang));
          break;
        }
      }

      await send(
        chatId,
        renderSettings(
          {
            radiusM: updated.preferences.radiusM,
            notificationsEnabled: updated.preferences.notificationsEnabled,
            digestMode: updated.preferences.digestMode,
            quietStart: updated.preferences.quietStart,
            quietEnd: updated.preferences.quietEnd,
            pausedUntil: updated.preferences.pausedUntil,
            language: updated.preferences.language,
            linked: updated.preferences.telegram.linked,
          },
          lang,
        ),
      );
      if (!lastSearch) {
        await send(
          chatId,
          lang === 'en'
            ? 'Share a one-time location with /nearby and I will send nearby places at this radius.'
            : 'ஒரு முறை இருப்பிடத்தை /nearby மூலம் பகிருங்கள்; இந்த ஆரத்திற்குள் உள்ள இடங்களை அனுப்புவேன்.',
        );
      }
      break;
    }
    case 'pause': {
      if (!connection) {
        await send(chatId, renderWelcome(lang));
        break;
      }
      await ensurePreference(connection.deviceId, lang);
      const until = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await updatePreferences(connection.deviceId, { pausedUntil: until });
      await send(chatId, lang === 'en' ? 'Alerts paused for 24 hours.' : 'அறிவிப்புகள் 24 மணி நேரம் இடைநிறுத்தப்பட்டுள்ளன.');
      break;
    }
    case 'resume': {
      if (!connection) {
        await send(chatId, renderWelcome(lang));
        break;
      }
      await updatePreferences(connection.deviceId, { pausedUntil: null });
      await send(chatId, lang === 'en' ? 'Alerts resumed.' : 'அறிவிப்புகள் மீண்டும் தொடங்கப்பட்டன.');
      break;
    }
    case 'settings': {
      if (!connection) {
        await send(chatId, renderWelcome(lang));
        break;
      }
      await ensurePreference(connection.deviceId, lang);
      const preferences = await getPreferences(connection.deviceId);
      await send(
        chatId,
        renderSettings(
          {
            radiusM: preferences.radiusM,
            notificationsEnabled: preferences.notificationsEnabled,
            digestMode: preferences.digestMode,
            quietStart: preferences.quietStart,
            quietEnd: preferences.quietEnd,
            pausedUntil: preferences.pausedUntil,
            language: preferences.language,
            linked: preferences.telegram.linked,
          },
          lang,
        ),
      );
      break;
    }
    case 'stop': {
      if (connection) {
        await stopLocationSession(connection.deviceId);
        await unlinkDevice(connection.deviceId);
      }
      await send(chatId, renderUnlinked(lang));
      break;
    }
    default:
      await send(chatId, renderHelp(lang));
  }

  await markProcessed(update.update_id);
};

const handleStart = async (
  chatId: string,
  token: string | undefined,
  fallbackLang: Language,
): Promise<void> => {
  if (!token) {
    const connection = await getChatConnection(chatId);
    const preference = connection ? await getPreferenceForTelegram(connection.deviceId) : null;
    if (connection) {
      await send(
        chatId,
        renderWelcome(preference ? languageOf(preference) : fallbackLang),
      );
      return;
    }
    const picker = renderLanguagePicker(fallbackLang);
    await send(chatId, renderWelcome(fallbackLang), picker.keyboard);
    return;
  }

  const pending = await bindPendingLink(chatId, token);
  if (!pending) {
    await send(chatId, renderLinkExpired(fallbackLang));
    return;
  }
  const preference = await getPreferenceForTelegram(pending.deviceId);
  await send(
    chatId,
    renderAskCode(preference ? languageOf(preference) : fallbackLang),
  );
};

const handleCode = async (
  chatId: string,
  code: string,
  fallbackLang: Language,
): Promise<void> => {
  const result = await confirmLinkCode(chatId, code);
  if (result.status === 'linked') {
    const preference = await getPreferenceForTelegram(result.deviceId);
    const lang = preference ? languageOf(preference) : fallbackLang;
    const picker = renderLanguagePicker(lang);
    await send(chatId, `${renderLinked(lang)}\n\n${picker.text}`, picker.keyboard);
    return;
  }
  if (result.status === 'bad_code') {
    await send(chatId, renderBadCode(fallbackLang, result.attemptsLeft));
    return;
  }
  await send(chatId, renderLinkExpired(fallbackLang));
};

const handleLanguageCommand = async (
  chatId: string,
  rawLanguage: string | undefined,
  connection: Awaited<ReturnType<typeof getChatConnection>>,
  fallbackLang: Language,
): Promise<void> => {
  if (!connection) {
    const requested = parseLanguage(rawLanguage);
    if (requested) {
      await send(chatId, renderLanguageNeedsLink(requested));
      return;
    }
    const picker = renderLanguagePicker(fallbackLang);
    await send(chatId, picker.text, picker.keyboard);
    return;
  }

  const preference = await getPreferenceForTelegram(connection.deviceId);
  const current = preference ? languageOf(preference) : fallbackLang;
  const requested = parseLanguage(rawLanguage);

  if (!requested) {
    const picker = renderLanguagePicker(current);
    await send(chatId, picker.text, picker.keyboard);
    return;
  }

  const result = await updatePreferences(connection.deviceId, { language: requested });
  if (result.status !== 'ok') return;
  await send(chatId, renderLanguageSaved(requested));
};

const handleLanguageCallback = async (
  chatId: string,
  callbackId: string,
  messageId: number | undefined,
  rawLanguage: string,
): Promise<void> => {
  const requested = parseLanguage(rawLanguage);
  if (!requested) {
    await answerCallbackQuery(callbackId);
    return;
  }

  const connection = await getChatConnection(chatId);
  if (!connection) {
    await answerCallbackQuery(callbackId);
    await send(chatId, renderLanguageNeedsLink(requested));
    return;
  }

  const result = await updatePreferences(connection.deviceId, { language: requested });
  if (result.status !== 'ok') {
    await answerCallbackQuery(callbackId);
    return;
  }

  const saved = renderLanguageSaved(requested);
  await answerCallbackQuery(
    callbackId,
    requested === 'ta' ? 'மொழி தமிழ் ஆக அமைக்கப்பட்டது.' : 'Language set to English.',
  );

  if (messageId) {
    const edited = await editMessageText({
      chatId,
      messageId,
      text: saved,
      replyMarkup: { inline_keyboard: [] },
    });
    if (edited.ok) return;
  }
  await send(chatId, saved);
};

const handleCallback = async (
  chatId: string,
  callbackId: string,
  data: string,
  messageId?: number,
): Promise<void> => {
  const [prefix, action, slug] = data.split(':');

  if (prefix === 'lang' && action) {
    await handleLanguageCallback(chatId, callbackId, messageId, action);
    return;
  }

  if (prefix !== 'fb' || !action) {
    await answerCallbackQuery(callbackId);
    return;
  }

  const connection = await getChatConnection(chatId);
  const preference = connection ? await getPreferenceForTelegram(connection.deviceId) : null;
  const lang = languageOf(preference);

  const labels: Record<string, { en: string; ta: string }> = {
    useful: { en: 'Thanks — noted.', ta: 'நன்றி — பதிவு செய்யப்பட்டது.' },
    notnow: { en: 'Noted. Fewer alerts from this place.', ta: 'பதிவு செய்யப்பட்டது. இந்த இடத்திலிருந்து குறைவான அறிவிப்புகள்.' },
    closed: { en: 'Thanks. We will check the access status.', ta: 'நன்றி. அணுகல் நிலையைச் சரிபார்ப்போம்.' },
    wrong: { en: 'Thanks. We will check the details.', ta: 'நன்றி. விவரங்களைச் சரிபார்ப்போம்.' },
  };
  const label = labels[action] ?? labels.useful;
  await answerCallbackQuery(callbackId, label[lang]);

  if (!slug || !connection) return;
  const placeId = await getPlaceIdBySlug(slug);
  if (!placeId) return;

  if (action === 'notnow' || action === 'closed') {
    await insertSuppressedPlace(connection.deviceId, placeId);
  }

  if (action === 'closed') {
    await insertTelegramCorrection({
      placeId,
      deviceId: connection.deviceId,
      field: 'accessWindow',
      message: 'A Telegram user reported that this place was closed when they visited.',
    });
  }

  if (action === 'wrong') {
    await insertTelegramCorrection({
      placeId,
      deviceId: connection.deviceId,
      field: 'other',
      message: 'A Telegram user reported that the access information for this place was wrong.',
    });
  }
};

const handleLocation = async (
  chatId: string,
  lat: number,
  lon: number,
  livePeriod: number | undefined,
  isEdited: boolean,
  fallbackLang: Language,
): Promise<void> => {
  const connection = await getChatConnection(chatId);
  if (!connection) {
    const picker = renderLanguagePicker(fallbackLang);
    await send(chatId, renderWelcome(fallbackLang), picker.keyboard);
    return;
  }

  const isLive = isEdited || (typeof livePeriod === 'number' && livePeriod > 0);
  if (isLive) {
    await touchLocationSession(
      connection.deviceId,
      'TELEGRAM_LIVE',
      typeof livePeriod === 'number' && livePeriod > 0 ? livePeriod : 1800,
    );
  }

  const explicitNearby = !isEdited;
  const trigger = isLive ? 'DIGEST' : 'SEARCH';
  const result = await evaluateAndSendTelegramDigest({
    deviceId: connection.deviceId,
    chatId,
    lat,
    lon,
    source: isLive ? 'TELEGRAM_LIVE' : 'TELEGRAM',
    explicitNearby,
    trigger,
  });

  if (result.sent || isEdited) return;

  const lang = result.language;
  if (result.reason === 'OUTSIDE_REGION') {
    await send(chatId, renderPlanningMode(lang));
    return;
  }
  if (result.reason === 'NO_PLACES' || result.reason === 'OUTSIDE_RADIUS') {
    await send(chatId, renderNoPlaces(lang));
    return;
  }
  if (result.reason === 'PAUSED') {
    await send(
      chatId,
      lang === 'en'
        ? 'Alerts are paused right now. Send /resume to turn them back on.'
        : 'அறிவிப்புகள் தற்போது இடைநிறுத்தப்பட்டுள்ளன. மீண்டும் இயக்க /resume அனுப்பவும்.',
    );
    return;
  }
  if (result.reason === 'QUIET_HOURS') {
    await send(
      chatId,
      lang === 'en'
        ? 'Quiet hours are active right now. Open Wild Atlas on the web or try again after quiet hours.'
        : 'அமைதி நேரம் தற்போது செயலில் உள்ளது. Wild Atlas இணையதளத்தில் அருகிலுள்ள இடங்களைப் பார்க்கலாம்.',
    );
    return;
  }
  if (result.reason === 'DAILY_LIMIT' || result.reason === 'COOLDOWN') {
    await send(
      chatId,
      lang === 'en'
        ? 'A recent alert was already sent to keep things calm. Open Wild Atlas on the web to browse nearby places right now.'
        : 'அறிவிப்புகளை மிதமாக வைத்திருக்க சமீபத்தில் ஒரு தகவல் அனுப்பப்பட்டது. உடனடியாகப் பார்க்க Wild Atlas இணையதளத்தைத் திறக்கவும்.',
    );
  }
};

const markProcessed = async (updateId: number): Promise<void> => {
  await db.execute(sql`
    UPDATE telegram_update
    SET processed_at = now()
    WHERE update_id = ${updateId}
  `);
};
