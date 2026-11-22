// Recebe os eventos da Evo GO por WebSocket: o bot conecta NA Evo GO (funciona em localhost, sem URL pública).
// Rota da Evo GO: /ws?token=<GLOBAL_API_KEY>&instanceId=<uuid>. Cada frame: {"queue": "...", "payload": "<json em texto>"}
import { env } from './env.js';
import * as evo from './evo.js';
import { broadcast } from './bus.js';

let ws = null;
let aberto = false;
let tentativas = 0;
let timerReconexao = null;
let ultimoErro = '';
let aoReceber = async () => {};

export const statusEventos = () => ({ modo: env.eventos, conectado: env.eventos === 'websocket' ? aberto : null, erro: aberto ? '' : ultimoErro });

export function iniciarEventos(handler) {
  aoReceber = handler;
  if (env.eventos !== 'websocket') return;
  abrir();
  // mantém a conexão viva (proxies derrubam conexão parada)
  setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN) ws.send('ping');
  }, 25000).unref();
}

// chamado depois de (re)criar/conectar a instância
export function reiniciarEventos() {
  if (env.eventos !== 'websocket') return;
  tentativas = 0;
  try {
    ws?.close();
  } catch {}
  clearTimeout(timerReconexao);
  abrir();
}

function reagendar() {
  clearTimeout(timerReconexao);
  const espera = Math.min(30000, 2000 * 2 ** Math.min(tentativas++, 4));
  timerReconexao = setTimeout(abrir, espera);
}

async function abrir() {
  if (!env.evoUrl || !env.evoGlobalKey) {
    ultimoErro = 'EVO_URL/EVO_GLOBAL_KEY não configuradas';
    return;
  }
  let inst;
  try {
    inst = await evo.garantirInstancia({ criar: false });
  } catch (e) {
    ultimoErro = e.message;
    return reagendar();
  }
  const url = `${env.evoUrl.replace(/^http/i, 'ws')}/ws?token=${encodeURIComponent(env.evoGlobalKey)}&instanceId=${encodeURIComponent(inst.id)}`;
  const socket = new WebSocket(url);
  ws = socket;

  socket.onopen = () => {
    aberto = true;
    tentativas = 0;
    ultimoErro = '';
    console.log('  [eventos] WebSocket da Evo GO conectado');
    broadcast('status', { evento: 'ws' });
  };
  socket.onmessage = (ev) => {
    let frame;
    try {
      frame = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
    } catch {
      return;
    }
    let payload = frame?.payload ?? frame;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        return;
      }
    }
    if (payload?.instanceId && inst.id && payload.instanceId !== inst.id) return; // outra instância
    Promise.resolve(aoReceber(payload)).catch((e) => console.error('[eventos]', e));
  };
  socket.onerror = (ev) => {
    ultimoErro = ev?.message || 'erro na conexão WebSocket';
  };
  socket.onclose = (ev) => {
    if (ws !== socket) return; // substituída por uma conexão nova
    if (aberto) console.log(`  [eventos] WebSocket caiu (${ev.code}). Reconectando…`);
    aberto = false;
    if (!ultimoErro) ultimoErro = `conexão fechada (${ev.code})`;
    broadcast('status', { evento: 'ws' });
    reagendar();
  };
}
