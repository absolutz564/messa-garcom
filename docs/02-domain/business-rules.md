# Regras de Negócio — "Constituição"

Estas regras são implementadas **exclusivamente no backend**. Qualquer código que as contradiga está errado, ou esta página precisa de uma PDR nova.

## BR-01 Isolamento
Toda leitura e escrita é filtrada por `tenant_id`, tanto na aplicação quanto por RLS. Não existe endpoint "cross-tenant" fora do Super Admin, que usa role de banco distinta e é auditado.

## BR-02 QR não concede acesso
Resolver `public_token` retorna: tenant, mesa, estado da mesa, cardápio. Nunca retorna sessão, PIN ou pedidos.

## BR-03 Solicitação de atendimento (`open_session`)
Ao receber `POST /public/tables/{token}/requests`, em transação com lock na mesa:
1. Mesa inativa/inexistente ⇒ 404.
2. Tenant bloqueado ⇒ 403.
3. `DeviceBlock` vigente para (mesa, device) ⇒ 429 `{blocked_until}`. Nenhuma notificação ao operador.
4. Request `pending` para (mesa, device) ⇒ 200 com a existente (idempotente).
5. Rate limit da mesa (5 solicitações `open_session` / 10 min, qualquer device — solicitações `resume_session` geradas por pedidos não contam) ⇒ 429.
6. Mesa `OCCUPIED` ⇒ 409 `{reason: "session_active"}` — cliente deve usar PIN.
7. Mesa `FREE` ou `INACTIVE` ⇒ cria request `pending`, `expires_at = now + 10 min`, evento `request.created`.

## BR-04 Recusa e bloqueio
Ao recusar: request ⇒ `rejected`. Se existem ≥ 2 rejeições do mesmo (mesa, device) nos últimos 15 min ⇒ cria `DeviceBlock` até `now + 30 min`. Expirações e cancelamentos não contam.

## BR-05 Aprovação (`open_session`, mesa FREE)
Em transação com lock na mesa: request ainda `pending` e mesa ainda `FREE`, senão 409. Cria `Session(active)`, gera PIN, cria `SessionParticipant(ordinal=1, joined_via=approval)`, request ⇒ `approved`, demais requests pendentes da mesa ⇒ `expired`, evento `session.opened`.

## BR-06 Aprovação (`open_session`, mesa INACTIVE) — PDR-003
Operador vê as duas opções de BR-10. "Nova" ⇒ BR-10a com o device como participante 1. "Continuar" ⇒ device adicionado como participante da sessão antiga, sessão ⇒ `active`.

## BR-07 PIN
- 4 dígitos, CSPRNG, cifrado com chave do servidor (PDR-005). Nunca `0000`/`1234`-like? **Não** — restringir reduz entropia; aceitar qualquer.
- `join` verifica: sessão `active|inactive`, `pin_locked_until` não vigente, PIN correto.
- Falha: `pin_failed_attempts++`; ≥ 10 ⇒ `pin_locked_until = now + 15 min` + evento `session.pin_locked` (alerta ao operador). Por device: 5 falhas / 10 min ⇒ 429.
- Sucesso zera `pin_failed_attempts`.
- Sessão `closed` ⇒ PIN inválido sempre.
- Staff nunca precisa de PIN.

## BR-08 Inatividade
Job a cada 60 s: `active` com `last_activity_at < now − 1h` ⇒ `inactive`. Evento `session.became_inactive`. **Nunca encerra.**
`last_activity_at` é atualizado apenas por: criação de pedido `submitted`, decisão "continuar", pedido de garçom. Entrada de participante **não** conta como atividade.

## BR-09 Pedido em sessão inativa
- Ator **cliente**: cria `Order(pending_confirmation)` + `ServiceRequest(resume_session)` ligada ao pedido (idempotente por (mesa, device) pendente). Cliente vê mensagem oficial (`09-ux/copy.md`). Enquanto pendente, novos `POST orders` do mesmo device ⇒ 409 `{reason: "awaiting_confirmation"}`.
- Ator **garçom** (PDR-002): pedido `submitted`, sessão ⇒ `active`.

## BR-10 Decisão do operador (resume)
**a) Encerrar anterior e iniciar nova:** em transação: sessão antiga ⇒ `closed(replaced_by_new)`; nova `Session(active)` + novo PIN; participante solicitante migra (`joined_via=migrated`, ordinal 1); `Order` pendente re-vinculado à nova sessão ⇒ `submitted` (sequence_no 1); request ⇒ `approved(new_session)`. Demais participantes da antiga perdem acesso.
**b) Continuar:** sessão ⇒ `active`, `last_activity_at=now`; `Order` ⇒ `submitted`; request ⇒ `approved(continue_session)`.
Recusar ⇒ `Order` ⇒ `cancelled(request_rejected)`, conta para BR-04.

