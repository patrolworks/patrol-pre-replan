---
name: pr-reporting
description: Open one PR against main from the card branch without merging or tagging, report objective evidence to the lead, correct RETURN reviews on the same branch within the three-attempt loop, and keep commits and working tree clean.
metadata:
  project: patrol
  theme: pr-reporting
  version: "2.5"
---

# PR e reporte ao lead

Aplique este tema ao abrir ou atualizar o PR do card e ao reportar a entrega.

## Regras de PR

- **1 PR contra `main`, base = `main` do momento;** **nunca** mergear, tagear ou pushar em `main` (e nunca em branch
  alheia).
- Commits limpos na sua branch; squash se o card pedir; working tree limpo ao reportar; commite com paths
  explícitos dos arquivos do card.
- Reporte ao lead (`hc send t38`), de forma objetiva: nº/URL do PR, branch, base SHA, head SHA, status do CI no
  head (run), saída resumida de `bun run check`, negativos verificados (mutação + teste vermelho), escopo/fora de
  escopo, qualquer achado não-bloqueante.
- Se o revisor devolver (**RETURN**): corrija na mesma branch, rode de novo a mutação e o check, e reporte o novo
  head SHA. O limite de loop build/review é **3 tentativas** (rodadas `1/3`, `2/3`, `3/3`); a `3/3` é a última — o
  lead corta em vez de estender.
- O body do PR deve seguir o template do repo: card, nível (`normal`/`risk`), demo via binário/CLI, prova negativa
  com tabela 1:1, SHAs base/head, escopo (in/out), checklist (CI/segredos/docs/risk).

## Checklist

- [ ] 1 PR contra `main`; base confere com `main`; sem merge/tag/push em `main` ou branch alheia?
- [ ] Reporte ao lead contém PR/branch/base/head/CI/check/negativos/escopo/achados?
- [ ] Body tem demo, SHAs, escopo, checklist e tabela 1:1 de negativos?
- [ ] Se houve RETURN: correção na mesma branch, mutação/check rodados de novo e novo head reportado (máx. 3
      rodadas)?
- [ ] Commits limpos e working tree limpo ao reportar?
