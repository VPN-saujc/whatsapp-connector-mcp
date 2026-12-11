'use strict';

// Local fix for wwebjs #201908: preserve declared MIME when calling DownloadManager.
// Runs inside the existing connector page; never opens a user/the assistant browser.
async function downloadMediaInPage(id, maxBytes, transferId = null) {
  const collection = window.require('WAWebCollections').Msg;
  const message = collection.get(id) || (await collection.getMessagesById([id]))?.messages?.[0];
  if (!message || !message.mediaData || message.isViewOnce || message.mediaData.mediaStage === 'REUPLOADING') return null;
  if (Number(message.size) > maxBytes) return {error: 'too_large'};
  if (message.mediaData.mediaStage !== 'RESOLVED')
    await message.downloadMedia({downloadEvenIfExpensive: true, rmrReason: 1});
  const stage = message.mediaData.mediaStage;
  if (typeof stage !== 'string' || stage.includes('ERROR') || stage === 'FETCHING') return null;
  try {
    const data = await window.require('WAWebDownloadManager').downloadManager.downloadAndMaybeDecrypt({
      directPath: message.directPath, encFilehash: message.encFilehash, filehash: message.filehash,
      mediaKey: message.mediaKey, mediaKeyTimestamp: message.mediaKeyTimestamp,
      type: message.type, mimetype: message.mimetype,
      signal: new AbortController().signal,
      downloadQpl: {addAnnotations() {return this;}, addPoint() {return this;}}
    });
    if (!data || data.byteLength > maxBytes) return {error: 'too_large'};
    if (transferId) {
      const transfers = window.WWebJS.__sosMediaTransfers ||= new Map();
      const timer = setTimeout(() => transfers.delete(transferId), 300000);
      transfers.set(transferId, {data, timer});
      return {transfer_id: transferId, mimetype: message.mimetype,
        filename: message.filename, filesize: data.byteLength};
    }
    return {data: await window.WWebJS.arrayBufferToBase64Async(data), mimetype: message.mimetype,
      filename: message.filename, filesize: data.byteLength};
  } catch (error) {
    if (error.status === 404 || error.status === 410) return null;
    // Never leak CDN URLs, encryption metadata or underlying private error messages.
    return {error: 'failed'};
  }
}

async function readTransferChunk(id, offset) {
  const entry = window.WWebJS.__sosMediaTransfers?.get(id);
  if (!entry || !Number.isSafeInteger(offset) || offset < 0 || offset > entry.data.byteLength) return {error:'failed'};
  const end = Math.min(offset + 1024 * 1024, entry.data.byteLength);
  return {offset, next_offset:end, eof:end === entry.data.byteLength,
    data:await window.WWebJS.arrayBufferToBase64Async(entry.data.slice(offset,end))};
}

function releaseTransfer(id) {
  const transfers = window.WWebJS.__sosMediaTransfers;
  const entry = transfers?.get(id);
  if (entry) { clearTimeout(entry.timer); transfers.delete(id); }
}

async function downloadMedia(client, message, maxBytes) {
  // The injected clients in archive tests have no browser; real clients always do.
  if (!client.pupPage) return message.downloadMedia();
  return client.pupPage.evaluate(downloadMediaInPage, message.id._serialized, maxBytes);
}

module.exports = {downloadMedia, downloadMediaInPage, readTransferChunk, releaseTransfer};
