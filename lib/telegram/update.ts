export type TelegramChat = {
  id: number | string;
  type?: string;
};

export type TelegramMessage = {
  message_id: number;
  date?: number;
  chat: TelegramChat;
  from?: {
    id: number;
    is_bot?: boolean;
    first_name?: string;
    language_code?: string;
  };
  text?: string;
  location?: { latitude: number; longitude: number; live_period?: number };
};

export type TelegramCallbackQuery = {
  id: string;
  from: { id: number };
  data?: string;
  message?: { chat: TelegramChat; message_id?: number };
};

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};

export const updateKind = (update: TelegramUpdate): string => {
  if (update.callback_query) return 'callback';
  const message = update.message ?? update.edited_message;
  if (!message) return 'other';
  if (message.location) return 'location';
  if (message.text?.startsWith('/')) return 'command';
  if (message.text) return 'message';
  return 'other';
};

export const chatIdOf = (update: TelegramUpdate): string | null => {
  const message = update.message ?? update.edited_message;
  const chat = message?.chat ?? update.callback_query?.message?.chat;
  if (!chat) return null;
  return String(chat.id);
};

export const isPrivateChat = (update: TelegramUpdate): boolean => {
  const message = update.message ?? update.edited_message;
  const chat = message?.chat ?? update.callback_query?.message?.chat;
  return chat?.type === undefined || chat.type === 'private';
};

export const isTelegramUpdate = (value: unknown): value is TelegramUpdate => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { update_id?: unknown };
  return typeof candidate.update_id === 'number' && Number.isSafeInteger(candidate.update_id);
};