## BR-11 Validação de pedido
Para cada item: produto do tenant, `deleted_at IS NULL`, `is_available`, `service_area.is_open`, `quantity ∈ [1, 50]`. Qualquer falha ⇒ 422 com lista `{product_id, reason}`. Snapshot de nome/preço. Total calculado no servidor. `Idempotency-Key` obrigatório.

## BR-12 Área de serviço fechada
Fechamento é imediato para novos pedidos. Pedidos existentes não são afetados. Participantes já na sessão não contornam (validação em BR-11).

## BR-13 Encerrar sessão — PDR-004
Se existem pedidos `submitted` (não acknowledged) ⇒ 409 `{pending_orders: [...]}`. Com `force=true` ⇒ pedidos ⇒ `cancelled(session_closed_unacknowledged)`, sessão ⇒ `closed(forced_with_pending)`. Sem pendências ⇒ `closed(manual)`. Sempre: PIN inválido, participantes recebem `session.closed`.

## BR-18 Pedido de conta (RF-68)
- Cliente participante pede a conta ⇒ `sessions.bill_requested_at` (idempotente); evento `bill.requested` para o painel. **Não encerra a sessão.**
- Com a conta pedida, **clientes não criam pedidos** (409 `bill_requested`); staff ainda pode (correções). O cliente pode desistir enquanto o staff não confirmou.
- Staff confirma (`bill_acknowledged_at`) ⇒ cliente vê "Sua conta está a caminho" com o total. O encerramento continua sendo a ação explícita após o pagamento (BR-13).
- "Continuar sessão" após inatividade mantém o estado da conta; "nova sessão" começa sem pedido de conta.

## BR-19 Presença da equipe (RF-83, PDR-016)
A equipe está **online** para um tenant enquanto houver ao menos um socket de staff na room `tenant:{id}` — qualquer dispositivo serve (o computador do caixa, o celular do garçom no 4G). Sem nenhum socket, o tenant fica **offline** após uma carência de 45 s (reload de página não pode virar offline); qualquer reconexão volta a online imediatamente.

Ações do cliente com a equipe offline:

| Ação | Depende de humano? | Com a equipe offline |
|---|---|---|
| `open_session` (iniciar atendimento, inclusive "não tenho o PIN") | Sim — operador libera | **409 `staff_offline`.** A solicitação expiraria em 10 min (BR-03) sem ninguém para aprovar. |
| Pedido que cai em `resume_session` (BR-09, sessão inativa) | Sim — caixa confirma | **409 `staff_offline`.** A expiração cancelaria o pedido (BR-10). |
| Pedido em sessão `active` | Não | **Permitido.** É gravado e aparece no painel na reconexão; o cliente vê um aviso, nunca um erro. |
| Pedir a conta (BR-18) | Sim, mas sem prazo | **Permitido.** Fica pendente até alguém ver; o cliente vê o mesmo aviso. |
| Entrar com PIN | Não | **Permitido.** |

Presença é validada no backend (RNF-02): o frontend apenas antecipa o bloqueio para não deixar o cliente tocar num botão que vai falhar. Presença **não** é evento de domínio — é estado de transporte, efêmero, não vai para a outbox nem para `domain_events` (ADR-005).

## BR-14 Garçom
- Mesa FREE ⇒ abre sessão diretamente (PDR-001), `opened_by=waiter`.
- Mesa OCCUPIED/INACTIVE ⇒ acesso direto.
- Mesa REQUESTED ⇒ pode abrir; requests pendentes ⇒ `expired` (o cliente é orientado a usar o PIN informado pelo garçom).
- Pedido de garçom: `created_by_kind=staff`, `user_id`.

## BR-15 Preço e nome
`OrderItem` guarda snapshot. Alterar produto nunca altera pedidos existentes.

## BR-16 Concorrência
Toda operação que muda estado de mesa/sessão/solicitação executa dentro de uma transação que faz `SELECT id FROM tables WHERE id = ? FOR UPDATE` primeiro. Constraints parciais no banco são a última linha de defesa.

## BR-17 Auditoria
Toda transição grava `DomainEvent` com `actor` (`{kind: customer|staff|system, id}`) na mesma transação.

