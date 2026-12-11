'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/layout/AppShell';
import { AnalyticsSettings } from '@/components/settings/AnalyticsSettings';
import { MessageLanguageSelector } from '@/components/settings/MessageLanguageSelector';
import { api } from '@/lib/api-client';
import { useAppStore, type LocationSessionDto, type MetaInstagramOAuthInfo, type PreferenceDto } from '@/lib/store';

const RADIUS_OPTIONS = [5000, 10000, 15000, 25000] as const;

export function AlertsSettingsClient() {
  const { language, liveLocationEnabled, setLiveLocationEnabled, setLiveUserLocation } = useAppStore();
  const [prefs, setPrefs] = useState<PreferenceDto | null>(null);
  const [liveSession, setLiveSession] = useState<LocationSessionDto | null>(null);
  const [igOAuth, setIgOAuth] = useState<MetaInstagramOAuthInfo | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isTogglingLive, setIsTogglingLive] = useState(false);
  const [liveNote, setLiveNote] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.getPreferences(),
      api.locationStatus().catch(() => null),
      api.getInstagramOAuthInfo().catch(() => null),
    ])
      .then(([res, locStatus, oauthInfo]) => {
        if (cancelled) return;
        setPrefs(res);
        if (oauthInfo) setIgOAuth(oauthInfo);
        if (locStatus) {
          setLiveSession(locStatus.session);
          if (!locStatus.active && locStatus.session?.source !== 'TELEGRAM_LIVE') {
            setLiveLocationEnabled(false);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : 'Unable to load alert preferences.');
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [setLiveLocationEnabled]);

  const applyPatch = async (
    patch: Parameters<typeof api.updatePreferences>[0],
  ) => {
    if (!prefs) return;
    const prev = prefs;
    setErrorMsg(null);
    setPrefs({ ...prefs, ...patch });
    setIsSaving(true);
    try {
      const updated = await api.updatePreferences(patch);
      setPrefs(updated);
    } catch (err) {
      setPrefs(prev); // Rollback on error
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save changes.');
    } finally {
      setIsSaving(false);
    }
  };

  const handlePauseToggle = () => {
    if (!prefs) return;
    const isCurrentlyPaused =
      Boolean(prefs.pausedUntil) && Date.parse(prefs.pausedUntil!) > Date.now();
    const nextPausedUntil = isCurrentlyPaused
      ? null
      : new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    applyPatch({ pausedUntil: nextPausedUntil });
  };

  const handleUnlink = async () => {
    if (!prefs) return;
    setErrorMsg(null);
    try {
      await api.unlinkTelegram();
      await api.stopLocation(liveSession?.id).catch(() => {});
      setLiveLocationEnabled(false);
      setLiveSession(null);
      const refreshed = await api.getPreferences();
      setPrefs(refreshed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to unlink Telegram.');
    }
  };

  const isLiveActive = liveLocationEnabled || liveSession?.status === 'ACTIVE';

  const handleToggleLiveLocation = async () => {
    setErrorMsg(null);
    setLiveNote(null);
    setIsTogglingLive(true);

    try {
      if (isLiveActive) {
        await api.stopLocation(liveSession?.id);
        setLiveLocationEnabled(false);
        setLiveUserLocation(null);
        setLiveSession(null);
        setLiveNote('Live location sharing stopped.');
        return;
      }

      if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
        setErrorMsg('Browser geolocation is unavailable on this device.');
        return;
      }

      const started = await api.startLocation({ source: 'PWA' });
      setLiveSession(started.session);
      setLiveLocationEnabled(true);

      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          setLiveUserLocation({
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
          });
          try {
            const res = await api.updateLocation({
              lat: pos.coords.latitude,
              lon: pos.coords.longitude,
              accuracy: pos.coords.accuracy,
              sessionId: started.session.id,
            });
            setLiveSession(res.session);
            if (res.telegram.sent) {
              setLiveNote('Initial location evaluated and digest sent via @travelseekbot.');
            } else {
              setLiveNote(
                `Live location active (${pos.coords.latitude.toFixed(4)}°, ${pos.coords.longitude.toFixed(4)}°).`,
              );
            }
          } catch {
            setLiveNote('Live location active on map.');
          }
        },
        () => {
          setLiveNote('Live session started. Open the map to continue sharing your position.');
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 },
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update live location status.');
    } finally {
      setIsTogglingLive(false);
    }
  };

  const linked = Boolean(prefs?.telegram.linked);
  const isPaused = Boolean(prefs?.pausedUntil) && Date.parse(prefs!.pausedUntil!) > Date.now();
  const sentToday = prefs?.budget.sentToday ?? 0;
  const dailyLimit = prefs?.budget.dailyLimit ?? 3;

  return (
    <AppShell activeNav="settings">
      <div className="max-w-[720px] mx-auto px-4 md:px-8 py-8 space-y-8">
        {/* Header Navigation & Title Block */}
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-[#525650]">
            <img src="/assets/figma/v2/s15-imgContainer.svg" alt="" width={15} height={11} />
            <span>SETTINGS</span>
          </div>
          <div className="flex flex-wrap items-baseline gap-2.5">
            <h1 className="font-display text-[28px] font-semibold tracking-[-0.02em] text-[#181917]">Alerts</h1>
            <span className="font-tamil text-[20px] text-[#525650]">/ அறிவிப்புகள்</span>
          </div>
          <p className="text-[14.5px] text-[#525650]">
            Configure telegram dispatch radius, quiet hours, and daily rate caps.
          </p>
        </div>

        {errorMsg && (
          <div className="p-3.5 rounded-[10px] bg-[#fbe9e5] border border-[#f2c6bc] text-[#8e2c1b] text-[13px]">
            {errorMsg}
          </div>
        )}

        {/* Link Status Card */}
        <div
          className={`rounded-[14px] border px-6 py-4.5 flex flex-wrap items-center justify-between gap-4 atlas-shadow-sm ${
            linked
              ? 'bg-[#e1ede7] border-[#b9d6c8]'
              : 'bg-[#f2efe9] border-[#e6e1d8]'
          }`}
        >
          <div className="flex items-center gap-4">
            <div className="relative flex items-center justify-center">
              <span
                className={`size-[10px] rounded-full ${linked ? 'bg-[#1d7a4c]' : 'bg-[#7d8179]'}`}
              />
            </div>
            <div>
              <p className="text-[16px] font-semibold text-[#181917]">
                {isLoading
                  ? 'Checking link status…'
                  : linked
                    ? 'Telegram linked'
                    : 'Not linked'}
              </p>
              <p className="font-mono text-[12px] text-[#525650]">
                {linked
                  ? 'Device active · Synced via @travelseekbot'
                  : 'Link @travelseekbot to set alerts and receive arrival digests'}
              </p>
            </div>
          </div>
          <Link
            href="/settings/telegram"
            className="h-[42px] px-5 rounded-[10px] bg-white border border-[#cfc9bd] text-[#181917] text-[12px] font-semibold uppercase tracking-[0.03em] inline-flex items-center justify-center no-underline hover:bg-[#faf8f4] transition-colors"
          >
            {linked ? 'MANAGE LINK' : 'LINK TELEGRAM'}
          </Link>
        </div>

        {/* Telegram message language */}
        <MessageLanguageSelector
          value={prefs?.language ?? language}
          onChange={(nextLanguage) => applyPatch({ language: nextLanguage })}
          disabled={isLoading || !prefs}
          saving={isSaving}
        />

        {/* Plan / Safety Pass */}
        <div className="rounded-[14px] border border-[#e6e1d8] bg-white px-6 py-4.5 flex flex-wrap items-center justify-between gap-4 atlas-shadow-sm">
          <div>
            <p className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-[#7d8179]">
              PLAN
            </p>
            <p className="text-[15px] font-semibold text-[#181917] mt-0.5">
              {prefs?.planTier === 'PRO'
                ? 'Safety Pass active'
                : 'Free · immediate danger alerts included'}
            </p>
            <p className="text-[12.5px] text-[#525650] mt-0.5">
              {prefs?.planTier === 'PRO'
                ? 'Multilingual video briefings and every advisory inside your radius.'
                : 'Upgrade for 10–25 km advisories, multilingual video, and wider monitoring.'}
            </p>
          </div>
          <Link
            href="/plans"
            className={`h-[42px] px-5 rounded-[10px] text-[12px] font-semibold uppercase tracking-[0.03em] inline-flex items-center justify-center no-underline transition-colors ${
              prefs?.planTier === 'PRO'
                ? 'bg-[#e1ede7] text-[#153e31] border border-[#b9d6c8] hover:bg-[#d5e7de]'
                : 'bg-[#153e31] text-[#faf8f4] hover:bg-[#0e2c22]'
            }`}
          >
            {prefs?.planTier === 'PRO' ? 'VIEW SAFETY PASS' : 'UPGRADE · SAFETY PASS'}
          </Link>
        </div>

        {/* Main Settings Form Sheet */}
        <div className="bg-white border border-[#e6e1d8] rounded-[16px] atlas-shadow-card p-6 md:p-8 space-y-8">
          {/* 1. Notification Switch */}
          <div className="pb-6 border-b border-[#e6e1d8] flex items-center justify-between gap-4">
            <div>
              <h2 className="text-[16px] font-semibold text-[#181917]">
                Field Arrival Notifications
              </h2>
              <p className="font-tamil text-[13px] text-[#525650] mt-0.5">
                கள வருகை அறிவிப்புகள்
              </p>
              {!linked && !isLoading && (
                <p className="text-[12px] text-[#8e2c1b] mt-1">
                  Link Telegram to enable field arrival alerts.
                </p>
              )}
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={Boolean(prefs?.notificationsEnabled)}
              disabled={!linked || isLoading}
              onClick={() => applyPatch({ notificationsEnabled: !prefs?.notificationsEnabled })}
              className={`w-[48px] h-[26px] rounded-full relative transition-colors duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                prefs?.notificationsEnabled ? 'bg-[#153e31]' : 'bg-[#cfc9bd]'
              }`}
            >
              <span
                className={`size-[20px] rounded-full bg-[#faf8f4] shadow absolute top-[3px] transition-all duration-200 ${
                  prefs?.notificationsEnabled ? 'left-[25px]' : 'left-[3px]'
                }`}
              />
            </button>
          </div>

          {/* 1b. Arrival & Search Notification Toggles */}
          <div className="pb-6 border-b border-[#e6e1d8] space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="text-[16px] font-semibold text-[#181917]">
                  Place Arrival Alerts
                </h2>
                <p className="font-tamil text-[13px] text-[#525650] mt-0.5">
                  இடம் வந்து இருப்பு அறிவிப்புகள்
                </p>
                <p className="text-[12px] text-[#525650] mt-1">
                  {language === 'en'
                    ? 'Notify when you arrive near a published place (within 500m).'
                    : 'வெளியிடப்பட்ட இடத்திற்கு அருகில் வந்ததும் அறிவிக்கவும் (500m உள்).'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={prefs?.notifyOnArrival ?? true}
                disabled={!linked || !prefs?.notificationsEnabled || isLoading}
                onClick={() => applyPatch({ notifyOnArrival: !(prefs?.notifyOnArrival ?? true) })}
                className={`w-[48px] h-[26px] rounded-full relative transition-colors duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                  prefs?.notifyOnArrival ?? true ? 'bg-[#153e31]' : 'bg-[#cfc9bd]'
                }`}
              >
                <span
                  className={`size-[20px] rounded-full bg-[#faf8f4] shadow absolute top-[3px] transition-all duration-200 ${
                    prefs?.notifyOnArrival ?? true ? 'left-[25px]' : 'left-[3px]'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="text-[16px] font-semibold text-[#181917]">
                  Search Result Alerts
                </h2>
                <p className="font-tamil text-[13px] text-[#525650] mt-0.5">
                  தேடல் முடிவு அறிவிப்புகள்
                </p>
                <p className="text-[12px] text-[#525650] mt-1">
                  {language === 'en'
                    ? 'Send a digest when you search for places (max 1 per 30 min).'
                    : 'இடங்களை தேடும்போது ஒரு சுருக்கம் அனுப்பவும் (30 நிமிடங்களுக்கு அதிகபட்சம் 1).'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={prefs?.notifyOnSearch ?? true}
                disabled={!linked || !prefs?.notificationsEnabled || isLoading}
                onClick={() => applyPatch({ notifyOnSearch: !(prefs?.notifyOnSearch ?? true) })}
                className={`w-[48px] h-[26px] rounded-full relative transition-colors duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                  prefs?.notifyOnSearch ?? true ? 'bg-[#153e31]' : 'bg-[#cfc9bd]'
                }`}
              >
                <span
                  className={`size-[20px] rounded-full bg-[#faf8f4] shadow absolute top-[3px] transition-all duration-200 ${
                    prefs?.notifyOnSearch ?? true ? 'left-[25px]' : 'left-[3px]'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* 1c. Foreground & Telegram Live Location */}
          <div className="pb-6 border-b border-[#e6e1d8] flex items-start justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-[16px] font-semibold text-[#181917]">
                Live Location Sharing
              </h2>
              <p className="text-[13.5px] text-[#525650] leading-[1.55]">
                {isLiveActive
                  ? liveSession?.source === 'TELEGRAM_LIVE'
                    ? 'Active via Telegram Live Location in @travelseekbot.'
                    : 'Active while Wild Atlas is open — automatically triggers @travelseekbot arrival digests as you move.'
                  : 'Evaluate nearby places continuously while browsing and trigger @travelseekbot alerts within your budget.'}
              </p>
              <p className="font-mono text-[11px] text-[#7d8179]">
                Background tip: In @travelseekbot chat, tap Attach → Location → Share Live Location.
              </p>
              {liveNote && <p className="text-[12px] text-[#153e31] font-medium">{liveNote}</p>}
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={isLiveActive}
              disabled={isLoading || isTogglingLive}
              onClick={handleToggleLiveLocation}
              className={`w-[48px] h-[26px] shrink-0 rounded-full relative transition-colors duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                isLiveActive ? 'bg-[#153e31]' : 'bg-[#cfc9bd]'
              }`}
            >
              <span
                className={`size-[20px] rounded-full bg-[#faf8f4] shadow absolute top-[3px] transition-all duration-200 ${
                  isLiveActive ? 'left-[25px]' : 'left-[3px]'
                }`}
              />
            </button>
          </div>

          {/* 1d. Independent Safety Alerts */}
          <div className="pb-6 border-b border-[#e6e1d8] space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-[16px] font-semibold text-[#181917]">
                  Safety Alerts &amp; Monitoring
                </h2>
                <p className="font-tamil text-[13px] text-[#525650] mt-0.5">
                  பாதுகாப்பு எச்சரிக்கைகள் &amp; கண்காணிப்பு
                </p>
                <p className="text-[12px] text-[#525650] mt-1">
                  {language === 'en'
                    ? 'Landslides, floods, road closures and weather. RED is always sent; it is never blocked by quiet hours or pause.'
                    : 'நிலச்சரிவு, வெள்ளம், சாலை மூடல் மற்றும் வானிலை. RED எப்போதும் அனுப்பப்படும்; அமைதி நேரம் அல்லது இடைநிறுத்தம் அதைத் தடுக்காது.'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={prefs?.safetyAlertsEnabled ?? true}
                disabled={isLoading}
                onClick={() =>
                  applyPatch({ safetyAlertsEnabled: !(prefs?.safetyAlertsEnabled ?? true) })
                }
                className={`w-[48px] h-[26px] shrink-0 rounded-full relative transition-colors duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                  prefs?.safetyAlertsEnabled ?? true ? 'bg-[#153e31]' : 'bg-[#cfc9bd]'
                }`}
              >
                <span
                  className={`size-[20px] rounded-full bg-[#faf8f4] shadow absolute top-[3px] transition-all duration-200 ${
                    prefs?.safetyAlertsEnabled ?? true ? 'left-[25px]' : 'left-[3px]'
                  }`}
                />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex items-baseline gap-2">
                <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-[#181917]">
                  SAFETY RADIUS
                </span>
                <span className="font-tamil text-[13px] text-[#525650]">/ பாதுகாப்பு சுற்றளவு</span>
              </div>
              <div className="grid grid-cols-4 bg-[#f2efe9] border border-[#e6e1d8] rounded-[10px] p-1 gap-1">
                {RADIUS_OPTIONS.map((radiusM) => {
                  const selected = (prefs?.safetyRadiusM ?? 15000) === radiusM;
                  return (
                    <button
                      key={radiusM}
                      type="button"
                      disabled={isLoading}
                      onClick={() => applyPatch({ safetyRadiusM: radiusM })}
                      className={`h-[38px] rounded-[8px] font-mono text-[12px] font-semibold transition-all duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        selected
                          ? 'bg-[#153e31] text-[#faf8f4] atlas-shadow-sm'
                          : 'text-[#525650] hover:text-[#181917]'
                      }`}
                    >
                      {radiusM / 1000} km
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-[#181917]">
                  VIDEO LANGUAGE
                </span>
                <span className="font-tamil text-[13px] text-[#525650]">/ வீடியோ மொழி</span>
                {prefs?.planTier !== 'PRO' && (
                  <Link href="/plans" className="font-mono text-[10.5px] text-[#8e2c1b] no-underline hover:underline">
                    SAFETY PASS
                  </Link>
                )}
              </div>
              <div className="grid grid-cols-4 bg-[#f2efe9] border border-[#e6e1d8] rounded-[10px] p-1 gap-1">
                {(['auto', 'ta', 'en', 'hi'] as const).map((choice) => {
                  const selected = (prefs?.safetyVideoLanguage ?? 'auto') === choice;
                  const label =
                    choice === 'auto' ? 'AUTO' : choice === 'ta' ? 'தமிழ்' : choice === 'en' ? 'EN' : 'हिन्दी';
                  return (
                    <button
                      key={choice}
                      type="button"
                      disabled={isLoading}
                      onClick={() => applyPatch({ safetyVideoLanguage: choice })}
                      className={`h-[38px] rounded-[8px] text-[12px] font-semibold transition-all duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        selected
                          ? 'bg-[#153e31] text-[#faf8f4] atlas-shadow-sm'
                          : 'text-[#525650] hover:text-[#181917]'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <p className="font-mono text-[11px] text-[#7d8179]">
                Auto follows the app language. Video playback is a Safety Pass feature.
              </p>
            </div>
          </div>

          {/* 2. Radius Segmented Control (5 / 10 / 15 / 25 km) */}
          <div className="space-y-2.5">
            <div className="flex items-baseline gap-2">
              <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-[#181917]">
                RADIUS
              </span>
              <span className="font-tamil text-[13px] text-[#525650]">/ சுற்றளவு</span>
            </div>
            <div className="grid grid-cols-4 bg-[#f2efe9] border border-[#e6e1d8] rounded-[10px] p-1 gap-1">
              {RADIUS_OPTIONS.map((radiusM) => {
                const selected = prefs?.radiusM === radiusM;
                return (
                  <button
                    key={radiusM}
                    type="button"
                    disabled={!linked || isLoading}
                    onClick={() => applyPatch({ radiusM })}
                    className={`h-[38px] rounded-[8px] font-mono text-[12px] font-semibold transition-all duration-200 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                      selected
                        ? 'bg-[#153e31] text-[#faf8f4] atlas-shadow-sm'
                        : 'text-[#525650] hover:text-[#181917]'
                    }`}
                  >
                    {radiusM / 1000} km
                  </button>
                );
              })}
            </div>
            <p className="font-mono text-[11px] text-[#7d8179]">
              Dispatches trigger when entering a published corridor radius.
            </p>
          </div>

          {/* 3. Quiet Hours */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-baseline gap-2">
                <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-[#181917]">
                  QUIET HOURS
                </span>
                <span className="font-tamil text-[13px] text-[#525650]">/ அமைதி நேரம்</span>
              </div>
              <span className="px-2.5 py-0.5 bg-[#eae6de] rounded-full font-mono text-[10px] text-[#525650]">
                Overnight
              </span>
            </div>

            <div className="flex items-center gap-3">
              <input
                type="time"
                disabled={!linked || isLoading}
                value={prefs?.quietStart ?? '22:00'}
                onChange={(e) => applyPatch({ quietStart: e.target.value || null })}
                aria-label="Quiet hours start"
                className="flex-1 h-[44px] bg-[#f2efe9] border border-[#e6e1d8] rounded-[10px] px-3.5 font-mono text-[14px] text-[#181917] disabled:opacity-45"
              />
              <span className="text-[#525650] font-mono">–</span>
              <input
                type="time"
                disabled={!linked || isLoading}
                value={prefs?.quietEnd ?? '07:00'}
                onChange={(e) => applyPatch({ quietEnd: e.target.value || null })}
                aria-label="Quiet hours end"
                className="flex-1 h-[44px] bg-[#f2efe9] border border-[#e6e1d8] rounded-[10px] px-3.5 font-mono text-[14px] text-[#181917] disabled:opacity-45"
              />
            </div>
            <p className="font-mono text-[11px] text-[#7d8179]">
              No digests sent between these hours regardless of transit.
            </p>
          </div>

          {/* 4. Pause 24h */}
          <div className="pt-4 border-t border-[#e6e1d8] flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-baseline gap-2">
              <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-[#181917]">
                PAUSE
              </span>
              <span className="font-tamil text-[13px] text-[#525650]">/ இடைநிறுத்தம்</span>
            </div>
            <button
              type="button"
              disabled={!linked || isLoading}
              onClick={handlePauseToggle}
              className={`h-[42px] px-5 rounded-[10px] border text-[12px] font-semibold tracking-[0.02em] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors ${
                isPaused
                  ? 'bg-[#153e31] border-[#153e31] text-[#faf8f4]'
                  : 'bg-[#f2efe9] border-[#cfc9bd] text-[#181917] hover:bg-[#eae6de]'
              }`}
            >
              {isPaused
                ? language === 'ta'
                  ? 'இப்போது தொடங்கு'
                  : 'Resume Now'
                : 'Pause for 24 hours / 24 மணி நேரம் இடைநிறுத்து'}
            </button>
          </div>

          {/* 5. Today's Budget */}
          <div className="bg-[#f2efe9] rounded-[12px] p-4 space-y-2.5 border border-[#e6e1d8]">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
              <span className="font-semibold text-[#181917]">
                Today&apos;s budget{' '}
                <span className="font-tamil font-normal text-[#525650]">/ இன்றைய ஒதுக்கீடு</span>
              </span>
              <span className="font-mono text-[#41453f] tabular-nums">
                {sentToday} of {dailyLimit} digests sent{' '}
                <span className="font-tamil">/ {dailyLimit} இல் {sentToday} அனுப்பப்பட்டது</span>
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className={`h-[5px] rounded-full ${
                    idx < sentToday ? 'bg-[#153e31]' : 'bg-[#d5cfc4]'
                  }`}
                />
              ))}
            </div>
          </div>

          {/* 6. Digest Policy & Privacy */}
          <div className="space-y-3">
            <div className="bg-[#eae6de]/70 border border-[#e6e1d8] rounded-[12px] p-4 flex items-start gap-3">
              <img src="/assets/figma/v2/s15-imgMargin.svg" alt="" width={14} height={18} className="mt-0.5 shrink-0" />
              <div className="text-[13px]">
                <p className="font-semibold text-[#181917]">Batch Rate Protection</p>
                <p className="text-[#41453f] mt-0.5 leading-[1.55]">
                  One message with up to 3 places. Never three separate messages. Max 3 digests per
                  24-hour cycle.
                </p>
              </div>
            </div>

            <div className="bg-[#f2efe9] border border-[#e6e1d8] rounded-[12px] p-4 space-y-1.5">
              <div className="flex items-center gap-2 font-mono text-[10.5px] font-semibold uppercase text-[#153e31]">
                <img src="/assets/figma/v2/s15-imgContainer1.svg" alt="" width={11} height={13} />
                <span>PRIVACY PROTOCOL: SECURE BAND HASHING</span>
              </div>
              <p className="font-mono text-[12px] text-[#525650]">
                No coordinates stored. Distance is saved as a band only (0-5, 5-10, 10-15, 15-25 km).
              </p>
              <p className="font-tamil text-[12px] text-[#525650]">
                இருப்பிட ஒருங்கிணைப்புகள் சேமிக்கப்படவில்லை. தோராய சுற்றளவு மட்டுமே பயன்படுத்தப்படுகிறது.
              </p>
            </div>
          </div>

          {/* Footer: Unlink */}
          <div className="pt-4 border-t border-[#e6e1d8] flex flex-wrap items-center justify-between gap-3 font-mono text-[11px]">
            <span className="text-[#525650]">
              {isSaving ? 'SAVING PREFERENCES…' : 'DEVICE PREFERENCES SYNCED'}
            </span>
            {linked && (
              <button
                type="button"
                onClick={handleUnlink}
                className="text-[#8e2c1b] font-semibold uppercase cursor-pointer hover:underline flex items-center gap-1.5"
              >
                <img src="/assets/figma/v2/s15-imgContainer2.svg" alt="" width={14} height={14} />
                <span>UNLINK TELEGRAM / இணைப்பை நீக்கு</span>
              </button>
            )}
          </div>
        </div>

        <AnalyticsSettings />

        {/* Social Media & Instagram OAuth (Deploy-ready Meta Business Login) */}
        <div className="bg-white border border-[#e6e1d8] rounded-[16px] atlas-shadow-sm p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-[17px] font-semibold text-[#181917]">
                Social Discovery &amp; Instagram Graph OAuth
              </h2>
              <p className="text-[13px] text-[#525650] mt-0.5">
                Google Places (New) and YouTube recommend right now; connect Instagram Business Login after deploying to {igOAuth?.redirectUri ?? 'https://urimaiguide-ten.vercel.app/'}.
              </p>
            </div>
            {igOAuth && (
              <a
                href={igOAuth.authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-[42px] px-4 rounded-[10px] bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] text-[12px] font-semibold inline-flex items-center justify-center no-underline shrink-0 transition-colors"
              >
                {igOAuth.hasInstagramToken ? 'Reconnect Instagram' : 'Connect Instagram (Meta OAuth)'}
              </a>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 font-mono text-[11px]">
            <div className="p-3.5 rounded-[10px] bg-[#f2efe9] border border-[#e6e1d8]">
              <p className="text-[#525650]">GOOGLE PLACES (NEW)</p>
              <p className="text-[#153e31] font-semibold mt-0.5">ACTIVE</p>
            </div>
            <div className="p-3.5 rounded-[10px] bg-[#f2efe9] border border-[#e6e1d8]">
              <p className="text-[#525650]">YOUTUBE RECOMMENDATIONS</p>
              <p className="text-[#153e31] font-semibold mt-0.5">ACTIVE</p>
            </div>
            <div className="p-3.5 rounded-[10px] bg-[#f2efe9] border border-[#e6e1d8]">
              <p className="text-[#525650]">INSTAGRAM OAUTH</p>
              <p className="text-[#181917] font-semibold mt-0.5">
                {igOAuth?.hasInstagramToken ? 'CONNECTED' : 'DEPLOY TO AUTHORIZE'}
              </p>
            </div>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
