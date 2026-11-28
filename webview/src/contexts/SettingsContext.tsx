import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { postMessage, isVsCode } from '../vscode';
import type { ArgusSettings } from '../types';

const DEFAULTS: ArgusSettings = {
  claudeVpnMode: 'normal',
  codexVpnMode: 'normal',
  verboseTools: false,
  showTimer: true,
  showOutput: false,
  showLogs: true,
  showLogTime: true,
  showLogType: true,
  soundOnComplete: true,
  notifyOnComplete: true,
  watchdogEnabled: true,
  watchdogTimeout: 120,
  watchdogAutoRetries: 3,
  watchdogRetryDelay: 5,
  watchdogDelayFactor: 2,
  errorRetryMaxRetries: 5,
  errorRetryDelay: 10,
  errorRetryPatterns: 'Selected model is at capacity',
  cliIdleTimeoutSec: 0,
  connectionIdleTimeoutSec: 0,
  allowNetworkAccess: true,
  allowedOrigins: '',
  daemonPort: 3017,
  daemonIdleMs: 10 * 60 * 1000,
};

interface SettingsContextValue extends ArgusSettings {
  update: (patch: Partial<ArgusSettings>) => void;
  setVerboseTools: (v: boolean) => void;
  setShowTimer: (v: boolean) => void;
  setShowOutput: (v: boolean) => void;
  setShowLogs: (v: boolean) => void;
  setShowLogTime: (v: boolean) => void;
  setShowLogType: (v: boolean) => void;
  setSoundOnComplete: (v: boolean) => void;
  setNotifyOnComplete: (v: boolean) => void;
  setWatchdogEnabled: (v: boolean) => void;
  setWatchdogTimeout: (v: number) => void;
  setWatchdogAutoRetries: (v: number) => void;
  setWatchdogRetryDelay: (v: number) => void;
  setWatchdogDelayFactor: (v: number) => void;
  setErrorRetryMaxRetries: (v: number) => void;
  setErrorRetryDelay: (v: number) => void;
  setErrorRetryPatterns: (v: string) => void;
  setCliIdleTimeoutSec: (v: number) => void;
  setConnectionIdleTimeoutSec: (v: number) => void;
  setAllowNetworkAccess: (v: boolean) => void;
  setAllowedOrigins: (v: string) => void;
  setDaemonPort: (v: number) => void;
  setDaemonIdleMs: (v: number) => void;
}

const SettingsContext = createContext<SettingsContextValue>({
  ...DEFAULTS,
  update: () => {},
  setVerboseTools: () => {},
  setShowTimer: () => {},
  setShowOutput: () => {},
  setShowLogs: () => {},
  setShowLogTime: () => {},
  setShowLogType: () => {},
  setSoundOnComplete: () => {},
  setNotifyOnComplete: () => {},
  setWatchdogEnabled: () => {},
  setWatchdogTimeout: () => {},
  setWatchdogAutoRetries: () => {},
  setWatchdogRetryDelay: () => {},
  setWatchdogDelayFactor: () => {},
  setErrorRetryMaxRetries: () => {},
  setErrorRetryDelay: () => {},
  setErrorRetryPatterns: () => {},
  setCliIdleTimeoutSec: () => {},
  setConnectionIdleTimeoutSec: () => {},
  setAllowNetworkAccess: () => {},
  setAllowedOrigins: () => {},
  setDaemonPort: () => {},
  setDaemonIdleMs: () => {},
});

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = useState<ArgusSettings>(DEFAULTS);

  useEffect(() => {
    postMessage({ type: 'getSettings' });
  }, []);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.data?.type === 'settings' && event.data.settings) {
        setSettings(prev => ({ ...prev, ...event.data.settings }));
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const update = useCallback((patch: Partial<ArgusSettings>) => {
    setSettings(prev => {
      const next = { ...prev, ...patch };
      postMessage({ type: 'updateSettings', settings: patch });
      return next;
    });
  }, []);

  const setVerboseTools = useCallback((v: boolean) => update({ verboseTools: v }), [update]);
  const setShowTimer = useCallback((v: boolean) => update({ showTimer: v }), [update]);
  const setShowOutput = useCallback((v: boolean) => update({ showOutput: v }), [update]);
  const setShowLogs = useCallback((v: boolean) => update({ showLogs: v }), [update]);
  const setShowLogTime = useCallback((v: boolean) => update({ showLogTime: v }), [update]);
  const setShowLogType = useCallback((v: boolean) => update({ showLogType: v }), [update]);
  const setSoundOnComplete = useCallback((v: boolean) => update({ soundOnComplete: v }), [update]);
  const setWatchdogEnabled = useCallback((v: boolean) => update({ watchdogEnabled: v }), [update]);
  const setWatchdogTimeout = useCallback((v: number) => update({ watchdogTimeout: v }), [update]);
  const setWatchdogAutoRetries = useCallback((v: number) => update({ watchdogAutoRetries: v }), [update]);
  const setWatchdogRetryDelay = useCallback((v: number) => update({ watchdogRetryDelay: v }), [update]);
  const setWatchdogDelayFactor = useCallback((v: number) => update({ watchdogDelayFactor: v }), [update]);
  const setErrorRetryMaxRetries = useCallback((v: number) => update({ errorRetryMaxRetries: v }), [update]);
  const setErrorRetryDelay = useCallback((v: number) => update({ errorRetryDelay: v }), [update]);
  const setErrorRetryPatterns = useCallback((v: string) => update({ errorRetryPatterns: v }), [update]);
  const setCliIdleTimeoutSec = useCallback((v: number) => update({ cliIdleTimeoutSec: v }), [update]);
  const setConnectionIdleTimeoutSec = useCallback((v: number) => update({ connectionIdleTimeoutSec: v }), [update]);
  const setAllowNetworkAccess = useCallback((v: boolean) => update({ allowNetworkAccess: v }), [update]);
  const setAllowedOrigins = useCallback((v: string) => update({ allowedOrigins: v }), [update]);
  const setDaemonPort = useCallback((v: number) => update({ daemonPort: v }), [update]);
  const setDaemonIdleMs = useCallback((v: number) => update({ daemonIdleMs: v }), [update]);

  const setNotifyOnComplete = useCallback((v: boolean) => {
    update({ notifyOnComplete: v });
    if (v && !isVsCode && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().then(p => { if (p === 'granted') window.dispatchEvent(new Event('argus:notify-permission')); });
    }
  }, [update]);

  return (
    <SettingsContext.Provider value={{
      ...settings,
      update,
      setVerboseTools, setShowTimer, setShowOutput, setShowLogs,
      setShowLogTime, setShowLogType, setSoundOnComplete, setNotifyOnComplete,
      setWatchdogEnabled, setWatchdogTimeout, setWatchdogAutoRetries, setWatchdogRetryDelay, setWatchdogDelayFactor, setErrorRetryMaxRetries, setErrorRetryDelay, setErrorRetryPatterns, setCliIdleTimeoutSec, setConnectionIdleTimeoutSec,
      setAllowNetworkAccess, setAllowedOrigins, setDaemonPort, setDaemonIdleMs,
    }}>
      {children}
    </SettingsContext.Provider>
  );
}

export function useSettings() {
  return useContext(SettingsContext);
}
