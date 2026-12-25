// WHAT A NEW INSTALL IS WAITING FOR (#37/17/2, the maintainer 12-25: a longer wait is fine if it is properly told, so nobody
// thinks it is broken or hung; when something IS broken, say what and why). Pure rules + words, shared by the setup screen,
// the Apps page and the test. Every number comes from the engine; nothing here guesses a progress.

/** The apps a package asks for: named in its settings (bootstrap.json scope.apps), or inside an older package. */
export function wantedApps(boot, bundled) {
  const named = Array.isArray(boot?.scope?.apps) ? boot.scope.apps : [];
  const inside = (Array.isArray(bundled) ? bundled : []).map((x) => x?.bundle?.slug);
  return [...new Set([...named, ...inside])].filter((s) => typeof s === 'string' && s && s !== 'engine');
}
/** Reads the package's two files. null = this install was not made as a package for someone. */
export async function readPackage(url = (p) => chrome.runtime.getURL(p), get = fetch) {
  const json = async (p) => { try { const r = await get(url(p)); return r.ok ? await r.json() : null; } catch { return null; } };
  const [boot, bundled] = await Promise.all([json('bootstrap.json'), json('bundled-apps.json')]);
  const apps = wantedApps(boot, bundled);
  return apps.length ? { apps, viewOnly: boot?.scope?.collect === false, noData: Array.isArray(boot?.scope?.tables) && !boot.scope.tables.length } : null;
}
export const appName = (slug) => slug.split('-').map((w, i) => (i ? w : w[0].toUpperCase() + w.slice(1))).join(' ');

export const STALL_MS = 3 * 60_000;          // nothing moved for this long = said on the screen; an app is asked for again
export const NO_PEER_MS = 60_000;            // meeting the sender takes ~10-60 s on a healthy network

const mb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

