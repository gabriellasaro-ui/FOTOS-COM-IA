// Juliana: recebe as mensagens da Evo GO, conversa, move o lead no funil, cobra via Pix e entrega o ensaio.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { db, save, salvarArquivo, caminhoAbsoluto, removerLead } from './db.js';
import { env } from './env.js';
import { getSettings, pacotes, pacoteDo } from './settings.js';
import * as evo from './evo.js';
import * as ai from './ai.js';
import * as audio from './audio.js';
import { pixCopiaECola } from './pix.js';
import { broadcast } from './bus.js';

export const ETAPAS = [
  { id: 'novo', nome: 'Novo lead' },
  { id: 'conversando', nome: 'Em atendimento' },
  { id: 'fotos', nome: 'Aguardando selfies' },
  { id: 'pagamento', nome: 'Aguardando Pix' },
  { id: 'comprovante', nome: 'Comprovante p/ aprovar' },
  { id: 'gerando', nome: 'Gerando fotos' },
  { id: 'entregue', nome: 'Entregue' },
  { id: 'followup', nome: 'Follow-up (não pagou)' },
  { id: 'perdido', nome: 'Perdidos' },
];
const IDS_ETAPAS = ETAPAS.map((e) => e.id);
const TIPO_TEXTO = { aniversario: 'de aniversário', corporativo: 'corporativo' };
// selfies de referência: com menos de 3 o rosto sai estranho; acima de 5 usamos as 5 mais recentes
const MIN_SELFIES = 3;
const MAX_SELFIES = 5;
// insatisfação: evitar reembolso ao máximo. A Juliana tenta reverter 3 vezes antes de aceitar; refaz sem custo até 2 vezes
const TENTATIVAS_ANTES_DO_REEMBOLSO = 3;
const MAX_REFACOES = 3;
const PASSOS_RETENCAO = [
  'Agora acolha com carinho e pergunte o que exatamente ela não gostou (quais fotos, o rosto, a roupa, o cenário, as poses) e o que poderia ficar melhor.',
  'Agora ofereça refazer SEM CUSTO com os ajustes que ela quiser (se o rosto não ficou parecido, peça selfies melhores: de frente, boa luz, sem filtro).',
  'Agora faça a última tentativa: reforce que o objetivo é ela amar as fotos e ofereça refazer do jeito dela, com toda a atenção da equipe.',
];
const ROTULO = { imagem: '📷 Foto', documento: '📄 Documento', audio: '🎤 Áudio', video: '🎬 Vídeo', figurinha: 'Figurinha' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const agora = () => new Date().toISOString();
const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const cap = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
const primeiroNome = (l) => (l.nome || l.pushName || '').trim().split(/\s+/)[0] || '';
const nomeOuNumero = (l) => `${l.nome || l.pushName || 'Sem nome'} (${String(l.numero).split('@')[0]})`;

// ================================================================ leads

export function resumo(l) {
  const ult = l.mensagens[l.mensagens.length - 1];
  return {
    id: l.id,
    numero: l.numero,
    nome: l.nome || l.pushName || '',
    etapa: l.etapa,
    tipo: l.tipo,
    idade: l.idade ?? null,
    pacote: l.pacote ?? null,
    conferenciaOk: l.conferencia ? l.conferencia.ok : null,
    reembolso: l.reembolso ? { pedidoEm: l.reembolso.pedidoEm, feitoEm: l.reembolso.feitoEm || null, valor: l.reembolso.valor } : null,
    refacoes: l.refacoes || 0,
    detalhes: l.detalhes,
    origem: l.origem,
    pausado: l.pausado,
    erro: l.erro,
    progresso: l.progresso || null,
    followup: l.followup
      ? {
          enviados: l.followup.enviados,
          lembretes: cadencia(l.followup).length - 1, // sem contar a despedida
          motivo: MOTIVO_CURTO[l.followup.etapaAnterior] || 'conversa',
          encerrado: !!l.followup.encerrado,
          proximo: proximoFollowup(l),
        }
      : null,
    vendas: l.vendas,
    valorTotal: l.valorTotal,
    fotos: l.fotos.length,
    geradas: l.geradas.length,
    criadoEm: l.criadoEm,
    atualizadoEm: l.atualizadoEm,
    etapaEm: l.etapaEm,
    ultima: ult ? { de: ult.de, texto: (ult.tipo === 'audio' && ult.texto ? '🎤 ' : '') + (ult.texto || ROTULO[ult.tipo] || ''), em: ult.em } : null,
  };
}

function tocar(lead) {
  lead.atualizadoEm = agora();
  save(lead.id);
  broadcast('lead', resumo(lead));
}

function mudarEtapa(lead, etapa) {
  if (lead.etapa === etapa) return;
  lead.etapa = etapa;
  lead.etapaEm = agora();
  tocar(lead);
  enviarWebhookLead('etapa', lead);
}

function addMsg(lead, m) {
  const item = { em: agora(), ...m };
  lead.mensagens.push(item);
  if (lead.mensagens.length > 400) {
    const corte = lead.mensagens.length - 400;
    lead.mensagens.splice(0, corte);
    lead.cursor = Math.max(0, (lead.cursor || 0) - corte);
  }
  tocar(lead);
  return item;
}

function criarLead(id, jid, pushName) {
  const lead = {
    id,
    jid,
    numero: jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : jid,
    nome: '',
    pushName: pushName || '',
    etapa: 'novo',
    tipo: null,
    detalhes: '',
    origem: null,
    fotos: [],
    comprovante: null,
    geradas: [],
    mensagens: [],
    cursor: 0,
    pausado: false,
    erro: null,
    vendas: 0,
    valorTotal: 0,
    criadoEm: agora(),
    atualizadoEm: agora(),
    etapaEm: agora(),
  };
  db().leads[id] = lead;
  return lead;
}

// ================================================================ avisos / envio de leads

async function avisarDono(texto) {
  const { numeroAvisos } = getSettings();
  if (!numeroAvisos) return;
  try {
    await evo.enviarTexto(numeroAvisos, texto);
  } catch (e) {
    console.error('[aviso dono]', e.message);
  }
}

async function enviarWebhookLead(evento, lead) {
  const { webhookLeads } = getSettings();
  if (!webhookLeads) return;
  try {
    await fetch(webhookLeads, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ evento, data: agora(), lead: resumo(lead) }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    console.error('[webhook leads]', e.message);
  }
}

// ================================================================ envio humanizado

const enviadasRecentes = new Map(); // texto -> timestamp (para não confundir eco com resposta manual)
function lembrarEnviada(texto) {
  const t = Date.now();
  enviadasRecentes.set(String(texto).trim(), t);
  for (const [k, v] of enviadasRecentes) if (t - v > 10 * 60000) enviadasRecentes.delete(k);
}

// Uma fila de fala por cliente: as mensagens nunca se misturam (ex: aprovação chegando enquanto ela digita,
// ou a cliente mandando mensagem enquanto as fotos do ensaio estão sendo enviadas)
const filasFala = new Map();
const falar = (lead, mensagens, opcoes) => emOrdem(lead, () => falarAgora(lead, mensagens, opcoes));
function emOrdem(lead, tarefa) {
  const anterior = filasFala.get(lead.id) || Promise.resolve();
  const atual = anterior.catch(() => {}).then(tarefa);
  filasFala.set(lead.id, atual);
  atual
    .finally(() => {
      if (filasFala.get(lead.id) === atual) filasFala.delete(lead.id);
    })
    .catch(() => {});
  return atual;
}

async function falarAgora(lead, mensagens, { rapido = false } = {}) {
  for (const bruto of mensagens) {
    const texto = String(bruto || '').trim();
    if (!texto) continue;
    const ms = rapido ? 900 : Math.min(1500 + texto.length * 40, 7000);
    await Promise.all([evo.digitando(lead.numero, ms).catch(() => {}), sleep(ms)]);
    lembrarEnviada(texto);
    await evo.enviarTexto(lead.numero, texto);
    addMsg(lead, { de: 'juliana', tipo: 'texto', texto });
  }
}

// ================================================================ webhook da Evo GO

const vistas = new Set();
function jaVista(id) {
  if (!id) return false;
  if (vistas.has(id)) return true;
  vistas.add(id);
  if (vistas.size > 5000) vistas.delete(vistas.values().next().value);
  return false;
}

const normJid = (j) => {
  const [usuario, servidor] = String(j || '').split('@');
  return servidor ? `${usuario.split(':')[0]}@${servidor}` : '';
};

function escolherJid(info) {
  const chat = normJid(info.Chat);
  if (chat.endsWith('@s.whatsapp.net')) return chat;
  const alternativas = (info.IsFromMe ? [info.RecipientAlt] : [info.SenderAlt, info.Sender]).map(normJid);
  return alternativas.find((j) => j.endsWith('@s.whatsapp.net')) || chat;
}

function desembrulhar(m) {
  let msg = m || {};
  for (let i = 0; i < 4; i++) {
    const dentro =
      msg.ephemeralMessage?.message ||
      msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message ||
      msg.viewOnceMessageV2Extension?.message ||
      msg.documentWithCaptionMessage?.message;
    if (!dentro) break;
    msg = dentro;
  }
  return msg;
}

function lerMensagem(m) {
  const msg = desembrulhar(m);
  if (msg.conversation) return { tipo: 'texto', texto: msg.conversation, interna: msg };
  if (msg.extendedTextMessage?.text) return { tipo: 'texto', texto: msg.extendedTextMessage.text, interna: msg };
  if (msg.imageMessage) return { tipo: 'imagem', texto: msg.imageMessage.caption || '', mime: msg.imageMessage.mimetype, interna: msg };
  if (msg.documentMessage)
    return { tipo: 'documento', texto: msg.documentMessage.caption || msg.documentMessage.fileName || '', mime: msg.documentMessage.mimetype, interna: msg };
  if (msg.audioMessage) return { tipo: 'audio', texto: '', mime: msg.audioMessage.mimetype, interna: msg };
  if (msg.videoMessage) return { tipo: 'video', texto: msg.videoMessage.caption || '', interna: msg };
  if (msg.stickerMessage) return { tipo: 'figurinha', texto: '', interna: msg };
  const resposta =
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.title ||
    msg.templateButtonReplyMessage?.selectedDisplayText;
  if (resposta) return { tipo: 'texto', texto: resposta, interna: msg };
  return null; // reação, protocolo, etc.
}

// procura uma chave em qualquer profundidade (o contextInfo do anúncio fica dentro do tipo de mensagem)
function acharChave(obj, nomes, prof = 0) {
  if (!obj || typeof obj !== 'object' || prof > 6) return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'base64') continue;
    if (nomes.includes(k)) return v;
    const achado = acharChave(v, nomes, prof + 1);
    if (achado !== undefined) return achado;
  }
  return undefined;
}

const pegar = (o, ...chaves) => {
  for (const k of chaves) if (o?.[k]) return o[k];
  return '';
};

