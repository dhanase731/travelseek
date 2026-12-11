import { env } from '@/lib/env';

export type TelegramButton = {
  text: string;
  url?: string;
  callback_data?: string;
  request_location?: boolean;
};

export type TelegramKeyboard = { inline_keyboard: TelegramButton[][] };

export type TelegramReplyKeyboard = {
  keyboard: TelegramButton[][];
  resize_keyboard?: boolean;
  one_time_keyboard?: boolean;
};

export type TelegramMarkup = TelegramKeyboard | TelegramReplyKeyboard;

const apiBase = (): string =>
  env.TELEGRAM_BOT_TOKEN ? `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}` : '';

export const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export type SendResult =
  | { ok: true; messageId: number | null; skipped?: false }
  | { ok: false; skipped: true; reason: 'disabled' | 'no-token' }
  | { ok: false; skipped: false; reason: string; status?: number; blocked?: boolean };

const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isBlockedTelegramError = (status: number, description: string): boolean => {
  if (status === 403) return true;
  if (status === 400 && /chat not found|deactivated|blocked/i.test(description)) return true;
  return false;
};

export const sendMessage = async (input: {
  chatId: string;
  text: string;
  replyMarkup?: TelegramMarkup;
  /** Reply to an album or an earlier message when Telegram allows it. */
  replyToMessageId?: number | null;
}): Promise<SendResult> => {
  if (!env.TELEGRAM_SEND_ENABLED) {
    return { ok: false, skipped: true, reason: 'disabled' };
  }
  const base = apiBase();
  if (!base) return { ok: false, skipped: true, reason: 'no-token' };

  const requestBody = JSON.stringify({
    chat_id: input.chatId,
    text: input.text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(input.replyToMessageId ? { reply_to_message_id: input.replyToMessageId } : {}),
    ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {}),
  });

  try {
    let response = await fetch(`${base}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody,
      cache: 'no-store',
    });

    if (response.status === 429) {
      const errBody = (await response.json().catch(() => null)) as {
        parameters?: { retry_after?: number };
      } | null;
      const retryAfterSec = Math.min(Math.max(errBody?.parameters?.retry_after ?? 1, 1), 10);
      await waitMs(retryAfterSec * 1000);
      response = await fetch(`${base}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: requestBody,
        cache: 'no-store',
      });
    }

    if (!response.ok) {
      const errBody = (await response.json().catch(() => null)) as {
        description?: string;
      } | null;
      const description = errBody?.description ?? '';
      return {
        ok: false,
        skipped: false,
        reason: `http_${response.status}`,
        status: response.status,
        blocked: isBlockedTelegramError(response.status, description),
      };
    }
    const payload = (await response.json()) as {
      ok?: boolean;
      result?: { message_id?: number };
    };
    if (payload.ok === false) {
      return { ok: false, skipped: false, reason: 'api_error' };
    }
    return {
      ok: true,
      messageId: payload.result?.message_id ?? null,
      skipped: false,
    };
  } catch {
    return { ok: false, skipped: false, reason: 'network' };
  }
};

/**
 * Replaces an existing bot message. Used by the /language picker so the old
 * buttons disappear once a choice is saved instead of stacking new messages.
 */