const EN = {
  ago: (ms) => (ms < 90e3 ? `${Math.max(0, Math.round(ms / 1e3))} seconds ago` : ms < 90 * 60e3 ? `${Math.round(ms / 60e3)} minutes ago` : ms < 48 * 3600e3 ? `${Math.round(ms / 3600e3)} hours ago` : `${Math.round(ms / 86400e3)} days ago`),
  title: { work: 'Setting up. Please wait.', wait: 'Waiting for the sender', broken: 'Something needs fixing', step: 'One step left', ready: 'Ready' },
  lead: { work: 'Bae is fetching your apps. A few minutes is normal. Keep this page open.', wait: 'Nothing is broken here. It goes on by itself.', broken: 'Setting up can go on once this is fixed:', step: 'Your apps are in, but they can\'t collect until you turn on one Chrome setting.', ready: 'Your apps are on.' },
  apps: (n, m) => `Your apps: ${n} of ${m} on`, starting: 'Starting', data: 'Your data',
  app: { on: 'on', wait: 'waiting for the sender', asked: 'asked for, waiting for the first part', part: (a, b) => `downloading, part ${a} of ${b}`, installing: 'checking and installing', failed: 'could not be installed; Bae tries again by itself', start: 'starting' },
  dataNow: (d) => `${d.done} of ${d.total} files${d.totalBytes ? `, ${mb(d.doneBytes)} of ${mb(d.totalBytes)}` : ''}`,
  dataMore: 'More files can be added as Bae finds what is missing here.',
  dataNone: 'Nothing to download right now.', dataLater: 'Starts once the apps are on.', dataWait: 'Waiting for the sender\'s list.',
  moved: (t) => `Last progress: ${t}.`,
  scripts: 'Turn on “Allow User Scripts”', scriptsHow: 'Press the button, find Allow User Scripts on the page that opens, turn it on, and come back here.',
  open: 'Open the setting', start: 'Start', skip: 'Continue without the missing apps',
  p: {
    offline: ['This computer is offline', 'Connect to the internet. Bae goes on by itself.'],
    relays: ['Can\'t reach the servers that connect Bae to the sender', 'Check the internet connection. A company network, a VPN or a firewall can block it: try another network, for example your phone\'s hotspot. Bae keeps trying.'],
    network: ['The sender answers, but the connection can\'t be opened', 'This network probably blocks direct connections. Turn off a VPN, or try another network, for example your phone\'s hotspot. Bae keeps trying.'],
    sender: (n, t) => ['The sender\'s computer is not online', `Your apps come from the computer of whoever gave you Bae (its name there: ${n}). It has to be on, with Chrome open. ${t ? `Last seen ${t}.` : 'Not seen yet from here.'} Bae goes on by itself when it is back.`],
    disk: (f) => ['Not enough free disk space', `Data downloads are paused${f != null ? ` (${mb(f)} free for Chrome)` : ''}. Free some space on this computer. Bae goes on by itself.`],
    limit: (l) => ['The storage limit is reached', `Bae stopped downloading data at its limit of ${mb(l)}. You can raise it under P2P, Auto-download.`],
    sites: ['Chrome doesn\'t let Bae read the sites it collects from', 'Press the button and set “Site access” to “On all sites”.'],
    scripts: ['Chrome is blocking collection', 'Press the button, find Allow User Scripts on the page that opens, turn it on, and come back here.'],
    refused: (a, why) => [`${a} could not be installed`, `Bae tries again by itself. If this stays, send this line to whoever gave you Bae: ${why}`],
    stall: (t) => ['No progress for a while', `Last progress: ${t}. The connection is probably slow or was cut. Bae asks again by itself; what has arrived is kept.`],
    engine: ['Bae\'s database is not answering', 'Close Chrome completely, open it again and come back to this page. If it stays, tell whoever gave you Bae.'],
  },
};
const HE = {
  ago: (ms) => (ms < 90e3 ? `לפני ${Math.max(0, Math.round(ms / 1e3))} שניות` : ms < 90 * 60e3 ? `לפני ${Math.round(ms / 60e3)} דקות` : ms < 48 * 3600e3 ? `לפני ${Math.round(ms / 3600e3)} שעות` : `לפני ${Math.round(ms / 86400e3)} ימים`),
  title: { work: 'מתקינים. נא להמתין.', wait: 'מחכים למחשב השולח', broken: 'יש משהו שצריך לתקן', step: 'נשאר צעד אחד', ready: 'מוכן' },
  lead: { work: 'Bae מביאה את האפליקציות שלך. כמה דקות זה רגיל. יש להשאיר את הדף פתוח.', wait: 'שום דבר לא תקול כאן. זה ימשיך לבד.', broken: 'ההתקנה תמשיך אחרי שזה יתוקן:', step: 'האפליקציות מותקנות, אבל לא יוכלו לאסוף עד שמפעילים הגדרה אחת בכרום.', ready: 'האפליקציות פועלות.' },
  apps: (n, m) => `האפליקציות שלך: ${n} מתוך ${m} פועלות`, starting: 'מתחילים', data: 'הנתונים שלך',
  app: { on: 'פועלת', wait: 'מחכה למחשב השולח', asked: 'נשלחה בקשה, מחכים לחלק הראשון', part: (a, b) => `בהורדה, חלק ${a} מתוך ${b}`, installing: 'בבדיקה ובהתקנה', failed: 'ההתקנה לא הצליחה; Bae תנסה שוב לבד', start: 'מתחילה' },
  dataNow: (d) => `${d.done} מתוך ${d.total} קבצים${d.totalBytes ? `, ‎${mb(d.doneBytes)}‎ מתוך ‎${mb(d.totalBytes)}‎` : ''}`,
  dataMore: 'ייתכן שיתווספו קבצים כש-Bae תגלה מה עוד חסר כאן.',
  dataNone: 'אין כרגע מה להוריד.', dataLater: 'יתחיל אחרי שהאפליקציות יפעלו.', dataWait: 'מחכים לרשימה מהמחשב השולח.',
  moved: (t) => `התקדמות אחרונה: ${t}.`,
  scripts: 'להפעיל את “Allow User Scripts”', scriptsHow: 'לוחצים על הכפתור, מוצאים בדף שנפתח את Allow User Scripts, מפעילים וחוזרים לכאן.',
  open: 'לפתיחת ההגדרה', start: 'להתחיל', skip: 'להמשיך בלי האפליקציות החסרות',
  p: {
    offline: ['המחשב לא מחובר לאינטרנט', 'יש להתחבר לאינטרנט. Bae תמשיך לבד.'],
    relays: ['אין גישה לשרתים שמחברים את Bae למחשב השולח', 'כדאי לבדוק את החיבור לאינטרנט. רשת של מקום עבודה, VPN או חומת אש יכולים לחסום: אפשר לנסות רשת אחרת, למשל נקודה חמה מהטלפון. Bae ממשיכה לנסות.'],
    network: ['המחשב השולח עונה, אבל אי אפשר לפתוח חיבור', 'כנראה הרשת הזאת חוסמת חיבורים ישירים. אפשר לכבות VPN או לנסות רשת אחרת, למשל נקודה חמה מהטלפון. Bae ממשיכה לנסות.'],
    sender: (n, t) => ['המחשב השולח לא מחובר', `האפליקציות מגיעות מהמחשב של מי שנתן לך את Bae (השם שלו שם: ${n}). הוא צריך לפעול, עם כרום פתוח. ${t ? `נראה לאחרונה ${t}.` : 'עוד לא נראה מכאן.'} Bae תמשיך לבד כשהוא יחזור.`],
    disk: (f) => ['אין מספיק מקום פנוי בדיסק', `הורדת הנתונים מושהית${f != null ? ` (‎${mb(f)}‎ פנויים לכרום)` : ''}. יש לפנות מקום במחשב. Bae תמשיך לבד.`],
    limit: (l) => ['הגענו למגבלת האחסון', `Bae הפסיקה להוריד נתונים במגבלה של ‎${mb(l)}‎. אפשר להגדיל אותה תחת P2P, Auto-download.`],
    sites: ['כרום לא מרשה ל-Bae לקרוא את האתרים שמהם היא אוספת', 'לוחצים על הכפתור ובוחרים תחת “Site access” את “On all sites”.'],
    scripts: ['כרום חוסם את האיסוף', 'לוחצים על הכפתור, מוצאים בדף שנפתח את Allow User Scripts, מפעילים וחוזרים לכאן.'],
    refused: (a, why) => [`ההתקנה של ${a} לא הצליחה`, `Bae תנסה שוב לבד. אם זה נשאר כך, כדאי לשלוח את השורה הזאת למי שנתן לך את Bae: ${why}`],
    stall: (t) => ['אין התקדמות כבר זמן מה', `התקדמות אחרונה: ${t}. החיבור כנראה איטי או נותק. Bae מבקשת שוב לבד, ומה שכבר הגיע נשמר.`],
    engine: ['מסד הנתונים של Bae לא עונה', 'סוגרים את כרום לגמרי, פותחים שוב וחוזרים לדף הזה. אם זה נשאר, כדאי לפנות למי שנתן לך את Bae.'],
  },
};
export const setupWords = (lang) => (/^(he|iw)/i.test(lang || '') ? HE : EN);