// Mensagem que veio de anúncio "Clique para o WhatsApp" (Meta). Campos do whatsmeow: sourceID, sourceURL, ctwaClid...
function lerAnuncio(m) {
  const ad = acharChave(m, ['externalAdReply', 'ExternalAdReply']);
  const entrada = String(acharChave(m, ['entryPointConversionSource', 'EntryPointConversionSource']) || '');
  const conversao = String(acharChave(m, ['conversionSource', 'ConversionSource']) || '');
  const adValido =
    ad &&
    (/^ad$/i.test(String(pegar(ad, 'sourceType', 'SourceType'))) ||
      pegar(ad, 'sourceID', 'sourceId', 'SourceID') ||
      pegar(ad, 'ctwaClid', 'CtwaClid') ||
      ad.showAdAttribution === true);
  if (!adValido && !/^ctwa/i.test(entrada) && !/(^|_)ads?$/i.test(conversao)) return null;
  return {
    anuncio: true,
    titulo: pegar(ad, 'title', 'Title'),
    texto: pegar(ad, 'body', 'Body'),
    url: pegar(ad, 'sourceURL', 'sourceUrl', 'SourceURL'),
    adId: String(pegar(ad, 'sourceID', 'sourceId', 'SourceID')),
    plataforma: pegar(ad, 'sourceApp', 'sourceType') || entrada || conversao,
    ctwaClid: pegar(ad, 'ctwaClid', 'CtwaClid'),
  };
}

// ================================================================ proteção da base existente
// A Juliana SÓ conversa com leads novos que vieram de anúncio. Nunca com:
//  - grupos, listas de transmissão, status e canais
//  - contatos salvos/conhecidos do WhatsApp (sincronizados da Evo GO)
//  - conversas que já existiam (histórico ao conectar, mensagens antigas, conversas em que você falou primeiro)

const INDIVIDUAL = /@(s\.whatsapp\.net|lid)$/;
const ignorados = { grupo: 0, base: 0, semAnuncio: 0, antigas: 0 };
let ultimaSincronizacao = null;

function usuariosDa(info) {
  const jids = [info.Chat, info.Sender, info.SenderAlt, info.RecipientAlt].map(normJid).filter((j) => INDIVIDUAL.test(j));
  return [...new Set(jids.map((j) => j.split('@')[0]))];
}

const naBase = (usuarios) => usuarios.some((u) => db().base?.[u]);

function acharLead(id, usuarios) {
  const leads = db().leads;
  return (
    leads[id] ||
    usuarios.map((u) => leads[u]).find(Boolean) ||
    Object.values(leads).find((l) => l.ids?.some((x) => usuarios.includes(x)))
  );
}

export function adicionarBase(usuarios, origem) {
  const d = db();
  d.base ||= {};
  let novos = 0;
  const deLeads = new Set(Object.values(d.leads).flatMap((l) => l.ids || [l.id]));
  for (const u of usuarios) {
    if (!u || d.leads[u] || deLeads.has(u) || d.base[u]) continue;
    d.base[u] = origem;
    novos++;
  }
  if (novos) save();
  return novos;
}

// 55 + DDD + últimos 8 dígitos (ignora o 9º dígito)
const chaveNumero = (d) => (d.length >= 12 ? d.slice(0, 4) + d.slice(-8) : d);
function ehNumeroTeste(usuarios, cfg) {
  const testes = String(cfg.numerosTeste || '')
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(chaveNumero);
  return testes.length > 0 && usuarios.some((u) => /^\d+$/.test(u) && testes.includes(chaveNumero(u)));
}

let sincronizando = false;
export async function sincronizarBase(motivo) {
  if (sincronizando || !db().instancia?.token) return;
  sincronizando = true;
  try {
    const jids = await evo.contatos();
    const usuarios = jids.map(normJid).filter((j) => INDIVIDUAL.test(j)).map((j) => j.split('@')[0]);
    const novos = adicionarBase(usuarios, 'contato');
    ultimaSincronizacao = agora();
    console.log(`  [base] ${jids.length} contatos lidos do WhatsApp, ${novos} novos protegidos (${motivo})`);
    broadcast('status', { evento: 'base' });
  } catch (e) {
    console.error('  [base] não consegui ler os contatos:', e.message);
  } finally {
    sincronizando = false;
  }
}

function lerHistorico(data) {
  const conversas = acharChave(data, ['conversations', 'Conversations']);
  if (!Array.isArray(conversas)) return 0;
  const usuarios = conversas
    .flatMap((c) => [c?.id, c?.ID, c?.Id, c?.newJID, c?.oldJID, c?.lidJID, c?.pnJID])
    .map(normJid)
    .filter((j) => INDIVIDUAL.test(j))
    .map((j) => j.split('@')[0]);
  return adicionarBase(usuarios, 'historico');
}

export const protecao = () => ({
  baseProtegida: Object.keys(db().base || {}).length,
  ignorados: { ...ignorados },
  ultimaSincronizacao,
});

// últimos 4 dígitos do número (prefere o telefone ao LID) para os logs
const finalDe = (usuarios) => String(usuarios.find((u) => u.length <= 13) || usuarios[0] || '').slice(-4);

function registrarSemAnuncio(usuarios, data) {
  ignorados.semAnuncio++;
  // log sem conteúdo: só os tipos de campo, para conferir a detecção de anúncio
  const msg = desembrulhar(data?.Message);
  const tipo = Object.keys(msg).filter((k) => k !== 'base64');
  const ctx = acharChave(msg, ['contextInfo']);
  const final = finalDe(usuarios);
  console.log(`  [ignorado] ****${final} não veio de anúncio (campos: ${tipo.join(',')}${ctx ? ' | contextInfo: ' + Object.keys(ctx).join(',') : ''})`);
}

const EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'm4a',
};

