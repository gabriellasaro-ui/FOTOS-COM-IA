// Armazenamento: PostgreSQL (DATABASE_URL) ou, sem ele, um arquivo JSON em data/db.json.
// No Postgres tudo fica num schema próprio (padrão "juliana"), sem mexer em outras tabelas do banco.
// Os dados ficam em memória e são gravados em lote alguns milissegundos depois de cada mudança.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { env } from './env.js';

export const DATA_DIR = path.resolve(env.dataDir || path.join(import.meta.dirname, '..', 'data'));
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const EXEMPLOS_DIR = path.join(DATA_DIR, 'exemplos');
const ARQUIVO = path.join(DATA_DIR, 'db.json');
const SCHEMA = env.pgSchema;
if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA)) throw new Error(`PG_SCHEMA inválido: ${SCHEMA}`);

fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(EXEMPLOS_DIR, { recursive: true });

export const usandoPostgres = !!env.databaseUrl;
// base = contatos/conversas que já existiam no WhatsApp: a Juliana NUNCA fala com eles
// comprovantes = IDs/imagens de comprovantes já usados em vendas (para barrar comprovante repetido)
// proprios = números/LIDs do próprio WhatsApp conectado (nunca entram num lead)
// portfolio = fotos de exemplo que a Juliana mostra para as clientes
const CHAVES_KV = ['instancia', 'config', 'segredo', 'base', 'comprovantes', 'proprios', 'portfolio'];

let estado = { instancia: null, config: {}, leads: {}, segredo: null, base: {}, comprovantes: {}, proprios: {}, portfolio: [] };
let pool = null;
const leadsSujos = new Set();
const leadsRemovidos = new Set();
let kvSujo = false;

export const db = () => estado;

