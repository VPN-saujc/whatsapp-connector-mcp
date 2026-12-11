'use strict';

// Read-only browser round trip. Pairing states need the owner, not restart loops.
async function probe(connection, timeoutMs = 8000) {
  const status = connection.state.status;
  if (['qr', 'logged_out', 'auth_failure', 'idle'].includes(status))
    return { ok: true, status, needsPairing: status !== 'idle' };
  if (status !== 'connected') return { ok: false, status };
  let timer;
  try {
    const browserState = await Promise.race([
      Promise.resolve().then(() => connection.client.getState()),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); })
    ]);
    return { ok: browserState === 'CONNECTED', status,
      browserResponsive: true, browserConnected: browserState === 'CONNECTED' };
  } catch {
    return { ok: false, status, browserResponsive: false };
  } finally { clearTimeout(timer); }
}
module.exports = { probe };
