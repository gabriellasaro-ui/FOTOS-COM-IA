// Configurações editáveis pelo painel (ficam em data/db.json)
import { db, save } from './db.js';

export const PADRAO = {
  marca: 'Modelo de IA',
  // pacotes "fotos=preço" (somente estes existem). O principal é sempre oferecido primeiro;
  // se ela recusar, a Juliana desce um de cada vez, do maior para o menor.
  pacotes: '15=24,90; 10=19,90; 5=12,90; 2=7,90',
  pacotePrincipal: 15,
  prazo: 'em até 30 minutos',
  pixChave: '',
  pixNome: '',
  pixCidade: '',
  aprovarAuto: false,
  juliaAtiva: true,
  // números liberados para testar sem anúncio (ex: seu outro celular). Separe por vírgula.
  numerosTeste: '',
  pausarAoResponder: true,
  // lembretes 1, 2 e 3 dias depois para quem parou de responder (não pagou) e despedida no 4º dia
  followupAtivo: true,
  numeroAvisos: '',
  avisarNovoLead: false,
  webhookLeads: '',
  instrucoesExtras: '',
};

// texto padrão antigo: fazia a Juliana repetir "ajusta sem custo" em toda mensagem (até para quem nunca comprou).
// A garantia agora está no prompt, no momento certo.
const INSTRUCAO_ANTIGA = 'Se a cliente não gostar de alguma foto, diga que ela pode avisar e a gente ajusta sem custo.';

// número digitado sem o 55 (DDD + número = 10 ou 11 dígitos) ganha o 55 na frente
export const numeroCompleto = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  return d.length === 10 || d.length === 11 ? '55' + d : d;
};
// separados por vírgula, ponto e vírgula ou linha (espaço faz parte do número: "11 99999-9999")
const listaNumeros = (v) =>
  String(v || '')
    .split(/[,;\n]+/)
    .map(numeroCompleto)
    .filter((n) => n.length >= 12 && n.length <= 15)
    .join(', ');

export function getSettings() {
  const c = { ...PADRAO, ...(db().config || {}) };
  if (String(c.instrucoesExtras).trim() === INSTRUCAO_ANTIGA) c.instrucoesExtras = '';
  c.numeroAvisos = numeroCompleto(c.numeroAvisos);
  c.numerosTeste = listaNumeros(c.numerosTeste);
  return c;
}

// aceita "29,90", "29.90" e "1.299,90"
const num = (v, def) => {
  let s = String(v ?? '').trim().replace(/[^\d,.-]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : def;
};

// "15=24,90; 10=19,90" (também aceita "15 fotos por R$ 24,90"), do maior para o menor, sem repetir
export function lerPacotes(texto) {
  const lista = [];
  for (const parte of String(texto || '').split(/[;\n]+/)) {
    const m = parte.match(/(\d+)\s*(?:fotos?)?\s*(?:=|por|:|-)\s*(?:R\$)?\s*([\d.,]+)/i);
    if (!m) continue;
    const fotos = parseInt(m[1], 10);
    const preco = Math.round(num(m[2], 0) * 100) / 100;
    if (fotos >= 1 && fotos <= 20 && preco > 0 && !lista.some((p) => p.fotos === fotos)) lista.push({ fotos, preco });
  }
  return lista.sort((a, b) => b.fotos - a.fotos);
}
const formatarPacotes = (lista) => lista.map((p) => `${p.fotos}=${p.preco.toFixed(2).replace('.', ',')}`).join('; ');

// Somente os pacotes configurados existem. O 1º da lista é o principal (sempre oferecido primeiro).
export function pacotes(cfg = getSettings()) {
  let lista = lerPacotes(cfg.pacotes);
  if (!lista.length) lista = lerPacotes(PADRAO.pacotes);
  const principal = lista.find((p) => p.fotos === Number(cfg.pacotePrincipal)) || lista[0];
  return [{ ...principal, principal: true }, ...lista.filter((p) => p !== principal)];
}
export const pacoteDo = (lead, cfg = getSettings()) => pacotes(cfg).find((p) => p.fotos === lead.pacote) || pacotes(cfg)[0];

export function setSettings(patch = {}) {
  const atual = getSettings();
  const novo = { ...atual };
  for (const k of Object.keys(PADRAO)) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (typeof PADRAO[k] === 'boolean') novo[k] = v === true || v === 'true' || v === 'on';
    else if (k === 'pacotes') {
      const lista = lerPacotes(v);
      if (!lista.length) throw new Error('Pacotes inválidos. Use o formato: 15=24,90; 10=19,90; 5=12,90');
      novo[k] = formatarPacotes(lista);
    } else if (k === 'pacotePrincipal') novo[k] = Math.round(num(v, atual.pacotePrincipal));
    else if (k === 'numeroAvisos') novo[k] = numeroCompleto(v);
    else if (k === 'numerosTeste') novo[k] = listaNumeros(v);
    else novo[k] = String(v ?? '').trim();
  }
  db().config = novo;
  save();
  return novo;
}
