'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/layout/AppShell';
import { MessageLanguageSelector } from '@/components/settings/MessageLanguageSelector';
import { api } from '@/lib/api-client';
import { useAppStore, type TelegramLinkResponse, type TelegramLinkStatus } from '@/lib/store';
import type { Language } from '@/lib/taxonomy';

export const dynamic = 'force-dynamic';

export default function TelegramLinkPage() {
  const { language } = useAppStore();
  const [linkData, setLinkData] = useState<TelegramLinkResponse | null>(null);
  const [status, setStatus] = useState<TelegramLinkStatus['status']>('PENDING');
  const [secondsLeft, setSecondsLeft] = useState<number>(300);
  const [isCreating, setIsCreating] = useState(true);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [alreadyLinked, setAlreadyLinked] = useState(false);
  const [messageLanguage, setMessageLanguage] = useState<Language>(language);
  const [isSavingLanguage, setIsSavingLanguage] = useState(false);

  const createNewLink = useCallback(async () => {
    setIsCreating(true);
    setError(null);
    try {
      const prefs = await api.getPreferences().catch(() => null);
      if (prefs) setMessageLanguage(prefs.language);
      if (prefs?.telegram.linked) {
        setAlreadyLinked(true);
        setStatus('LINKED');
        setIsCreating(false);
        return;
      }
      setAlreadyLinked(false);
      setStatus('PENDING');
      setLinkData(null);
      const res = await api.createTelegramLink();
      setLinkData(res);
      setStatus('PENDING');
      const remaining = Math.max(0, Math.round((Date.parse(res.expiresAt) - Date.now()) / 1000));
      setSecondsLeft(remaining);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate Telegram link code.');
    } finally {
      setIsCreating(false);
    }
  }, []);

  useEffect(() => {
    createNewLink();
  }, [createNewLink]);

  // Countdown timer
  useEffect(() => {
    if (!linkData || status !== 'PENDING') return;
    const id = setInterval(() => {
      const remaining = Math.max(
        0,
        Math.round((Date.parse(linkData.expiresAt) - Date.now()) / 1000),
      );
      setSecondsLeft(remaining);
      if (remaining === 0) {
        setStatus('EXPIRED');
      }
    }, 1000);
    return () => clearInterval(id);
  }, [linkData, status]);

  // Poll status every 2 seconds for the token's full 5-minute lifetime.
  useEffect(() => {
    if (!linkData || status !== 'PENDING') return;
    let attempts = 0;
    const maxAttempts = 150; // 150 * 2s = 300s

    const id = setInterval(async () => {
      attempts += 1;
      if (attempts > maxAttempts) {
        clearInterval(id);
        return;
      }
      try {
        const res = await api.checkTelegramLink(linkData.token);
        setStatus(res.status);
        if (res.status === 'LINKED') {
          setAlreadyLinked(true);
          clearInterval(id);
        } else if (res.status === 'EXPIRED' || res.status === 'INVALID') {
          clearInterval(id);
        }
      } catch {
        // Retry on next tick
      }
    }, 2000);

    return () => clearInterval(id);
  }, [linkData, status]);

  const handleCopyCode = async () => {
    if (!linkData?.code || !navigator.clipboard) return;
    await navigator.clipboard.writeText(linkData.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleUnlink = async () => {
    try {
      await api.unlinkTelegram();
      setAlreadyLinked(false);
      setStatus('PENDING');
      setLinkData(null);
      await createNewLink();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlink Telegram.');
    }
  };

  const handleLanguageChange = async (nextLanguage: Language) => {
    if (nextLanguage === messageLanguage || isSavingLanguage) return;
    const previous = messageLanguage;
    setMessageLanguage(nextLanguage);
    setIsSavingLanguage(true);
    setError(null);
    try {
      const updated = await api.updatePreferences({ language: nextLanguage });
      setMessageLanguage(updated.language);
    } catch (err) {
      setMessageLanguage(previous);
      setError(
        err instanceof Error ? err.message : 'Unable to save the Telegram message language.',
      );
    } finally {
      setIsSavingLanguage(false);
    }
  };

  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
  const ss = String(secondsLeft % 60).padStart(2, '0');
  const spacedCode = linkData?.code ? linkData.code.split('').join(' ') : '— — — —';

  return (
    <AppShell activeNav="settings">
      <div className="max-w-[680px] mx-auto px-4 md:px-6 py-10 space-y-6">
        {/* Back Link */}
        <div className="flex items-center justify-between">
          <Link
            href="/settings"
            className="inline-flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#525650] hover:text-[#153e31] no-underline transition-colors"
          >
            <img src="/assets/figma/v2/s10-imgContainer.svg" alt="" width={12} height={12} />
            <span>BACK TO SETTINGS</span>
          </Link>
          <span className="font-mono text-[11px] text-[#7d8179]">SEC-ID: 941-CBE</span>
        </div>

        {/* Header */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="font-display text-[28px] font-semibold tracking-[-0.02em] text-[#181917]">
              Link Telegram
            </h1>
            <span className="font-tamil text-[16px] text-[#525650]">டெலிகிராமை இணை</span>
          </div>
          <p className="text-[14.5px] leading-[1.6] text-[#525650]">
            Connect Telegram for arrival alerts, geofence field dispatches, and nearby sourced
            record digests while operating in the Western Ghats perimeter.
          </p>
        </div>

        {/* Protocol System Badge */}
        <div className="bg-[#f2efe9] border border-[#e6e1d8] rounded-[10px] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <img src="/assets/figma/v2/s10-imgContainer1.svg" alt="" width={11} height={13} />
            <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[#525650]">
              ENCRYPTED SYNC PROTOCOL · REF: TLG-AUTH-44
            </span>
          </div>
          <span className="font-mono text-[10.5px] text-[#7d8179]">NODE: TN-W-04</span>
        </div>

        {error && (
          <div className="p-4 rounded-[10px] bg-[#fbe9e5] border border-[#f2c6bc] text-[#8e2c1b] text-[13px] flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={createNewLink}
              className="px-3 py-1.5 rounded-[8px] bg-[#8e2c1b] text-white font-mono text-[11px] uppercase cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        {/* Core Authorization Card */}
        <div className="bg-white rounded-[16px] border border-[#e6e1d8] atlas-shadow-card p-6 md:p-8 space-y-6">
          {alreadyLinked || status === 'LINKED' ? (
            <div className="bg-[#e1ede7] border border-[#b9d6c8] rounded-[12px] p-5 space-y-4">
              <div className="flex items-center gap-3">
                <span className="size-[10px] rounded-full bg-[#1d7a4c]" />
                <div>
                  <p className="text-[16px] font-semibold text-[#181917]">
                    Linked. At most 3 digests a day.
                  </p>
                  <p className="font-tamil text-[13px] text-[#525650]">
                    இணைக்கப்பட்டது. நாளொன்றுக்கு அதிகபட்சம் 3 அறிவிப்புகள்.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Link
                  href="/settings"
                  className="px-4 py-2.5 rounded-[10px] bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] text-[12.5px] font-semibold tracking-[0.02em] no-underline transition-colors"
                >
                  Configure Alert Settings
                </Link>
                <button
                  type="button"
                  onClick={handleUnlink}
                  className="px-4 py-2.5 rounded-[10px] bg-white border border-[#f2c6bc] text-[#8e2c1b] hover:bg-[#fbe9e5]/40 text-[12.5px] font-semibold cursor-pointer transition-colors"
                >
                  Unlink / இணைப்பை நீக்கு
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* 3 Numbered Instructions */}
              <div className="space-y-3">
                <div className="bg-[#f2efe9]/75 border border-[#e6e1d8] rounded-[12px] p-3.5 flex items-start gap-3.5">
                  <div className="size-[28px] rounded-full bg-[#e1ede7] border border-[#b9d6c8] text-[#153e31] font-semibold text-[13px] flex items-center justify-center shrink-0">
                    1
                  </div>
                  <div>
                    <p className="text-[15px] font-semibold text-[#181917]">
                      Open Telegram and press Start.
                    </p>
                    <p className="font-tamil text-[13px] text-[#525650]">
                      டெலிகிராமைத் திறந்து Start அழுத்துங்கள்.
                    </p>
                    {linkData && (
                      <p className="font-mono text-[11px] text-[#7d8179] mt-0.5">
                        Bot: @{linkData.botUsername}
                      </p>
                    )}
                  </div>
                </div>

                <div className="bg-[#f2efe9]/75 border border-[#e6e1d8] rounded-[12px] p-3.5 flex items-start gap-3.5">
                  <div className="size-[28px] rounded-full bg-[#e1ede7] border border-[#b9d6c8] text-[#153e31] font-semibold text-[13px] flex items-center justify-center shrink-0">
                    2
                  </div>
                  <div>
                    <p className="text-[15px] font-semibold text-[#181917]">
                      Enter this code in the chat.
                    </p>
                    <p className="font-tamil text-[13px] text-[#525650]">
                      இந்தக் குறியீட்டை அரட்டையில் உள்ளிடுங்கள்.
                    </p>
                    <p className="font-mono text-[11px] text-[#7d8179] mt-0.5">
                      Temporary single-session pairing token
                    </p>
                  </div>
                </div>

                <div className="bg-[#f2efe9]/75 border border-[#e6e1d8] rounded-[12px] p-3.5 flex items-start gap-3.5">
                  <div className="size-[28px] rounded-full bg-[#e1ede7] border border-[#b9d6c8] text-[#153e31] font-semibold text-[13px] flex items-center justify-center shrink-0">
                    3
                  </div>
                  <div>
                    <p className="text-[15px] font-semibold text-[#181917]">
                      Come back here. This page updates itself.
                    </p>
                    <p className="font-tamil text-[13px] text-[#525650]">
                      இங்கே திரும்பி வாருங்கள். இந்தப் பக்கம் தானாக புதுப்பிக்கும்.
                    </p>
                    <p className="font-mono text-[11px] text-[#7d8179] mt-0.5">
                      Automated webhook handshake active
                    </p>
                  </div>
                </div>
              </div>

              {/* 4-Character Code Box */}
              <div className="bg-[#f2efe9] rounded-[12px] p-5 flex flex-wrap items-center justify-between gap-4 border border-[#e6e1d8]">
                <div>
                  <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#525650] mb-1">
                    SYNC TOKEN
                  </p>
                  <p className="font-mono text-[28px] font-bold tracking-[0.18em] text-[#181917] tabular-nums">
                    {isCreating ? '…' : spacedCode}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCopyCode}
                  disabled={!linkData}
                  className="bg-white border border-[#e6e1d8] hover:border-[#153e31] rounded-[10px] px-4 py-2 font-mono text-[11px] font-semibold uppercase text-[#181917] cursor-pointer transition-colors"
                >
                  {copied ? 'COPIED ✓' : 'COPY'}
                </button>
              </div>

              {/* Open Telegram Deep Link Button */}
              {linkData && status === 'PENDING' ? (
                <a
                  href={linkData.deepLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full h-[48px] rounded-[10px] bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] font-semibold text-[14px] flex items-center justify-center gap-2 no-underline transition-all duration-200 atlas-ease atlas-shadow-sm"
                >
                  <span>Open Telegram</span>
                  <span>↗</span>
                </a>
              ) : (
                <button
                  type="button"
                  onClick={createNewLink}
                  disabled={isCreating}
                  className="w-full h-[48px] rounded-[10px] bg-[#153e31] hover:bg-[#0e2c22] disabled:opacity-60 disabled:cursor-wait text-[#faf8f4] font-semibold text-[13px] tracking-[0.02em] cursor-pointer transition-all duration-200 atlas-ease"
                >
                  {isCreating
                    ? language === 'ta'
                      ? 'குறியீடு உருவாக்கப்படுகிறது…'
                      : 'Generating code…'
                    : language === 'ta'
                      ? 'குறியீடு காலாவதியானது — புதிய குறியீடு பெறுக'
                      : 'Code expired. Get a new one.'}
                </button>
              )}

              {/* Countdown & Polling Status */}
              <div className="space-y-3 text-center">
                <p className="text-[12px] text-[#525650] font-mono tabular-nums">
                  {status === 'EXPIRED' || status === 'INVALID' ? (
                    <span className="text-[#8e2c1b]">Code expired. Get a new one.</span>
                  ) : (
                    <>
                      Expires in <strong>{mm}:{ss}</strong> ·{' '}
                      <span className="font-tamil">{mm}:{ss} இல் காலாவதியாகும்</span>
                    </>
                  )}
                </p>

                <div className="bg-[#f2efe9] border border-[#e6e1d8] rounded-[10px] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <div className="flex items-center gap-2">
                    <span className="size-[7px] rounded-full bg-[#1d7a4c] animate-pulse" />
                    <span className="text-[#181917]">Waiting for Telegram…</span>
                    <span className="font-tamil text-[#525650]">
                      டெலிகிராமிற்காக காத்திருக்கிறது…
                    </span>
                  </div>
                  <span className="font-mono text-[10px] text-[#7d8179]">POLL: 2000MS</span>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Telegram message language */}
        <MessageLanguageSelector
          value={messageLanguage}
          onChange={handleLanguageChange}
          saving={isSavingLanguage}
        />

        {/* Privacy Note */}
        <div className="bg-[#e1ede7]/70 border border-[#b9d6c8] rounded-[12px] p-4 flex items-start gap-3 text-[13px] text-[#181917]">
          <img src="/assets/figma/v2/s10-imgContainer5.svg" alt="" width={16} height={16} className="mt-0.5 shrink-0" />
          <p className="leading-[1.55]">
            <strong>Privacy Note:</strong> <code className="font-mono text-[12px]">chat_id</code>{' '}
            is never exposed to the client. Token expires after 5 minutes or 3 failed attempts. No
            user coordinates are permanently stored in the Telegram gateway logs.
          </p>
        </div>

        {/* Existing Connections */}
        <div className="bg-[#f2efe9] border border-[#e6e1d8] rounded-[12px] p-4 flex flex-wrap items-center justify-between gap-3 font-mono text-[12px]">
          <div className="space-y-1">
            <p className="text-[10px] uppercase text-[#525650]">EXISTING CONNECTIONS</p>
            <p className="text-[#181917]">
              Linked device: {alreadyLinked ? 'Active' : 'None (Waiting)'}
            </p>
          </div>
          {alreadyLinked ? (
            <button
              type="button"
              onClick={handleUnlink}
              className="text-[#8e2c1b] font-semibold uppercase cursor-pointer hover:underline"
            >
              UNLINK / இணைப்பை நீக்கு
            </button>
          ) : (
            <span className="text-[#7d8179] uppercase">STATUS: DETACHED</span>
          )}
        </div>
      </div>
    </AppShell>
  );
}
