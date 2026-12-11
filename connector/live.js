'use strict';

// A successful browser round-trip is required; process state is not freshness.
async function refresh(connection, { chatIds = [], since = null } = {}) {
  if (connection.refreshBusy) throw new Error('refresh_busy');
  if (!connection.client || connection.state.status !== 'connected') throw new Error('not_connected');
  connection.refreshBusy = true;
  const client = connection.client;
  const generation = connection.generation;
  const deadline = Date.now() + 90000;
  const check = () => {
    if (Date.now() >= deadline || connection.client !== client || connection.generation !== generation ||
        connection.state.status !== 'connected') throw new Error('refresh_interrupted');
  };
  async function bounded(action) {
    check();
    let timer;
    try {
      return await Promise.race([action(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('refresh_timeout')), Math.min(15000, deadline - Date.now()));
      })]);
    } finally { clearTimeout(timer); }
  }
  try {
    if (await bounded(() => client.getState()) !== 'CONNECTED') throw new Error('not_connected');
    const chats = await bounded(() => client.getChats());
    check();
    const usable = chats.filter(c => /@(lid|c\.us|g\.us)$/.test(c.id._serialized));
    for (const chat of usable) connection.store.chat(chat);
    const selected = chatIds.length ? usable.filter(c => chatIds.includes(c.id._serialized)) :
      usable.filter(c => Math.max(c.timestamp || 0, c.lastMessage?.timestamp || 0) >= since);
    if (chatIds.length && !selected.length) throw new Error('live_chat_missing');
    if (selected.length > 60) throw new Error('narrow_time_window');
    let messages = 0;
    const limitedChats = [];
    for (const chat of selected) {
      const rows = await bounded(() => chat.fetchMessages({ limit: 100 }));
      check();
      connection.store.messages(rows);
      connection.store.synced(chat.id._serialized);
      messages += rows.length;
      if (rows.length >= 100 && (since === null || Math.min(...rows.map(m => m.timestamp)) > since))
        limitedChats.push(chat.id._serialized);
    }
    if (await bounded(() => client.getState()) !== 'CONNECTED') throw new Error('not_connected');
    check();
    const result = { live: true, verifiedAt: new Date().toISOString(), chats: selected.length, messages,
      limitedChats, coverage: 'Recent messages returned by WhatsApp Web; not a guarantee of complete history.' };
    connection.state.lastVerifiedAt = result.verifiedAt;
    return result;
  } finally { connection.refreshBusy = false; }
}
module.exports = { refresh };
