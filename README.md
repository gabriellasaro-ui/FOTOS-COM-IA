# Juliana: vendedora de ensaios com IA no WhatsApp

A Juliana atende as clientes que chegam pelos anúncios, vende o ensaio (aniversário, infantil, família, casal, pet, gestante, corporativo...), cobra via Pix, gera as fotos com o ChatGPT (Codex CLI) e entrega tudo no WhatsApp. O painel mostra o QR code, o funil de conversão e os leads ao vivo.

```
Anúncio → Novo lead → Em atendimento → Aguardando fotos → Aguardando Pix → Comprovante → Gerando fotos → Entregue
                                    ↘ parou de responder → Follow-up (não pagou) → Perdidos (despedida no 4º dia)
```

## Rodar no computador

1. **Node 22+** instalado.
2. **Codex CLI logado no ChatGPT** (é ele quem gera as imagens):
   ```
   npm i -g @openai/codex
   codex login
   ```
3. Preencha no `.env`:
   - `EVO_URL`: endereço da API da sua Evo GO (ex: `https://evogo.seudominio.com`, sem `/manager`).
   - `PUBLIC_URL=http://localhost:3000`. Rodando local, a Juliana recebe as mensagens por **WebSocket**: o bot conecta na Evo GO, então não precisa de endereço público.
4. Instale e rode (o PC precisa ficar ligado com isso aberto):
   ```
   npm install
   npm start
   ```
5. Abra `http://localhost:3000` (usuário `admin`, senha em `PANEL_PASSWORD`):
   - **Configurações**: preço, chave Pix, seu WhatsApp para avisos.
   - **Conectar WhatsApp**: leia o QR code com o celular.

## Proteção da sua base (regra de ouro)

A Juliana **só responde lead novo que chegou pelo anúncio** (Clique para o WhatsApp). Ela nunca manda mensagem para:

1. **Grupos**, listas de transmissão, status e canais. Além de serem ignorados, o envio para eles é bloqueado no código.
2. **Contatos do seu WhatsApp**: lidos da Evo GO ao conectar e a cada 30 min.
3. **Conversas que já existiam**: o histórico sincronizado ao conectar, mensagens com mais de 10 min chegando na sincronização e qualquer conversa em que você falou primeiro.
4. **Quem não veio de anúncio**: a pessoa é ignorada.
5. **Quem você marcou como "Não é lead"** (botão no card): sai do funil e a Juliana nunca mais responde aquele número.

O seu próprio número nunca entra num lead: as conversas que você tem pelo celular com colegas, família ou fornecedores não aparecem no painel e não recebem resposta da Juliana.

Para testar com o seu outro celular, coloque o número em **Configurações → Números de teste** (com DDD; o 55 é colocado sozinho, vários números separados por vírgula). Em produção, deixe vazio.
O painel mostra quantos contatos estão protegidos e quantas mensagens foram ignoradas.

> Dica: no primeiro QR code, desligue a chave **Juliana ativa**. Espere alguns minutos o WhatsApp sincronizar, confira os contadores em Configurações e então ligue.

## Colocar no ar (EasyPanel)

> **Antes de ligar no EasyPanel, desligue a Juliana do seu PC (Ctrl+C).** Duas Julianas ligadas na mesma instância da Evo GO respondem a mesma cliente duas vezes.

1. **App** → Source: este repositório do GitHub → Build: **Dockerfile** (ou crie um serviço **Compose** com o `docker-compose.yml`).
2. **Environment**: copie as variáveis do `.env.example` com os seus valores:
   - `DATABASE_URL` e `EVO_URL`: use os **hosts internos** do EasyPanel (mais rápido e não passa pela internet).
   - `EVENTOS=websocket` (o mesmo modo que roda no PC; não precisa de webhook).
   - `PANEL_USER` / `PANEL_PASSWORD`: o login do painel (o painel fica na internet, use senha forte).
   - O fuso horário já vem certo no Dockerfile (`TZ=America/Sao_Paulo`): ele é usado no follow-up e na data dos comprovantes.
3. **Mounts** (volumes): `/app/data` (fotos, áudios, modelo do Whisper) e `/root/.codex` (login do ChatGPT).
4. **Domains**: aponte um domínio para a porta **3000**. É por ele que você abre o painel.
5. Deploy. Depois, no **Console** do app, faça o login do ChatGPT no Codex **uma única vez**:
   ```
   codex login --device-auth
   ```
   Abra o link que aparecer, entre com a sua conta do ChatGPT e digite o código. O login fica salvo no volume `/root/.codex`.
6. Abra o painel pelo domínio, confira em Configurações → IA (botão **Testar IA**) e o status do WhatsApp.

Os leads, as configurações e a base protegida ficam no Postgres, então aparecem iguais no EasyPanel.
As selfies e fotos que já estavam no seu PC (`data/media`) não vão junto: ensaios em andamento no PC devem ser terminados antes da troca.
Na primeira subida, o Whisper baixa o modelo de áudio (~500 MB) para `/app/data/modelos`.

