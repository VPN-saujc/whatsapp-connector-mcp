'use strict';
const $ = id => document.getElementById(id);
let polling;
let submitting = false;
let connectionStatus = null;
const formatDate = value => value ? new Intl.DateTimeFormat('es-GT', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : 'Todavía no hay mensajes';
const states = {
  idle: ['Sin vincular', 'Conectá tu cuenta', 'Generá un QR y escanealo desde tu teléfono.', 'Conectar WhatsApp', '↗'],
  starting: ['Conectando', 'Preparando la conexión', 'Estamos abriendo tu sesión. Puede tardar un minuto.', 'Conectando…', '↻'],
  qr: ['Esperando escaneo', 'El código venció', 'Esperá el próximo código o presioná Solicitar nuevo QR.', 'Solicitar nuevo QR', '▦'],
  authenticated: ['Vinculado', 'Sincronizando WhatsApp', 'El teléfono ya se vinculó. Estamos terminando la conexión.', 'Sincronizando…', '↻'],
  connected: ['Conectado', 'Tu WhatsApp está conectado', 'Podés cerrar esta página. Seguiremos guardando los mensajes que recibamos.', 'Conexión activa', '✓'],
  disconnected: ['Desconectado', 'Recuperando la conexión', 'Intentaremos reconectar con la sesión guardada.', 'Reconectar ahora', '↻'],
  logged_out: ['Sesión cerrada', 'Volvé a vincular tu teléfono', 'WhatsApp cerró la sesión. Prepararemos un QR nuevo.', 'Volver a conectar', '↗'],
  auth_failure: ['Revisar sesión', 'No se pudo recuperar la sesión', 'Intentaremos volver a conectar. Si aparece un QR, escanealo.', 'Reintentar', '↻'],
  error: ['Sin conexión', 'La conexión necesita atención', 'Estamos reintentando. Podés volver a intentarlo desde aquí.', 'Reintentar', '↻']
};
function error(message) { $('error').textContent = message; $('error').hidden = !message; }
function showLogin() {
  $('login').hidden = false; $('dashboard').hidden = true; clearTimeout(polling);
  renderNotices({});
}
async function api(url, body, timeout = 12000) {
  const res = await fetch(url, { method: body === undefined ? 'GET' : 'POST', cache: 'no-store',
    signal: AbortSignal.timeout(timeout), headers: { 'Content-Type': 'application/json', 'X-SOS-Request': '1' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json();
  if (res.status === 401) showLogin();
  if (!res.ok) throw new Error(data.error || 'No se pudo completar la operación.');
  return data;
}
let noticeKey;
function renderNotices(state) {
  const late = state.send_updates || [], pending = state.uncertain_sends || [];
  const account = state.account_id === 'work' ? 'Trabajo' : 'Personal';
  const key = JSON.stringify([account,late,pending]);
  if (noticeKey === key) return;
  noticeKey = key;
  const list = $('sendNotices');
  const focused = list.contains(document.activeElement);
  $('sendReview').hidden = !late.length && !pending.length;
  $('reviewTitle').textContent = 'Avisos de envío · ' + account;
  list.replaceChildren();
  for (const item of [...late,...pending]) {
    const confirmed = Boolean(item.submitted_at);
    const row = document.createElement('div');
    const description = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = confirmed ? 'WhatsApp devolvió un ID de mensaje' : 'Envío sin confirmar';
    const detail = document.createElement('div');
    detail.textContent = (item.kind === 'media' ? 'Archivo' : 'Texto') + ' · ' +
      formatDate(item.submitted_at || item.attempted_at) + ' · ' + item.draft_id.slice(0,8) +
      (confirmed ? ' · Entrega sin verificar' : ' · Podría haberse enviado');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = confirmed ? 'Marcar visto' : 'Revisar';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        if (!confirmed) {
          const current = await api('/api/outbound/status', {draft_id:item.draft_id});
          if (current.status !== 'unknown' || current.closed_at) return;
          if (!window.confirm(account + ' · ' + current.recipient +
            '\nEste mensaje podría haberse enviado. Cerrar el caso conserva la incertidumbre y no reenvía nada.' +
            '\nDespués de 15 minutos desde el intento, otro envío idéntico requerirá una nueva solicitud. ¿Cerrar el caso?')) return;
        }
        await api('/api/outbound/review', {draft_id:item.draft_id,
          action:confirmed ? 'acknowledge' : 'close_unknown', explicit_user_request:true,
          user_instruction:confirmed ? 'Marcar aviso visto' : 'Cerrar caso sin reenviar'});
      } catch {
        window.alert('No se pudo actualizar el aviso. Revisá el estado del envío.');
      } finally {
        button.disabled = false;
        await poll();
      }
    });
    description.append(title,detail);
    row.append(description,button);
    list.append(row);
  }
  if (focused) ($('sendReview').hidden ? $('logout') : $('reviewTitle')).focus();
}
function render(s) {
  renderNotices(s);
  connectionStatus = s.status;
  const config = states[s.status] || states.error;
  $('badge').textContent = config[0];
  $('badge').className = 'badge ' + (s.status === 'connected' ? 'good' : ['disconnected','error','auth_failure','logged_out'].includes(s.status) ? 'bad' : '');
  $('stateTitle').textContent = config[1]; $('stateDetail').textContent = config[2]; $('stateIcon').textContent = config[4];
  $('statusText').textContent = s.status === 'connected' ? 'Sesión activa desde ' + formatDate(s.connectedAt) + '.' : s.retryAt ? config[2] + ' Próximo intento: ' + formatDate(s.retryAt) + '.' : config[2];
  $('connect').textContent = config[3];
  $('connect').disabled = submitting || ['starting','authenticated','connected'].includes(s.status);
  $('requestQr').disabled = submitting || ['starting','authenticated','connected'].includes(s.status);
  $('requestQr').hidden = s.status === 'connected' || s.status === 'qr';
  const hasQr = !!s.qr && s.qrExpiresAt > Date.now();
  if (hasQr) $('statusText').textContent = 'Escaneá este QR desde Dispositivos vinculados en tu teléfono. Se renueva automáticamente.';
  if (hasQr) $('qr').src = s.qr; else $('qr').removeAttribute('src');
  $('qr').hidden = !hasQr; $('placeholder').hidden = hasQr; $('qrHint').hidden = !hasQr;
  $('chats').textContent = s.chats.toLocaleString('es-GT'); $('messages').textContent = s.messages.toLocaleString('es-GT');
  $('lastMessage').textContent = formatDate(s.lastMessage * 1000);
  $('coverage').textContent = s.importing ? `Recuperando historial disponible: ${s.importedChats} de ${s.totalChats} conversaciones. Hasta 500 mensajes por conversación.` :
    'Guardamos mensajes nuevos y hasta 500 mensajes disponibles por conversación al conectar. Este archivo puede tener huecos y no equivale a todo tu historial.';
  if (s.importErrors) $('coverage').textContent += ` No pudimos recuperar ${s.importErrors} conversaciones; se volverán a intentar al reconectar.`;
  if (s.storageError) error('La conexión está activa, pero hubo un error al guardar mensajes. Hace falta revisar el servicio.');
}
async function poll() {
  clearTimeout(polling);
  try {
    const s = await api('/api/status');
    $('login').hidden = true; $('dashboard').hidden = false; error(''); render(s);
  } catch (e) {
    if (!$('dashboard').hidden) {
      $('badge').textContent = 'Sin comunicación'; $('badge').className = 'badge bad';
      $('qr').hidden = true; $('qr').removeAttribute('src'); $('placeholder').hidden = false;
      $('stateTitle').textContent = 'No podemos consultar el servidor'; $('stateDetail').textContent = 'Revisá tu conexión a la red local. Reintentaremos automáticamente.';
      $('statusText').textContent = 'El último estado no está actualizado.'; $('connect').disabled = true;
      $('requestQr').disabled = true;
      error('No se pudo consultar el servidor. Reintentaremos automáticamente.');
    }
  } finally { if (!$('dashboard').hidden) polling = setTimeout(poll, document.hidden ? 15000 : 3000); }
}
async function login(key) { await api('/api/login', { key }); $('key').value = ''; await poll(); }
$('loginForm').addEventListener('submit', async e => { e.preventDefault(); try { await login($('key').value.trim()); } catch (e) { error(e.message); } });
async function requestConnection(url) {
  submitting = true; $('connect').disabled = true; error('');
  $('requestQr').disabled = true;
  let failure;
  try { await api(url, {}, 20000); } catch (e) { failure = e.message; }
  finally { submitting = false; await poll(); if (failure) error(failure); }
}
$('connect').addEventListener('click', () => {
  void requestConnection(connectionStatus === 'qr' ? '/api/qr' : '/api/connect');
});
$('requestQr').addEventListener('click', () => void requestConnection('/api/qr'));
$('logout').addEventListener('click', async () => { try { await api('/api/logout', {}); showLogin(); } catch (e) { error(e.message); } });
function messageNode(m) {
  const div = document.createElement('div');
  const label = document.createElement('small'); label.textContent = `${m.from_me ? 'Vos' : m.author} · ${formatDate(m.timestamp * 1000)}`;
  const body = document.createElement('p'); body.textContent = m.revoked ? '[Mensaje eliminado]' : m.body ||
    ({ ptt: '[Nota de voz]', audio: '[Audio]', image: '[Imagen]' }[m.type] || `[${m.type}: contenido no transcripto]`);
  div.append(label, body);
  if (!m.revoked && m.has_media && ['image', 'audio', 'ptt'].includes(m.type)) {
    const endpoint = '/api/media/' + encodeURIComponent(m.id);
    const controls = document.createElement('div'); controls.className = 'media-controls';
    const show = document.createElement('button'); show.type = 'button';
    show.textContent = m.type === 'image' ? 'Ver imagen' : 'Escuchar audio';
    const transcript = document.createElement('p'); transcript.className = 'transcript';
    const renderTranscript = text => { transcript.textContent = text ? 'Transcripción automática (puede contener errores): ' + text : ''; };
    renderTranscript(m.transcript);
    const reference = document.createElement('p'); reference.className = 'transcript';
    reference.textContent = m.description ? 'Referencia guardada: ' + m.description : '';
    const retentionNote = document.createElement('p'); retentionNote.className = 'small';
    if (m.purged_at) retentionNote.textContent = m.type === 'image' ?
      'El original venció. Conservamos una vista reducida, que puede perder detalles o animación.' :
      'El audio original venció. Conservamos su transcripción; recuperarlo de WhatsApp puede no ser posible.';
    show.addEventListener('click', async () => {
      show.disabled = true; show.textContent = 'Recuperando adjunto…';
      try {
        const info = await api(endpoint + '/prepare', {}, 100000);
        if (info.purged_at) retentionNote.textContent = 'Vista reducida conservada; el original venció.';
        const element = document.createElement(m.type === 'image' ? 'img' : 'audio');
        element.className = 'attachment'; element.src = endpoint + '/file';
        if (m.type === 'image') { element.alt = 'Imagen adjunta a la conversación'; element.loading = 'lazy'; }
        else { element.controls = true; element.preload = 'metadata'; }
        div.append(element); show.remove();
      } catch (e) { error(e.message); show.textContent = 'Reintentar adjunto'; show.disabled = false; }
    });
    controls.append(show);
    const pin = document.createElement('button'); pin.type = 'button';
    pin.textContent = m.pinned ? 'Quitar protección' : 'Conservar original';
    pin.addEventListener('click', async () => {
      pin.disabled = true;
      try {
        const result = await api(endpoint + '/pin', { pinned: !m.pinned }, 100000);
        m.pinned = result.pinned; pin.textContent = m.pinned ? 'Quitar protección' : 'Conservar original';
        retentionNote.textContent = m.pinned ? 'Original protegido: la limpieza automática no lo borrará.' : 'Original sujeto a limpieza tras 90 días sin consultarlo.';
      } catch (e) { error(e.message); }
      finally { pin.disabled = false; }
    });
    controls.append(pin);
    if (m.purged_at && m.type === 'image') {
      const restore = document.createElement('button'); restore.type = 'button'; restore.textContent = 'Recuperar original';
      restore.addEventListener('click', async () => {
        restore.disabled = true;
        try {
          await api(endpoint + '/restore', {}, 100000); m.purged_at = null;
          const image = div.querySelector('img.attachment');
          if (image) image.src = endpoint + '/file?t=' + Date.now();
          retentionNote.textContent = 'Original recuperado.'; restore.remove();
        }
        catch (e) { error(e.message); restore.disabled = false; }
      });
      controls.append(restore);
    }
    const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = 'Guardar referencia';
    const editor = document.createElement('div'); editor.hidden = true;
    const note = document.createElement('textarea'); note.maxLength = 2000; note.rows = 3;
    note.setAttribute('aria-label', 'Descripción para encontrar este adjunto'); note.value = m.description || '';
    const save = document.createElement('button'); save.type = 'button'; save.textContent = 'Guardar descripción';
    editor.append(note, save); controls.append(edit);
    edit.addEventListener('click', () => { editor.hidden = !editor.hidden; if (!editor.hidden) note.focus(); });
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const result = await api(endpoint + '/reference', { description: note.value, source: 'user' }, 100000);
        reference.textContent = result.description ? 'Referencia guardada: ' + result.description : ''; editor.hidden = true;
      } catch (e) { error(e.message); }
      finally { save.disabled = false; }
    });
    if (m.type !== 'image') {
      const language = document.createElement('select'); language.setAttribute('aria-label', 'Idioma del audio');
      for (const [value, text] of [['es', 'Español'], ['en', 'Inglés'], ['auto', 'Detectar idioma']]) {
        const option = document.createElement('option'); option.value = value; option.textContent = text; language.append(option);
      }
      const transcribe = document.createElement('button'); transcribe.type = 'button';
      transcribe.textContent = m.media_status === 'transcribed' ? 'Volver a transcribir' : 'Transcribir audio';
      const track = async () => {
        if (!div.isConnected || $('dashboard').hidden) return;
        try {
          const result = await api(endpoint);
          if (result.status === 'processing') { setTimeout(track, 4000); return; }
          if (result.status === 'transcribed') {
            renderTranscript(result.transcript || '[No se detectó voz]'); transcribe.textContent = 'Volver a transcribir'; transcribe.disabled = false;
          } else { transcribe.disabled = false; transcribe.textContent = 'Reintentar transcripción'; error(result.error || 'La transcripción se interrumpió.'); }
        } catch (e) { error(e.message); transcribe.disabled = false; transcribe.textContent = 'Consultar transcripción'; }
      };
      transcribe.addEventListener('click', async () => {
        transcribe.disabled = true; transcribe.textContent = 'Transcribiendo…';
        try {
          await api(endpoint + '/transcribe', { language: language.value }, 100000);
          await track();
        } catch (e) { error(e.message); transcribe.disabled = false; transcribe.textContent = 'Reintentar transcripción'; }
      });
      controls.append(language, transcribe);
      if (m.media_status === 'processing') { transcribe.disabled = true; transcribe.textContent = 'Transcribiendo…'; setTimeout(track, 1000); }
    }
    div.append(controls, retentionNote, editor, transcript, reference);
  }
  return div;
}
let attachmentCursor = null;
async function loadAttachments(append = false) {
  $('loadAttachments').disabled = true; $('moreAttachments').disabled = true;
  $('attachmentStatus').textContent = 'Buscando adjuntos…';
  if (!append) { attachmentCursor = null; $('attachmentResults').replaceChildren(); }
  try {
    const query = new URLSearchParams({ type: $('attachmentType').value });
    if (append && attachmentCursor) query.set('before', attachmentCursor);
    const result = await api('/api/attachments?' + query);
    for (const m of result.messages) {
      const article = document.createElement('article'); article.className = 'result';
      const title = document.createElement('h3'); title.textContent = m.chat_name;
      article.append(title, messageNode(m)); $('attachmentResults').append(article);
    }
    attachmentCursor = result.next;
    $('moreAttachments').hidden = !attachmentCursor;
    $('attachmentStatus').textContent = result.messages.length ? 'Adjuntos del archivo; se recuperan cuando los abrís.' : 'No hay más adjuntos disponibles con este filtro.';
  } catch (e) { $('attachmentStatus').textContent = e.message; }
  finally { $('loadAttachments').disabled = false; $('moreAttachments').disabled = false; }
}
$('loadAttachments').addEventListener('click', () => void loadAttachments());
$('moreAttachments').addEventListener('click', () => void loadAttachments(true));
$('retentionPreview').addEventListener('click', async () => {
  $('retentionPreview').disabled = true;
  try {
    const state = await api('/api/media/retention');
    const mib = (state.bytes / 1024 / 1024).toFixed(1);
    const p = state.plan;
    $('retentionStatus').textContent = `${mib} MB usados de 20 GB. ${state.pinned} originales protegidos. ` +
      `${p.candidates} archivos vencidos candidatos a limpieza; ${p.awaiting_transcript} esperan una transcripción útil. Esta consulta no borra archivos.`;
  } catch (e) { $('retentionStatus').textContent = e.message; }
  finally { $('retentionPreview').disabled = false; }
});
$('searchForm').addEventListener('submit', async e => {
  e.preventDefault(); $('searchStatus').textContent = 'Buscando…'; $('results').replaceChildren();
  try {
    const data = await api('/api/search?q=' + encodeURIComponent($('query').value));
    $('searchStatus').textContent = data.messages.length ? `${data.messages.length} resultados en el archivo guardado (máximo 50).` : 'No encontramos coincidencias en los mensajes guardados. El historial puede estar incompleto.';
    for (const m of data.messages) {
      const article = document.createElement('article'); article.className = 'result';
      const title = document.createElement('h3'); title.textContent = m.chat_name;
      const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Ver contexto';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const result = await api('/api/context?chat=' + encodeURIComponent(m.chat_id) + '&timestamp=' + m.timestamp);
          const context = document.createElement('div'); context.className = 'context';
          for (const item of result.messages) context.append(messageNode(item));
          article.append(context); button.remove();
        } catch (e) { error(e.message); button.disabled = false; }
      });
      article.append(title, messageNode(m), button); $('results').append(article);
    }
  } catch (e) { $('searchStatus').textContent = e.message; }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('dashboard').hidden) void poll(); });
(async () => {
  const key = new URLSearchParams(location.hash.slice(1)).get('key');
  if (key) {
    history.replaceState(null, '', location.pathname);
    try { await login(key); } catch (e) { showLogin(); error(e.message); }
  } else await poll();
})();
