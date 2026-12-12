# Consolidação comercial local

Base release/regularizacao-operacional em 101c0a9. A recuperação seletiva veio da cópia local de release/vitrine-certificados em bfa6f6f, incluindo arquivos ainda sem commit naquela pasta. As branches de finalização e lançamento já são ancestrais da base.

## Escopo

Foram preservados os módulos comerciais da base, a distribuição de leads, as rotas de vendedores, as comissões e a separação entre plataforma e escritório. A integração reúne cobrança empresarial, conciliação, webhooks, cliente da certificadora, portal, obrigações fiscais e controles individuais dos processos em segundo plano. O checkout de certificados permanece de homologação.

## Verificação local

- Na raiz, executar node node_modules/typescript/bin/tsc --noEmit e npm run build.
- Na raiz, executar npm run build --prefix server para compilar a API.
- Em server, executar node scripts/test-isolated.mjs. Resultado local em 12/12/2026 de 179 aprovados e zero falhas. O script usa valores efêmeros e destinos de banco locais inválidos. Alguns testes usam HTTP local com simulações.
- A seleção exclui os 12 arquivos de integração, certificate-launch.test.ts e frontend-proxy.test.ts. Não usar o comando genérico de testes para reproduzir a seleção.
- Dependências reaproveitadas localmente. Instalação limpa ainda não verificada. O Vite avisou sobre o tamanho do pacote principal, com cerca de 1,32 MB minificado.

## Antes de qualquer liberação

1. Conferir o histórico e o conteúdo efetivo das migrations no ambiente de homologação autorizado. O executor registra nomes de arquivo. Foram mantidas as 36 migrations da base e adicionadas 027 a 036. A 026 comercial preserva o retorno administrativo antecipado. As definições posteriores 030 e 033 também têm essa proteção. Não substituir a 026 já aplicada. Examinar particularmente bancos que já receberam 037 a 046 antes de 027 a 036. Não executar automaticamente.
2. Validar em banco descartável autorizado as políticas de acesso entre escritórios e equipes, gatilhos, pagamentos, históricos, mensagens e exclusão lógica. Validar também os painéis por perfil e o fluxo da vitrine com proxy. Não houve validação com banco nesta etapa.
3. Os processos de cobrança, obrigações e recuperação de senha agora exigem ativação individual por ENABLE_COMPANY_BILLING_JOB, ENABLE_OBLIGATION_STATUS_JOB e ENABLE_PASSWORD_RESET_JOB. DISABLE_BACKGROUND_JOBS e modo de teste têm precedência. Revisar a operação antes de publicar para evitar filas paradas. Nenhum processo foi habilitado nesta entrega.
4. Homologar a certificadora, o Mercado Pago, reentregas, reversões e o vínculo com comissões antes de aceitar pagamentos reais.
5. Para recrutamento futuro, reutilizar vendedores, equipes e aprovação da diretoria. Registrar recrutadora e equipe separadamente, validar o vínculo na candidatura e na aprovação, restringir duplicidades e liberar acesso apenas após aprovação. Links individuais ainda não implementados.