## Como a Juliana trabalha

- Espera a cliente terminar de digitar (`DEBOUNCE_MS`) e responde em 1 a 3 balões curtos, com "digitando…".
- Captura de qual anúncio a cliente veio (título, link e ID do anúncio).
- **Pacotes** (Configurações → Produto, formato `fotos=preço`): `15=24,90; 10=19,90; 5=12,90; 2=7,90`. Ela oferece SEMPRE o principal primeiro (15 fotos por R$ 24,90). Só se a cliente recusar, desce um pacote de cada vez (10 → 5 → 2). Nenhum outro pacote existe.
- **Primeira mensagem**: ela se apresenta, reage ao que a cliente escreveu e pergunta o que ela quer. O preço vem depois (na 2ª ou 3ª mensagem), a não ser que a cliente pergunte o preço logo de cara.
- **Qualquer ensaio**: aniversário (de qualquer pessoa), infantil/bebê, família, casal/namorados, pet, gestante, corporativo, homenagem a quem já faleceu. Ela pergunta quem vai aparecer nas fotos.
- **Fotos de referência**: da pessoa principal, mínimo 3 (máximo 5); de cada outra pessoa ou pet, mínimo 2. Faltando fotos de alguém, ela não manda o Pix e pede as que faltam, dizendo de quem. Na geração, cada foto vai com a legenda de quem é (para o rosto certo ir na pessoa certa).
- **Foto de exemplo x foto da cliente**: foto de outra pessoa, de ensaio pronto, de look ou de cenário ("quero desse jeito") vira só **inspiração** (estilo, roupa, cenário). Ela nunca é usada como rosto.
- **Ensaio feito por outra empresa**: se a cliente mostrar fotos que não foram feitas por nós e reclamar, a Juliana não oferece refazer de graça (refação e reembolso só valem para quem comprou com a gente). Ela acolhe e convida para fazer o nosso.
- **Fotos de exemplo do portfólio** (Configurações → Fotos de exemplo): cadastre fotos que você pode mostrar. Quando a cliente pede para ver trabalhos, a Juliana manda até 4 (primeiro as do mesmo estilo). Sem fotos cadastradas, você recebe um aviso.
- **Comprovante antes do Pix** (ex: você passou o Pix pelo celular): ela guarda e confere quando as fotos estiverem completas, sem mandar outro Pix.
- O Pix sai com o valor do pacote escolhido (chave + **copia e cola**).
- **Conferência do comprovante** (imagem ou **PDF com texto**; PDF escaneado vai para você): ela lê o comprovante e confere 4 coisas: o **valor** do pacote, **quem recebeu** (o "Nome no Pix" ou a chave, mesmo mascarados), a **data** (depois do Pix que ela mandou) e se o comprovante é **inédito** (o mesmo ID ou a mesma imagem não vale duas vezes).
  - Tudo certo e **Aprovar automaticamente** ligado: aprova e gera sozinha.
  - Valor menor: ela explica a diferença e oferece o pacote que tem aquele valor.
  - Qualquer outra dúvida: vai para **Comprovante p/ aprovar** com o motivo, e você decide.
  - Importante: o **Nome no Pix** em Configurações tem que ser o nome do titular da conta, como aparece no comprovante.
  - A imagem não prova que o dinheiro caiu (comprovante pode ser montado). Para 100%, só integrando com o banco.
- **Áudio**: a Juliana ouve. O áudio é transcrito pelo Whisper rodando no seu computador (grátis, sem chave, uns 5 s por áudio) e ela responde ao que a cliente falou. No painel você pode ouvir o áudio e ler a transcrição. Áudio mudo ou que falhou: ela pede para mandar de novo.
- **Entrega**: ela gera todas as fotos primeiro, manda todas seguidas e só no final: "Prontinho! Esse é o seu ensaio ✨" e "Espero que você ame!".
- **Briefing antes das fotos** (uma pergunta por vez): ocasião, quem aparece, idade (aniversário), **roupa** de cada pessoa (cor e estilo), cores e cenário. Sem saber a roupa ela não pede fotos nem manda Pix. Tudo isso vai direto no pedido das fotos, e num ensaio com mais gente a IA planeja quem aparece em cada foto (todas no mesmo cenário).
- **Fotos naturais**: pele com textura real, sem cara de IA, sem afinar rosto/corpo, cores fiéis.
- **Follow-up** (coluna "Follow-up (não pagou)"): o card mostra onde ela parou (💬 conversa, 📷 selfies, 💳 Pix).
  - Parou na conversa ou nas selfies: 1 lembrete por dia nos dias 1, 2 e 3 e despedida no 4º dia.
  - **Parou no Pix** (o lead mais quente): lembrete rápido **30 min** depois ("conseguiu fazer o Pix?"), dias 1, 2 (com a oferta do **próximo pacote menor**) e 3, e despedida no 4º dia.
  - Depois da despedida vai para **Perdidos**. Só das 9h às 20h. Respondeu (mesmo já em Perdidos)? Volta para onde estava e a conversa continua. Liga/desliga em Configurações → Atendimento. Conversas pausadas não recebem.
