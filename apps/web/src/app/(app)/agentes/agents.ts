import type { EngineModule } from "@gostock/core";

export interface AgentDef {
  id: string;
  name: string;
  role: string;
  module: EngineModule | null;
  stage: number;
}

export const AGENTS: AgentDef[] = [
  { id: "hunter", name: "Hunter", role: "Caça tokens com momentum e calcula o score", module: "hunter", stage: 4 },
  { id: "market", name: "Market Intel", role: "Momentum, volume, liquidez e regime", module: "hunter", stage: 4 },
  { id: "wallet", name: "Wallet Intel", role: "Concentração de holders e carteiras do criador", module: null, stage: 4 },
  { id: "risk", name: "Risk Guardian", role: "Veta entradas e aciona circuit breakers", module: "risk", stage: 4 },
  { id: "exec", name: "Execution", role: "Cotação, assinatura e confirmação on-chain", module: "execution", stage: 6 },
  { id: "position", name: "Position Mgr", role: "Trailing stop e saídas parciais", module: "execution", stage: 4 },
  { id: "treasury", name: "Treasury", role: "Ledger, PnL e reconciliação", module: "wallet", stage: 5 },
  { id: "lab", name: "Strategy Lab", role: "Backtests e testes fora da amostra", module: null, stage: 7 },
  { id: "learning", name: "Learning", role: "Revisa trades e recomenda ajustes", module: null, stage: 7 },
  { id: "reporter", name: "Reporter", role: "Explica entradas, descartes e saídas", module: "ai", stage: 4 },
];
