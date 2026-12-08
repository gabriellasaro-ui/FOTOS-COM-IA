const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const numeroBonito = (n) => {
  const d = String(n || '').split('@')[0];
  return /^55\d{10,11}$/.test(d) ? `+55 (${d.slice(2, 4)}) ${d.slice(4, -4)}-${d.slice(-4)}` : d;
};
function tempo(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'agora';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} d`;
}
const hora = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
// data futura curta: "hoje 14:30", "amanhã 09:00", "25/11 09:00"
function quando(iso) {
  const d = new Date(iso);
  if (d <= new Date()) return 'em breve';
  const hh = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const dia = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const dif = Math.round((dia(d) - dia(new Date())) / 86400000);
  return dif === 0 ? `hoje ${hh}` : dif === 1 ? `amanhã ${hh}` : `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hh}`;
}

async function api(metodo, url, body) {
  const r = await fetch(url, {
    method: metodo,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Erro ${r.status}`);
  return j;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

const estado = { etapas: [], tipos: [], pacotes: [], leads: new Map(), config: {}, aberto: null, whats: null, flash: new Set(), busca: '', soAtencao: false };

// estilos de ensaio (a Juliana faz qualquer um que a cliente pedir)
const TIPO = {
  aniversario: { nome: 'Aniversário', emoji: '🎂', cls: 'aniv' },
  corporativo: { nome: 'Corporativo', emoji: '💼', cls: 'corp' },
  infantil: { nome: 'Infantil', emoji: '🧸', cls: 'aniv' },
  familia: { nome: 'Família', emoji: '👨‍👩‍👧', cls: 'corp' },
  casal: { nome: 'Casal', emoji: '💑', cls: 'aniv' },
  pet: { nome: 'Pet', emoji: '🐾', cls: 'corp' },
  gestante: { nome: 'Gestante', emoji: '🤰', cls: 'aniv' },
  outro: { nome: 'Outro', emoji: '📸', cls: '' },
  geral: { nome: 'Geral (qualquer estilo)', emoji: '📸', cls: '' },
};
const nomeTipo = (t) => TIPO[t]?.nome || t || '—';

// a cliente escreveu e a Juliana está pausada: alguém da equipe precisa responder
const precisaDeVoce = (l) => (l.pausado && l.ultima?.de === 'cliente') || l.etapa === 'comprovante' || (l.reembolso && !l.reembolso.feitoEm) || !!l.erro;

// ------------------------------------------------------------ carga inicial
async function carregarEstado() {
  const e = await api('GET', '/api/estado');
  estado.etapas = e.etapas;
  estado.tipos = e.tipos || [];
  estado.pacotes = e.pacotes || [];
  estado.config = e.config;
  estado.protecao = e.protecao;
  $('#juliaAtiva').checked = e.config.juliaAtiva;
  $('#avisos').innerHTML = e.avisos.map((a) => `<div class="aviso">⚠ ${esc(a)}</div>`).join('');
  $('#iaInfo').textContent = `Conversa: ${e.ia.chat === 'api' ? 'API da OpenAI' : 'Codex CLI (ChatGPT)'} · Imagens: ${e.ia.modeloImagem} · Áudios: ${e.ia.audio || '—'} · Instância: ${e.instancia}`;
  const p = e.protecao;
  const ig = p.ignorados;
  $('#protecaoInfo').textContent =
    `${p.baseProtegida} contatos/conversas protegidos` +
    (p.ultimaSincronizacao ? ` · contatos lidos às ${new Date(p.ultimaSincronizacao).toLocaleTimeString('pt-BR')}` : '') +
    ` · ignorados desde que o painel subiu: ${ig.grupo} de grupo, ${ig.base} da base, ${ig.antigas} antigas, ${ig.semAnuncio} sem anúncio`;
  const ev = $('#evStatus');
  ev.hidden = e.eventos.modo !== 'websocket';
  ev.className = `pill ${e.eventos.conectado ? 'on' : 'off'}`;
  ev.textContent = e.eventos.conectado ? 'Recebendo mensagens' : 'Sem receber mensagens';
  ev.title = e.eventos.erro || 'Ligação que traz as mensagens da Evo GO para a Juliana';
}