## BR-20 Cobrança da assinatura (RF-05) — PDR-017
- Cada tenant nasce em `billingStatus=trial`, `trialEndsAt = createdAt + 14 dias`. Ao primeiro pagamento confirmado, `billingStatus=active` e permanece assim (renovações só estendem `subscriptionEndsAt`; não há um estado "past_due" persistido — é sempre derivado das datas na leitura, nunca salvo, para não haver dessincronia entre o gate e a tela).
- Planos e ciclo: Mensal R$ 149 / 30 dias, Semestral R$ 800 / 180 dias, Anual R$ 1.500 / 365 dias. Renovar estende a partir do vencimento vigente quando ainda no futuro (quem paga adiantado não perde dias).
- Acesso do tenant, calculado a cada leitura a partir de `(billingStatus, trialEndsAt, subscriptionEndsAt, now)`:
  1. `now` até o vencimento (trial ou assinatura) ⇒ liberado.
  2. Até 3 dias após o vencimento (carência) ⇒ liberado, com aviso.
  3. Depois da carência ⇒ **bloqueado**: `POST /public/tables/{token}/requests` (`open_session`), `resume_session` e o garçom abrindo mesa livre diretamente (BR-14) recusam com `billing_blocked`. O staff nunca pode virar uma via de escape do bloqueio — sem isso, bastaria orientar a equipe a nunca deixar o cliente usar o QR e sempre abrir a mesa pelo painel. Sessões já abertas, pedidos em andamento, login de staff e a própria tela de cobrança **nunca** são afetados — o admin sempre consegue entrar para pagar.
  4. `subscriptionEndsAt IS NULL` (tenant migrado antes deste controle existir) ⇒ nunca bloqueia.
- **Nenhum job cria cobrança (PDR-024).** Quem cria é a tela de assinatura, sob demanda, com o admin presente — `POST /admin/billing/pix`, com teto de 10/hora por IP porque cada chamada vira um pagamento real no provedor. O job de 5 min só **confirma** o que foi pago e **expira** o que venceu.
  - A geração automática existiu e foi removida depois do incidente de 06/11/2026: **10.359 cobranças reais de R$ 149** em quatro tenants que o próprio sistema já havia bloqueado. A regra perguntava se a janela de renovação havia começado e nunca se havia passado; como a cobrança vale 30 min, a expiração virava o gatilho da seguinte, a cada meia hora, por 71 dias.
  - O que a decisão original prometia — "gera sozinho e avisa (banner + e-mail)" — **nunca foi entregue**: `billing.charge_created` jamais teve consumidor e o e-mail nunca foi escrito. O banner do painel sempre dependeu do vencimento, não da cobrança. O job gastava dinheiro de verdade para produzir um QR de 30 minutos que ninguém via.
  - Se o aviso por e-mail for escrito um dia, ele leva **link para a tela**, nunca o QR dentro: 30 minutos é menos do que leva para alguém abrir a caixa de entrada.
- Confirmação: **automática, nunca manual**. Job de fundo consulta o Mercado Pago para toda cobrança `pending` não expirada; a tela de cobrança também consulta enquanto aberta (mesma função). Pagamento confirmado ⇒ estende `subscriptionEndsAt`, `billingStatus=active`, evento `billing.paid`. Nenhum cartão é guardado; nenhuma cobrança é gerada sem que o restaurante volte a pagar a cada ciclo — não é débito automático.
- Cobrança expira em 30 min sem pagamento (mesma janela do Terap-IA Kids); expirada não bloqueia nem soma a nenhuma janela de anti-spam.
- Bloqueio por cobrança é **independente** do bloqueio manual do Super Admin (`tenants.status`, BR-01) — nunca escreve nesse campo, para não trancar o admin fora do painel exatamente quando ele precisa pagar.

