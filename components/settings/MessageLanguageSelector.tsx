'use client';

import type { Language } from '@/lib/taxonomy';

type MessageLanguageSelectorProps = {
  value: Language;
  onChange: (language: Language) => void;
  disabled?: boolean;
  saving?: boolean;
};

const OPTIONS: Array<{ value: Language; label: string; hint: string }> = [
  { value: 'en', label: 'English', hint: 'EN' },
  { value: 'ta', label: 'தமிழ்', hint: 'த' },
];

export function MessageLanguageSelector({
  value,
  onChange,
  disabled = false,
  saving = false,
}: MessageLanguageSelectorProps) {
  const isBusy = disabled || saving;

  return (
    <section
      aria-labelledby="telegram-message-language"
      className="rounded-[14px] border border-[#e6e1d8] bg-white p-5 md:p-6 atlas-shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-5">
        <div className="min-w-0 max-w-[470px]">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2
              id="telegram-message-language"
              className="text-[16px] font-semibold text-[#181917]"
            >
              Telegram message language
            </h2>
            <span className="font-tamil text-[13px] text-[#525650]">
              / டெலிகிராம் செய்தி மொழி
            </span>
          </div>
          <p className="mt-1 text-[13px] leading-[1.55] text-[#525650]">
            Choose English or Tamil for digests, arrival cards, safety alerts, and bot
            replies. The website language is separate; use EN / த in the header. You can
            also send <code className="font-mono text-[12px]">/language</code> in the bot.
          </p>
          <p className="mt-1 font-tamil text-[12.5px] leading-[1.55] text-[#525650]">
            சுருக்கங்கள், வருகை அறிவிப்புகள், பாதுகாப்பு எச்சரிக்கைகள் மற்றும் போட்
            பதில்களுக்கு ஆங்கிலம் அல்லது தமிழைத் தேர்ந்தெடுக்கவும். இணையதள மொழி
            தனியானது; மேலே உள்ள EN / த மூலம் மாற்றலாம். போட்டில்{' '}
            <span className="font-mono text-[11.5px]">/language</span> அனுப்பியும்
            மாற்றலாம்.
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label="Telegram message language"
          aria-busy={saving}
          className="grid w-full shrink-0 grid-cols-2 gap-1 rounded-[10px] border border-[#e6e1d8] bg-[#f2efe9] p-1 sm:w-[240px]"
        >
          {OPTIONS.map((option) => {
            const selected = value === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={`${option.label} (${option.hint})`}
                disabled={isBusy}
                onClick={() => onChange(option.value)}
                className={`h-[40px] rounded-[8px] text-[12.5px] font-semibold transition-all duration-200 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                  option.value === 'ta' ? 'font-tamil' : ''
                } ${
                  selected
                    ? 'bg-[#153e31] text-[#faf8f4] atlas-shadow-sm'
                    : 'text-[#525650] hover:text-[#181917]'
                }`}
              >
                {selected ? `✓ ${option.label}` : option.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#e6e1d8] pt-3 font-mono text-[10.5px] uppercase tracking-[0.04em]">
        <span className="text-[#525650]">
          Current: {value === 'en' ? 'English' : 'தமிழ்'}
        </span>
        <span className={saving ? 'text-[#8e5a1b]' : 'text-[#7d8179]'}>
          {saving ? 'Saving…' : 'Used for Telegram messages'}
        </span>
      </div>
    </section>
  );
}
