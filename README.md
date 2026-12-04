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