/**
 * s = { apps:[{slug,name,done}], ready, needScripts, scriptsOff, sitesOff, openedAt, p2p (the engine's 'p2p:setup' answer or null), now }
 * → { state: work|wait|broken|step|ready, title, lead, count, apps:[{slug,name,done,text}], data:{text, note, busy, pct}|null, problems:[{id,title,text,button?}], moved }
 * A problem that stops everything comes first; at most the ones that are true now. No progress alone is never called broken:
 * it is told apart from slow by the time of the last progress.
 */
export function setupView(s, lang) {
  const L = setupWords(lang), now = s.now || Date.now(), p = s.p2p || null, up = now - (s.openedAt || now);
  const done = s.apps.filter((a) => a.done).length, all = s.apps.length > 0 && done === s.apps.length;
  const problems = [], add = (id, t, button) => problems.push({ id, title: t[0], text: t[1], ...(button ? { button } : {}) });
  const moved = p?.movedAt || null, stalled = moved ? now - moved > STALL_MS : false;
  const data = p?.data || {}, busyData = (data.active || 0) + (data.queued || 0) > 0;
  const waiting = !all || busyData;           // something still has to arrive
  const upFor = p?.upSince ? now - p.upSince : 0;
  if (!s.ready && up > STALL_MS) add('engine', L.p.engine);
  if (waiting && p) {
    if (p.net === false) add('offline', L.p.offline);
    else if (!p.sender?.online && upFor > NO_PEER_MS) {
      if (p.relays && p.relays.total > 0 && !p.relays.open) add('relays', L.p.relays);
      else if (p.joinFailedAt && now - p.joinFailedAt < 5 * 60_000) add('network', L.p.network);
      else add('sender', L.p.sender(p.sender?.name || '?', p.sender?.lastSeen ? L.ago(now - p.sender.lastSeen) : null));
    }
  }
  if (p?.store?.overLimit) add('limit', L.p.limit(p.store.limitBytes));
  else if (p?.store?.held) add('disk', L.p.disk(p.store.freeBytes));
  if (s.needScripts && s.scriptsOff) add('scripts', L.p.scripts, 'settings');
  if (s.needScripts && s.sitesOff) add('sites', L.p.sites, 'settings');
  const code = p?.code || {};
  for (const a of s.apps) if (!a.done && code[a.slug]?.phase === 'failed') add('refused:' + a.slug, L.p.refused(a.name, String(code[a.slug].error || '').slice(0, 160)));
  const blocked = problems.some((x) => x.id !== 'scripts');
  if (!blocked && waiting && stalled && p?.sender?.online) add('stall', L.p.stall(L.ago(now - moved)));
  const text = (a) => {
    if (a.done) return L.app.on;
    const c = code[a.slug];
    if (c?.phase === 'part') return L.app.part(c.part, c.parts);
    if (c?.phase && L.app[c.phase]) return L.app[c.phase];
    return s.ready && p ? L.app.wait : L.app.start;
  };
  const onlySender = problems.length > 0 && problems.every((x) => x.id === 'sender' || x.id === 'stall');
  const state = !all ? (!problems.length || problems.every((x) => x.id === 'scripts' || x.id === 'stall') ? 'work' : onlySender ? 'wait' : 'broken')
    : problems.some((x) => x.id === 'sites' || x.id === 'engine') ? 'broken' : s.needScripts && s.scriptsOff ? 'step' : 'ready';
  const d = { done: data.done || 0, total: (data.done || 0) + (data.active || 0) + (data.queued || 0), doneBytes: data.doneBytes || 0, totalBytes: data.totalBytes || 0 };
  return {
    state, title: L.title[state], lead: L.lead[state], count: s.ready ? L.apps(done, s.apps.length) : L.starting,
    apps: s.apps.map((a) => ({ ...a, text: text(a) })),
    data: s.noData ? null : { busy: busyData, pct: d.totalBytes ? Math.min(100, Math.floor(100 * d.doneBytes / d.totalBytes)) : null,
      text: d.total ? L.dataNow(d) : !done ? L.dataLater : p?.sender?.online ? L.dataNone : L.dataWait, note: busyData ? L.dataMore : '' },
    problems, moved: waiting && moved && !stalled && p?.sender?.online ? L.moved(L.ago(now - moved)) : '',
  };
}