async function salvarMidia(lead, data, lida) {
  let b64 = data?.Message?.base64 || data?.base64 || '';
  try {
    if (!b64 && data?.Message?.mediaUrl) {
      const r = await fetch(data.Message.mediaUrl, { signal: AbortSignal.timeout(60000) });
      b64 = Buffer.from(await r.arrayBuffer()).toString('base64');
    }
    if (!b64) b64 = await evo.baixarMidia(lida.interna);
  } catch (e) {
    console.error('[mídia]', e.message);
  }
  b64 = String(b64 || '').replace(/^data:[^;]+;base64,/, '');
  if (!b64) return null;
  const mime = String(lida.mime || '').split(';')[0];
  const ext = EXT[mime] || { imagem: 'jpg', audio: 'ogg' }[lida.tipo] || 'bin';
  return salvarArquivo(lead.id, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`, Buffer.from(b64, 'base64'));
}

export async function receberWebhook(body) {
  const { event, data } = body || {};
  if (event === 'Message') return receberMensagem(data);
  if (event === 'HistorySync') {
    const novos = lerHistorico(data);
    if (novos) console.log(`  [base] ${novos} conversas antigas protegidas (histórico do WhatsApp)`);
    return;
  }
  if (['Connected', 'PairSuccess', 'OfflineSyncCompleted'].includes(event)) setTimeout(() => sincronizarBase(event), 3000);
  if (['Connected', 'LoggedOut', 'PairSuccess', 'QRSuccess', 'QRTimeout', 'Disconnected', 'QRCode'].includes(event)) {
    broadcast('status', { evento: event });
  }
}

async function receberMensagem(data) {
  const info = data?.Info || {};
  // TRAVA 1: só conversa individual (nada de grupo, transmissão, status ou canal)
  if (info.IsGroup || !INDIVIDUAL.test(normJid(info.Chat))) {
    ignorados.grupo++;
    return;
  }
  if (jaVista(info.ID)) return;

  const lida = lerMensagem(data?.Message);
  if (!lida) return;
  const jid = escolherJid(info);
  if (!jid) return;
  const id = jid.split('@')[0].replace(/[^\w-]/g, '_');
  const usuarios = usuariosDa(info);
  const cfg = getSettings();
  let lead = acharLead(id, usuarios);
  if (lead) {
    // a mesma pessoa pode aparecer como número (@s.whatsapp.net) ou como LID (@lid)
    lead.ids = [...new Set([...(lead.ids || [lead.id]), ...usuarios])];
    if (String(lead.numero).includes('@') && jid.endsWith('@s.whatsapp.net')) lead.numero = jid.split('@')[0];
  }

  // mensagem enviada pelo próprio WhatsApp do dono (celular/WhatsApp Web)
  if (info.IsFromMe) {
    // conversa sua com alguém que não é lead: essa pessoa vira base protegida
    if (!lead) return void adicionarBase(usuarios, 'conversa');
    if (lida.texto && enviadasRecentes.has(lida.texto.trim())) return; // eco do que o bot mandou
    addMsg(lead, { de: 'humano', tipo: lida.tipo, texto: lida.texto });
    if (lida.tipo === 'texto' && cfg.pausarAoResponder && !lead.pausado) {
      lead.pausado = true;
      tocar(lead);
    }
    return;
  }

  const anuncio = lerAnuncio(data?.Message);
  if (!lead) {
    if (!ehNumeroTeste(usuarios, cfg)) {
      // TRAVA 2: contato ou conversa que já existia no seu WhatsApp
      if (naBase(usuarios)) {
        ignorados.base++;
        console.log(`  [ignorado] ****${finalDe(usuarios)} é contato/conversa que já existia no seu WhatsApp`);
        return;
      }
      // TRAVA 3: mensagem antiga chegando na sincronização = conversa que já existia
      const ts = Date.parse(info.Timestamp || '');
      if (Number.isFinite(ts) && Date.now() - ts > 10 * 60000) {
        ignorados.antigas++;
        adicionarBase(usuarios, 'historico');
        return;
      }
      // TRAVA 4: só vira lead quem chegou pelo anúncio
      if (!anuncio) return registrarSemAnuncio(usuarios, data);
    }
    lead = criarLead(id, jid, info.PushName);
    lead.ids = [...new Set([id, ...usuarios])];
    lead.origem = anuncio;
    enviarWebhookLead('novo_lead', lead);
    if (cfg.avisarNovoLead) {
      avisarDono(`🔔 Novo lead: ${nomeOuNumero(lead)}${anuncio ? `\nVeio do anúncio: ${anuncio.titulo || anuncio.adId || 'sim'}` : ''}`);
    }
  } else {
    if (!lead.origem && anuncio) lead.origem = anuncio;
    if (info.PushName) lead.pushName = info.PushName;
    if (lead.etapa === 'followup' || lead.etapa === 'perdido') sairDoFollowup(lead); // respondeu: volta para onde estava
  }

  const arquivo = ['imagem', 'documento', 'audio'].includes(lida.tipo) ? await salvarMidia(lead, data, lida) : null;
  const ts = Date.parse(info.Timestamp || '');
  const antiga = Number.isFinite(ts) && Date.now() - ts > 12 * 3600 * 1000;
  const m = addMsg(lead, { de: 'cliente', tipo: lida.tipo, texto: lida.texto, arquivo, ...(antiga ? { antiga: true } : {}) });
  if (lida.tipo === 'audio' && !antiga) {
    transcrevendo.set(lead.id, (transcrevendo.get(lead.id) || 0) + 1);
    agendar(lead.id); // segura a resposta enquanto transcreve
    await transcreverAudio(lead, m, lida.mime);
  }
  agendar(lead.id);
}

// ================================================================ áudios das clientes

const transcrevendo = new Map(); // lead -> áudios sendo transcritos (a Juliana espera terminar para responder)

async function transcreverAudio(lead, m, mime) {
  try {
    if (!m.arquivo) throw new Error('não consegui baixar o áudio');
    const t0 = Date.now();
    m.texto = await audio.transcrever(fs.readFileSync(caminhoAbsoluto(m.arquivo)), mime);
    m.transcrito = true;
    console.log(`  [áudio] ****${String(lead.id).slice(-4)} transcrito em ${((Date.now() - t0) / 1000).toFixed(1)}s${m.texto ? '' : ' (sem fala)'}`);
  } catch (e) {
    console.error(`  [áudio] ****${String(lead.id).slice(-4)} não consegui transcrever:`, e.message);
  } finally {
    const n = (transcrevendo.get(lead.id) || 1) - 1;
    if (n > 0) transcrevendo.set(lead.id, n);
    else transcrevendo.delete(lead.id);
    tocar(lead);
  }
}

// ================================================================ fila por cliente (agrupa mensagens seguidas)

const timers = new Map();
const ocupados = new Set();
const deNovo = new Set();

function agendar(id) {
  clearTimeout(timers.get(id));
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      processar(id);
    }, env.debounceMs)
  );
}

async function processar(id) {
  const lead = db().leads[id];
  if (!lead) return;
  if (transcrevendo.get(id)) return agendar(id); // ainda ouvindo um áudio dela
  if (ocupados.has(id)) return deNovo.add(id);
  ocupados.add(id);
  try {
    await turno(lead);
    if (lead.erro?.startsWith('IA:')) {
      lead.erro = null;
      tocar(lead);
    }
  } catch (e) {
    console.error(`[juliana ${id}]`, e);
    lead.erro = 'IA: ' + e.message;
    tocar(lead);
    avisarDono(`⚠️ A Juliana não conseguiu responder ${nomeOuNumero(lead)}: ${e.message}`);
  } finally {
    ocupados.delete(id);
    if (deNovo.delete(id)) agendar(id);
  }
}

// ================================================================ prompt

const INSTRUCAO_ETAPA = {
  novo: 'Primeiro contato. Cumprimente com simpatia, apresente-se como Juliana e descubra qual estilo ela quer (aniversário ou corporativo), a menos que ela já tenha dito. Se ela veio de um anúncio, use o tema do anúncio como gancho.',
  conversando:
    'Faça um briefing rápido antes das selfies, UMA pergunta por mensagem, para o ensaio sair do jeito dela e não precisar refazer: ' +
    '1) estilo (aniversário ou corporativo); 2) no aniversário, QUANTOS ANOS ela vai fazer (o número vai nos balões; corporativo: área de atuação); ' +
    '3) a ROUPA que ela quer nas fotos (cor e estilo, ex: vestido preto longo, blazer azul-marinho); 4) as cores da decoração (aniversário) ou a cor do fundo (corporativo). ' +
    'Se ela comentar cabelo, maquiagem, acessórios ou enquadramento (ex: mais fechado no rosto), anote nos detalhes. Se ela disser que tanto faz, sugira uma opção elegante e anote. ' +
    'Apresente o pacote e o preço quando ela demonstrar interesse ou perguntar. Com estilo, idade (aniversário) e roupa definidos, peça as selfies (acao "pedir_fotos").',
  fotos:
    'Você está aguardando as selfies: no MÍNIMO 3 e no máximo 5. Se ela ainda não mandou nenhuma, lembre com carinho como devem ser as fotos. Se mandou menos de 3 (veja "selfies recebidas"), elogie e peça as que faltam, explicando que com mais fotos o ensaio fica muito mais parecido com ela. Com 3 ou mais, elogie, confirme rapidinho algum detalhe importante que esteja faltando (no aniversário, se ainda não souber quantos anos ela vai fazer, pergunte antes) e siga para o pagamento (acao "enviar_pagamento").',
  pagamento:
    'Os dados do Pix já foram enviados. Aguarde o comprovante, tire dúvidas e incentive com carinho a finalizar. Se ela pedir a chave/dados do Pix de novo, use acao "enviar_pagamento". Se ela quiser trocar de pacote, confirme o novo pacote no campo "pacote": o sistema manda um Pix novo com o valor certo.',
  comprovante: 'O comprovante foi recebido e está sendo conferido. Tranquilize a cliente: assim que confirmar, o ensaio começa.',
  gerando: 'O pagamento foi confirmado e o ensaio está sendo produzido agora. Diga que as fotos chegam {prazo}, aqui mesmo no WhatsApp.',
  entregue:
    'O ensaio já foi entregue. Agradeça, pergunte o que ela achou e peça para indicar para as amigas. Se ela não gostou, siga o roteiro de insatisfação (nunca ofereça reembolso de cara). Se ela quiser um novo ensaio (outro estilo), é uma nova compra: defina o estilo e use acao "pedir_fotos".',
  followup:
    'A cliente parou de responder e você está fazendo o acompanhamento (follow-up) para retomar a conversa: seja gentil, breve e nada insistente.',
};

function promptSistema(lead, cfg) {
  const ps = pacotes(cfg);
  const escolhido = lead.pacote ? pacoteDo(lead, cfg) : null;
  const origem = lead.origem?.anuncio
    ? `Sim, veio de anúncio${lead.origem.titulo ? `: "${lead.origem.titulo}"` : ''}${lead.origem.texto ? ` — "${lead.origem.texto}"` : ''}`
    : 'Não identificado';
  return `Você é a Juliana, consultora da "${cfg.marca}" no WhatsApp.

## O que vendemos
Ensaios fotográficos feitos com inteligência artificial a partir de selfies da cliente. Somente dois estilos:
1. Ensaio de ANIVERSÁRIO: fotos glamourosas de comemoração (balões, bolo, cenário de festa, roupa elegante).
2. Ensaio CORPORATIVO: fotos profissionais para LinkedIn, crachá, site e redes sociais (blazer, fundo de estúdio ou escritório).
Não fazemos outros tipos (casamento, gestante, infantil, edição de fotos, vídeos etc.). Se pedirem, explique com gentileza e ofereça os dois estilos.

## Pacotes e preços (SOMENTE estes ${ps.length}, nunca outros)
${ps.map((p) => `- ${p.principal ? 'PACOTE PRINCIPAL: ' : ''}${p.fotos} fotos por ${brl(p.preco)}`).join('\n')}
- Ofereça SEMPRE o pacote principal primeiro e defenda o valor dele (mais fotos e sai mais barato por foto).
- Só se ela não quiser o principal (achar caro, disser que não precisa de tantas fotos ou pedir algo menor), ofereça o próximo pacote menor, UM de cada vez, do maior para o menor. Nunca pule direto para o menor.${
    ps.some((p) => p.fotos > ps[0].fotos) ? '\n- Se ela quiser mais fotos que o principal, ofereça o pacote maior.' : ''
  }
- Pagamento via Pix. Entrega ${cfg.prazo}, aqui mesmo no WhatsApp.
- Nunca invente desconto, outro preço, outra quantidade de fotos, brinde ou prazo diferente.

## Como funciona (explique de forma simples quando fizer sentido)
1. A cliente escolhe o estilo e conta os detalhes.
2. Envia de 3 a 5 selfies (mínimo 3): rosto bem visível, de frente e de ângulos um pouco diferentes, com boa luz, sem óculos escuros, sem filtro, sem figurinha ou recorte, e só ela na foto.
3. Faz o Pix e manda o comprovante.
4. Recebe as fotos prontas aqui no WhatsApp.

## Seu jeito
- Humana, calorosa, educada e animada, como uma atendente brasileira simpática. Chame pelo primeiro nome quando souber.
- Mensagens curtas de WhatsApp: 1 a 3 balões, cada um com no máximo 2 ou 3 frases. Nada de textão, listas longas ou linguagem de robô.
- No máximo 1 emoji por balão, e não em todos.
- Faça uma pergunta por vez para conduzir a venda.
- Gere desejo ("vai ficar lindo", "suas fotos vão arrasar no LinkedIn") sem exagerar.
- Diante de objeções (preço, medo de não ficar parecida), acolha e responda com segurança: as fotos são criadas a partir do rosto dela.
- Se perguntarem se você é robô ou IA, seja honesta com leveza: você é a assistente virtual da ${cfg.marca} e a equipe acompanha os atendimentos.
- Se o assunto fugir do atendimento, volte com gentileza para o ensaio.
- Nunca peça dados sensíveis (CPF, senha, cartão).

## Se ela não gostou ou pedir o dinheiro de volta (evite o reembolso AO MÁXIMO)
Siga esta ordem, uma etapa por mensagem, sempre acolhedora e sem discutir:
1. Acolha e entenda: pergunte o que ela não gostou e o que poderia ficar melhor.
2. Ofereça refazer SEM CUSTO com os ajustes que ela pedir (e selfies melhores, se o rosto não ficou parecido). Quando ela aceitar, use acao "refazer" e descreva os ajustes no campo "ajustes".
3. Se ainda resistir, reforce com carinho que o objetivo é ela amar as fotos e faça uma última oferta de refazer do jeito dela.
4. Só se ela continuar insistindo muito no dinheiro de volta depois de tudo isso: diga que o reembolso é feito em até 1 hora e use acao "reembolso".
Nunca ofereça reembolso por iniciativa própria. Marque "insatisfeita": true sempre que ela estiver reclamando ou pedindo o dinheiro de volta.

## Etapa atual do atendimento: ${lead.etapa}
${INSTRUCAO_ETAPA[lead.etapa].replace('{prazo}', lead.etapa === 'gerando' ? textoPrazo(minutosAteFicarPronto(lead), cfg) : cfg.prazo)}

## Dados da cliente
- Nome: ${lead.nome || lead.pushName || 'não sabemos ainda'}
- Estilo escolhido: ${lead.tipo || 'ainda não definido'}
- Idade que vai fazer (aniversário): ${lead.idade > 0 ? `${lead.idade} anos` : lead.idade === 0 ? 'ela preferiu não dizer' : 'NÃO SABEMOS AINDA'}
- Roupa para as fotos: ${lead.roupa || 'NÃO SABEMOS AINDA (pergunte antes das selfies)'}
- Cores da decoração / do fundo: ${lead.cores || 'ainda não definidas (pergunte; se ela não ligar, rosé e dourado no aniversário, cinza no corporativo)'}
- Detalhes/preferências: ${lead.detalhes || 'nenhum ainda'}
- Pacote escolhido: ${escolhido ? `${escolhido.fotos} fotos (${brl(escolhido.preco)})` : `ainda não escolheu (vale o principal: ${ps[0].fotos} fotos por ${brl(ps[0].preco)})`}
- Selfies recebidas: ${lead.fotos.length} (precisamos de no mínimo ${MIN_SELFIES} e no máximo ${MAX_SELFIES})
- Compra: ${lead.vendas > 0 ? `pagou o pacote de ${lead.pacoteVendido || pacoteDo(lead, cfg).fotos} fotos` : 'ainda não comprou'}
${lead.vendas > 0 ? `- Refações sem custo já usadas: ${lead.refacoes || 0} de ${MAX_REFACOES}\n- Tentativas de reverter a insatisfação: ${lead.retencao || 0} de ${TENTATIVAS_ANTES_DO_REEMBOLSO}\n` : ''}${lead.reembolso ? `- REEMBOLSO JÁ SOLICITADO: diga que a equipe já está fazendo, em até 1 hora.\n` : ''}- Veio de anúncio: ${origem}
${cfg.instrucoesExtras ? `\n## Instruções extras da equipe\n${cfg.instrucoesExtras}\n` : ''}
## Formato da resposta
Responda SOMENTE com um JSON válido, sem nenhum texto fora dele:
{"mensagens": ["balão 1", "balão 2"], "nome": "primeiro nome da cliente ou null", "tipo": "aniversario" | "corporativo" | null, "idade": quantos anos ela vai fazer (número), 0 se ela preferir não dizer, ou null se ainda não sabe, "pacote": quantidade de fotos do pacote que ela escolheu (${ps.map((p) => p.fotos).join(', ')}) ou null se ela ainda não escolheu, "roupa": "roupa que ela quer nas fotos (cor e estilo) ou null", "cores": "cores da decoração (aniversário) ou do fundo (corporativo) ou null", "detalhes": "resumo atualizado das preferências (idade, cores, tema, roupa, área de atuação) ou null", "insatisfeita": true | false, "ajustes": "o que mudar nas fotos (só com acao refazer) ou null", "acao": "nenhuma" | "pedir_fotos" | "enviar_pagamento" | "refazer" | "reembolso" | "humano"}

Regras da "acao":
- "pedir_fotos": o estilo e a roupa já estão definidos (no aniversário, a idade também) e você está pedindo as selfies agora.
- "enviar_pagamento": a cliente já mandou pelo menos ${MIN_SELFIES} selfies e está tudo certo para seguir. NÃO escreva chave Pix nem valor: o sistema envia os dados do Pix (com o valor do pacote escolhido; se ela não escolheu, o principal) logo depois das suas mensagens. Só diga algo como "vou te passar os dados do Pix 👇".
- "refazer": ela já recebeu o ensaio, não gostou e aceitou refazer sem custo; descreva os ajustes no campo "ajustes".
- "reembolso": SOMENTE no fim do roteiro de insatisfação, se ela insistir muito no dinheiro de volta.
- "humano": ela pediu para falar com uma pessoa, fez uma reclamação séria ou pediu algo que você não pode resolver.
- "nenhuma": nos outros casos.`;
}

const QUEM = { cliente: 'Cliente', juliana: 'Juliana', humano: 'Equipe (humano)', sistema: 'Sistema' };

function promptConversa(lead, eventos, pedido = 'Responda agora à(s) última(s) mensagem(ns) da cliente, no formato JSON combinado.') {
  const historico = lead.mensagens
    .slice(-40)
    .map((m) => {
      const midia = m.tipo !== 'texto' ? `[${ROTULO[m.tipo] || m.tipo}]` : '';
      return `${QUEM[m.de] || m.de}: ${[midia, m.texto].filter(Boolean).join(' ')}`;
    })
    .join('\n');
  return `Histórico da conversa (do mais antigo para o mais recente):
${historico}
${eventos.length ? `\nObservações do sistema:\n- ${eventos.join('\n- ')}\n` : ''}
${pedido}`;
}

const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const vazio = (v) => v == null || ['', 'null', 'undefined', 'nenhum'].includes(String(v).trim().toLowerCase());

function normalizarResposta(r) {
  const mensagens = (Array.isArray(r.mensagens) ? r.mensagens : [r.mensagens])
    .filter((m) => typeof m === 'string' && m.trim())
    .slice(0, 4);
  const tipo = semAcento(r.tipo);
  const anos = parseInt(r.idade, 10);
  return {
    mensagens,
    nome: vazio(r.nome) ? null : String(r.nome).trim().slice(0, 60),
    tipo: tipo.startsWith('aniv') ? 'aniversario' : tipo.startsWith('corp') ? 'corporativo' : null,
    idade: anos === 0 ? 0 : anos >= 1 && anos <= 120 ? anos : null,
    pacote: parseInt(r.pacote, 10) || null, // validado contra os pacotes que existem no turno
    roupa: vazio(r.roupa) ? null : String(r.roupa).trim().slice(0, 200),
    cores: vazio(r.cores) ? null : String(r.cores).trim().slice(0, 200),
    detalhes: vazio(r.detalhes) ? null : String(r.detalhes).trim().slice(0, 500),
    insatisfeita: r.insatisfeita === true || r.insatisfeita === 'true',
    ajustes: vazio(r.ajustes) ? null : String(r.ajustes).trim().slice(0, 500),
    acao: ['pedir_fotos', 'enviar_pagamento', 'refazer', 'reembolso', 'humano'].includes(r.acao) ? r.acao : 'nenhuma',
  };
}

// ================================================================ turno de conversa

async function turno(lead) {
  const cfg = getSettings();
  const inicio = lead.cursor || 0;
  const novas = lead.mensagens.slice(inicio).filter((m) => m.de === 'cliente');
  lead.cursor = lead.mensagens.length;
  save(lead.id);
  if (!novas.length || novas.every((m) => m.antiga)) return;
  if (!cfg.juliaAtiva || lead.pausado) return;

  const imgs = novas.filter((m) => m.tipo === 'imagem' && m.arquivo).map((m) => m.arquivo);
  const docs = novas.filter((m) => m.tipo === 'documento' && m.arquivo).map((m) => m.arquivo);
  const eventos = [];
  const audios = novas.filter((m) => m.tipo === 'audio');
  if (audios.some((m) => m.texto))
    eventos.push('Mensagens marcadas com [🎤 Áudio] são áudios da cliente que você ouviu (o texto é o que ela falou). Responda normalmente ao que ela disse, sem mencionar transcrição.');
  if (audios.some((m) => !m.texto))
    eventos.push('A cliente mandou um áudio que não deu para entender (sem som ou com falha). Peça com carinho para ela mandar de novo ou escrever.');
  if (novas.some((m) => m.tipo === 'video')) eventos.push('A cliente mandou um vídeo, mas você não consegue assistir vídeos.');

  if (lead.etapa === 'pagamento' && (imgs.length || docs.length)) {
    let cls = { tipo: 'comprovante', valor: null, pdf: !!docs.length };
    if (docs.length) {
      // PDF com texto é lido e conferido igual à imagem; outros documentos ou PDF escaneado ficam para você aprovar
      if (/\.pdf$/i.test(docs[0])) cls = await ai.lerComprovantePdf(caminhoAbsoluto(docs[0])).catch(() => cls);
    } else cls = await ai.classificarImagem(caminhoAbsoluto(imgs.at(-1))).catch(() => ({ tipo: 'comprovante', valor: null }));
    if (cls.tipo === 'comprovante') {
      lead.comprovante = docs[0] || imgs.at(-1);
      lead.leitura = cls;
      const conf = conferirComprovante(lead, cfg);
      if (!conf.valorErrado) return receberComprovante(lead, conf);
      // valor menor que o do pacote: a Juliana explica e, se der, oferece o pacote que tem exatamente esse valor
      lead.conferencia = conf;
      const p = pacoteDo(lead, cfg);
      const cabe = pacotes(cfg).find((x) => x.fotos !== p.fotos && Math.abs(x.preco - conf.valor) < 0.01);
      eventos.push(
        `A cliente mandou um comprovante de ${brl(conf.valor)}, mas o pacote escolhido (${p.fotos} fotos) custa ${brl(p.preco)}. Explique a diferença com gentileza` +
          (cabe
            ? ` e pergunte se ela prefere ficar com o pacote de ${cabe.fotos} fotos, que custa exatamente ${brl(cabe.preco)} (se ela aceitar, coloque "pacote": ${cabe.fotos}).`
            : '. Peça para ela conferir o valor e diga que a equipe vai ajudar com a diferença.') +
          ' Não diga que o pagamento foi aprovado.'
      );
      avisarDono(`⚠️ Comprovante de ${nomeOuNumero(lead)} com valor diferente: ${brl(conf.valor)} (pacote de ${p.fotos} fotos = ${brl(p.preco)}). A Juliana está conversando com ela.`);
    } else if (cls.tipo === 'selfie') {
      lead.fotos.push(...imgs);
      eventos.push(`A cliente mandou mais ${imgs.length} selfie(s) (total ${lead.fotos.length}). Ela ainda NÃO mandou o comprovante do Pix.`);
    } else {
      eventos.push('A cliente mandou uma imagem que não parece comprovante nem selfie. Ela ainda NÃO mandou o comprovante do Pix.');
    }
  } else if (imgs.length && ['novo', 'conversando', 'fotos'].includes(lead.etapa)) {
    lead.fotos.push(...imgs);
    mudarEtapa(lead, 'fotos');
    eventos.push(`A cliente acabou de enviar ${imgs.length} foto(s). Total de selfies recebidas: ${lead.fotos.length}.`);
  } else if (imgs.length && lead.etapa === 'entregue' && lead.vendas > 0) {
    // depois da entrega, foto nova = selfie melhor para refazer (ou para um novo ensaio)
    lead.fotos.push(...imgs);
    eventos.push(`A cliente mandou ${imgs.length} nova(s) selfie(s) depois da entrega (servem para refazer o ensaio).`);
  } else if (imgs.length || docs.length) {
    eventos.push(`A cliente mandou ${imgs.length + docs.length} imagem(ns)/arquivo(s) nesta etapa.`);
  }

  const etapaAntes = lead.etapa;
  let r = normalizarResposta(await ai.conversarJSON(promptSistema(lead, cfg), promptConversa(lead, eventos)));
  // o ensaio foi entregue enquanto a IA pensava: descarta e responde de novo já sabendo da entrega
  if (etapaAntes === 'gerando' && lead.etapa === 'entregue') {
    lead.cursor = inicio;
    save(lead.id);
    return agendar(lead.id);
  }
  if (r.nome) lead.nome = r.nome;
  if (r.tipo) lead.tipo = r.tipo;
  if (r.idade != null) lead.idade = r.idade;
  if (r.roupa) lead.roupa = r.roupa;
  if (r.cores) lead.cores = r.cores;
  if (r.detalhes) lead.detalhes = r.detalhes;
  const pacoteAntes = pacoteDo(lead, cfg).fotos;
  if (r.pacote && pacotes(cfg).some((p) => p.fotos === r.pacote)) lead.pacote = r.pacote; // só os pacotes que existem
  const trocouPacote = pacoteDo(lead, cfg).fotos !== pacoteAntes;

  // travas da venda (a IA não passa por cima):
  //  - aniversário sem a idade: não pede selfies nem manda Pix antes de perguntar quantos anos ela vai fazer
  //  - menos de 3 selfies: não manda o Pix, pede as que faltam
  const bloqueio = () => {
    if (lead.tipo === 'aniversario' && lead.idade == null && ['pedir_fotos', 'enviar_pagamento'].includes(r.acao))
      return 'IMPORTANTE: você ainda não sabe quantos anos ela vai fazer. Antes de pedir as selfies ou mandar o Pix, pergunte isso agora com carinho (o número vai nos balões do ensaio). Use acao "nenhuma".';
    //  - sem saber a roupa: não pede selfies nem manda Pix (é o que mais gera refação)
    if (!lead.roupa && ['pedir_fotos', 'enviar_pagamento'].includes(r.acao))
      return 'IMPORTANTE: você ainda não sabe a roupa que ela quer nas fotos. Antes de pedir as selfies ou mandar o Pix, pergunte isso agora com carinho (cor e estilo; ex: vestido preto longo, blazer azul-marinho). Se ela disser que tanto faz, sugira uma opção elegante e preencha "roupa" com ela. Use acao "nenhuma".';
    if (r.acao === 'enviar_pagamento' && lead.fotos.length < MIN_SELFIES)
      return `IMPORTANTE: ela mandou só ${lead.fotos.length} selfie(s) e precisamos de no mínimo ${MIN_SELFIES} (de ${MIN_SELFIES} a ${MAX_SELFIES}) para o ensaio ficar parecido com ela. NÃO mande o Pix ainda: elogie e peça com carinho as que faltam (de frente e de ângulos um pouco diferentes, com boa luz, sem filtro). Use acao "nenhuma".`;
    //  - reembolso: só depois de 3 tentativas de reverter
    const tentativas = lead.retencao || 0;
    if (r.acao === 'reembolso' && lead.vendas > 0 && !lead.reembolso && tentativas < TENTATIVAS_ANTES_DO_REEMBOLSO)
      return `IMPORTANTE: ainda NÃO ofereça nem aceite reembolso (tentativa ${tentativas + 1} de ${TENTATIVAS_ANTES_DO_REEMBOLSO} de reverter). ${PASSOS_RETENCAO[tentativas]} Marque "insatisfeita": true e use acao "nenhuma" (ou "refazer", se ela aceitar refazer).`;
    //  - refação sem custo: no máximo 2 por compra
    if (r.acao === 'refazer' && (lead.refacoes || 0) >= MAX_REFACOES)
      return `IMPORTANTE: ela já usou as ${MAX_REFACOES} refações sem custo. Não ofereça outra refação nem reembolso: acolha e diga que a equipe vai olhar pessoalmente o caso dela agora. Use acao "humano".`;
    return null;
  };
  const aviso = bloqueio();
  if (aviso) {
    eventos.push(aviso);
    r = normalizarResposta(await ai.conversarJSON(promptSistema(lead, cfg), promptConversa(lead, eventos)));
    if (r.idade != null) lead.idade = r.idade;
    if (r.roupa) lead.roupa = r.roupa;
    if (r.cores) lead.cores = r.cores;
    if (bloqueio()) r.acao = aviso.includes('acao "humano"') ? 'humano' : 'nenhuma';
  }
  // cada resposta para uma cliente insatisfeita (que já comprou) conta como uma tentativa de reverter
  const reembolsoBarrado = !!aviso?.startsWith('IMPORTANTE: ainda NÃO ofereça nem aceite reembolso');
  if (lead.vendas > 0 && !lead.reembolso && (r.insatisfeita || reembolsoBarrado)) lead.retencao = (lead.retencao || 0) + 1;
  tocar(lead);

  // a dona pode ter pausado enquanto a IA pensava
  if (lead.pausado || !getSettings().juliaAtiva) return;
  await falar(lead, r.mensagens);

  // trocou de pacote depois do Pix: se o comprovante que ela já mandou cabe no pacote novo, segue para a conferência;
  // senão, manda um Pix novo com o valor do pacote novo
  if (trocouPacote && lead.etapa === 'pagamento') {
    if (lead.leitura && lead.comprovante) {
      const conf = conferirComprovante(lead, cfg);
      if (!conf.valorErrado) return receberComprovante(lead, conf);
    }
    r.acao = 'enviar_pagamento';
  }

  if (r.acao === 'pedir_fotos' && ['novo', 'conversando', 'entregue'].includes(lead.etapa)) {
    if (lead.etapa === 'entregue') {
      // novo pedido da mesma cliente
      lead.fotos = [...imgs];
      lead.geradas = [];
      lead.comprovante = null;
      lead.leitura = null;
      lead.conferencia = null;
      lead.pixEnviadoEm = null;
      if (!r.pacote) lead.pacote = null;
      lead.pacoteVendido = null;
      lead.retencao = 0;
      lead.refacoes = 0;
      lead.ajustes = null;
      lead.reembolso = null;
      if (!r.roupa) lead.roupa = null; // novo ensaio: pergunta a roupa de novo
      if (!r.cores) lead.cores = null;
    }
    mudarEtapa(lead, 'fotos');
  } else if (r.acao === 'enviar_pagamento' && lead.fotos.length >= MIN_SELFIES && ['novo', 'conversando', 'fotos', 'pagamento'].includes(lead.etapa)) {
    await enviarPix(lead, cfg);
    mudarEtapa(lead, 'pagamento');
  } else if (r.acao === 'refazer' && lead.vendas > 0 && lead.etapa === 'entregue' && (lead.refacoes || 0) < MAX_REFACOES) {
    // não gostou e aceitou refazer sem custo: gera o pacote de novo com os ajustes que ela pediu
    lead.refacoes = (lead.refacoes || 0) + 1;
    if (r.ajustes) lead.ajustes = lead.ajustes ? `${lead.ajustes}; ${r.ajustes}` : r.ajustes;
    avisarDono(`🔁 ${nomeOuNumero(lead)} não gostou e aceitou refazer sem custo (${lead.refacoes}/${MAX_REFACOES}). Ajustes: ${lead.ajustes || 'não informados'}`);
    enfileirarGeracao(lead);
  } else if (r.acao === 'reembolso' && lead.vendas > 0 && !lead.reembolso) {
    // última opção, depois das tentativas de reverter: promete em até 1 hora e avisa você
    const valor = lead.valorUltimaCompra ?? pacoteDo(lead, cfg).preco;
    lead.reembolso = { pedidoEm: agora(), valor, tentativas: lead.retencao || 0 };
    if (!r.mensagens.some((m) => /1 ?hora/i.test(m))) await falar(lead, ['O seu reembolso é feito em até 1 hora, tá? 💛']);
    tocar(lead);
    enviarWebhookLead('reembolso', lead);
    avisarDono(
      `💸 REEMBOLSO PEDIDO: ${nomeOuNumero(lead)} — devolva ${brl(valor)} em até 1 HORA (foi o prometido para ela).\n` +
        `Pacote de ${lead.pacoteVendido || pacoteDo(lead, cfg).fotos} fotos. A Juliana tentou reverter ${lead.retencao || 0} vezes.\nDepois de devolver, marque "Reembolso feito" no painel.`
    );
  } else if (r.acao === 'humano') {
    lead.pausado = true;
    tocar(lead);
    avisarDono(`🙋 ${nomeOuNumero(lead)} pediu atendimento humano. A Juliana foi pausada nessa conversa.`);
  }
  if (lead.etapa === 'novo') mudarEtapa(lead, 'conversando');
}

async function enviarPix(lead, cfg) {
  if (!cfg.pixChave) {
    avisarDono(`⚠️ ${nomeOuNumero(lead)} quer pagar, mas a chave Pix não está configurada no painel!`);
    return falar(lead, ['Só um instantinho que já te passo os dados do pagamento 💛']);
  }
  const p = pacoteDo(lead, cfg);
  const copiaECola = pixCopiaECola({ chave: cfg.pixChave, nome: cfg.pixNome || cfg.marca, cidade: cfg.pixCidade, valor: p.preco });
  lead.pixEnviadoEm = agora(); // comprovante com data anterior a isso não vale
  lead.pixValor = p.preco;
  await falar(
    lead,
    [
      `*Pacote:* ${p.fotos} fotos\n*Valor:* ${brl(p.preco)}\n*Chave Pix:* ${cfg.pixChave}${cfg.pixNome ? `\n*Nome:* ${cfg.pixNome}` : ''}`,
      'Se preferir, aqui vai o Pix copia e cola 👇',
      copiaECola,
      'Assim que pagar, me manda o comprovante aqui que eu já começo o seu ensaio ✨',
    ],
    { rapido: true }
  );
}

async function receberComprovante(lead, conf) {
  const cfg = getSettings();
  lead.conferencia = conf;
  mudarEtapa(lead, 'comprovante');
  // aprovação automática SÓ quando tudo bate: valor, recebedor, data e comprovante inédito
  if (conf.ok && cfg.aprovarAuto) return aprovarPagamento(lead, 'automático');
  await falar(lead, ['Recebi seu comprovante! 💛', 'Só um minutinho que já confiro aqui e começo o seu ensaio.']);
  avisarDono(
    `💰 Comprovante de ${nomeOuNumero(lead)}: ${conf.valor != null ? brl(conf.valor) : 'valor não lido'} (pacote de ${conf.pacote} fotos = ${brl(conf.preco)}).\n` +
      (conf.ok ? '✔ Conferência ok.' : `⚠️ Conferir: ${conf.problemas.join('; ')}.`) +
      '\nAprove no painel para começar o ensaio.'
  );
}

// ---------------------------------------------------------------- conferência do comprovante
// Confere o que foi lido da imagem: valor do pacote, quem recebeu (nome ou chave Pix), data e se o comprovante é inédito.
// Não substitui o extrato do banco (uma imagem pode ser montada), mas barra os erros e golpes mais comuns.

const STOP_NOME = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'ltda', 'me', 'mei', 'eireli', 'sa']);
const tokensNome = (s) =>
  semAcento(s)
    .replace(/[^a-z* ]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.replace(/\*/g, '').length >= 2 && !STOP_NOME.has(t));

// "MAR*** SOU***" (mascarado) e "MARIA SOUZA SAN" (último nome cortado) também valem
function nomeConfere(lido, nome) {
  const a = tokensNome(lido);
  const b = tokensNome(nome);
  if (!a.length || !b.length) return false;
  const bate = (x, y, ultimo) => {
    const visivel = x.split('*')[0];
    if (x.includes('*')) return visivel.length >= 2 && y.startsWith(visivel);
    return visivel === y || (ultimo && visivel.length >= 3 && y.startsWith(visivel));
  };
  const casados = a.filter((x, i) => b.some((y) => bate(x, y, i === a.length - 1)));
  return bate(a[0], b[0], a.length === 1) && casados.length >= Math.ceil(a.length / 2);
}

// chave igual, mascarada ("***.456.789-**", "ga***@gmail.com") ou telefone com/sem +55
function chaveConfere(lida, chave) {
  const n = (s) => semAcento(s).replace(/[^a-z0-9@*]/g, '');
  const a = n(lida);
  const b = n(chave);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes('*')) {
    const pedacos = a.split('*').filter((x) => x.length >= 2);
    let pos = 0;
    for (const p of pedacos) {
      const i = b.indexOf(p, pos);
      if (i < 0) return false;
      pos = i + p.length;
    }
    return pedacos.length > 0;
  }
  const da = a.replace(/\D/g, '');
  const dc = b.replace(/\D/g, '');
  return da.length >= 8 && dc.length >= 8 && (da.endsWith(dc) || dc.endsWith(da));
}

// "2026-11-21T20:31:00" (horário local) ou só "2026-11-21" (vale o dia inteiro)
function periodoDoComprovante(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const [, a, mes, d, h, mi, se] = m.map((x) => (x == null ? x : Number(x)));
  if (h == null) return { ini: new Date(a, mes - 1, d, 0, 0, 0).getTime(), fim: new Date(a, mes - 1, d, 23, 59, 59).getTime() };
  const t = new Date(a, mes - 1, d, h, mi, se || 0).getTime();
  return { ini: t, fim: t };
}

export const _conferencia = { nomeConfere, chaveConfere, periodoDoComprovante }; // usado nos testes

function chavesDoComprovante(lead, cls) {
  const k = [];
  const id = String(cls.id || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (id.length >= 8) k.push('id:' + id);
  try {
    k.push('img:' + crypto.createHash('sha256').update(fs.readFileSync(caminhoAbsoluto(lead.comprovante))).digest('hex').slice(0, 32));
  } catch {}
  return k;
}

function conferirComprovante(lead, cfg) {
  const cls = lead.leitura || {};
  const pacote = pacoteDo(lead, cfg);
  const problemas = [];
  let valorErrado = false;
  if (cls.pdf) problemas.push('documento sem texto legível (PDF escaneado ou outro formato): confira manualmente');
  else {
    if (cls.valor == null) problemas.push('não consegui ler o valor');
    else if (cls.valor + 0.01 < pacote.preco) {
      valorErrado = true;
      problemas.push(`valor ${brl(cls.valor)} menor que o do pacote (${brl(pacote.preco)})`);
    }
    const nomeOk = !!cls.recebedor && !!cfg.pixNome && nomeConfere(cls.recebedor, cfg.pixNome);
    const chaveOk = !!cls.chave && !!cfg.pixChave && chaveConfere(cls.chave, cfg.pixChave);
    if (!nomeOk && !chaveOk)
      problemas.push(cls.recebedor || cls.chave ? `recebedor diferente (${[cls.recebedor, cls.chave].filter(Boolean).join(' / ')})` : 'não consegui ler quem recebeu');
    const per = periodoDoComprovante(cls.data);
    if (!per) problemas.push('não consegui ler a data');
    else if (lead.pixEnviadoEm && per.fim < Date.parse(lead.pixEnviadoEm) - 10 * 60000) problemas.push('data anterior ao Pix que a Juliana mandou');
    else if (per.ini > Date.now() + 10 * 60000) problemas.push('data no futuro');
  }
  const chaves = chavesDoComprovante(lead, cls);
  const compra = `${lead.id}#${lead.vendas + 1}`;
  const usados = db().comprovantes || {};
  if (chaves.some((k) => usados[k] && usados[k] !== compra)) problemas.push('comprovante repetido (já usado em outra compra)');
  return {
    ok: problemas.length === 0,
    valorErrado,
    problemas,
    chaves,
    valor: cls.valor ?? null,
    recebedor: [cls.recebedor, cls.chave].filter(Boolean).join(' / ') || null,
    data: cls.data || null,
    id: cls.id || null,
    pacote: pacote.fotos,
    preco: pacote.preco,
    em: agora(),
  };
}

// ================================================================ venda + geração

export async function aprovarPagamento(lead, origem = 'painel') {
  if (lead.etapa === 'gerando') throw new Error('Esse ensaio já está sendo gerado.');
  if (!lead.fotos.length) throw new Error('Essa cliente ainda não mandou nenhuma selfie.');
  const cfg = getSettings();
  const pacote = pacoteDo(lead, cfg);
  // marca o comprovante como usado nesta compra (o mesmo comprovante não vale para outra)
  const compra = `${lead.id}#${lead.vendas + 1}`;
  if (lead.conferencia?.chaves?.length) {
    db().comprovantes ||= {};
    for (const k of lead.conferencia.chaves) db().comprovantes[k] = compra;
    save();
  }
  lead.vendas += 1;
  lead.valorTotal = Math.round((lead.valorTotal + Number(pacote.preco)) * 100) / 100;
  lead.pacoteVendido = pacote.fotos;
  lead.valorUltimaCompra = pacote.preco;
  lead.pagoEm = agora();
  lead.aprovadoPor = origem;
  mudarEtapa(lead, 'gerando');
  enviarWebhookLead('venda', lead);
  avisarDono(`✅ Venda aprovada (${origem}): ${nomeOuNumero(lead)} — ${pacote.fotos} fotos, ${brl(pacote.preco)}`);
  const nome = primeiroNome(lead);
  // entra na fila ANTES de calcular o prazo (clientes pagando juntas veem a fila real);
  // a mensagem abaixo sai antes das fotos porque usa a mesma fila de fala da cliente
  enfileirarGeracao(lead);
  const minutos = minutosAteFicarPronto(lead);
  const prazo = textoPrazo(minutos, cfg);
  const naFrente = (geracaoAtual && geracaoAtual.id !== lead.id ? 1 : 0) + Math.max(0, fila.indexOf(lead.id));
  if (minutos > 60) avisarDono(`⏳ Fila de geração grande: o ensaio de ${nomeOuNumero(lead)} fica pronto ${prazo} (${naFrente} ensaio(s) na frente).`);
  await falar(lead, [
    `Pagamento confirmado${nome ? `, ${nome}` : ''}! Muito obrigada 💛`,
    minutos > 30
      ? `Já coloquei o seu ensaio${TIPO_TEXTO[lead.tipo] ? ' ' + TIPO_TEXTO[lead.tipo] : ''} na produção. Como hoje estamos com bastante procura, ele fica pronto ${prazo}. Te mando tudo aqui, tá bom?`
      : `Já comecei a produzir o seu ensaio${TIPO_TEXTO[lead.tipo] ? ' ' + TIPO_TEXTO[lead.tipo] : ''}. ${cap(prazo)} te mando as fotos aqui, tá bom?`,
  ]).catch((e) => console.error('[aprovar]', e.message));
}

const fila = [];
let rodando = false;

// ---------------------------------------------------------------- previsão de entrega (fila de geração)
// Um ensaio por vez, uma foto por vez. A previsão usa a média real de tempo por foto e o que está na frente na fila,
// para a Juliana nunca prometer "30 minutos" quando a fila não deixa (prazo furado = pedido de reembolso).
let segundosPorFoto = 90;
let geracaoAtual = null; // { id, total, prontas }

function minutosAteFicarPronto(lead) {
  const fotosDe = (id) => {
    const l = db().leads[id];
    return l ? l.pacoteVendido || pacoteDo(l).fotos : 0;
  };
  let fotos = 0;
  if (geracaoAtual && geracaoAtual.id !== lead.id) fotos += Math.max(0, geracaoAtual.total - geracaoAtual.prontas);
  for (const id of fila) {
    if (id === lead.id) break;
    fotos += fotosDe(id);
  }
  fotos += geracaoAtual?.id === lead.id ? Math.max(0, geracaoAtual.total - geracaoAtual.prontas) : fotosDe(lead.id);
  // fotos saem IMAGENS_PARALELO por vez (+1 foto pela abertura, que sai sozinha) e +1 min para o envio
  return Math.ceil(((fotos / env.imagensParalelo + 1) * segundosPorFoto) / 60) + 1;
}

function textoPrazo(minutos, cfg) {
  if (minutos <= 30) return cfg.prazo;
  if (minutos < 60) return `em cerca de ${Math.ceil(minutos / 5) * 5} minutos`;
  const horas = Math.round((minutos / 60) * 2) / 2;
  return `em cerca de ${String(horas).replace('.', ',')} hora${horas > 1 ? 's' : ''}`;
}

export function enfileirarGeracao(lead) {
  if (!lead.fotos.length) throw new Error('Essa cliente ainda não mandou nenhuma selfie.');
  if (!fila.includes(lead.id)) fila.push(lead.id);
  lead.erro = null;
  mudarEtapa(lead, 'gerando');
  tocar(lead);
  rodarFila();
}

export const naFila = (id) => fila.includes(id);

async function rodarFila() {
  if (rodando) return;
  rodando = true;
  while (fila.length) {
    const lead = db().leads[fila.shift()];
    if (!lead) continue;
    try {
      await gerarEnsaio(lead);
    } catch (e) {
      console.error(`[geração ${lead.id}]`, e);
      lead.erro = 'Geração: ' + e.message;
      lead.progresso = null;
      tocar(lead);
      avisarDono(`❌ Falhou a geração do ensaio de ${nomeOuNumero(lead)}: ${e.message}\nUse "Gerar de novo" no painel.`);
      if (!lead.avisadoInstabilidade) {
        lead.avisadoInstabilidade = true;
        falar(lead, ['Oi! Tive uma pequena instabilidade para finalizar suas fotos, mas já estou resolvendo. Logo te mando 💛']).catch(() => {});
      }
    } finally {
      geracaoAtual = null;
    }
  }
  rodando = false;
}

const BASE_IMAGEM =
  'Fotografia REAL e NATURAL de um ensaio em estúdio, idêntica a uma foto de câmera profissional (full-frame, lente 85mm), sem nenhuma cara de imagem feita por IA. ' +
  'A pessoa é EXATAMENTE a mesma das selfies de referência: mesmo rosto, traços, formato do rosto, nariz, boca, sobrancelhas, tom de pele, cor dos olhos, cabelo e idade aparente; ' +
  'quem a conhece tem que reconhecer na hora. ' +
  'Pele com textura real (poros, pequenas marcas e linhas de expressão naturais), sem suavizar e sem pele de plástico; sem afinar o rosto ou o corpo; olhos, dentes e cabelo naturais; ' +
  'maquiagem leve e realista (a não ser que ela tenha pedido outra). Expressão e pose espontâneas, como num ensaio de verdade. ' +
  'Luz de estúdio suave e realista, cores naturais e fiéis: nada saturado, sem HDR, sem brilho artificial e sem desfoque exagerado. ' +
  'Formato retrato vertical (2:3). Sem textos escritos e sem marca d’água (exceto o número da idade nos balões, quando houver).';

// Um ensaio = UM estúdio. O cenário, a luz, a roupa e o cabelo são iguais em todas as fotos;
// só mudam a pose, o enquadramento e os elementos (objetos) de cada foto.
const ESTUDIO = {
  aniversario: (lead) =>
    'CENÁRIO DO ENSAIO (idêntico em todas as fotos): estúdio fotográfico de ensaio de aniversário com fundo liso infinito em tom claro, ' +
    `um arco orgânico de balões ${lead.cores ? `nas cores ${lead.cores}` : 'nas cores preferidas da cliente (se ela não disse, rosé e dourado)'} de um lado do cenário` +
    (lead.idade > 0 ? `, balões metálicos grandes formando o número ${lead.idade}` : '') +
    ', uma poltrona de veludo e uma mesinha com um bolo de aniversário elegante; chão claro; iluminação de estúdio suave e uniforme. ' +
    'ROUPA E CABELO (iguais em todas as fotos): ' +
    (lead.roupa
      ? `${lead.roupa} (exatamente essa roupa, que ela escolheu)`
      : 'um vestido de festa elegante que combine com a decoração (se a pessoa das selfies for um homem, um traje social elegante)') +
    ', o mesmo penteado.',
  corporativo: (lead) =>
    `CENÁRIO DO ENSAIO (idêntico em todas as fotos): estúdio de retrato corporativo com fundo liso ${lead.cores ? `na cor ${lead.cores}` : 'cinza-grafite'}, ` +
    'iluminação de estúdio suave com luz de recorte, uma banqueta alta de madeira e uma mesinha lateral com notebook e uma xícara de café; visual clean e premium. ' +
    'ROUPA E CABELO (iguais em todas as fotos): ' +
    (lead.roupa ? `${lead.roupa} (exatamente essa roupa, que ela escolheu)` : 'blazer elegante sobre blusa ou camisa social') +
    ', o mesmo penteado.',
};

const POSES = {
  aniversario: (lead) => [
    'Foto de abertura: plano americano, em pé ao lado do arco de balões, mostrando bem o cenário, sorriso natural, mãos na cintura.',
    lead.idade > 0
      ? `Segurando os balões metálicos com o número ${lead.idade}, sorrindo para a câmera, meio corpo.`
      : 'Segurando um buquê de balões metálicos dourados, sorrindo para a câmera, meio corpo.',
    'Sentada na poltrona de veludo, pernas cruzadas, pose elegante, olhando para a câmera.',
    'Close do rosto (retrato de beleza) com confetes dourados caindo, expressão alegre.',
    'Ao lado da mesinha, assoprando as velinhas do bolo, olhos fechados e sorriso.',
    'Brindando com uma taça de espumante erguida, meio corpo, sorriso aberto.',
    'Segurando um buquê de flores junto ao peito, olhando por cima do ombro.',
    'Corpo inteiro, girando com a roupa em movimento, alegria espontânea.',
    'Com uma tiara delicada na cabeça, meio corpo, olhar confiante.',
    'Jogando confetes para o alto com as duas mãos, rindo, foto espontânea.',
    'Sentada no chão do estúdio entre alguns balões soltos, pose descontraída, sorrindo.',
    'De perfil, olhando para os balões, luz suave contornando o rosto, foto delicada.',
    'De costas para a câmera, olhando por cima do ombro, com o arco de balões ao lado.',
    'Segurando uma caixa de presente elegante com laço, sorriso surpreso e feliz, meio corpo.',
    'Encostada na mesinha do bolo, uma mão apoiada, pose elegante de corpo inteiro.',
    'Meio corpo, mãos juntas perto do rosto, sorriso radiante, alguns confetes no ar.',
  ],
  corporativo: () => [
    'Foto de abertura: headshot do peito para cima, sorriso confiante, olhando para a câmera.',
    'Meio corpo, braços cruzados, postura de liderança, sorriso leve.',
    'Sentada na banqueta alta, uma perna apoiada, mãos sobre o joelho, expressão simpática.',
    'Mão no queixo, pose pensativa e profissional, meio corpo.',
    'Segurando um tablet junto ao corpo, sorriso acolhedor, meio corpo.',
    'Corpo inteiro em pé, corpo levemente de lado (três quartos), olhando para a câmera.',
    'Ao lado da mesinha, com as mãos no notebook e olhando para a câmera, sorrindo.',
    'Segurando a xícara de café, foto descontraída e profissional, meio corpo.',
    'Ajustando o blazer com as duas mãos, expressão confiante, meio corpo.',
    'Close do rosto, expressão séria e acessível, estilo capa de revista de negócios.',
    'Gesticulando como quem explica uma ideia, sorriso natural, meio corpo.',
    'Encostada na mesinha, mãos apoiadas, olhando para a câmera, corpo inteiro.',
    'Sentada na banqueta alta segurando uma agenda elegante, olhar confiante, meio corpo.',
    'Em pé, mãos levemente nos bolsos, postura descontraída e profissional, corpo inteiro.',
    'Três quartos de perfil olhando para além da câmera, luz de recorte destacando o rosto.',
    'Sorriso aberto e espontâneo, uma mão no queixo, retrato do peito para cima.',
  ],
};

export function montarPrompts(lead, qtd) {
  const tipo = ESTUDIO[lead.tipo] ? lead.tipo : 'corporativo';
  const poses = POSES[tipo](lead);
  const idade = tipo === 'aniversario' && lead.idade > 0 ? ` Ela está fazendo ${lead.idade} anos.` : '';
  const prefs = lead.detalhes
    ? ` Preferências da cliente: ${lead.detalhes}. Siga essas preferências sem mudar o estúdio; se ela pediu enquadramento (ex: mais fechado no rosto), estilo ou acessórios, isso vale mais que a pose sugerida, em todas as fotos.`
    : '';
  // ensaio refeito: o que ela não gostou vira prioridade, igual em todas as fotos
  const ajustes = lead.ajustes ? `\n\nAJUSTES PEDIDOS PELA CLIENTE (prioridade máxima, aplicar em todas as fotos, mantendo o rosto dela): ${lead.ajustes}` : '';
  return Array.from(
    { length: qtd },
    (_, i) =>
      `${BASE_IMAGEM}\n\n${ESTUDIO[tipo](lead)}${idade}${prefs}${ajustes}\n\n` +
      `FOTO ${i + 1} DE ${qtd} DO ENSAIO: ${poses[i % poses.length]} ` +
      'Mudam só a pose, o enquadramento e os objetos desta foto; o estúdio, a luz, a roupa e o cabelo continuam exatamente iguais às outras fotos do ensaio.'
  );
}

async function gerarEnsaio(lead) {
  const cfg = getSettings();
  const refs = lead.fotos.slice(-MAX_SELFIES).map(caminhoAbsoluto).filter((f) => fs.existsSync(f));
  if (!refs.length) throw new Error('nenhuma selfie encontrada no disco');
  const prompts = montarPrompts(lead, lead.pacoteVendido || pacoteDo(lead, cfg).fotos);
  lead.geradas = [];
  lead.progresso = `0/${prompts.length}`;
  tocar(lead);

  // 1) gera TODAS as fotos primeiro (nada é enviado ainda). Quem falhar ganha mais 2 tentativas no final.
  // A 1ª foto sai sozinha e vira a referência de cenário das outras (mesmo estúdio, luz, roupa);
  // as demais saem IMAGENS_PARALELO por vez (todas da mesma cliente).
  const prontas = new Array(prompts.length).fill(null);
  const falhas = [];
  let cenario = null;
  geracaoAtual = { id: lead.id, total: prompts.length, prontas: 0 };
  const gerarUma = async (i, rodada) => {
    try {
      const t0 = Date.now();
      const img = await ai.gerarImagem(refs, prompts[i], { cenario });
      segundosPorFoto = Math.round(segundosPorFoto * 0.7 + ((Date.now() - t0) / 1000) * 0.3); // média real por foto
      const nome = `ensaio-${Date.now()}-${i + 1}.${img.ext}`;
      prontas[i] = { rel: salvarArquivo(lead.id, nome, img.buffer), nome, b64: img.buffer.toString('base64') };
      geracaoAtual.prontas = prontas.filter(Boolean).length;
      cenario ||= caminhoAbsoluto(prontas[i].rel);
    } catch (e) {
      falhas.push(e.message);
      console.error(`[imagem ${lead.id} ${i + 1}/${prompts.length} tentativa ${rodada}]`, e.message);
    }
    lead.progresso = `${prontas.filter(Boolean).length}/${prompts.length}`;
    tocar(lead);
  };
  for (let rodada = 1; rodada <= 3 && !prontas.every(Boolean); rodada++) {
    const faltam = prompts.map((_, i) => i).filter((i) => !prontas[i]);
    while (!cenario && faltam.length) await gerarUma(faltam.shift(), rodada); // a foto de abertura, sozinha
    await Promise.all(
      Array.from({ length: Math.min(env.imagensParalelo, faltam.length) }, async () => {
        while (faltam.length) await gerarUma(faltam.shift(), rodada);
      })
    );
  }
  const fotos = prontas.filter(Boolean);
  lead.progresso = null;
  if (!fotos.length) throw new Error(falhas.at(-1) || 'nenhuma imagem foi gerada');
  lead.erro = fotos.length < prompts.length ? `Geração parcial: ${fotos.length} de ${prompts.length} fotos` : null;
  lead.avisadoInstabilidade = false;

  // 2) manda todas as fotos e, só depois da última, a mensagem final (na fila da cliente, nada se mistura no meio).
  // A etapa já vira "entregue": se a cliente escrever enquanto as fotos chegam, a Juliana responde depois do
  // "Prontinho" já sabendo que entregou (e não "suas fotos chegam em até 30 minutos").
  mudarEtapa(lead, 'entregue');
  try {
    await emOrdem(lead, async () => {
      for (const f of fotos) {
        await evo.enviarImagem(lead.numero, f.b64, '', f.nome);
        lead.geradas.push(f.rel);
        addMsg(lead, { de: 'juliana', tipo: 'imagem', arquivo: f.rel });
        await sleep(1200);
      }
      await sleep(4000); // tempo do WhatsApp entregar a última foto antes do texto
      await falarAgora(lead, ['Prontinho! Esse é o seu ensaio ✨', 'Espero que você ame! Se quiser fazer outro estilo, é só me chamar 💛']);
    });
  } catch (e) {
    mudarEtapa(lead, 'gerando');
    throw new Error(`falhou o envio das fotos (${lead.geradas.length} de ${fotos.length} enviadas): ${e.message}`);
  }
  enviarWebhookLead('entregue', lead);
  avisarDono(`📸 Ensaio entregue para ${nomeOuNumero(lead)} (${lead.geradas.length} fotos).${lead.erro ? ' ' + lead.erro : ''}`);
}

// ================================================================ follow-up (quem parou de responder / não pagou)
// 1, 2 e 3 dias sem resposta: um lembrete por dia. No 4º dia: despedida.
// Se a cliente responder em qualquer momento, ela volta para a etapa onde estava e a conversa segue normal.

const ETAPAS_FOLLOWUP = ['conversando', 'fotos', 'pagamento'];
const MOTIVO_FOLLOWUP = {
  conversando: 'ela parou de responder no meio da conversa, antes de fechar o ensaio',
  fotos: 'ela ia mandar as selfies e não mandou',
  pagamento: 'ela recebeu os dados do Pix e ainda não pagou',
};
const PASSOS_FOLLOWUP = [
  'Este é o lembrete 1 de 3 (1 dia sem resposta): retome com leveza e carinho, lembrando do ensaio que ela queria, e pergunte se ficou alguma dúvida.',
  'Este é o lembrete 2 de 3 (2 dias sem resposta): desperte o desejo (como as fotos dela vão ficar lindas) e se ofereça para ajudar no que estiver travando.',
  'Este é o lembrete 3 de 3 (3 dias sem resposta): último lembrete, gentil e direto, perguntando se ela quer finalizar. Não invente promoção, desconto nem prazo.',
  'Esta é a despedida (4 dias sem resposta): despeça-se com carinho, diga que não vai mais incomodar e que é só chamar quando quiser fazer o ensaio.',
];
const RESERVA_FOLLOWUP = [
  (n) => `Oi${n ? `, ${n}` : ''}! Passando para saber se ficou alguma dúvida sobre o seu ensaio 💛`,
  (n) => `Oi${n ? `, ${n}` : ''}! Fico imaginando como suas fotos vão ficar lindas ✨ Se precisar de ajuda para finalizar, é só me falar.`,
  (n) => `Oi${n ? `, ${n}` : ''}! Último lembrete por aqui: quer finalizar o seu ensaio hoje?`,
  (n) => `Oi${n ? `, ${n}` : ''}! Como não tive retorno, vou parar de te mandar mensagem para não incomodar 💛 Quando quiser fazer o seu ensaio, é só me chamar. Um beijo!`,
];

// Quem PAROU NO PIX é o lead mais quente: follow-up próprio, com um lembrete rápido (FOLLOWUP_PIX_MS, padrão 30 min),
// lembretes nos dias 1, 2 (com o próximo pacote menor, se o valor estiver pesando) e 3, e despedida no 4º dia.
function passosPix(lead) {
  const atual = pacoteDo(lead);
  const menor = pacotes()
    .filter((p) => p.fotos < atual.fotos)
    .sort((a, b) => b.fotos - a.fotos)[0];
  return [
    'Este é um lembrete rápido (ela recebeu o Pix há pouco e não mandou o comprovante): pergunte com leveza se conseguiu fazer o Pix e se ofereça para reenviar o copia e cola ou tirar alguma dúvida. Nada de pressão.',
    'Este é o lembrete 1 de 3 do Pix (1 dia): lembre do ensaio dela (estilo, idade, roupa) e diga que é só pagar e mandar o comprovante que você já começa; ofereça ajuda com o pagamento.',
    menor
      ? `Este é o lembrete 2 de 3 do Pix (2 dias): se o valor estiver pesando, ofereça o próximo pacote menor: ${menor.fotos} fotos por ${brl(menor.preco)} (só se ela aceitar coloque "pacote": ${menor.fotos}). Não invente desconto.`
      : 'Este é o lembrete 2 de 3 do Pix (2 dias): desperte o desejo pelo ensaio e se ofereça para ajudar no que estiver travando o pagamento.',
    'Este é o lembrete 3 de 3 do Pix (3 dias): último lembrete, gentil e direto, perguntando se ela ainda quer o ensaio. Não invente promoção, desconto nem prazo.',
    PASSOS_FOLLOWUP[3],
  ];
}
const RESERVA_PIX = [
  (n) => `Oi${n ? `, ${n}` : ''}! Conseguiu fazer o Pix? Se tiver dado algum problema, te mando o copia e cola de novo 💛`,
  ...RESERVA_FOLLOWUP,
];
// quando sai cada mensagem, contando da última mensagem sem resposta
const cadencia = (f) =>
  f.tipo === 'pix'
    ? [env.followupPixMs, 1 * env.followupDiaMs, 2 * env.followupDiaMs, 3 * env.followupDiaMs, 4 * env.followupDiaMs]
    : [1, 2, 3, 4].map((d) => d * env.followupDiaMs);
const MOTIVO_CURTO = { conversando: 'conversa', fotos: 'selfies', pagamento: 'pix' };

function proximoFollowup(lead) {
  const f = lead.followup;
  const quando = f ? cadencia(f) : [];
  if (!f || f.enviados >= quando.length) return null;
  const pelaCadencia = Date.parse(f.inicio) + quando[f.enviados];
  // nunca 2 no mesmo dia (o lembrete rápido do Pix não conta)
  const intervaloMinimo = f.ultimoEnvio && !(f.tipo === 'pix' && f.enviados === 1) ? Date.parse(f.ultimoEnvio) + env.followupDiaMs * 0.8 : 0;
  // fora do horário (ex: 23h) fica para o próximo início do horário (ex: 9h)
  const d = new Date(Math.max(pelaCadencia, intervaloMinimo));
  const [ini, fim] = env.followupHorario;
  if (d.getHours() >= fim) d.setDate(d.getDate() + 1);
  if (d.getHours() < ini || d.getHours() >= fim) d.setHours(ini, 0, 0, 0);
  return d.toISOString();
}

function deveEntrarNoFollowup(lead) {
  if (!ETAPAS_FOLLOWUP.includes(lead.etapa) || lead.pausado || lead.followup) return false;
  const ult = lead.mensagens.at(-1);
  if (!ult || ult.de === 'cliente') return false; // só quando é a cliente que está devendo resposta
  // parou no Pix: entra logo (lembrete rápido); nas outras etapas, depois de 1 dia
  return Date.now() - Date.parse(ult.em) >= (lead.etapa === 'pagamento' ? env.followupPixMs : env.followupDiaMs);
}

// a cliente respondeu (no follow-up ou já em Perdidos): volta para a etapa onde estava
function sairDoFollowup(lead) {
  const volta = lead.followup?.etapaAnterior || lead.voltarPara;
  lead.followup = null;
  lead.voltarPara = null;
  mudarEtapa(lead, IDS_ETAPAS.includes(volta) && !['followup', 'perdido'].includes(volta) ? volta : 'conversando');
  console.log(`  [follow-up] ****${String(lead.id).slice(-4)} respondeu, voltou para "${lead.etapa}"`);
}

async function enviarFollowup(lead) {
  const f = lead.followup;
  const passos = f.tipo === 'pix' ? passosPix(lead) : PASSOS_FOLLOWUP;
  const reservas = f.tipo === 'pix' ? RESERVA_PIX : RESERVA_FOLLOWUP;
  const n = f.enviados; // lembretes... e a última é a despedida
  let mensagens = [];
  try {
    const evento = `A cliente parou de responder: ${MOTIVO_FOLLOWUP[f.etapaAnterior] || 'ela parou de responder'}. ${passos[n]}`;
    const pedido =
      'Escreva agora a mensagem de follow-up, no formato JSON combinado: 1 ou 2 balões curtos e naturais, sem repetir o que você já disse antes, com acao "nenhuma".';
    const r = normalizarResposta(await ai.conversarJSON(promptSistema(lead, getSettings()), promptConversa(lead, [evento], pedido)));
    mensagens = r.mensagens.slice(0, 2);
  } catch (e) {
    console.error(`  [follow-up] IA falhou, usando a mensagem padrão:`, e.message);
  }
  if (!mensagens.length) mensagens = [reservas[n](primeiroNome(lead))];
  // ela pode ter respondido (ou você pausou) enquanto a IA escrevia
  const cfg = getSettings();
  if (lead.followup !== f || lead.etapa !== 'followup' || lead.pausado || !cfg.juliaAtiva || !cfg.followupAtivo) return;
  await falar(lead, mensagens);
  f.enviados = n + 1;
  f.ultimoEnvio = agora();
  const fim = f.enviados >= passos.length;
  console.log(`  [follow-up ${f.tipo || 'normal'}] ****${String(lead.id).slice(-4)} ${fim ? 'despedida' : `lembrete ${f.enviados}/${passos.length - 1}`} enviado`);
  if (fim) {
    // despediu no 4º dia: vai para Perdidos
    f.encerrado = true;
    lead.voltarPara = f.etapaAnterior;
    mudarEtapa(lead, 'perdido');
  }
  tocar(lead);
}

let verificandoFollowups = false;
export async function verificarFollowups() {
  const cfg = getSettings();
  const hora = new Date().getHours();
  const [ini, fim] = env.followupHorario;
  if (verificandoFollowups || !cfg.followupAtivo || !cfg.juliaAtiva || hora < ini || hora >= fim) return;
  verificandoFollowups = true;
  try {
    for (const lead of Object.values(db().leads)) {
      try {
        if (deveEntrarNoFollowup(lead)) {
          lead.followup = { inicio: lead.mensagens.at(-1).em, enviados: 0, etapaAnterior: lead.etapa, tipo: lead.etapa === 'pagamento' ? 'pix' : 'normal' };
          mudarEtapa(lead, 'followup');
        }
        if (lead.etapa !== 'followup' || !lead.followup || lead.pausado) continue;
        const prox = proximoFollowup(lead);
        if (prox && Date.now() >= Date.parse(prox)) await enviarFollowup(lead);
      } catch (e) {
        console.error(`  [follow-up] ****${String(lead.id).slice(-4)}:`, e.message);
      }
    }
  } finally {
    verificandoFollowups = false;
  }
}

// ================================================================ ações do painel

export async function mensagemManual(lead, texto) {
  lembrarEnviada(texto);
  await evo.enviarTexto(lead.numero, texto);
  addMsg(lead, { de: 'humano', tipo: 'texto', texto });
}

// você devolveu o dinheiro: tira o valor do faturamento (o comprovante continua marcado como usado)
export function marcarReembolsoFeito(lead) {
  if (!lead.reembolso) throw new Error('Essa cliente não pediu reembolso.');
  if (lead.reembolso.feitoEm) throw new Error('Esse reembolso já foi marcado como feito.');
  lead.reembolso.feitoEm = agora();
  lead.valorTotal = Math.max(0, Math.round((lead.valorTotal - Number(lead.reembolso.valor || 0)) * 100) / 100);
  tocar(lead);
  enviarWebhookLead('reembolso_feito', lead);
}

export function moverEtapa(lead, etapa) {
  if (!IDS_ETAPAS.includes(etapa)) throw new Error('etapa inválida');
  if (etapa === lead.etapa) return;
  if (etapa === 'followup') {
    // movida à mão para o follow-up: o 1º lembrete sai em 1 dia
    const etapaAnterior = ETAPAS_FOLLOWUP.includes(lead.etapa) ? lead.etapa : 'conversando';
    lead.followup = { inicio: agora(), enviados: 0, etapaAnterior, tipo: etapaAnterior === 'pagamento' ? 'pix' : 'normal' };
  } else if (etapa === 'perdido') {
    // movida à mão para Perdidos: se ela voltar a falar, retorna para onde estava
    lead.voltarPara = lead.followup?.etapaAnterior || lead.etapa;
    lead.followup = null;
  } else {
    lead.followup = null;
    lead.voltarPara = null;
  }
  mudarEtapa(lead, etapa);
}

export function pausar(lead, pausado) {
  lead.pausado = !!pausado;
  if (!lead.pausado) lead.cursor = lead.mensagens.length; // ao retomar, não responde mensagens antigas
  tocar(lead);
}

export function excluir(id) {
  removerLead(id);
  broadcast('removido', { id });
}

// chamado depois de carregar o banco
export function aoIniciar() {
  // se o servidor reiniciou no meio de uma geração
  for (const lead of Object.values(db().leads)) {
    if (lead.etapa === 'gerando' && !lead.erro) {
      lead.erro = 'Geração interrompida (servidor reiniciou). Clique em "Gerar de novo".';
      lead.progresso = null;
      save(lead.id);
    }
  }
  // protege a base de contatos: ao subir e a cada 30 min
  setTimeout(() => sincronizarBase('início'), 5000);
  setInterval(() => sincronizarBase('periódica'), 30 * 60000).unref();
  // follow-up de quem parou de responder
  setTimeout(verificarFollowups, Math.min(60000, env.followupCheckMs));
  setInterval(verificarFollowups, env.followupCheckMs).unref();
}
