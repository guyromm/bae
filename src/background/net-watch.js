// NETWORK EVENTS ON AN ATTACHED TAB (#1223). Capture lives on the debugger's Network events. A tab can be attached and
// alive (it answers Runtime.evaluate) with those events off, because Network.enable failed or was lost in a navigation:
// the collector keeps driving pages and nothing is captured, until Chrome is restarted. Seen twice, 31 and 30 minutes.
//
// So the keepalive ping of a tab that sent no Network event for SILENT_MS is Network.enable itself: harmless on a tab
// that is only idle (enabling twice changes nothing), and the repair on one that lost it. Every other ping stays the
// trivial Runtime.evaluate. The first event after a failed enable, or after a re-enable of a tab that had never sent
// one, is reported through onRepair.
export const SILENT_MS = 60000;

export function createNetWatch({ send, now = Date.now, silentMs = SILENT_MS, onRepair = () => {}, onEnableFailed = () => {} }) {
  const tabs = new Map();   // tabId -> { since: attach time, last: last Network event or 0, failed: enable failed, retried }
  const enable = async (tabId) => {
    const t = tabs.get(tabId);
    try { await send(tabId, 'Network.enable'); return true; } catch (e) {
      if (t && !t.failed) { t.failed = true; onEnableFailed(tabId, String(e?.message || e)); }
      return false;
    }
  };
  return {
    // The debugger is attached: turn network events on. Failing here is not final, ping() tries again.
    attached(tabId) { tabs.set(tabId, { since: now(), last: 0, failed: false, retried: false }); return enable(tabId); },
    // A Network.* event of the tab arrived.
    event(tabId) {
      const t = tabs.get(tabId);
      if (!t) return;
      if (!t.last && (t.retried || t.failed)) onRepair(tabId, now() - t.since);
      t.last = now();
    },
    gone(tabId) { tabs.delete(tabId); },
    // One keepalive ping. Rejects only when the session itself is gone.
    async ping(tabId) {
      const t = tabs.get(tabId);
      await send(tabId, 'Runtime.evaluate', { expression: '0', returnByValue: true });
      if (t && now() - (t.last || t.since) >= silentMs) { t.retried = true; await enable(tabId); }
    },
  };
}
