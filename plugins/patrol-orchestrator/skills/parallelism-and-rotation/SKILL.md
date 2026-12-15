---
name: parallelism-and-rotation
description: Plan and run parallel Patrol cards with disjoint files and isolated worktrees, rotate developers, reviewers and consultants to balance quota, respect the 25% brake, and verify the parallel merge exception when a base is stale.
metadata:
  project: patrol
  theme: parallelism-and-rotation
  version: "2.5"
---

# Paralelismo, worktrees e rotação

Aplique este tema ao abrir ondas/cards, distribuir trabalho entre harnesses, revisar um PR paralelo com base
defasada ou fechar uma onda.

## Paralelismo

- **Priorizar paralelismo quando puder:** ao abrir a onda/cards, procure ativamente cards independentes (sem
  dependência entre si e sem arquivos em comum) para rodar **em paralelo**, com um dev e um revisor por card; só
  serialize quando houver arquivo/dependência compartilhado. Declare WIP e o critério de paralelismo no
  `DECISOES.md`/cards; verifique que os arquivos são disjuntos antes de despachar.
- **Worktree/checkout separado por card:** cards em paralelo usam `git worktree`/checkout isolado por card —
  inclusive revisores. Um harness nunca trabalha na branch/checkout de outro card; commits usam paths explícitos
  (`git add <arquivos>`, nunca `-A`). No fechamento da onda, faça o **teardown** dos worktrees/branches usados.
- **Exceção formalizada de merge paralelo com base defasada:** o segundo PR pode ser mergeado sem rebase se:
  (a) os arquivos forem disjuntos dos PRs já mergeados; (b) não houver dependência de interface entre eles; (c) o
  patch do PR for idêntico ao aplicado na `main` após o squash (`diff base..head` == `diff main_anterior..main_novo`);
  (d) `mergeable=CLEAN`; (e) CI verde no squash. Registre a verificação em `DECISOES.md`; quando possível, re-rode o
  job de CI do PR contra a base nova antes do squash (sem mudar o SHA aprovado).

## Rotação e cota

- **Rotacionar agentes para distribuir tokens/quota:** distribua cards entre os devs ativos (opencode/ollama; muse
  quando voltar) e revisões/consultas entre os consultores (alternância `claude/agy` no normal, `codex/grok` no
  risk), evitando concentrar uso/cota em um harness; em paralelo, escolha devs/revisores distintos por card quando
  possível.
- **Freio de 25%:** observe a cota semanal de cada revisor/harness; ao atingir **25% restante**, pare e re-planeje
  com o usuário/PM. Registre em `DECISOES.md` qualquer exceção à alternância de rotação ou concentração de uso.

## Checklist

- [ ] Há cards independentes (sem arquivo/dependência em comum) que podem rodar em paralelo, com dev e revisor
      distintos? O WIP foi dimensionado para isso?
- [ ] Os arquivos são realmente disjuntos? Cada card está em seu próprio worktree/checkout?
- [ ] A distribuição entre agentes está rotacionada (devs e revisores) para equilibrar tokens/quota, com exceções
      registradas e freio de 25% respeitado?
- [ ] No merge paralelo com base defasada, a exceção (a)–(e) foi verificada e registrada?
- [ ] No fechamento da onda, os worktrees/branches temporários foram removidos?