## BR-21 Cadastro self-service (RF-06) — PDR-018
- `POST /auth/signup`: nome do restaurante, nome do admin, e-mail, senha, aceite da Política de Privacidade. Sem verificação de e-mail, sem CAPTCHA — rate limit por IP (10/hora) é a única barreira, mesmo padrão do Terap-IA Kids.
- Cria tenant (trial de 14 dias, BR-20) + usuário admin + membership `active` + áreas de serviço padrão — mesma transação de `platform.service.create`, mas com slug gerado automaticamente a partir do nome (nunca exposto no formulário) e ator `{kind: 'staff', id: novoUsuário}` no evento `tenant.created`.
- **E-mail já cadastrado ⇒ 409 `email_in_use`, nunca reaproveita a conta.** Diferente do fluxo do Super Admin (RF-72, que reaproveita usuário existente por e-mail): ali um humano confiável já verificou a solicitação fora da banda; aqui qualquer um poderia digitar o e-mail de outra pessoa sem provar posse da caixa, e reaproveitar significaria anexar uma membership de admin nova à conta de um estranho sem consentimento.
- Sucesso ⇒ login automático (mesmo `AuthService.login`) e cookies de sessão emitidos na resposta — o dono do restaurante cai direto no `/admin`, sem passo extra.
- **Aviso à plataforma**: cada cadastro concluído dispara um e-mail para `SIGNUP_NOTIFY_EMAIL` (vários endereços separados por vírgula) com restaurante, responsável, e-mail clicável, origem por **primeiro toque** (mesmo critério do painel de afiliados, BR-24), data e hora de Brasília e link para `/platform`.
  - **Sem a variável, nada é enviado.** O endereço nunca entra no repositório: é dado pessoal de quem opera a plataforma, e o repositório é lido por mais gente que a caixa de entrada.
  - **Disparado sem `await`.** Diferente da atribuição (BR-23), que é aguardada porque o relatório depende dela estar gravada, aqui ninguém lê o resultado — esperar colocaria a latência do provedor de e-mail no caminho de quem está criando a conta. Falha vira log, nunca derruba o cadastro, e há teste para provedor fora do ar e para banco indisponível.
  - Tudo que a pessoa digitou é escapado no HTML — nome de restaurante e de responsável vêm de cadastro público. **O assunto não é escapado**: e-mail não interpreta HTML ali, e escapar faria "Grelha & Brasa" chegar como "Grelha &amp;amp; Brasa".

## BR-22 Recuperação de senha (RF-75)
- `POST /auth/forgot-password` responde **204 sempre**, exista ou não a conta. Resposta diferente transformaria a rota pública num verificador de "quem tem conta na Messa" — mesma razão pela qual o login usa uma única mensagem para e-mail inexistente e senha errada.
- Token: 24 bytes aleatórios, enviado só por e-mail; o banco guarda **apenas o SHA-256** (`users.password_reset_token_hash`), igual ao convite de equipe. Validade de 1 hora.
- `POST /auth/reset-password` troca a senha e **revoga todos os `staff_devices` do usuário**: se o pedido veio de quem perdeu o acesso, quem estivesse logado indevidamente cai junto.
- Rate limit por IP: 5 pedidos / 15 min para solicitar, 10 / 15 min para consumir.
- Um pedido novo invalida o anterior (o hash é sobrescrito). Token usado é apagado.

## BR-23 Aquisição (RF-07) — PDR-020
- O sujeito atribuído é o **restaurante** (`subjectType='tenant'`), não a pessoa: quem a Messa adquire é a casa, e é a assinatura dela que paga a mídia.
- O cookie de origem precisa de `Domain` igual ao **domínio pai**, porque o site (`messa-garcom.com.br`) e a API que grava a atribuição (`api.messa-garcom.com.br`) são hosts diferentes. Sem `Domain`, o cookie é *host-only*: o navegador não o envia ao subdomínio da API, o cadastro chega sem origem e é gravado como `direct` — **sem erro, sem log, sem exceção**. O domínio é derivado da topologia (`attributionCookieDomain`), não configurado: em desenvolvimento site e API são o mesmo host (`localhost`, porta é ignorada) e o problema não aparece, então uma variável de ambiente estaria certa em produção e errada em todo preview.
- A origem é capturada no navegador (cookie de primeira parte, sem httpOnly) e gravada **no cadastro** — depois não há como recuperá-la, o parâmetro da URL se perde na primeira navegação. Sem cookie, o cadastro conta como `direct`: origem desconhecida é resposta legítima, não falha.
- Guarda **dois toques**: primeiro (quem apresentou o produto) e último (o que fez decidir). O relatório credita um ou outro conforme o modelo escolhido; olhar só o último corta verba de quem enche o topo do funil.
- Marcos, um por tenant (repetir não conta de novo — contar dividiria o custo por cliente a cada ciclo):
  - `cadastrou` — criação da conta pelo cadastro self-service (BR-21);
  - `ativou` — **primeiro pedido de um cliente de verdade**. Pedido de garçom não conta: a equipe testando o sistema não é sinal de que a aquisição funcionou;
  - `pagou` — primeira cobrança confirmada (BR-20), com o valor, para o relatório saber quanto o canal devolveu.
