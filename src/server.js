import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { env } from './env.js';
import { db, iniciarBanco, fecharBanco, webhookSecret, DATA_DIR, EXEMPLOS_DIR } from './db.js';
import { getSettings, setSettings, pacotes } from './settings.js';
import * as evo from './evo.js';
import * as ai from './ai.js';
import * as audio from './audio.js';
import * as juliana from './juliana.js';
import * as portfolio from './portfolio.js';
import { addCliente } from './bus.js';
import { iniciarEventos, reiniciarEventos, statusEventos } from './eventos.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '80mb' }));

// ------------------------------------------------------------ webhook da Evo GO (sem senha, protegido pelo segredo na URL)
app.post('/webhook/evo/:segredo', (req, res) => {
  if (req.params.segredo !== webhookSecret()) return res.sendStatus(401);
  const token = db().instancia?.token;
  res.sendStatus(200); // responde já: a Evo GO reenvia se demorar
  if (token && req.body?.instanceToken && req.body.instanceToken !== token) return; // outra instância
  juliana.receberWebhook(req.body).catch((e) => console.error('[webhook]', e));
});

app.get('/health', (req, res) => res.json({ ok: true }));

// ------------------------------------------------------------ senha do painel (HTTP Basic)
const igual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
app.use((req, res, next) => {
  if (!env.panelPassword) return next();
  const [tipo, cred] = String(req.headers.authorization || '').split(' ');
  if (tipo === 'Basic' && cred) {
    const texto = Buffer.from(cred, 'base64').toString();
    const i = texto.indexOf(':');
    if (igual(texto.slice(0, i), env.panelUser) && igual(texto.slice(i + 1), env.panelPassword)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Painel Juliana", charset="UTF-8"').status(401).send('Login necessário');
});

app.use(express.static(path.join(import.meta.dirname, '..', 'public')));
app.use('/media', express.static(path.join(DATA_DIR, 'media'), { maxAge: '7d' }));
app.use('/exemplos', express.static(EXEMPLOS_DIR, { maxAge: '7d' }));

const h = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    console.error(`[${req.method} ${req.path}]`, e.message);
    res.status(400).json({ error: e.message });
  });

const acharLead = (req) => {
  const lead = db().leads[req.params.id];
  if (!lead) throw new Error('Lead não encontrado');
  return lead;
};

// ------------------------------------------------------------ API do painel
app.get('/api/stream', (req, res) => addCliente(res));

app.get('/api/estado', (req, res) => {
  const cfg = getSettings();
  const avisos = [];
  if (!env.evoUrl) avisos.push('Coloque a URL da sua Evo GO em EVO_URL no arquivo .env.');
  if (!env.evoGlobalKey) avisos.push('Coloque a GLOBAL_API_KEY da Evo GO em EVO_GLOBAL_KEY no arquivo .env.');
  const ev = statusEventos();
  if (env.eventos === 'webhook' && !env.publicUrl)
    avisos.push('PUBLIC_URL não configurada: a Evo GO não vai conseguir mandar as mensagens para a Juliana (webhook).');
  if (env.eventos === 'websocket' && db().instancia && !ev.conectado)
    avisos.push(`Sem ligação com a Evo GO para receber mensagens (WebSocket): ${ev.erro || 'reconectando…'}`);
  if (!cfg.pixChave) avisos.push('Configure a chave Pix em Configurações, senão a Juliana não consegue cobrar.');
  if (!env.panelPassword) avisos.push('Painel sem senha: defina PANEL_PASSWORD no .env antes de colocar online.');
  if ((ai.provedorChat() === 'api' || ai.provedorImagem() === 'api') && !env.openaiKey)
    avisos.push('OPENAI_API_KEY não configurada, mas o provedor de IA está como "api".');
  res.json({
    etapas: juliana.ETAPAS,
    tipos: juliana.TIPOS,
    pacotes: pacotes(cfg),
    config: cfg,
    avisos,
    ia: {
      chat: ai.provedorChat(),
      imagem: ai.provedorImagem(),
      modeloImagem: ai.provedorImagem() === 'api' ? env.openaiImageModel : 'gpt-image-2 (Codex)',
      audio: audio.descricaoAudio(),
    },
    instancia: env.evoInstance,
    eventos: ev,
    protecao: juliana.protecao(),
  });
});

app.get('/api/leads', (req, res) => {
  res.json(Object.values(db().leads).map(juliana.resumo));
});

app.get('/api/leads.csv', (req, res) => {
  const cols = ['nome', 'numero', 'etapa', 'tipo', 'anuncio', 'titulo_anuncio', 'ad_id', 'vendas', 'valor_total', 'criado_em', 'atualizado_em'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const linhas = Object.values(db().leads).map((l) =>
    [
      l.nome || l.pushName,
      String(l.numero).split('@')[0],
      l.etapa,
      l.tipo,
      l.origem?.anuncio ? 'sim' : 'não',
      l.origem?.titulo,
      l.origem?.adId,
      l.vendas,
      String(l.valorTotal).replace('.', ','),
      l.criadoEm,
      l.atualizadoEm,
    ]
      .map(esc)
      .join(';')
  );
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + [cols.join(';'), ...linhas].join('\n'));
});

