// A TAB ON CHROME'S "PRIVACY ERROR" PAGE (#162/26, 2027-01-02). When a site answers with a certificate Chrome refuses (after a power cut
// the router answered for every site until the line was up), the tab keeps the site's address and the status 'complete', and Chrome lets no
// extension attach its debugger to that page ("Cannot attach to this target"; measured, the plain no-connection page allows it). The
// recovery read the failed attach as "alive", so five workers stood there until they were reloaded by hand.
// Only a tab whose last load failed is asked at all, so a live tab never gets a second debugger.
// Call it only when Runtime.evaluate on the tab failed. Never use the page's own "proceed" link: a reload is enough.
export async function onErrorPage(chrome, tabId) {
  let frame = null;
  try { frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }); } catch {}
  if (!frame?.errorOccurred || !/^https?:/.test(frame.url || '')) return false;
  try { await chrome.debugger.attach({ tabId }, '1.3'); }
  catch (e) { return /cannot attach to this target/i.test(String(e?.message || e)); }
  // Attachable: a live page, or an error page capture isn't attached to. Ask it, then let go.
  try {
    const ev = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: "location.protocol==='chrome-error:'", returnByValue: true });
    return ev?.result?.value === true;
  } catch { return false; } finally { try { await chrome.debugger.detach({ tabId }); } catch {} }
}
