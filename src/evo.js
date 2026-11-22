// Cliente da Evo GO (evolution-foundation/evolution-go)
// - Rotas de admin (/instance/create, /instance/all) usam a GLOBAL_API_KEY no header "apikey"
// - Todas as outras rotas usam o TOKEN DA INSTÂNCIA no header "apikey"
import crypto from 'node:crypto';
import { env } from './env.js';
import { db, save, webhookSecret } from './db.js';

async function chamar(metodo, caminho, { body, chave, timeout = 60000 } = {}) {
  if (!env.evoUrl) throw new Error('EVO_URL não configurada no .env');
  let res;
  try {
    res = await fetch(env.evoUrl + caminho, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', apikey: chave || '' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new Error(`Não consegui falar com a Evo GO (${env.evoUrl}): ${e.cause?.code || e.message}`);
  }
  const texto = await res.text();
  let json;
  try {
    json = JSON.parse(texto);
  } catch {
    json = { raw: texto };
  }
  if (!res.ok) {
    const msg = json?.error || json?.message || json?.raw || res.statusText;
    const err = new Error(`Evo GO ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

const admin = (metodo, caminho, body) => chamar(metodo, caminho, { body, chave: env.evoGlobalKey });

function inst(metodo, caminho, body, opts = {}) {
  const token = db().instancia?.token;
  if (!token) throw new Error('A instância ainda não foi criada. Clique em "Conectar WhatsApp".');
  return chamar(metodo, caminho, { body, chave: token, ...opts });
}

export const webhookUrl = () =>
  env.eventos === 'webhook' && env.publicUrl ? `${env.publicUrl}/webhook/evo/${webhookSecret()}` : '';

async function buscarNaEvo() {
  const todas = await admin('GET', '/instance/all');
  const lista = Array.isArray(todas) ? todas : todas.data || todas.instances || [];
  const achada = lista.find((i) => (i.name || i.Name) === env.evoInstance);
  return achada ? { name: env.evoInstance, token: achada.token || achada.Token, id: achada.id || achada.Id || null } : null;
}

// criar=false: só usa uma instância que já existe (não cria nada na Evo GO)
export async function garantirInstancia({ criar = true } = {}) {
  const d = db();
  if (d.instancia?.token && d.instancia.id && d.instancia.name === env.evoInstance) return d.instancia;
  if (!env.evoGlobalKey) throw new Error('EVO_GLOBAL_KEY não configurada no .env');

  // já existe na Evo GO com esse nome? usa ela
  const existente = await buscarNaEvo();
  if (existente) {
    d.instancia = existente;
  } else if (!criar) {
    throw new Error('instância ainda não criada: clique em "Conectar WhatsApp"');
  } else {
    const token = crypto.randomUUID();
    const r = await admin('POST', '/instance/create', { name: env.evoInstance, token });
    const dados = r.data || r.instance || {};
    d.instancia = { name: env.evoInstance, token: dados.token || dados.Token || token, id: dados.id || dados.Id || null };
    if (!d.instancia.id) d.instancia = (await buscarNaEvo()) || d.instancia;
  }
  save();
  return d.instancia;
}

export async function conectar() {
  await garantirInstancia();
  const body = {
    webhookUrl: webhookUrl(),
    websocketEnable: env.eventos === 'websocket' ? 'enabled' : '',
    subscribe: ['MESSAGE', 'CONNECTION', 'QRCODE', 'HISTORY_SYNC'],
    immediate: true,
  };
  try {
    return await inst('POST', '/instance/connect', body);
  } catch (e) {
    if (e.status !== 401) throw e;
    // token salvo não existe mais na Evo GO (instância apagada lá): recria
    db().instancia = null;
    await garantirInstancia();
    return inst('POST', '/instance/connect', body);
  }
}

export async function qrCode() {
  const r = await inst('GET', '/instance/qr');
  const d = r.data || r;
  return { qrcode: d.qrcode || d.Qrcode || '', code: d.code || d.Code || '' };
}

export async function status() {
  if (!db().instancia?.token) return { criada: false, conectado: false, logado: false };
  const r = await inst('GET', '/instance/status', undefined, { timeout: 15000 });
  const d = r.data || r;
  return {
    criada: true,
    conectado: !!(d.Connected ?? d.connected),
    logado: !!(d.LoggedIn ?? d.loggedIn),
    nome: d.Name || d.name || '',
  };
}

export const desconectar = () => inst('DELETE', '/instance/logout');

// Contatos salvos/conhecidos do WhatsApp conectado (para proteger a base existente)
export async function contatos() {
  const r = await inst('GET', '/user/contacts', undefined, { timeout: 60000 });
  const lista = Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : Object.values(r?.data || {});
  return lista.map((c) => (typeof c === 'string' ? c : c?.Jid || c?.jid || c?.JID || '')).filter(Boolean);
}

// número: só dígitos (5511999999999) ou um JID individual (ex: ...@lid)
// TRAVA: nunca envia para grupo, lista de transmissão, status ou canal
const destino = (numero) => {
  const n = String(numero || '').trim();
  if (!n || /@(g\.us|broadcast|newsletter)$/i.test(n) || n.includes('status@')) {
    throw new Error(`envio bloqueado: destino não é uma conversa individual (${n})`);
  }
  return n.includes('@') ? { number: n, formatJid: false } : { number: n.replace(/\D/g, '') };
};

// Trava final de segurança: nenhuma mensagem sai com senha/chave do sistema
// (ex: se alguém tentar enganar a IA para revelar a senha do banco ou a chave da Evo GO)
function segredos() {
  const lista = [env.evoGlobalKey, env.panelPassword, env.webhookSecret, env.openaiKey, db().instancia?.token, db().segredo];
  try {
    const u = new URL(env.databaseUrl);
    lista.push(env.databaseUrl, decodeURIComponent(u.password));
  } catch {}
  return lista.filter((s) => s && String(s).length >= 6).map(String);
}
export const contemSegredo = (texto) => segredos().some((s) => String(texto || '').includes(s));
function semSegredo(texto) {
  if (contemSegredo(texto)) {
    console.error('  [segurança] mensagem BLOQUEADA: continha uma senha/chave do sistema');
    throw new Error('mensagem bloqueada por segurança (tinha uma senha/chave do sistema)');
  }
}

export const enviarTexto = (numero, text) => {
  semSegredo(text);
  return inst('POST', '/send/text', { ...destino(numero), text });
};

// base64 "puro" (sem o prefixo data:...) — a Evo GO aceita no campo url
export const enviarImagem = (numero, base64, caption = '', filename = 'foto.png') => {
  semSegredo(caption);
  return inst('POST', '/send/media', { ...destino(numero), url: base64, type: 'image', caption, filename }, { timeout: 120000 });
};

export const digitando = (numero, ms) =>
  inst('POST', '/message/presence', { ...destino(numero), state: 'composing', isAudio: false, delay: ms }, { timeout: ms + 5000 });

export async function baixarMidia(message) {
  const r = await inst('POST', '/message/downloadmedia', { message }, { timeout: 120000 });
  const b64 = r?.data?.base64 || r?.base64 || (typeof r?.data === 'string' ? r.data : '');
  return String(b64 || '').replace(/^data:[^;]+;base64,/, '');
}