- Toda escrita de aquisição é **best-effort**: falha vira log, nunca exceção. Ela acontece no meio de cadastro, pedido e confirmação de pagamento — nenhum desses pode cair porque a tabela de marketing estava indisponível.
- Gasto de mídia é lançado à mão pelo Super Admin, com a mesma origem/campanha do link do anúncio. Os links são gerados e guardados em `/platform/aquisicao` justamente para o nome não ser digitado de memória semanas depois.
- **Link curto** (`/i/<codigo>`): cada link de anúncio ganha um código curto servido pelo próprio domínio, que redireciona (307) para a URL marcada. O código nasce da **origem** (`parceiro-x`, `instagram`), nunca da campanha — ele fica visível na barra de endereço, e o ângulo em teste não deve ser anunciado a quem clica. Único entre os não-nulos: dois links com o mesmo código creditariam a campanha de um ao outro. Colisão resolve por sufixo numérico; **nunca reaproveitando** o código de outro link.
  - O redirecionamento **não substitui a atribuição**: ele entrega o navegador na URL *com* os parâmetros, e é lá que o cookie de origem grava o primeiro toque. Redirect "limpo" apagaria a origem em silêncio.
  - Código desconhecido leva à landing, **não a 404**: erro de digitação no anúncio custa a atribuição, não deve custar também a visita. Pela mesma razão, API fora do ar redireciona para a landing em vez de mostrar erro.
  - 307 e não 308: um código pode ser reaproveitado para outra campanha, e redirecionamento permanente fica gravado no navegador de quem já clicou.
  - Encurtar é **conveniência de aparência, não parte da atribuição**: sem código, o link longo funciona igual. Por isso `slug` é anulável e nenhuma falha de encurtamento impede a criação do link.
- LGPD: o cookie guarda campanha, caminho de entrada **sem query string** e apenas o **host** de quem indicou — nada de identificador pessoal. A captura não roda no cardápio do cliente (`/t/[token]`): ali quem escaneia é o cliente do restaurante, não um restaurante em potencial.
- A lista de restaurantes em `/platform` mostra a **origem** e o **responsável** (nome e e-mail de quem abriu a conta) de cada tenant. Sem isso, um cadastro novo aparece na lista sem nenhuma forma de saber quem é nem de onde veio, e o relatório agregado por campanha não responde por restaurante. **Sem atribuição** (`null`, conta anterior ao controle de aquisição ou criada pelo Super Admin) e **`direct`** são estados distintos e exibidos distintos: o primeiro nunca passou pelo funil, o segundo chegou sozinho.
- **Contagem de visitas** (`origem_visita`): uma linha por **visitante novo** que chegou por link marcado, gravada no primeiro toque. Existe para separar "ninguém clicou" de "clicaram e não se cadastraram" — sem ela, zero cadastros é um número mudo, e os dois problemas pedem remédios opostos (distribuição vs. página). Regras que fazem o número ser confiável, todas na biblioteca `origem` e com teste lá: navegar pelo site ou voltar pelo mesmo link **não reconta** (o cookie do primeiro toque é o que impede); navegador que recusa cookie **nunca é novo** (sem cookie não há como saber, e dizer que é faria a mesma pessoa contar dez vezes); visita **direta não entra** na conta de ninguém. Só a marcação e a data — **nada de IP, user agent ou identificador**: `visitaDe` é a lista fechada do que a tabela guarda, e serve tanto para o navegador quanto para o corpo cru da rota. `POST /public/origem/visita` é pública por necessidade (quem clica ainda não tem conta), responde **204 sempre** e tem teto por IP (30/h); o pior caso é inflar a contagem de um código conhecido — ruim, mas não é acesso a nada.
- Tabelas da plataforma, sem `tenant_id` e sem RLS (como `users`): o acesso é restrito a `/platform` na aplicação.