export const editMessageText = async (input: {
  chatId: string;
  messageId: number;
  text: string;
  replyMarkup?: TelegramMarkup;
}): Promise<SendResult> => {
  if (!env.TELEGRAM_SEND_ENABLED) {
    return { ok: false, skipped: true, reason: 'disabled' };
  }
  const base = apiBase();
  if (!base) return { ok: false, skipped: true, reason: 'no-token' };

  try {
    const response = await fetch(`${base}/editMessageText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: input.chatId,
        message_id: input.messageId,
        text: input.text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {}),
      }),
      cache: 'no-store',
    });

    if (!response.ok) {
      const errBody = (await response.json().catch(() => null)) as {
        description?: string;
      } | null;
      const description = errBody?.description ?? '';
      return {
        ok: false,
        skipped: false,
        reason: `http_${response.status}`,
        status: response.status,
        blocked: isBlockedTelegramError(response.status, description),
      };
    }
    const payload = (await response.json()) as {
      ok?: boolean;
      result?: { message_id?: number };
    };
    if (payload.ok === false) {
      return { ok: false, skipped: false, reason: 'api_error' };
    }
    return {
      ok: true,
      messageId: payload.result?.message_id ?? input.messageId,
      skipped: false,
    };
  } catch {
    return { ok: false, skipped: false, reason: 'network' };
  }
};

export type TelegramMediaPhoto = {
  type: 'photo';
  /** Public HTTPS URL or a Telegram file_id. */
  media: string;
  caption?: string;
  parse_mode?: 'HTML';
};

export type MediaGroupSendResult =
  | {
      ok: true;
      messageIds: number[];
      firstMessageId: number | null;
      skipped: false;
    }
  | {
      ok: false;
      skipped: boolean;
      reason: string;
      status?: number;
      blocked?: boolean;
    };

/**
 * Sends a 2–10 item album. Telegram does not support inline keyboards on
 * media groups, so callers send a follow-up message as a reply to the first
 * album item. The first photo carries the caption.
 */
export const sendMediaGroup = async (input: {
  chatId: string;
  media: TelegramMediaPhoto[];
  replyToMessageId?: number | null;
}): Promise<MediaGroupSendResult> => {
  if (!env.TELEGRAM_SEND_ENABLED) {
    return { ok: false, skipped: true, reason: 'disabled' };
  }
  const base = apiBase();
  if (!base) return { ok: false, skipped: true, reason: 'no-token' };
  if (input.media.length < 2 || input.media.length > 10) {
    return { ok: false, skipped: false, reason: 'media_count' };
  }

  const requestBody = JSON.stringify({
    chat_id: input.chatId,
    media: input.media,
    ...(input.replyToMessageId ? { reply_to_message_id: input.replyToMessageId } : {}),
  });

  try {
    let response = await fetch(`${base}/sendMediaGroup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody,
      cache: 'no-store',
    });

    if (response.status === 429) {
      const errBody = (await response.json().catch(() => null)) as {
        parameters?: { retry_after?: number };
      } | null;
      const retryAfterSec = Math.min(Math.max(errBody?.parameters?.retry_after ?? 1, 1), 10);
      await waitMs(retryAfterSec * 1000);
      response = await fetch(`${base}/sendMediaGroup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: requestBody,
        cache: 'no-store',
      });
    }

    if (!response.ok) {
      const errBody = (await response.json().catch(() => null)) as {
        description?: string;
      } | null;
      const description = errBody?.description ?? '';
      return {
        ok: false,
        skipped: false,
        reason: `http_${response.status}`,
        status: response.status,
        blocked: isBlockedTelegramError(response.status, description),
      };
    }

    const payload = (await response.json()) as {
      ok?: boolean;
      result?: Array<{ message_id?: number }>;
    };
    if (payload.ok === false) {
      return { ok: false, skipped: false, reason: 'api_error' };
    }
    const messageIds = (payload.result ?? [])
      .map((message) => message.message_id)
      .filter((id): id is number => typeof id === 'number');
    return {
      ok: true,
      messageIds,
      firstMessageId: messageIds[0] ?? null,
      skipped: false,
    };
  } catch {
    return { ok: false, skipped: false, reason: 'network' };
  }
};

export const answerCallbackQuery = async (
  callbackQueryId: string,
  text?: string,
): Promise<void> => {
  if (!env.TELEGRAM_SEND_ENABLED) return;
  const base = apiBase();
  if (!base) return;
  try {
    await fetch(`${base}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        ...(text ? { text } : {}),
      }),
      cache: 'no-store',
    });
  } catch {
    // Callback answers are best-effort; the webhook has already returned 200.
  }
};
