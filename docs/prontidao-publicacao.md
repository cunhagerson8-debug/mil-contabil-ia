# Prontidão para publicação | 12/12/2026

Base d7915ec em release/consolidacao-comercial-mil. Revisão de 13 arquivos rastreados modificados e oito arquivos novos, incluindo este relatório. Nenhuma alteração nas migrations 001–047. As duas rotinas de provisionamento são independentes das migrations.

## Resultado financeiro

Investigação encerrada. A descrição fund_test_user_fund e a operação account_fund identificam o crédito de saldo de teste. A conta recebedora possui a marca test_user, reconfirmada por GET /users/me no fechamento. O campo live_mode isolado não comprova receita real. A investigação não encontrou pedido, fatura recorrente nem vínculo com assinatura ou certificado da MIL. As buscas da conta consultada não encontraram contratos ou pagamentos pendentes. Não há ação de cancelamento ou estorno indicada para esse crédito.

A credencial atual pertence à conta de testes. A entrega do software não autoriza recebimentos. A conta comercial futura requer verificação independente.

## Inventário Railway por nome

| Escopo | Variáveis | Estado e decisão |
|---|---|---|
| API | DATABASE_URL | Presente. Validar destino privado, TLS e mil_app_login após provisionamento. |
| API | ADMIN_DATABASE_URL | Ausente. Bloqueia inicialização. Usar mil_platform_login no mesmo banco. |
| API e migration 019 | RLS_CONTEXT_SECRET | Ausente na API. Bloqueia inicialização. Mesma versão do cofre para a 019 e API. |
| API | JWT_SECRET, GEMINI_API_KEY | Presentes. Manter JWT separado da chave RLS. |
| API | NODE_ENV, CORS_ORIGIN | Não listadas como variáveis próprias. Definir produção e origem HTTPS exata do frontend para evitar fallback local. |
| API | DISABLE_BACKGROUND_JOBS, ENABLE_COMPANY_BILLING_JOB, ENABLE_OBLIGATION_STATUS_JOB, ENABLE_PASSWORD_RESET_JOB | Não listadas. Recomenda-se bloqueio global true e habilitações individuais false durante o corte. |
| API | CERTIFICATE_SALES_ENABLED | Não listada. Manter false até liberação específica. Não provisionar credenciais de sandbox no ambiente real. |
| API | MERCADO_PAGO_ACCESS_TOKEN, MERCADO_PAGO_WEBHOOK_SECRET, MERCADO_PAGO_BACK_URL, MERCADO_PAGO_NOTIFICATION_URL | Presentes. Não expor ao navegador. Conferir assinatura e URLs antes de habilitar a integração. |
| API | RESEND_API_KEY, PASSWORD_RESET_APP_URL | Chave presente, URL não listada. Validar origem antes de liberar recuperação por e-mail. |
| API | PG_POOL_MAX, PG_ADMIN_POOL_MAX, PG_IDLE_TIMEOUT_MS, JWT_EXPIRES_IN, BCRYPT_SALT_ROUNDS, INVITE_TOKEN_TTL_HOURS, COMMERCIAL_HEARTBEAT_SECONDS | Ajustes opcionais. Conferir capacidade e prazo dos convites antes da liberação. |
| API | ADMIN_PASSWORD, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY | Presentes. Revisar necessidade e escopo sem copiar nem remover. |
| Frontend | API_PROXY_TARGET | Presente. Validar origem privada da API sem caminho, credenciais ou query. Usar server/scripts/serve-frontend.mjs. |
| Ambos | PORT | Porta fornecida pela plataforma. Conferir roteamento e prontidão. |
| Executor DDL | MIGRATIONS_DATABASE_URL | Uso exclusivo do executor privado. Não incluir na API ou no frontend. |

## Evidências e decisão

- [Procedimento de identidades e segredos](seguranca-comercial.md) e [matriz de acesso](seguranca-rls-54.md). Testados 001–047, preparação NOLOGIN, ACL e ativação com segredos sintéticos em PostgreSQL 18.7 descartável. Verificadas 108 combinações. Cofre e TLS de produção não foram exercitados.
- Builds Vite e API concluídos em pastas temporárias. TypeScript do frontend aprovado. 183 testes unitários aprovados após a correção, incluindo rejeição das duas modalidades de cancelamento remoto. 88 testes em 14 arquivos de integração aprovados. Os contêineres descartáveis foram encerrados.
- Sem autorização para corte. Pendentes configuração operacional, backup imediatamente anterior com restauração comprovada, conferência do histórico de destino, validação TLS, publicação coordenada e aceite. Nenhuma ação de produção, migração remota ou liberação comercial realizada.

## Substituição futura da credencial comercial

A troca exige autorização própria. O bloqueio financeiro deve permanecer ativo durante a troca. O código recusa criação e alteração de pré-aprovações, inclusive cancelamentos remotos, e impede a confirmação manual de venda. Não existe variável para liberar esses caminhos.