## BR-24 Área de afiliados (RF-08) — PDR-022
- Quem divulga entra em `/afiliados` com **uma credencial única compartilhada** (usuário `afiliados`, senha em `AFILIADOS_SENHA_HASH` como hash argon2). Sem a variável configurada, **a área não existe**: as rotas respondem 404, nunca "senha incorreta" — quem não deve conhecê-la não recebe confirmação de que ela está ali.
- **Sessão própria**, separada da de staff: cookie `messa_afiliado` (HttpOnly, `Path=/afiliados`) e token com **emissor próprio** (`messa-afiliado`). O emissor é a separação de verdade — o `JwtModule` verifica `issuer: 'messa'`, então token de afiliado apresentado como `Bearer` é recusado pela própria biblioteca, e não por acidente de um principal vazio. Reaproveitar o token de staff daria a uma credencial compartilhada por terceiros um caminho até mesas, pedidos e faturamento.
- **Somente leitura, e sem identificar o restaurante**: nome, e-mail, slug e valores nunca saem nesta rota. O divulgador é terceiro em relação ao restaurante, que nunca consentiu em ter sua identidade comercial entregue a ele. O que aparece é os últimos 6 caracteres do id (referência estável para conferir um caso específico), a data do cadastro, a situação e a data do primeiro pagamento.
- **Crédito por primeiro toque**, não último: é quem apresentou o produto. Último toque mostraria ao afiliado um cadastro que ele apresentou e depois "perdeu" para um anúncio, e esconderia dele um que de fato trouxe.
- **Filtro**: só entra atribuição com `first_medium = 'referral'` e `first_source` não nulo — a marcação que apenas os links gerados em `/platform/aquisicao` no canal "Indicação" carregam. Indicação orgânica (alguém linkou o site num blog) tem `medium` nulo e não conta como afiliado.
- Situação derivada de BR-20 **na leitura**, com a mesma função que decide o acesso do restaurante (`evaluateTenantBilling`): `em_teste`, `teste_vencido`, `pagante`, `vencida`. Guardar estado aqui deixaria esta tela e o bloqueio discordarem.
- O painel mostra **cliques** (visitas novas pelo link, BR-23) ao lado de cadastros e pagantes, e um código com cliques e zero cadastros **aparece** — é exatamente o caso que a contagem existe para mostrar. Cliques e cadastros são ambos creditados por **primeiro toque**, então somam na mesma conta.
- Consequência aceita da credencial única: **todo afiliado vê os blocos de todos os outros**. Sem identificar quem entrou não há como filtrar por quem é; a tela orienta cada um a procurar o próprio código. Trocar isso exige conta por afiliado, que é outra decisão.

## BR-25 Banco ocioso (custo) — PDR-023
- O Postgres gerenciado cobra por **hora de compute ligado**, não por consulta, e suspende sozinho depois de alguns minutos sem query nenhuma. Qualquer batida periódica mais frequente que esse limiar o mantém ligado **24 h por dia**.
- Por isso, nenhum job de fundo consulta o banco com a casa vazia. `ActivityService` guarda a última requisição real; `EventPublisher`, `SessionJobs` e `BillingJobs` pulam o tique quando não há movimento há mais de 2 min. Nenhum deles tem o que fazer nesse estado: evento de domínio só nasce de requisição, sessão só envelhece se alguém a abriu, cobrança só é paga por quem está com a tela na frente.
- **Health check não conta como movimento.** Ele bate a cada 15 s para sempre; contá-lo manteria a porta aberta o tempo todo e anularia a regra.
- O health check do orquestrador aponta para `/health` (vivo), **não** para `/ready` (vivo + banco). Duas razões: `/ready` a cada 15 s sozinho já impedia o banco de dormir; e banco fora do ar reprovava o check, o orquestrador tirava a máquina da rede e a API sumia por completo — o cliente via "Failed to fetch" em vez de um erro legível, e reiniciar a máquina nunca consertou banco fora do ar. `/ready` continua existindo para diagnóstico e para o monitor externo **não** deve apontar.
- Consequência aceita: a primeira requisição depois de um período parado paga o despertar do banco (algo entre meio segundo e alguns segundos). Ela cai sobre quem abre o painel no início do expediente, não sobre o cliente no meio do atendimento — durante o serviço há movimento constante e o banco não dorme.
- Consequência aceita: uma cobrança Pix paga com o sistema totalmente ocioso só é confirmada quando alguém voltar a usá-lo. Quem paga está com a tela da assinatura aberta, e ela confirma sozinha enquanto estiver ali (BR-20); o job é a rede de segurança para quem fechou a aba, e essa pessoa reabre a porta ao voltar.
- **A regra de BR-09 não depende do job.** `effectiveSessionStatus` deriva a inatividade do relógio na leitura, como `evaluateTenantBilling` faz com a cobrança (PDR-017). O job continua gravando a mudança e publicando o evento para o painel — escrituração, não fonte da verdade. Sem isso, com o job parado, um pedido de cliente numa sessão parada há mais de uma hora entraria direto, sem a confirmação do operador.
