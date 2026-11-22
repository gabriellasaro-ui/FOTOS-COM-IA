// Transcrição dos áudios das clientes (português).
//  local: Whisper rodando no próprio computador. Grátis e sem chave. Baixa o modelo uma única vez (~500 MB).
//  api:   OpenAI (precisa de OPENAI_API_KEY).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { env } from './env.js';
import { DATA_DIR } from './db.js';

export const provedorAudio = () => env.audioProvider;
export const descricaoAudio = () =>
  ({ local: `Whisper local (${env.whisperModel.split('/').pop()})`, api: `OpenAI (${env.openaiTranscribeModel})`, off: 'desligado' })[env.audioProvider];

const MAX_SEGUNDOS = 300;

// ffmpeg: qualquer formato (ogg/opus do WhatsApp, m4a, mp3...) -> PCM float 16 kHz mono
function decodificar(buffer) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-t', String(MAX_SEGUNDOS), '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'];
    const p = spawn(env.ffmpegBin, args, { windowsHide: true });
    const partes = [];
    let erro = '';
    p.stdout.on('data', (d) => partes.push(d));
    p.stderr.on('data', (d) => (erro += d));
    p.on('error', (e) => reject(new Error(e.code === 'ENOENT' ? 'ffmpeg não encontrado: instale o ffmpeg ou defina FFMPEG_BIN no .env' : e.message)));
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg: ' + (erro.trim().split('\n').pop() || `código ${code}`)));
      const b = Buffer.concat(partes);
      const pcm = new Float32Array(Math.floor(b.length / 4));
      new Uint8Array(pcm.buffer).set(b.subarray(0, pcm.length * 4));
      resolve(pcm);
    });
    p.stdin.on('error', () => {});
    p.stdin.end(buffer);
  });
}

let modelo = null;
function whisper() {
  modelo ||= (async () => {
    const { pipeline, env: hf } = await import('@huggingface/transformers');
    hf.cacheDir = env.modelsDir || path.join(DATA_DIR, 'modelos');
    const t0 = Date.now();
    console.log(`  [áudio] carregando o Whisper (${env.whisperModel}). Na primeira vez ele baixa o modelo, pode levar alguns minutos…`);
    // encoder em fp32 (mais preciso) e decoder quantizado (mais rápido)
    const p = await pipeline('automatic-speech-recognition', env.whisperModel, {
      dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
      device: 'cpu',
    });
    console.log(`  [áudio] Whisper pronto (${Math.round((Date.now() - t0) / 1000)}s)`);
    return p;
  })().catch((e) => {
    modelo = null;
    throw e;
  });
  return modelo;
}

// frases que o Whisper inventa em áudio mudo/ruído
const ALUCINACAO = /amara\.org|legendas? (pela|por)|inscreva-se no canal|obrigad[oa] por assistir/i;

async function transcreverLocal(buffer) {
  const pcm = await decodificar(buffer);
  if (pcm.length < 16000 * 0.3) return '';
  // áudio mudo ou quase mudo: o Whisper inventaria uma frase
  let soma = 0;
  for (let i = 0; i < pcm.length; i++) soma += pcm[i] * pcm[i];
  if (Math.sqrt(soma / pcm.length) < 0.003) return '';
  const asr = await whisper();
  const r = await asr(pcm, { language: 'portuguese', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 });
  const texto = String(r?.text || '').replace(/\s+/g, ' ').trim();
  return ALUCINACAO.test(texto) ? '' : texto;
}

const EXT = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm' };

async function transcreverAPI(buffer, mime) {
  const tipo = String(mime || 'audio/ogg').split(';')[0];
  const fd = new FormData();
  fd.append('file', new Blob([buffer], { type: tipo }), `audio.${EXT[tipo] || 'ogg'}`);
  fd.append('model', env.openaiTranscribeModel);
  fd.append('language', 'pt');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.openaiKey}` },
    body: fd,
    signal: AbortSignal.timeout(120000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `OpenAI ${r.status}`);
  return String(j.text || '').trim();
}

// um áudio por vez (o Whisper local usa bastante CPU)
let fila = Promise.resolve();
export function transcrever(buffer, mime) {
  if (env.audioProvider === 'off') return Promise.reject(new Error('transcrição de áudio desligada (AUDIO_PROVIDER=off)'));
  const tarefa = fila.catch(() => {}).then(() => (env.audioProvider === 'api' ? transcreverAPI(buffer, mime) : transcreverLocal(buffer)));
  fila = tarefa;
  return tarefa;
}

// carrega o Whisper em segundo plano ao iniciar, para o primeiro áudio não demorar
export function preaquecer() {
  if (env.audioProvider !== 'local') return;
  whisper().catch((e) => console.error('  [áudio] não consegui carregar o Whisper:', e.message));
}