async function carregar() {
  await carregarEstado();
  const leads = await api('GET', '/api/leads');
  estado.leads = new Map(leads.map((l) => [l.id, l]));
  render();
}

let estadoTimer;
function agendarEstado() {
  clearTimeout(estadoTimer);
  estadoTimer = setTimeout(() => carregarEstado().then(render).catch(() => {}), 500);
}

// ------------------------------------------------------------ funil
let agendado = false;
function render() {
  if (agendado) return;
  agendado = true;
  requestAnimationFrame(() => {
    agendado = false;
    renderKpis();
    renderFunil();
  });
}

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');

function renderKpis() {
  const leads = [...estado.leads.values()];
  const hoje = new Date().toDateString();
  const compras = leads.flatMap((l) => l.compras || []);
  const comprasHoje = compras.filter((c) => new Date(c.em).toDateString() === hoje);
  const vendas = leads.reduce((s, l) => s + (l.vendas || 0), 0);
  const fat = leads.reduce((s, l) => s + (l.valorTotal || 0), 0);
  const compradoras = leads.filter((l) => l.vendas > 0).length;
  const atencao = leads.filter(precisaDeVoce).length;
  const kpis = [
    ['Leads hoje', leads.filter((l) => new Date(l.criadoEm).toDateString() === hoje).length, `${leads.length} no total`],
    ['Vendas hoje', comprasHoje.length, `${vendas} no total`],
    ['Faturamento hoje', brl(comprasHoje.reduce((s, c) => s + (c.valor || 0), 0)), `${brl(fat)} no total`],
    ['Conversão', pct(compradoras, leads.length), `${compradoras} de ${leads.length} leads compraram`],
    ['Ticket médio', vendas ? brl(fat / vendas) : '—', 'por venda'],
    ['Precisam de você', atencao, 'responder, aprovar ou corrigir', atencao ? 'alerta' : ''],
    ['🔒 Base protegida', estado.protecao?.baseProtegida ?? '—', 'a Juliana nunca fala com eles'],
  ];
  $('#kpis').innerHTML = kpis
    .map(([k, v, sub, cls]) => `<div class="kpi ${cls || ''}"><span>${k}</span><b>${v}</b><small>${esc(sub)}</small></div>`)
    .join('');

  // funil de conversão: quantos leads chegaram em cada passo
  const passos = [
    ['Chegaram', leads.length],
    ['Conversaram', leads.filter((l) => l.respondeu).length],
    ['Mandaram fotos', leads.filter((l) => l.fotos > 0).length],
    ['Receberam o Pix', leads.filter((l) => l.pixEnviado || l.vendas > 0).length],
    ['Compraram', compradoras],
  ];
  $('#conversao').innerHTML = passos
    .map(([nome, n], i) => {
      const largura = leads.length ? Math.max(4, Math.round((n / leads.length) * 100)) : 0;
      return `<div class="passo"><div class="passo-topo"><span>${nome}</span><b>${n}</b>${i ? `<small>${pct(n, passos[i - 1][1])} do passo anterior</small>` : ''}</div><div class="barra"><i style="width:${largura}%"></i></div></div>`;
    })
    .join('');
}

// resultado da conferência automática do comprovante (valor, recebedor, data, repetido)
function conferenciaHtml(c) {
  if (!c) return '';
  const lido = [
    c.valor != null ? `valor ${brl(c.valor)}` : 'valor não lido',
    c.recebedor ? `recebedor: ${c.recebedor}` : null,
    c.data ? `data: ${c.data.replace('T', ' ')}` : null,
    `pacote: ${c.pacote} fotos (${brl(c.preco)})`,
  ].filter(Boolean);
  return `<div class="alerta ${c.ok ? 'ok' : ''}">${c.ok ? '✔ Comprovante conferido: valor, recebedor e data batem' : `⚠️ Conferir: ${esc(c.problemas.join('; '))}`}<br><small>${esc(lido.join(' · '))}</small></div>`;
}

