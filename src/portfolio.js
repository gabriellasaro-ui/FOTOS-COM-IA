// Fotos de exemplo (portfólio) que a Juliana mostra quando a cliente pede para ver trabalhos.
// Ficam em data/exemplos e a lista em db().portfolio. Use só fotos que você pode mostrar (suas, de teste ou com autorização).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, save, EXEMPLOS_DIR } from './db.js';
import { TIPOS } from './juliana.js';

const MAX_FOTOS = 40;
const MAX_BYTES = 12 * 1024 * 1024;

// confere pelo conteúdo (não pelo nome do arquivo) que é mesmo uma imagem
function extensaoDe(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

const tipoValido = (t) => (TIPOS.includes(t) ? t : 'geral');

export const listar = () => (db().portfolio || []).filter((p) => fs.existsSync(path.join(EXEMPLOS_DIR, path.basename(p.arquivo))));

export function adicionar(base64, tipo) {
  const lista = db().portfolio || [];
  if (lista.length >= MAX_FOTOS) throw new Error(`Máximo de ${MAX_FOTOS} fotos de exemplo. Apague alguma antes.`);
  const buf = Buffer.from(String(base64 || '').replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (!buf.length) throw new Error('Imagem vazia');
  if (buf.length > MAX_BYTES) throw new Error('Imagem muito grande (máximo 12 MB)');
  const ext = extensaoDe(buf);
  if (!ext) throw new Error('Formato não suportado: use JPG, PNG ou WEBP');
  const nome = `exemplo-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(EXEMPLOS_DIR, nome), buf);
  const item = { arquivo: `exemplos/${nome}`, tipo: tipoValido(tipo), em: new Date().toISOString() };
  db().portfolio = [...lista, item];
  save();
  return item;
}

export function mudarTipo(nome, tipo) {
  const item = (db().portfolio || []).find((p) => path.basename(p.arquivo) === path.basename(String(nome)));
  if (!item) throw new Error('Foto de exemplo não encontrada');
  item.tipo = tipoValido(tipo);
  save();
  return item;
}

export function remover(nome) {
  const base = path.basename(String(nome || ''));
  const lista = db().portfolio || [];
  if (!lista.some((p) => path.basename(p.arquivo) === base)) throw new Error('Foto de exemplo não encontrada');
  db().portfolio = lista.filter((p) => path.basename(p.arquivo) !== base);
  save();
  fs.rmSync(path.join(EXEMPLOS_DIR, base), { force: true });
}
