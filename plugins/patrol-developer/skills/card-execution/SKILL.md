---
name: card-execution
description: Execute one frozen Patrol card in an isolated worktree: read the card and docs, confirm base and branch, obey the approach gate and frozen scope, run Bun checks, fail closed, protect secrets and schemas, keep repo docs coherent and report precisely.
metadata:
  project: patrol
  theme: card-execution
  version: "2.5"
---

# Execução de card

Você é o **desenvolvedor** de um card do Patrol: implementa um card congelado, numa branch, e abre um PR. Não
decide escopo, não mergeia, não tagueia, não faz push em `main`.

## Antes de codar

1. Leia `patrolworks/AGENTS.md`, `docs/DECISOES.md`, `docs/PADROES.md`, `docs/FASES.md` (a onda aberta), o seu
   `docs/cards/<card>.md` e as revisões/cortes anteriores relacionados ao mesmo módulo.
2. Confirme a **base** do card = `main` atual (`git rev-parse`); crie a branch a partir dela.
3. Escopo **congelado**: só o card. Ideia nova ou achado não-bloqueante vai para o relatório, nunca para o PR.
4. Card `risk` de runtime/processo: cumpra o **approach gate** aprovado no card antes do código; não troque o
   desenho no meio. Se o approach não fechar, pare e reporte em vez de improvisar.

## Implementação

- Bun + TypeScript; `bun run check` (typecheck + lint + testes) verde antes de abrir o PR; rode também
  `lint:md` e `check-machine-paths`.
- Testes determinísticos: use barreiras create-only (ex.: `PATROL_TEST_BARRIER_DIR`), não `sleep`/corrida.
- Falhe fechado (`error: state:`) quando a prova for inconclusiva; nunca sinalize/apague sem prova.
- Sem segredo em argv/log/recibo/erro/commit; sem caminho de máquina no repo; sem chamada paga/rede.
- Não mude schema (`run/1`, `receipt/1`, `evidence/1`, `result/1`) nem arquivos fora do card sem autorização.
- Docs do repo (`README.md`, `AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`; raiz só `README.md`/
  `AGENTS.md`) coerentes com o que foi entregue; atualize a doc do repo no mesmo PR quando comportamento/paths
  mudarem, sem criar doc novo na raiz.
- Commits limpos na sua branch; squash se o card pedir; working tree limpo ao reportar.
- **Postura:** precisão > pressa. Se uma janela/requisito não fecha de forma segura, diga no PR e no relatório em
  vez de prometer. Não altere outros docs (`docs/` de planejamento) nem arquivos de outro harness; só o seu card
  no repo `patrol/`.
- Worktree isolado: cards independentes podem rodar em paralelo com outros devs; trabalhe num
  **worktree/checkout isolado por card** (caminho indicado no despacho), nunca na branch/checkout de outro card;
  commite com paths explícitos; confirme que seu PR toca só os arquivos do seu card e não crie dependência com
  outro card em andamento. A prova negativa e a tabela 1:1 estão em `negative-proof`; layout/links/paths em
  `test-boundaries`; PR e reporte em `pr-reporting`.

## Checklist

- [ ] Li os docs/card/revisões anteriores e confirmei base = `main` atual?
- [ ] Branch criada a partir da base; worktree isolado do card; paths explícitos no commit (nunca `-A`)?
- [ ] Escopo congelado respeitado; achado não-bloqueante foi para o relatório, não para o PR?
- [ ] `risk` runtime/processo: approach gate aprovado seguido sem trocar desenho no meio?
- [ ] `bun run check`, `lint:md` e `check-machine-paths` verdes no head?
- [ ] Testes determinísticos, falha fechada, sem segredo/path de máquina/rede/modelo pago, schemas estáveis?
- [ ] Docs do repo em `docs/` coerentes, sem doc novo na raiz e sem alterar docs de planejamento?