app.get('/api/leads/:id', h((req, res) => {
  const lead = acharLead(req);
  res.json({ ...juliana.resumo(lead), lead });
}));

app.post('/api/leads/:id/aprovar', h(async (req, res) => {
  await juliana.aprovarPagamento(acharLead(req), 'painel');
  res.json({ ok: true });
}));

// venda fechada por fora (pelo celular): entra no faturamento, sem gerar nada
app.post('/api/leads/:id/venda', h((req, res) => {
  const p = juliana.registrarVendaManual(acharLead(req), req.body?.pacote);
  res.json({ ok: true, pacote: p });
}));

// não é lead: sai do funil e a Juliana nunca mais responde esse número
app.post('/api/leads/:id/nao-e-lead', h((req, res) => {
  res.json({ ok: true, protegidos: juliana.naoELead(acharLead(req)) });
}));

app.post('/api/leads/:id/reembolso-feito', h((req, res) => {
  juliana.marcarReembolsoFeito(acharLead(req));
  res.json({ ok: true });
}));

app.post('/api/leads/:id/regerar', h((req, res) => {
  const lead = acharLead(req);
  if (juliana.naFila(lead.id)) throw new Error('Esse ensaio já está na fila de geração.');
  juliana.enfileirarGeracao(lead);
  res.json({ ok: true });
}));

app.post('/api/leads/:id/pausar', h((req, res) => {
  juliana.pausar(acharLead(req), req.body?.pausado);
  res.json({ ok: true });
}));

app.post('/api/leads/:id/etapa', h((req, res) => {
  juliana.moverEtapa(acharLead(req), req.body?.etapa);
  res.json({ ok: true });
}));

app.post('/api/leads/:id/mensagem', h(async (req, res) => {
  const texto = String(req.body?.texto || '').trim();
  if (!texto) throw new Error('Mensagem vazia');
  await juliana.mensagemManual(acharLead(req), texto);
  res.json({ ok: true });
}));

app.delete('/api/leads/:id', h((req, res) => {
  acharLead(req);
  juliana.excluir(req.params.id);
  res.json({ ok: true });
}));

app.get('/api/config', (req, res) => res.json(getSettings()));

// fotos de exemplo (portfólio) que a Juliana mostra para as clientes
app.get('/api/portfolio', (req, res) => res.json({ fotos: portfolio.listar(), tipos: juliana.TIPOS }));
app.post('/api/portfolio', h((req, res) => res.json(portfolio.adicionar(req.body?.imagem, req.body?.tipo))));
app.put('/api/portfolio/:nome', h((req, res) => res.json(portfolio.mudarTipo(req.params.nome, req.body?.tipo))));
app.delete('/api/portfolio/:nome', h((req, res) => {
  portfolio.remover(req.params.nome);
  res.json({ ok: true });
}));
app.put('/api/config', h((req, res) => res.json(setSettings(req.body))));

app.post('/api/teste-ia', h(async (req, res) => res.json(await ai.testar())));

app.get('/api/whatsapp/status', h(async (req, res) => res.json(await evo.status())));
app.post('/api/whatsapp/conectar', h(async (req, res) => {
  await evo.conectar();
  reiniciarEventos();
  res.json({ ok: true, eventos: env.eventos, webhook: !!evo.webhookUrl() });
}));
app.get('/api/whatsapp/qr', h(async (req, res) => res.json(await evo.qrCode())));
app.post('/api/whatsapp/desconectar', h(async (req, res) => {
  await evo.desconectar();
  res.json({ ok: true });
}));

let banco;
try {
  banco = await iniciarBanco();
} catch (e) {
  console.error(`\n  Não consegui abrir o banco de dados: ${e.message}\n  Confira DATABASE_URL no .env.\n`);
  process.exit(1);
}
juliana.aoIniciar();
iniciarEventos(juliana.receberWebhook);
audio.preaquecer();

app.listen(env.port, () => {
  console.log(`\n  Painel da Juliana: http://localhost:${env.port}`);
  console.log(`  Banco: ${banco}`);
  console.log(`  Evo GO: ${env.evoUrl || 'EVO_URL não configurada!'}`);
  console.log(
    `  Mensagens: ${env.eventos === 'websocket' ? 'WebSocket (o bot conecta na Evo GO, sem precisar de URL pública)' : `webhook em ${env.publicUrl}/webhook/evo/<segredo>`}`
  );
  console.log(`  IA conversa: ${ai.provedorChat()} | IA imagens: ${ai.provedorImagem() === 'api' ? env.openaiImageModel : 'Codex CLI (gpt-image-2)'} | Áudios: ${audio.descricaoAudio()}`);
  console.log('  Proteção: só responde leads de anúncio. Grupos e contatos/conversas existentes nunca recebem mensagem.\n');
});

for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, async () => {
    await fecharBanco();
    process.exit(0);
  });
}