export async function iniciarBanco() {
  if (!usandoPostgres) {
    try {
      estado = { ...estado, ...JSON.parse(fs.readFileSync(ARQUIVO, 'utf8')) };
    } catch {
      /* primeiro uso */
    }
    return 'arquivo data/db.json';
  }

  pool = new pg.Pool({ connectionString: env.databaseUrl, max: 4 });
  pool.on('error', (e) => console.error('[postgres]', e.message));
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS ${SCHEMA};
    CREATE TABLE IF NOT EXISTS ${SCHEMA}.kv (
      chave text PRIMARY KEY,
      valor jsonb,
      atualizado_em timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ${SCHEMA}.leads (
      id text PRIMARY KEY,
      nome text,
      numero text,
      etapa text,
      tipo text,
      anuncio boolean NOT NULL DEFAULT false,
      anuncio_titulo text,
      vendas int NOT NULL DEFAULT 0,
      valor_total numeric(12,2) NOT NULL DEFAULT 0,
      criado_em timestamptz,
      atualizado_em timestamptz,
      dados jsonb NOT NULL
    );
    CREATE INDEX IF NOT EXISTS leads_etapa_idx ON ${SCHEMA}.leads (etapa);
    CREATE INDEX IF NOT EXISTS leads_criado_idx ON ${SCHEMA}.leads (criado_em);
  `);

  const kv = await pool.query(`SELECT chave, valor FROM ${SCHEMA}.kv`);
  for (const r of kv.rows) if (CHAVES_KV.includes(r.chave) && r.valor != null) estado[r.chave] = r.valor;
  const leads = await pool.query(`SELECT id, dados FROM ${SCHEMA}.leads`);
  for (const r of leads.rows) estado.leads[r.id] = r.dados;

  // primeira vez no Postgres: importa o que já existia no arquivo JSON
  if (!leads.rows.length && !kv.rows.length && fs.existsSync(ARQUIVO)) {
    try {
      const antigo = JSON.parse(fs.readFileSync(ARQUIVO, 'utf8'));
      estado = { ...estado, ...antigo, leads: antigo.leads || {} };
      Object.keys(estado.leads).forEach((id) => leadsSujos.add(id));
      kvSujo = true;
      await flush();
      console.log(`  Importei ${leadsSujos.size || Object.keys(estado.leads).length} leads do data/db.json para o Postgres`);
    } catch (e) {
      console.error('[importação]', e.message);
    }
  }
  const u = new URL(env.databaseUrl);
  return `Postgres ${u.hostname}:${u.port || 5432}${u.pathname} (schema ${SCHEMA})`;
}

// save(lead.id) marca um lead para gravar; save() grava config/instância
let timer = null;
export function save(leadId) {
  if (leadId) leadsSujos.add(leadId);
  else kvSujo = true;
  agendarGravacao();
}

function agendarGravacao() {
  clearTimeout(timer);
  timer = setTimeout(() => flush().catch((e) => console.error('[salvar]', e.message)), 400);
}

export function removerLead(id) {
  delete estado.leads[id];
  leadsSujos.delete(id);
  leadsRemovidos.add(id);
  agendarGravacao();
}

let gravando = null;
export async function flush() {
  clearTimeout(timer);
  if (!usandoPostgres) {
    leadsSujos.clear();
    leadsRemovidos.clear();
    kvSujo = false;
    const tmp = ARQUIVO + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(estado));
    fs.renameSync(tmp, ARQUIVO);
    return;
  }
  if (gravando) {
    await gravando;
    if (!leadsSujos.size && !leadsRemovidos.size && !kvSujo) return;
  }
  gravando = gravarPostgres().finally(() => (gravando = null));
  return gravando;
}

async function gravarPostgres() {
  const ids = [...leadsSujos];
  const removidos = [...leadsRemovidos];
  const kv = kvSujo;
  leadsSujos.clear();
  leadsRemovidos.clear();
  kvSujo = false;
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    if (kv) {
      for (const chave of CHAVES_KV) {
        await cliente.query(
          `INSERT INTO ${SCHEMA}.kv (chave, valor, atualizado_em) VALUES ($1, $2, now())
           ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor, atualizado_em = now()`,
          [chave, JSON.stringify(estado[chave] ?? null)]
        );
      }
    }
    for (const id of ids) {
      const l = estado.leads[id];
      if (!l) continue;
      await cliente.query(
        `INSERT INTO ${SCHEMA}.leads (id, nome, numero, etapa, tipo, anuncio, anuncio_titulo, vendas, valor_total, criado_em, atualizado_em, dados)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (id) DO UPDATE SET nome = EXCLUDED.nome, numero = EXCLUDED.numero, etapa = EXCLUDED.etapa, tipo = EXCLUDED.tipo,
           anuncio = EXCLUDED.anuncio, anuncio_titulo = EXCLUDED.anuncio_titulo, vendas = EXCLUDED.vendas, valor_total = EXCLUDED.valor_total,
           atualizado_em = EXCLUDED.atualizado_em, dados = EXCLUDED.dados`,
        [
          id,
          l.nome || l.pushName || null,
          String(l.numero || '').split('@')[0],
          l.etapa,
          l.tipo,
          !!l.origem?.anuncio,
          l.origem?.titulo || null,
          l.vendas || 0,
          l.valorTotal || 0,
          l.criadoEm,
          l.atualizadoEm,
          JSON.stringify(l),
        ]
      );
    }
    if (removidos.length) await cliente.query(`DELETE FROM ${SCHEMA}.leads WHERE id = ANY($1)`, [removidos]);
    await cliente.query('COMMIT');
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    // devolve para a fila e tenta de novo depois
    ids.forEach((id) => leadsSujos.add(id));
    removidos.forEach((id) => leadsRemovidos.add(id));
    if (kv) kvSujo = true;
    setTimeout(() => flush().catch(() => {}), 5000);
    throw e;
  } finally {
    cliente.release();
  }
}

export async function fecharBanco() {
  await flush().catch((e) => console.error('[salvar ao sair]', e.message));
  await pool?.end().catch(() => {});
}

export function webhookSecret() {
  if (env.webhookSecret) return env.webhookSecret;
  if (!estado.segredo) {
    estado.segredo = crypto.randomBytes(16).toString('hex');
    save();
  }
  return estado.segredo;
}

// Salva um arquivo de mídia do lead e devolve o caminho relativo (usado no painel em /media/...)
export function salvarArquivo(leadId, nome, buffer) {
  const pasta = String(leadId).replace(/[^\w-]/g, '_');
  fs.mkdirSync(path.join(MEDIA_DIR, pasta), { recursive: true });
  fs.writeFileSync(path.join(MEDIA_DIR, pasta, nome), buffer);
  return `media/${pasta}/${nome}`;
}

export const caminhoAbsoluto = (rel) => path.join(DATA_DIR, rel);
