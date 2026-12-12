# Segurança comercial | base d7915ec

Escopo local em PostgreSQL 18.7 descartável com dados sintéticos. Nenhum SQL deste procedimento está integrado ao runner de migrations. Produção continua dependente de autorização e nova conferência.

## Identidades e histórico

1. Usar a identidade DDL apenas em processo isolado. Confirmar o histórico nominal 001–047 e a versão do servidor. A 019 exige a ausência de mil_context_owner antes da execução. Ela cria o proprietário NOLOGIN, transfere as funções e remove a associação temporária. Não criar esse papel à mão.
2. Após a 047 e a conferência das políticas, aplicar separadamente, apenas no destino autorizado, com psql -X -v ON_ERROR_STOP=1 e serviço privado validado. Parar se qualquer script falhar. Uma identidade preexistente exige revisão, sem reaproveitamento automático.

```sh
psql -X "service=mil_cutover" -v ON_ERROR_STOP=1 -f server/scripts/prepare-identities.sql
psql -X "service=mil_cutover" -v ON_ERROR_STOP=1 -f server/scripts/secure-history.sql
```

3. Os dois logins começam como NOLOGIN. O primeiro pode assumir somente mil_app e o segundo somente mil_platform_admin, sem herança automática ou administração das associações. O script de histórico também remove TRUNCATE, TRIGGER, REFERENCES e MAINTAIN das duas roles em todas as tabelas de public. Confirmar que o schema é exclusivo da aplicação e revisar diferenças futuras. O runner proprietário conserva DDL e escrita no histórico. O auditor só lê após SET LOCAL ROLE mil_platform_admin.
4. Em sessão administrativa privada sem eco de segredos, usar SCRAM-SHA-256 e o comando interativo de psql `\password mil_app_login`, depois `\password mil_platform_login`, com senhas diferentes geradas no cofre. Habilitar LOGIN somente após as verificações de ACL. Não registrar o conteúdo de comandos sensíveis ou parâmetros. Se houver falha, manter NOLOGIN e interromper.
5. DATABASE_URL usa mil_app_login. ADMIN_DATABASE_URL usa mil_platform_login no mesmo host privado, porta e banco, com usuário e senha codificados como componentes de URL. Montar no cofre via biblioteca URL, exigir TLS com sslmode=verify-full, CA e hostname válidos. Verificar identidade da sessão e rejeição de certificado incorreto antes de usar. Nenhuma URL administrativa no frontend. Manter MIGRATIONS_DATABASE_URL fora da API.
6. Gerar RLS_CONTEXT_SECRET uma vez antes da 019 em processo protegido. Exemplo de geração em memória para integração com um cofre aprovado, sem imprimir o retorno.

```js
import { randomBytes } from "node:crypto";
async function provisionContext(vault) {
  await vault.createOnly("RLS_CONTEXT_SECRET", randomBytes(48).toString("base64url"));
}
```

createOnly representa uma escrita exclusiva no cofre escolhido. Não executar em REPL nem retornar o valor. Sem logs de parâmetros SQL, dumps de ambiente, histórico de terminal ou rastreio de requisições. Injetar a mesma versão na 019 e na API, distinta de JWT_SECRET. Se 019 já estiver aplicada, usar o segredo correspondente. Nunca regenerar isoladamente. Uma rotação exige plano coordenado.

## Matriz e limites

Consultar [matriz das 54 tabelas](seguranca-rls-54.md). O teste operational-access usa as conexões reais dos dois logins em loopback, SET ROLE, comparação de proprietário, privilégios e políticas, tentativa de assumir papéis indevidos e leitura sem contexto. A exceção de catálogo permite somente planos ativos. As provas funcionais complementam a matriz com múltiplos escritórios, RH, vendedores, equipes e recrutamento. O inventário de nomes não comprova a equivalência dos predicados SQL nem testa cada combinação de CRUD. O papel administrativo tem BYPASSRLS por desenho. Validar autorização HTTP em cada fluxo que o utiliza. Não foi necessário adicionar FORCE.

## Bloqueio financeiro

A interface oculta ações de checkout e confirmação manual. O servidor rejeita a criação de checkout de assinatura antes de despachar, oculta URLs persistidas na representação pública e bloqueia criação e alteração de pré-aprovações no cliente do provedor. Também bloqueia checkout de certificados e confirmação manual de venda. Sem chave de ambiente para liberar. Testes que cobrem o fluxo habilitado substituem o bloqueio apenas no processo de teste e usam dados sintéticos e provedor simulado.

O bloqueio de atualização remota também impede cancelamentos e alterações de contratos pelo SDK. Pedidos de cancelamento imediato ou agendado com contrato remoto são recusados antes de gravar alterações ou criar tarefas. Conferir contratos e cobranças agendadas na futura conta comercial. Não há cancelamento de cobranças pré-existentes pelo bloqueio local. Preservadas as leituras, conciliação, webhooks, estornos contábeis e registros internos de comissões. Não liberar credenciais financeiras, workers ou checkout até aprovação específica.

## Evidências locais de 12/12/2026

- PostgreSQL server_version_num 180007 com portas aleatórias em 127.0.0.1 e autenticação por senha sintética. Um cluster recebeu 001–047 com um lead sintético antes da 040 para testar conversão. Bases clonadas separaram as suítes. O outro cluster recebeu a estrutura específica da suíte de certificados. Ambos encerrados com remoção automática. Nenhum backup real foi utilizado.
- 62 tabelas públicas, 61 com RLS, 7 FORCE, 54 somente ENABLE. Matriz conferida nas duas roles, 108 combinações. Nomes das políticas e grants diretos de mil_app por tabela e coluna comparados ao documento. Sem privilégios efetivos de TRUNCATE, TRIGGER e MAINTAIN nas 54. Escrita no histórico e leitura do segredo rejeitadas para ambas as roles. Leitura do histórico permitida somente após assumir a role administrativa entre as identidades testadas.
- TypeScript --noEmit do servidor e frontend aprovado. 183 testes unitários aprovados. 88 testes em 14 arquivos de integração aprovados, zero falhas e zero pulos na rodada final.
- Certificados 3, central 1, vendedores 1, conciliação 7, operações remotas simuladas 8, assinaturas 25 + 7, RH 11, matriz 1, portal 7, recrutamento 7, contexto RLS 1, leads 1, obrigações fiscais 8.
- A confirmação manual retornou 503 antes da substituição do bloqueio no teste. Nenhuma chamada de pagamento real. Os testes unitários exercitaram o bloqueio de checkout e das duas operações de escrita do SDK.
- Repetir somente em ambiente descartável. Os testes dependem de variáveis específicas de fixture e podem ser pulados se ausentes. RLS_DISPOSABLE_PORT deve corresponder à porta local de mil_contabil_teste. Jamais apontar os testes para um banco compartilhado.

A implantação ainda exige revisão das mudanças locais, avaliação de contratos existentes, backup de corte restaurável, comparação do histórico real, provisionamento autorizado, validação de TLS e novo aceite integrado. Nenhuma alteração no Railway.