- **Não gostou / quer o dinheiro de volta** (evitar reembolso ao máximo): ela nunca oferece reembolso por conta própria.
  1. Acolhe e pergunta o que não gostou. 2. Oferece **refazer sem custo** com os ajustes (até 3 refações por compra; depois chama você).
  3. Faz uma última tentativa. 4. Só se a cliente insistir pela 4ª vez: "o reembolso é feito em até 1 hora" e você recebe **💸 REEMBOLSO PEDIDO**.
  Depois de devolver, clique em **Reembolso feito** no card (o valor sai do faturamento).
- **Muita gente ao mesmo tempo**: no máximo `CODEX_PARALELO` (4) respostas do Codex rodam juntas; as outras esperam a vez, sem travar o PC.
  Os ensaios saem um de cada vez, com `IMAGENS_PARALELO` (3) fotos do mesmo ensaio ao mesmo tempo (≈ 7 a 8 min por ensaio de 10 fotos).
  Com fila, a Juliana calcula o prazo real (nunca promete "30 minutos" se a fila não deixa) e você recebe aviso se passar de 1 hora.
- Pediu humano, ou você respondeu pelo celular? A Juliana pausa naquela conversa. Retome no painel.
- **Venda feita por fora** (Pix combinado pelo celular): no card, escolha o pacote e clique em **💰 Registrar venda**. Entra no faturamento e na conversão.
- **Painel**: indicadores do dia (leads, vendas, faturamento, conversão, ticket médio), funil de conversão (chegaram → conversaram → mandaram fotos → receberam o Pix → compraram), busca, filtro **Precisam de você** e destaque nos cards que esperam uma resposta sua.
- Se perguntarem se é robô, ela diz que é a assistente virtual da marca.

## Envio dos leads

- **Webhook dos leads** (em Configurações): recebe um `POST` a cada novo lead, mudança de etapa, venda e entrega:
  ```json
  { "evento": "novo_lead | etapa | venda | entregue", "data": "...", "lead": { "nome": "...", "numero": "...", "etapa": "...", "tipo": "...", "origem": { "anuncio": true, "titulo": "..." } } }
  ```
- **Exportar CSV** em Configurações.
- **Postgres**: tabela `juliana.leads` (nome, número, etapa, tipo, anúncio, vendas, valor) para ler no n8n, Metabase etc.

## IA

| Variável | Opções |
|---|---|
| `CHAT_PROVIDER` | `auto` (API se tiver `OPENAI_API_KEY`, senão Codex CLI), `api`, `cli` |
| `IMAGE_PROVIDER` | `auto` (API se tiver `OPENAI_API_KEY`, senão Codex CLI), `api`, `cli` |
| `OPENAI_IMAGE_MODEL` | `gpt-image-2.6-sunburst` (mais novo, qualidade) ou `gpt-image-2.6-flare` (rápido) |

- O modelo de imagem mais novo da OpenAI (**gpt-image-2.6**) só pode ser usado pela API, com `OPENAI_API_KEY`.
- O Codex CLI (login do ChatGPT) usa o **gpt-image-2**, que vem fixo nele e não dá para trocar.
- Pelo Codex, cada resposta leva uns 10 a 30 s e cada foto 1 a 2 min. Um ensaio de 10 fotos leva de 10 a 20 min; as fotos vão chegando para a cliente uma a uma.
- O Codex usa o limite de uso do seu plano do ChatGPT. Vendendo muito por dia, ele pode bater no limite. Nesse caso, use a API (`OPENAI_API_KEY`).

| `AUDIO_PROVIDER` | `auto` (API se tiver `OPENAI_API_KEY`, senão Whisper local), `local`, `api`, `off` |
|---|---|

- Whisper local precisa do **ffmpeg** (`winget install ffmpeg`). O modelo (~500 MB) é baixado uma vez para `data/modelos`.

## Problemas comuns

- **QR code não aparece ("no QR code available")**: a Evo GO está desatualizada. Desde 02/11/2026 o WhatsApp recusa a versão 0.7.2 (erro `ClientOutdated` / 405 nos logs da Evo GO). No EasyPanel, troque a imagem para `evoapicloud/evolution-go:0.7.3` e faça o deploy.
- **"Evo GO 503 LICENSE_REQUIRED"**: ative a licença da Evo GO no manager dela.
- **Juliana não responde**: veja no painel se o WhatsApp e o "WebSocket da Evo GO" estão conectados, e se a cliente não foi ignorada (o terminal/log mostra `[ignorado] ...` com o motivo). No modo webhook, o `PUBLIC_URL` precisa estar acessível pela internet.
- **Codex no EasyPanel dá erro de login**: rode `codex login --device-auth` no Console do app (o login fica no volume `/root/.codex`).
- **Erro na geração**: o card mostra o erro. Rode `codex exec "oi"` no servidor para ver se o login do ChatGPT está ok, depois clique em **Gerar de novo**.