function card(l) {
  const tags = [];
  if (l.pausado && l.ultima?.de === 'cliente') tags.push('<span class="tag erro">💬 Aguardando você</span>');
  if (TIPO[l.tipo])
    tags.push(`<span class="tag ${TIPO[l.tipo].cls}">${TIPO[l.tipo].emoji} ${TIPO[l.tipo].nome}${l.tipo === 'aniversario' && l.idade > 0 ? ` · ${l.idade} anos` : ''}</span>`);
  if (l.pessoas > 1) tags.push(`<span class="tag">👥 ${l.pessoas} no ensaio</span>`);
  if (l.etapa === 'fotos' && l.faltamFotos > 0) tags.push(`<span class="tag">📷 faltam ${l.faltamFotos} foto${l.faltamFotos > 1 ? 's' : ''}</span>`);
  if (l.origem?.anuncio) tags.push(`<span class="tag ad" title="${esc(l.origem.titulo)}">Anúncio</span>`);
  if (l.pacote) tags.push(`<span class="tag">📦 ${l.pacote} fotos</span>`);
  if (l.etapa === 'comprovante' && l.conferenciaOk === false) tags.push('<span class="tag erro">⚠️ Conferir comprovante</span>');
  if (l.reembolso) tags.push(l.reembolso.feitoEm ? '<span class="tag pausa">💸 Reembolsado</span>' : '<span class="tag erro">💸 Reembolso pedido (até 1h)</span>');
  if (l.refacoes) tags.push(`<span class="tag">🔁 Refeito ${l.refacoes}x</span>`);
  if (l.vendas > 0) tags.push(`<span class="tag venda">${brl(l.valorTotal)}</span>`);
  if (l.progresso) tags.push(`<span class="tag">${esc(l.progresso)} fotos</span>`);
  if (l.followup) {
    const onde = { pix: '💳 Parou no Pix', selfies: '📷 Parou nas selfies', conversa: '💬 Parou na conversa' }[l.followup.motivo];
    if (onde) tags.push(`<span class="tag ${l.followup.motivo === 'pix' ? 'erro' : 'pausa'}">${onde}</span>`);
    const total = l.followup.lembretes || 3;
    tags.push(
      l.followup.encerrado
        ? '<span class="tag fu fim">👋 Despedida enviada</span>'
        : `<span class="tag fu">🔁 ${Math.min(l.followup.enviados, total)}/${total} lembretes${l.followup.proximo ? ` · próximo ${quando(l.followup.proximo)}` : ''}</span>`
    );
  }
  if (l.pausado) tags.push('<span class="tag pausa">⏸ Juliana pausada</span>');
  if (l.erro) tags.push(`<span class="tag erro" title="${esc(l.erro)}">Erro</span>`);
  const quem = l.ultima?.de === 'cliente' ? '' : l.ultima?.de === 'juliana' ? 'Juliana: ' : 'Você: ';
  return `<button class="card ${estado.flash.has(l.id) ? 'novo-flash' : ''} ${precisaDeVoce(l) ? 'atencao' : ''}" data-id="${esc(l.id)}">
    <div class="card-linha"><span class="card-nome">${esc(l.nome || numeroBonito(l.numero))}</span><span class="card-tempo">${tempo(l.atualizadoEm)}</span></div>
    <div class="card-msg">${l.ultima ? esc(quem + l.ultima.texto) : '&nbsp;'}</div>
    ${tags.length ? `<div class="tags">${tags.join('')}</div>` : ''}
  </button>`;
}

function renderFunil() {
  const grupos = Object.fromEntries(estado.etapas.map((e) => [e.id, []]));
  const termo = estado.busca.trim().toLowerCase();
  const digitos = termo.replace(/\D/g, '');
  const passa = (l) =>
    (!estado.soAtencao || precisaDeVoce(l)) &&
    (!termo || String(l.nome || '').toLowerCase().includes(termo) || (digitos.length >= 3 && String(l.numero).includes(digitos)));
  for (const l of estado.leads.values()) if (passa(l)) (grupos[l.etapa] || grupos.novo).push(l);
  $('#funil').innerHTML = estado.etapas
    .map((e) => {
      const lista = grupos[e.id].sort((a, b) => Date.parse(b.atualizadoEm) - Date.parse(a.atualizadoEm));
      return `<section class="coluna c-${esc(e.id)}">
        <div class="coluna-topo"><span>${esc(e.nome)}</span><span class="n">${lista.length}</span></div>
        <div class="cards">${lista.length ? lista.map(card).join('') : '<div class="vazio">—</div>'}</div>
      </section>`;
    })
    .join('');
  estado.flash.clear();
}

