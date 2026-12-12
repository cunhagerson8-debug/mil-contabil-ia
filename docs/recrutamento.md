# Recrutamento comercial

## Uso

1. No painel da colaboradora, em Recrutamento, escolha **Gerar meu link**. A líder convida para a própria equipe aprovada. As demais integrantes convidam para a equipe onde têm vínculo ativo. Sem equipe elegível, use **Minhas equipes** para solicitar uma equipe e aguarde a diretoria.
2. Confira a equipe indicada. Copie o endereço ou abra o WhatsApp e escolha o destinatário. O endereço usa a origem atual do navegador e o fragmento `/#/recrutamento/<código>`. Um link criado em localhost não é um endereço de produção.
3. A candidata informa nome, e-mail, WhatsApp e consentimento. A resposta é a mesma para cadastros novos e repetidos. A primeira candidatura em análise ou aprovada reserva o e-mail e o WhatsApp. Uma rejeição permite nova candidatura.
4. Em **Gestão do site > Vendedores > Candidaturas e movimentações**, a diretoria confere escritório, equipe e recrutadora. A aprovação cria a conta em estado de convite e o vínculo de equipe na mesma transação. Envie o convite de uso único apenas à pessoa indicada no painel, por canal privado. O acesso exige que a pessoa defina a senha. Se necessário, gere novo convite pelo cadastro de vendedores.
5. Renovar o link invalida o endereço anterior e preserva candidaturas já recebidas. Suspender a colaboradora revoga seu link. Transferência ou bloqueio impede usar o link para uma equipe sem vínculo ativo. A aprovação confere novamente o vínculo original. Se ele deixou de existir, rejeite a candidatura e peça nova inscrição pelo link da equipe correta.

## Privacidade e histórico

A diretoria vê as candidaturas paginadas e as movimentações de equipe da pessoa aprovada. Cada recrutadora vê apenas datas e estado das suas 100 candidaturas mais recentes. O banco protege ambas as tabelas com FORCE RLS. A role operacional não pode consultar códigos nem dados de contato das candidatas. O serviço realiza as escritas com contexto administrativo e valida as identidades no servidor. O código público aleatório de 256 bits permite apenas se candidatar. Não compartilhe o convite individual de ativação como link público.

## Homologação local

A proposta SQL foi revisada e testada em banco temporário antes de entrar na sequência como 047. Um segundo cluster PostgreSQL 18.6 aplicou 001 a 047 com o executor do projeto. Os arquivos históricos permanecem iguais aos de 5042653. Aplicar a 047 somente em ambiente autorizado antes de iniciar a versão nova, inclusive para a operação de suspensão de vendedores.

O teste `server/tests/recruitment.integration.test.ts` exige uma base nova e vazia chamada `mil_recruitment_fixture`, com a sequência completa, os logins de teste com NOINHERIT e acesso às roles mil_app e mil_platform_admin, e o mesmo segredo temporário de contexto da 019. No diretório server, use `node --import tsx --test tests/recruitment.integration.test.ts` com RECRUITMENT_TEST_PORT apontando para o cluster descartável local, autenticação temporária do PostgreSQL no processo e processos automáticos desabilitados. Sem essa porta o arquivo é ignorado. Não reutilize a base após o teste.

Foram verificados os vínculos de líder e integrante, a renovação do link, a proteção contra duplicidade, a separação entre escritórios, o bloqueio de campos privados, a decisão única da diretoria, a definição de senha, a suspensão, o bloqueio de vínculo e a transferência. Os testes de vendedores e da central comercial também passaram em cópias independentes. O formulário compilado foi verificado no Edge com API local simulada. Nenhuma mensagem foi enviada.
