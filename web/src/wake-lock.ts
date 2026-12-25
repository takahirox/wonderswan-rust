function availableWakeLock() {
  try {
    if (window.isSecureContext && typeof navigator.wakeLock?.request === "function") return navigator.wakeLock;
  } catch { /* Access to the API may itself be blocked. */ }
}

// Serialize requests and releases. A suspension invalidates even a request
// that completes after playback has already resumed.
export function screenWakeLock(report: (status: string) => void) {
  const wakeLock = availableWakeLock();
  if (!wakeLock) {
    report("Unavailable");
    return () => {};
  }
  let held: WakeLockSentinel | undefined;
  let wanted = false;
  let revision = 0;
  let busy = false;

  const reconcile = async () => {
    if (busy) return;
    busy = true;
    const start = revision;
    try {
      if (wanted && !held) {
        report("Requesting…");
        const lock = await wakeLock.request("screen");
        if (lock.released) {
          report(wanted ? "Unavailable" : "Idle");
          return;
        }
        held = lock;
        lock.addEventListener("release", () => {
          if (held !== lock) return;
          held = undefined;
          report(wanted ? "Unavailable" : "Idle");
        }, { once: true });
      }
      if (held && (!wanted || start !== revision)) {
        report("Releasing…");
        await held.release();
        held = undefined;
      }
      report(held ? "Active" : "Idle");
    } catch {
      // A failed release may leave a live sentinel. Keep ownership so a
      // later transition can retry release without acquiring a second lock.
      if (held?.released) held = undefined;
      report(held ? "Release failed" : wanted ? "Unavailable" : "Idle");
    } finally {
      busy = false;
      if (start !== revision && wanted) void reconcile();
    }
  };

  return (eligible: boolean, retry = false) => {
    if (eligible !== wanted) {
      wanted = eligible;
      revision++;
      if (busy && !held) report(wanted ? "Requesting…" : "Idle");
    } else {
      if (Boolean(held) === wanted) return;
      if (wanted && !retry) return;
    }
    void reconcile();
  };
}