$('#busca').addEventListener('input', (ev) => {
  estado.busca = ev.target.value;
  render();
});
$('#soAtencao').addEventListener('change', (ev) => {
  estado.soAtencao = ev.target.checked;
  render();
});

$('#funil').addEventListener('click', (ev) => {
  const c = ev.target.closest('.card');
  if (c) abrirLead(c.dataset.id);
});

// ------------------------------------------------------------ gaveta do lead
async function abrirLead(id) {
  estado.aberto = id;
  $('#gaveta').hidden = false;
  await atualizarGaveta();
}

async function atualizarGaveta() {
  const id = estado.aberto;
  if (!id) return;
  let dados;
  try {
    dados = await api('GET', `/api/leads/${encodeURIComponent(id)}`);
  } catch {
    return fecharGaveta();
  }
  if (estado.aberto !== id) return;
  const l = dados.lead;
  const digitos = String(l.numero).split('@')[0];
  $('#gNome').textContent = l.nome || l.pushName || numeroBonito(l.numero);
  $('#gNumero').textContent = numeroBonito(l.numero);
  $('#gNumero').href = /^\d+$/.test(digitos) ? `https://wa.me/${digitos}` : '#';

  const img = (rel, legenda = '') =>
    `<a href="/${esc(rel)}" target="_blank" title="${esc(legenda)}"><img src="/${esc(rel)}" loading="lazy" alt="${esc(legenda)}">${legenda ? `<span>${esc(legenda)}</span>` : ''}</a>`;
  const pessoas = l.pessoas?.length ? l.pessoas : ['a cliente'];
  const deQuem = (rel) => (l.fotoDe?.[rel]?.length ? l.fotoDe[rel] : [1]).map((q) => pessoas[q - 1] || `pessoa ${q}`).join(' + ');
  const exemplos = l.exemplos || [];
  const pacoteSel = estado.pacotes
    .map((p) => `<option value="${p.fotos}" ${p.fotos === (l.pacote || estado.pacotes[0]?.fotos) ? 'selected' : ''}>${p.fotos} fotos · ${brl(p.preco)}</option>`)
    .join('');
  const opcoes = estado.etapas.map((e) => `<option value="${e.id}" ${e.id === l.etapa ? 'selected' : ''}>${esc(e.nome)}</option>`).join('');
  const podeAprovar = ['pagamento', 'comprovante', 'fotos'].includes(l.etapa) && l.fotos.length > 0;
  const podeRegerar = l.fotos.length > 0 && (l.etapa === 'entregue' || (l.etapa === 'gerando' && !!l.erro));
  const ad = l.origem?.anuncio
    ? `Anúncio${l.origem.titulo ? `: <b>${esc(l.origem.titulo)}</b>` : ''}${l.origem.url ? ` · <a href="${esc(l.origem.url)}" target="_blank" rel="noopener">link</a>` : ''}${l.origem.adId ? `<br><small>ID ${esc(l.origem.adId)}</small>` : ''}`
    : 'Direto / não identificado';

  const conversa = l.mensagens
    .map((m) => {
      const conteudo =
        m.tipo === 'imagem' && m.arquivo
          ? `${img(m.arquivo)}${m.texto ? `<div>${esc(m.texto)}</div>` : ''}`
          : m.tipo === 'documento' && m.arquivo
            ? `<a href="/${esc(m.arquivo)}" target="_blank">📄 ${esc(m.texto || 'Documento')}</a>`
            : m.tipo === 'audio' && m.arquivo
              ? `<audio controls preload="none" src="/${esc(m.arquivo)}"></audio><div><i>🎤</i> ${m.texto ? esc(m.texto) : `<i>${m.transcrito ? 'sem fala' : 'transcrevendo…'}</i>`}</div>`
              : m.tipo !== 'texto'
              ? `<i>${esc({ audio: '🎤 Áudio', video: '🎬 Vídeo', figurinha: 'Figurinha', imagem: '📷 Foto' }[m.tipo] || m.tipo)}</i>${m.texto ? ` ${esc(m.texto)}` : ''}`
              : esc(m.texto);
      const quem = m.de === 'humano' ? '<div class="quem">Equipe</div>' : m.exemplo ? '<div class="quem">Foto de exemplo (portfólio)</div>' : m.encaminhada ? '<div class="quem">Encaminhada</div>' : '';
      return `<div class="bolha ${m.de}">${quem}${conteudo}<div class="hora">${hora(m.em)}</div></div>`;
    })
    .join('');

  $('#gCorpo').innerHTML = `
    ${l.erro ? `<div class="alerta">${esc(l.erro)}</div>` : ''}
    ${l.progresso ? `<div class="alerta ok">Gerando ensaio: ${esc(l.progresso)} fotos</div>` : ''}
    <dl class="info">
      <dt>Etapa</dt><dd><select id="gEtapa">${opcoes}</select></dd>
      <dt>Estilo</dt><dd>${esc(nomeTipo(l.tipo))}${l.tema ? ` · ${esc(l.tema)}` : ''}${l.tipo === 'aniversario' && l.idade > 0 ? ` · ${l.idade} anos` : ''}</dd>
      ${l.pessoas?.length ? `<dt>No ensaio</dt><dd>${l.pessoas.map(esc).join('<br>')}</dd>` : ''}
      ${l.roupa ? `<dt>Roupa</dt><dd>${esc(l.roupa)}</dd>` : ''}
      ${l.cores || l.cenario ? `<dt>Cenário</dt><dd>${esc([l.cenario, l.cores].filter(Boolean).join(' · '))}</dd>` : ''}
      <dt>Detalhes</dt><dd>${esc(l.detalhes || '—')}</dd>
      <dt>Origem</dt><dd>${ad}</dd>
      <dt>Compras</dt><dd>${l.vendas} · ${brl(l.valorTotal)}</dd>
      <dt>Chegou em</dt><dd>${hora(l.criadoEm)}</dd>
    </dl>
    <div class="botoes">
      ${podeAprovar ? '<button class="btn primario" data-acao="aprovar">✓ Aprovar pagamento e gerar</button>' : ''}
      ${podeRegerar ? '<button class="btn" data-acao="regerar">↻ Gerar de novo</button>' : ''}
      ${l.reembolso && !l.reembolso.feitoEm ? '<button class="btn perigo" data-acao="reembolso-feito">💸 Reembolso feito</button>' : ''}
      <button class="btn" data-acao="pausar">${l.pausado ? '▶ Retomar Juliana' : '⏸ Pausar Juliana'}</button>
      <button class="btn perigo" data-acao="nao-e-lead" title="Tira do funil e a Juliana nunca mais responde esse número">🚫 Não é lead</button>
      <button class="btn perigo" data-acao="excluir">Excluir</button>
    </div>
    <div class="venda-manual">
      <span>Vendeu por fora (pelo celular)?</span>
      <select id="gPacote">${pacoteSel}</select>
      <button class="btn" data-acao="venda">💰 Registrar venda</button>
    </div>
    ${l.fotos.length ? `<h3>Fotos de referência (${l.fotos.length})</h3><div class="galeria legendada">${l.fotos.map((rel) => img(rel, pessoas.length > 1 ? deQuem(rel) : '')).join('')}</div>` : ''}
    ${exemplos.length ? `<h3>Exemplos que ela mandou (só inspiração)</h3><div class="galeria legendada">${exemplos.map((e) => img(e.arquivo, e.obs || 'exemplo')).join('')}</div>` : ''}
    ${l.comprovante ? `<h3>Comprovante</h3>${conferenciaHtml(l.conferencia)}<div class="galeria">${/\.pdf$/i.test(l.comprovante) ? `<a href="/${esc(l.comprovante)}" target="_blank" style="display:grid;place-items:center">📄 PDF</a>` : img(l.comprovante)}</div>` : ''}
    ${l.geradas.length ? `<h3>Ensaio entregue (${l.geradas.length})</h3><div class="galeria">${l.geradas.map(img).join('')}</div>` : ''}
    <h3>Conversa</h3>
    <div class="conversa" id="gConversa">${conversa || '<div class="vazio">Sem mensagens</div>'}</div>
  `;
  const corpo = $('#gCorpo');
  corpo.scrollTop = corpo.scrollHeight;
  $('#gEtapa').onchange = (ev) => acaoLead('etapa', { etapa: ev.target.value });
}

