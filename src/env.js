const semBarra = (v) => String(v || '').trim().replace(/\/+$/, '');
// aceita a URL do manager (https://evo.../manager) e usa só a base da API
const urlEvo = (v) => semBarra(v).replace(/\/manager(\/.*)?$/i, '');
const ehLocal = (u) => !u || /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(u);

const publicUrl = semBarra(process.env.PUBLIC_URL);
const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
const modoEventos = (process.env.EVENTOS || 'auto').trim().toLowerCase();
const modoImagem = (process.env.IMAGE_PROVIDER || 'auto').trim().toLowerCase();

export const env = {
  port: Number(process.env.PORT || 3000),
  // URL pública deste servidor. Só é usada no modo webhook (servidor na internet).
  publicUrl,
  // Como a Evo GO entrega as mensagens:
  //  websocket = o bot conecta na Evo GO (funciona em localhost, sem URL pública)
  //  webhook   = a Evo GO chama PUBLIC_URL (servidor na internet)
  eventos: modoEventos === 'webhook' || modoEventos === 'websocket' ? modoEventos : ehLocal(publicUrl) ? 'websocket' : 'webhook',
  panelUser: (process.env.PANEL_USER || 'admin').trim(),
  panelPassword: (process.env.PANEL_PASSWORD || '').trim(),

  evoUrl: urlEvo(process.env.EVO_URL),
  evoGlobalKey: (process.env.EVO_GLOBAL_KEY || '').trim(),
  evoInstance: (process.env.EVO_INSTANCE || 'juliana').trim(),
  webhookSecret: (process.env.WEBHOOK_SECRET || '').trim(),

  // auto = API da OpenAI se tiver OPENAI_API_KEY, senão Codex CLI
  chatProvider: (process.env.CHAT_PROVIDER || 'auto').trim().toLowerCase(),
  // api = API da OpenAI (gpt-image-2.6, o mais novo) | cli = Codex CLI (usa gpt-image-2, fixo no Codex)
  // auto = api se tiver OPENAI_API_KEY, senão cli
  imageProvider: modoImagem === 'api' || modoImagem === 'cli' ? modoImagem : openaiKey ? 'api' : 'cli',

  openaiKey,
  openaiChatModel: (process.env.OPENAI_CHAT_MODEL || 'gpt-4.1-mini').trim(),
  openaiImageModel: (process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.6-sunburst').trim(),
  openaiImageQuality: (process.env.OPENAI_IMAGE_QUALITY || 'high').trim(),

  // Áudios das clientes: local = Whisper no próprio computador (grátis, sem chave) | api = OpenAI | off = desligado
  // auto = api se tiver OPENAI_API_KEY, senão local
  audioProvider: (() => {
    const m = (process.env.AUDIO_PROVIDER || 'auto').trim().toLowerCase();
    return ['local', 'api', 'off'].includes(m) ? m : openaiKey ? 'api' : 'local';
  })(),
  whisperModel: (process.env.WHISPER_MODEL || 'onnx-community/whisper-small').trim(),
  openaiTranscribeModel: (process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe').trim(),
  ffmpegBin: (process.env.FFMPEG_BIN || 'ffmpeg').trim(),
  modelsDir: (process.env.MODELS_DIR || '').trim(), // padrão: data/modelos

  codexBin: (process.env.CODEX_BIN || 'codex').trim(),
  // quantas conversas o Codex responde ao mesmo tempo (as outras esperam a vez, sem travar o PC)
  codexParalelo: Math.max(1, Number(process.env.CODEX_PARALELO || 4)),
  // quantas fotos do MESMO ensaio são geradas ao mesmo tempo (os ensaios continuam um de cada vez)
  imagensParalelo: Math.max(1, Number(process.env.IMAGENS_PARALELO || 3)),
  codexHome: (process.env.CODEX_HOME || '').trim(),
  codexModel: (process.env.CODEX_MODEL || '').trim(),

  // espera a cliente terminar de digitar (várias mensagens seguidas) antes de responder
  debounceMs: Number(process.env.DEBOUNCE_MS || 7000),

  // follow-up de quem parou de responder: 1 lembrete por "dia" (3 lembretes + despedida no 4º),
  // conferido a cada FOLLOWUP_CHECK_MS e enviado só dentro do horário (ex: 9-20 = das 9h às 20h)
  followupDiaMs: Number(process.env.FOLLOWUP_DIA_MS || 24 * 3600 * 1000),
  // quem parou no Pix ganha um lembrete rápido depois deste tempo (padrão 30 min)
  followupPixMs: Number(process.env.FOLLOWUP_PIX_MS || 30 * 60 * 1000),
  followupCheckMs: Number(process.env.FOLLOWUP_CHECK_MS || 10 * 60 * 1000),
  followupHorario: (() => {
    const [a, b] = String(process.env.FOLLOWUP_HORARIO || '9-20').split('-').map(Number);
    return Number.isFinite(a) && Number.isFinite(b) && a < b ? [a, b] : [9, 20];
  })(),
  dataDir: (process.env.DATA_DIR || '').trim(),

  // PostgreSQL (opcional). Sem isso, os dados ficam em data/db.json
  databaseUrl: (process.env.DATABASE_URL || '').trim(),
  pgSchema: (process.env.PG_SCHEMA || 'juliana').trim().toLowerCase(),
};
