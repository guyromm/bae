// THE ONE WAY TO CHANGE _meta.p2p_trust_secrets (#1202/7). The list is one JSON value: every change reads it, edits it and
// writes it back. Two changes at the same time read the same old list, the later write dropped the earlier one's group, and
// both had answered "ok": the zip already handed out then held a secret its maker no longer knew. Changes now run one after
// the other. A read that fails, or a stored value that is not valid JSON, throws and writes nothing (#393/2).
let last = Promise.resolve();

// change(list) -> the new list, or null to write nothing. Resolves to what change() returned. `query`/`exec`: (sql, params).
export function changeTrustList(query, exec, change) {
  const run = last.then(async () => {
    const r = await query(`SELECT value FROM _meta WHERE key='p2p_trust_secrets'`, []);
    if (!Array.isArray(r?.rows)) throw new Error('the trust groups could not be read' + (r?.error ? `: ${r.error}` : ''));
    const v = JSON.parse(r.rows[0]?.value || '[]');
    const next = await change(Array.isArray(v) ? v : []);
    if (next) await exec(`INSERT INTO _meta (key, value) VALUES ('p2p_trust_secrets', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [JSON.stringify(next)]);
    return next;
  });
  last = run.catch(() => {});   // one failed change does not stop the next
  return run;
}