async function acaoLead(acao, body) {
  const id = estado.aberto;
  const lead = estado.leads.get(id);
  try {
    if (acao === 'excluir') {
      if (!confirm('Excluir esse lead e todo o histórico?')) return;
      await api('DELETE', `/api/leads/${encodeURIComponent(id)}`);
      return fecharGaveta();
    }
    if (acao === 'pausar') body = { pausado: !lead?.pausado };
    if (acao === 'nao-e-lead') {
      if (!confirm('Esse contato não é lead?\n\nEle sai do funil e entra na base protegida: a Juliana nunca mais responde esse número.')) return;
      await api('POST', `/api/leads/${encodeURIComponent(id)}/nao-e-lead`);
      toast('Pronto: a Juliana não vai mais responder esse número');
      return fecharGaveta();
    }
    if (acao === 'venda') {
      const fotos = Number($('#gPacote')?.value);
      const p = estado.pacotes.find((x) => x.fotos === fotos);
      if (!confirm(`Registrar a venda do pacote de ${fotos} fotos${p ? ` (${brl(p.preco)})` : ''}?\n\nEntra no faturamento e o card vai para Entregue. Nada é gerado e nenhuma mensagem é enviada.`)) return;
      body = { pacote: fotos };
    }
    if (acao === 'aprovar' && !confirm('Confirmar o pagamento e começar a gerar o ensaio?')) return;
    if (acao === 'reembolso-feito' && !confirm('Você já devolveu o dinheiro para a cliente? O valor sai do faturamento.')) return;
    await api('POST', `/api/leads/${encodeURIComponent(id)}/${acao}`, body || {});
    toast({ aprovar: 'Pagamento aprovado. Gerando o ensaio…', regerar: 'Ensaio na fila de geração', etapa: 'Etapa alterada', venda: 'Venda registrada' }[acao] || 'Feito');
    atualizarGaveta();
  } catch (e) {
    toast(e.message);
  }
}