1. Confirmar com o responsável financeiro a empresa recebedora, o titular, a aplicação comercial e o ambiente. Verificar contratos, cobranças agendadas e filas da conta de destino. A investigação da conta de testes não cobre a conta comercial.
2. Separar os registros, identificadores e notificações de teste dos comerciais. Não redirecionar tarefas antigas ao novo vendedor. Manter workers desligados e restringir tráfego de webhook durante a troca. A credencial de certificados de teste continua separada.
3. Usar o cofre aprovado com versões e acesso restrito. Registrar apenas os nomes e versões para retorno. Validar a nova credencial por GET /users/me no domínio oficial. Exigir titular esperado, ausência de test_user e aplicação de produção confirmada no painel. Nunca deduzir o ambiente só pelo prefixo do token ou pelo campo live_mode.
4. Em janela autorizada, preparar na API o conjunto MERCADO_PAGO_ACCESS_TOKEN, MERCADO_PAGO_WEBHOOK_SECRET, MERCADO_PAGO_NOTIFICATION_URL e MERCADO_PAGO_BACK_URL. Usar a assinatura da aplicação correta, HTTPS e o caminho /api/company-billing/webhooks/mercadopago. Confirmar a origem de retorno, sem valores secretos na URL. Não usar variáveis VITE_ para esses segredos.
5. Validar assinatura inválida, idempotência e separação por vendedor em ambiente isolado com eventos sintéticos. No destino, conferir a identidade por leitura e o bloqueio sem transação. Diante de divergência, fechar o ingresso, manter filas pausadas e reverter o conjunto de configurações como unidade. Não reenviar eventos entre contas. Revogar a versão substituída apenas após aceite, conforme plano de rotação.
6. A ativação financeira depende de outra revisão de código e autorização explícita. Ela deve incluir o fluxo de cancelamento e a conciliação de operações em andamento.

## Checklist de publicação Railway

Nenhuma etapa de corte está autorizada neste fechamento. Interromper diante de qualquer divergência.

### Antes da janela

- [ ] Obter autorização para publicar o SHA local revisado. Registrar os SHAs ativos e as versões das configurações dos serviços mil-contabil-ia e charismatic-compassion. Conferir projeto e ambiente de produção e descartar da seleção os serviços de preview.
- [ ] Conferir a disponibilidade do mesmo SHA no provedor após autorização de push. Controlar os gatilhos automáticos de publicação antes de enviar o commit. Conferir configurações pendentes e impedir deploy acidental.
- [ ] Revisar o inventário acima, TLS privado, CORS, segredos e identificações. Preparar a versão de RLS_CONTEXT_SECRET para a 019 e a API. Nunca substituir isoladamente uma chave já aplicada.
- [ ] Ensaiar a sequência em cópia recente isolada. Confirmar 47 arquivos pelos nomes e ordem, proprietários, ACL, sete FORCE, 54 ENABLE sem FORCE e exceção de schema_migrations. Testar separação de escritório, equipe, vendedor e administração.

### Janela autorizada

- [ ] Manter os workers, checkout, mensagens e distribuição de links bloqueados. Restringir tráfego, congelar escritas e verificar a ausência de tarefas ou operações em andamento.
- [ ] Gerar backup de corte criptografado com papéis, proprietários e ACL. Validar SHA-256, restauração independente no PostgreSQL 18.7, histórico e contagens. Sem restauração comprovada, abortar.
- [ ] Comparar o histórico real com os nomes da branch. A última referência foi 001–016. Se houver divergência, interromper e revisar. Executar apenas o restante em ordem com identidade DDL isolada. O runner usa uma transação por arquivo. Em falha, não prosseguir nem presumir rollback global.
- [ ] Após a 047, aplicar o [procedimento de identidades e histórico](seguranca-comercial.md) e confirmar permissões efetivas. Validar a chave de contexto, as duas conexões e a preservação dos dados. Retirar a identidade DDL do ambiente de execução da API.
- [ ] API primeiro. Build na raiz com `npm run build:railway` e início com `npm run start --prefix server`. Confirmar SHA ativo e HTTP 200 em /health e /ready.
- [ ] Frontend depois. Mesmo SHA e build na raiz, início com `npm run start:railway:frontend`. Validar API_PROXY_TARGET, navegação direta, proxy, origem e resposta 404 para rota desconhecida da API.

### Aceite e recuperação

- [ ] Validar autenticação e perfis autorizados. Conferir painéis e isolamento em modo de leitura. Testar candidatura, aprovação e rejeição somente em cópia isolada. Não enviar convites nem criar links reais. Confirmar checkout oculto, bloqueios no servidor e ausência de disparos.
- [ ] Comparar contagens, histórico nominal 001–047 e logs sanitizados. Obter aceite antes de reabrir escritas. Monitorar erros, tempo de resposta e acessos indevidos. Tratar retomada de jobs, recrutamento e pagamentos como decisões separadas.
- [ ] Em falha, manter a barreira de escrita. Reverter os dois serviços e configurações somente se compatíveis com o schema. Caso contrário, restaurar em destino independente, validar dados e ACL e obter autorização para redirecionar. Preservar a base com falha. Se já houve novas escritas, conciliá-las antes de qualquer troca.
