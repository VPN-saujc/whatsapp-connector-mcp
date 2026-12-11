'use strict';
const { Client } = require('whatsapp-web.js');

// WA Web builds since July 2026 expose serialized IDs as $1. Keep the shim
// local and additive; do not patch node_modules or change WhatsApp chat data.
// Upstream tracking: https://github.com/wwebjs/whatsapp-web.js/pull/201832
function installIdCompatibility() {
  const api = window.WWebJS;
  if (api.__sosIdCompatibility) return;
  function normalize(id) {
    if (id && typeof id === 'object' && !id._serialized && typeof id.$1 === 'string')
      Object.defineProperty(id, '_serialized', { value: id.$1, enumerable: true, configurable: true });
    return id;
  }
  const originalMessage = api.getMessageModel;
  api.getMessageModel = message => {
    normalize(message.id);
    const model = originalMessage(message);
    for (const field of ['id', 'from', 'to', 'author']) normalize(model[field]);
    return model;
  };
  const originalChat = api.getChatModel;
  api.getChatModel = async (chat, options) => {
    if (chat) {
      normalize(chat.id);
      normalize(chat.lastReceivedKey);
    }
    const model = await originalChat(chat, options);
    if (model) normalize(model.id);
    return model;
  };
  api.__sosIdCompatibility = true;
}

class CompatibleClient extends Client {
  async destroy() {
    // Puppeteer 25 replaced isConnected() with the connected property.
    // Closing directly also cleans up the child when its transport was lost.
    if (this.pupBrowser) await this.pupBrowser.close();
    await this.authStrategy.destroy();
  }
  async attachEventListeners() {
    await this.pupPage.evaluate(installIdCompatibility);
    return super.attachEventListeners();
  }
}
module.exports = { CompatibleClient, installIdCompatibility };