$('#gCorpo').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-acao]');
  if (b) acaoLead(b.dataset.acao);
});

function fecharGaveta() {
  estado.aberto = null;
  $('#gaveta').hidden = true;
}

$('#formMsg').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const texto = $('#inputMsg').value.trim();
  if (!texto || !estado.aberto) return;
  try {
    await api('POST', `/api/leads/${encodeURIComponent(estado.aberto)}/mensagem`, { texto });
    $('#inputMsg').value = '';
  } catch (e) {
    toast(e.message);
  }
});

// ------------------------------------------------------------ WhatsApp / QR
async function atualizarWhats() {
  const pill = $('#waStatus');
  try {
    const s = await api('GET', '/api/whatsapp/status');
    estado.whats = s;
    pill.className = `pill ${s.logado ? 'on' : 'off'}`;
    pill.textContent = s.logado ? `Conectado${s.nome ? ' · ' + s.nome : ''}` : s.criada ? 'Desconectado' : 'Não conectado';
    $('#btnWhats').textContent = s.logado ? 'Desconectar' : 'Conectar WhatsApp';
    $('#btnWhats').className = s.logado ? 'btn' : 'btn primario';
    return s;
  } catch (e) {
    pill.className = 'pill off';
    pill.textContent = 'Evo GO fora do ar';
    pill.title = e.message;
    return null;
  }
}

