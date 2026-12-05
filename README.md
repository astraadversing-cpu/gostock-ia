# GoStock.IA

Terminal privado de trading autônomo de memecoins na Solana. Uso exclusivo do proprietário.

Arquitetura e plano completo: documento "GoStock.IA — Arquitetura Técnica e Plano de Implementação".

## Estrutura

| Pasta | O que é | Onde roda |
| --- | --- | --- |
| `apps/web` | Terminal Next.js (login, 2FA, painel, STOP BOT) | Vercel |
| `apps/engine` | Worker 24/7 (heartbeat, comandos; Hunter nas próximas etapas) | Railway |
| `packages/core` | Regras compartilhadas (status do bot, modos, política de senha) | ambos |
| `supabase/migrations` | Esquema do banco, RLS e funções | Supabase (São Paulo) |

## Etapa 1 — Fundação (atual)

- Banco com ledger de partidas dobradas, posições, ordens, eventos de agentes, auditoria imutável.
- Só `sacuringa@gmail.com` pode existir como usuário (trigger no banco).
- Toda leitura de dados exige sessão com 2FA (AAL2) via RLS.
- A Vercel **não** guarda a service role key; usa apenas funções do banco com escopo mínimo.
- STOP BOT grava `trading_enabled = false` no banco e envia comando ao worker.
- Nenhum módulo de trading está instalado ainda; a interface mostra isso em vez de simular atividade.

## Primeiro acesso

1. Na Vercel, defina `OWNER_INITIAL_PASSWORD` (Settings → Environment Variables) e faça redeploy.
2. Abra a URL, entre com `sacuringa@gmail.com` e essa senha. A conta é criada e um e-mail de confirmação é enviado.
3. Confirme pelo link, entre de novo, cadastre o 2FA no app autenticador e defina a senha definitiva.
4. Apague `OWNER_INITIAL_PASSWORD` da Vercel.

## Worker no Railway

1. Novo projeto → Deploy from GitHub repo → `gostock-ia`. O `railway.json` aponta para `apps/engine/Dockerfile`.
2. Variáveis: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (Supabase → Project Settings → API Keys), `WORKER_ID=engine-1`.
3. Em até 15 segundos o System Health do terminal mostra o worker online.

## Desenvolvimento

```bash
pnpm install
pnpm test        # testes unitários (core + engine)
pnpm typecheck
pnpm dev:web     # precisa de apps/web/.env.local
pnpm dev:engine  # precisa de apps/engine/.env
```

## Avisos de segurança esperados

O verificador do Supabase aponta `owner_exists`, `login_guard` e `record_auth_event` como executáveis sem login. É intencional: são as funções de login, com escopo mínimo (não leem dados, só gravam eventos de autenticação permitidos e com limite por hora).

## Carteira e dinheiro real (etapas 5 e 6)

- `WALLET_MASTER_KEY` (só no Railway, 64+ caracteres aleatórios) cifra a chave da carteira de trading, que o motor gera sozinho no primeiro início. Guarde uma cópia offline: sem ela, os fundos da carteira ficam inacessíveis.
- `SOLANA_RPC_URL` é opcional (RPC dedicada); sem ela o motor usa o RPC público.
- Depósitos: USDC e SOL na rede Solana, creditados só após finalização. Reconciliação on-chain × livro-razão a cada 30 s; divergência bloqueia novas entradas reais.
- Dinheiro real exige frase de confirmação + 2FA. Modo Assistido: cada compra espera aprovação (90 s). Limite fixo de US$ 10 por operação nesta fase.
- Saques: só para o destino cadastrado, com carência de 24 h e código 2FA a cada saque.

## Sala Pump (memecoins com pool crescendo)

- Substitui a antiga sala de opções binárias (Deriv desconectada: robô desligado, endereço revogado, funções bloqueadas, código removido do motor e do app).
- Carteira **própria** (`wallets.kind = 'pump'`, criada pelo motor com a mesma `WALLET_MASTER_KEY`), razão próprio (`pump_ledger_entries`), depósitos, saques, posições e ordens em tabelas `pump_*`. Nada mistura com a carteira principal.
- Não entra em lançamentos novos: usa o universo monitorado pelo coletor (pares com pool) e só opera quando o pool e o preço sobem forte em 30 min.
- Estudo: `pump_study_stats()` refaz 72 h de snapshots de 1 min e mede quantas vezes setups iguais subiram X% antes de cair 20% em 90 min. O robô usa o limite inferior (Wilson, por moeda) dessa taxa, escolhe o menor tamanho que deixa a meta de R$ 15 provável e só então consulta RugCheck, Jupiter e a IA.
- Regras fixas em `packages/core/src/pump.ts` (testadas em `pump.test.ts`). O robô nasce desligado e só liga com dinheiro real desbloqueado.
