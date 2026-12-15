---
name: docs-and-handoff
description: Keep Patrol docs, handoff, agent monitoring and TODO coherent: close each wave with revalidation, update DECISOES/FASES/HANDOFF/cards/BACKLOG in the same step, keep repo docs under docs/ with root only README/AGENTS, sweep for legacy drift, and leave a resumable handoff.
metadata:
  project: patrol
  theme: docs-and-handoff
  version: "2.5"
---

# Documentação, handoff e fechamento de ciclo

Aplique este tema ao fechar onda/card/merge, atualizar docs/planejamento, monitorar harnesses e preparar retomada.

## Regras

- **Fechar o ciclo:** ao fim de cada onda, disparar a revalidação com os 4 consultores, consolidar bloqueios e
  ajustes em docs, atualizar `HANDOFF.md` (curto), cards, `BACKLOG.md` e `DECISOES.md` no mesmo passo.
- **Manter a documentação sempre atualizada, sem legado nem inconsistência:** `docs/` é a base da verdade e deve
  refletir o estado real de `main`/processo **no mesmo passo** da decisão/merge (não depois). Evite dados
  legados/obsoletos ou contraditórios: SHAs antigos citados como atuais, itens concluídos no `BACKLOG.md`, órfãos
  de PRs fechados sem merge, seções históricas reescritas sem data, drift de `ARQUITETURA`/`FASES`/`HANDOFF`, status
  de card sem PR/SHA. Ao fechar cada onda, faça uma **varredura de consistência** (grep por termos velhos, conferir
  SHAs/status contra `git`/`gh`) e corrija antes de abrir a próxima.
- **Garantir handoff retomável:** qualquer sessão nova deve conseguir continuar só com os arquivos. Mantenha
  `HANDOFF.md` curto (estado operacional + ponteiros), `AGENTS.md` com a ordem canônica de leitura (incluindo
  personas/skills), `DECISOES.md`/`FASES.md`/`BACKLOG.md`/cards coerentes, `main`/tag/PRs/branches conferíveis e os
  terminais `hc` vivos/rotas registrados. Antes de encerrar/pausar uma sessão, verifique que um harness novo
  conseguiria retomar pela ordem canônica de `AGENTS.md`, depois repo (`git status`, `bun run check`), `hc ls`,
  persona certa e o card/PR aberto. Nada essencial só na memória do lead.
- **Monitorar os agentes periodicamente:** verifique com frequência (`hc ls --table`, `hc get/read` quando preciso)
  se algum harness está **parado/idle/done** sem próximo passo, **blocked** (inclusive pedindo aprovação de comando
  no terminal), ou **aguardando instrução** (incluindo você aguardando parecer que não foi pedido ou terminado). Se
  algo está parado e há trabalho, dê a próxima instrução/despache; se está aguardando revisor/PM, registre dono e
  pendência; se um agente terminou sem reportar, leia a tela e cobre o reporte. Não deixe nenhum harness bloqueado
  ou ocioso sem dono óbvio durante uma onda ativa.
- **TODO sempre atualizado, com dono por tarefa:** mantenha a lista de tarefas viva no padrão **`[harness] +
  resumo`** (ex.: `[codex] revisar PR #12 no SHA …`, `[ollama] corrigir RETURN do PR #12`, `[lead] merge e fechar
  Onda 4`), com status (`em andamento`, `aguardando`, `pendente`) refletindo **quem** está trabalhando em **cada**
  tarefa. Atualize no despacho, na entrega, na revisão, no merge e a cada mudança de dono; o TODO não pode ficar
  defasado em relação ao `HANDOFF.md`/cards/PRs.
- **Documentação coerente e validada a cada merge (PM, 15/12):** o repo `patrol` mantém a documentação em `docs/`
  e na raiz somente `README.md` e `AGENTS.md`; a cada merge o lead valida a doc do repo e a de planejamento
  (paths/links/comandos/comportamento/estado/SHAs) e corrige no mesmo passo ou abre card de docs; nunca deixar merge
  com doc stale/contraditória.

## Checklist

- [ ] Docs atualizadas no mesmo passo, sem legado/contradição (SHAs/status/backlog/órfãos conferidos contra
      `git`/`gh`) — incluindo a validação de doc do repo a cada merge (docs em `docs/`; raiz só README/AGENTS)?
- [ ] Um harness novo consegue retomar pelo handoff (`AGENTS` → `DECISOES` → `FASES` → `HANDOFF` → repo →
      `hc ls` → persona/skill), sem depender da memória do lead?
- [ ] Os agentes foram checados (`hc ls`/tela): alguém parado, `blocked` ou aguardando instrução sem dono?
- [ ] O TODO está atualizado com `[harness] + resumo` e status por tarefa, coerente com cards/PRs/`HANDOFF`?
- [ ] A revalidação de fim de onda foi disparada e consolidada em docs/cards/BACKLOG/DECISOES/HANDOFF?