let qrLoop = 0;
async function abrirQr() {
  const id = ++qrLoop;
  $('#modalQr').hidden = false;
  $('#qrImg').hidden = true;
  $('#qrTexto').textContent = 'Preparando a conexão…';
  try {
    const r = await api('POST', '/api/whatsapp/conectar');
    if (r.eventos === 'webhook' && !r.webhook) toast('Atenção: sem PUBLIC_URL a Juliana não recebe mensagens.');
  } catch (e) {
    $('#qrTexto').textContent = e.message;
    return;
  }
  let semQr = 0;
  let jaMostrou = false;
  while (id === qrLoop && !$('#modalQr').hidden) {
    const s = await atualizarWhats();
    if (s?.logado) {
      $('#qrImg').hidden = true;
      $('#qrTexto').innerHTML = '<b style="color:var(--verde);font-size:18px">✓ WhatsApp conectado!</b>';
      setTimeout(() => ($('#modalQr').hidden = true), 1500);
      return;
    }
    try {
      const qr = await api('GET', '/api/whatsapp/qr');
      if (qr.qrcode) {
        $('#qrImg').src = qr.qrcode.startsWith('data:') ? qr.qrcode : `data:image/png;base64,${qr.qrcode}`;
        $('#qrImg').hidden = false;
        $('#qrTexto').textContent = '';
        jaMostrou = true;
        semQr = 0;
      } else {
        $('#qrTexto').textContent = 'Aguardando o QR code…';
      }
    } catch (e) {
      $('#qrImg').hidden = true;
      semQr++;
      if (jaMostrou) {
        $('#qrTexto').innerHTML = '<b>O QR code expirou.</b><br><small>Feche esta janela e clique em <b>Conectar WhatsApp</b> de novo.</small>';
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      $('#qrTexto').innerHTML =
        semQr < 8
          ? `Gerando o QR code… <br><small>${esc(e.message)}</small>`
          : `<b>A Evo GO não está gerando o QR code.</b><br><small>Causa mais comum: Evo GO desatualizada (o WhatsApp recusa a versão 0.7.2 desde 02/11).
             No EasyPanel, troque a imagem para <b>evoapicloud/evolution-go:0.7.3</b>, faça o deploy e clique em Conectar de novo.<br><br>${esc(e.message)}</small>`;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

$('#btnWhats').addEventListener('click', async () => {
  if (estado.whats?.logado) {
    if (!confirm('Desconectar o WhatsApp? A Juliana para de responder até você ler o QR de novo.')) return;
    try {
      await api('POST', '/api/whatsapp/desconectar');
      toast('WhatsApp desconectado');
    } catch (e) {
      toast(e.message);
    }
    return atualizarWhats();
  }
  abrirQr();
});

// ------------------------------------------------------------ configurações
const formCfg = $('#formConfig');
$('#btnConfig').addEventListener('click', async () => {
  const c = await api('GET', '/api/config');
  for (const el of formCfg.elements) {
    if (!el.name || !(el.name in c)) continue;
    if (el.type === 'checkbox') el.checked = !!c[el.name];
    else el.value = c[el.name];
  }
  $('#cfgMsg').textContent = '';
  $('#testeIa').textContent = '';
  $('#modalConfig').hidden = false;
  carregarPortfolio();
});

// ------------------------------------------------------------ fotos de exemplo (portfólio)
const opcoesTipo = (atual) =>
  ['geral', ...estado.tipos].map((t) => `<option value="${t}" ${t === atual ? 'selected' : ''}>${esc(TIPO[t]?.emoji || '')} ${esc(nomeTipo(t))}</option>`).join('');

async function carregarPortfolio() {
  try {
    const { fotos } = await api('GET', '/api/portfolio');
    if (!$('#portTipo').options.length) $('#portTipo').innerHTML = opcoesTipo('geral');
    $('#portfolio').innerHTML = fotos.length
      ? fotos
          .map((f) => {
            const nome = f.arquivo.split('/').pop();
            return `<div class="port-item"><a href="/${esc(f.arquivo)}" target="_blank"><img src="/${esc(f.arquivo)}" loading="lazy" alt=""></a>
              <select data-port-tipo="${esc(nome)}">${opcoesTipo(f.tipo)}</select>
              <button type="button" class="btn icone perigo" data-port-apagar="${esc(nome)}" title="Apagar">✕</button></div>`;
          })
          .join('')
      : '<div class="vazio">Nenhuma foto de exemplo ainda. Sem exemplos, a Juliana descreve o ensaio com palavras.</div>';
  } catch (e) {
    $('#portMsg').textContent = e.message;
  }
}

const lerArquivo = (f) =>
  new Promise((ok, erro) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = () => erro(new Error('não consegui ler ' + f.name));
    r.readAsDataURL(f);
  });

$('#portArquivo').addEventListener('change', async (ev) => {
  const arquivos = [...ev.target.files];
  ev.target.value = '';
  let ok = 0;
  for (const [i, f] of arquivos.entries()) {
    $('#portMsg').textContent = `Enviando ${i + 1} de ${arquivos.length}…`;
    try {
      await api('POST', '/api/portfolio', { imagem: await lerArquivo(f), tipo: $('#portTipo').value });
      ok++;
    } catch (e) {
      toast(`${f.name}: ${e.message}`);
    }
  }
  $('#portMsg').textContent = ok ? `${ok} foto(s) adicionada(s)` : '';
  carregarPortfolio();
});

$('#portfolio').addEventListener('change', async (ev) => {
  const sel = ev.target.closest('[data-port-tipo]');
  if (!sel) return;
  try {
    await api('PUT', `/api/portfolio/${encodeURIComponent(sel.dataset.portTipo)}`, { tipo: sel.value });
    $('#portMsg').textContent = 'Estilo da foto alterado';
  } catch (e) {
    toast(e.message);
  }
});

$('#portfolio').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-port-apagar]');
  if (!b) return;
  if (!confirm('Apagar essa foto de exemplo?')) return;
  try {
    await api('DELETE', `/api/portfolio/${encodeURIComponent(b.dataset.portApagar)}`);
    carregarPortfolio();
  } catch (e) {
    toast(e.message);
  }
});

formCfg.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const dados = {};
  for (const el of formCfg.elements) if (el.name) dados[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  try {
    await api('PUT', '/api/config', dados);
    $('#modalConfig').hidden = true;
    toast('Configurações salvas');
    carregar();
  } catch (e) {
    $('#cfgMsg').textContent = e.message;
  }
});

$('#btnTesteIa').addEventListener('click', async () => {
  const s = $('#testeIa');
  s.textContent = 'Testando… (pelo Codex CLI pode levar uns 30s)';
  try {
    const r = await api('POST', '/api/teste-ia');
    s.textContent = `✓ ${(r.ms / 1000).toFixed(1)}s — "${typeof r.resposta === 'string' ? r.resposta : JSON.stringify(r.resposta)}"`;
  } catch (e) {
    s.textContent = '✗ ' + e.message;
  }
});

$('#juliaAtiva').addEventListener('change', async (ev) => {
  try {
    await api('PUT', '/api/config', { juliaAtiva: ev.target.checked });
    toast(ev.target.checked ? 'Juliana ligada' : 'Juliana desligada: ninguém recebe resposta automática');
  } catch (e) {
    toast(e.message);
    ev.target.checked = !ev.target.checked;
  }
});

// fechar modais/gaveta
document.addEventListener('click', (ev) => {
  const f = ev.target.closest('[data-fechar]');
  if (!f) return;
  const alvo = f.dataset.fechar;
  if (alvo === 'gaveta') fecharGaveta();
  else $('#' + alvo).hidden = true;
});
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (!$('#modalQr').hidden) $('#modalQr').hidden = true;
  else if (!$('#modalConfig').hidden) $('#modalConfig').hidden = true;
  else fecharGaveta();
});

// ------------------------------------------------------------ tempo real
function conectarStream() {
  const es = new EventSource('/api/stream');
  es.addEventListener('lead', (ev) => {
    const l = JSON.parse(ev.data);
    if (!estado.leads.has(l.id)) {
      estado.flash.add(l.id);
      toast(`Novo lead: ${l.nome || numeroBonito(l.numero)}${l.origem?.anuncio ? ' (anúncio)' : ''}`);
    }
    estado.leads.set(l.id, l);
    render();
    if (estado.aberto === l.id) agendarGaveta();
  });
  es.addEventListener('removido', (ev) => {
    estado.leads.delete(JSON.parse(ev.data).id);
    render();
  });
  es.addEventListener('status', () => {
    atualizarWhats();
    agendarEstado();
  });
  es.onerror = () => {
    es.close();
    setTimeout(() => {
      conectarStream();
      carregar();
    }, 3000);
  };
}

let gavetaTimer;
function agendarGaveta() {
  clearTimeout(gavetaTimer);
  gavetaTimer = setTimeout(atualizarGaveta, 300);
}

carregar().catch((e) => toast(e.message));
atualizarWhats();
conectarStream();
setInterval(atualizarWhats, 20000);
setInterval(agendarEstado, 30000);
setInterval(() => {
  if (!document.hidden) carregar().catch(() => {});
}, 60000);
setInterval(render, 60000); // atualiza os "há X min"
