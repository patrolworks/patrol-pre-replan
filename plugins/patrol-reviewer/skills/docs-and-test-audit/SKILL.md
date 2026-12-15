---
name: docs-and-test-audit
description: Audit Patrol repo documentation and test boundaries: docs stay under docs/ with root only README.md and AGENTS.md, links and commands resolve, stale docs block, and layout/link/path tests must catch repository escape, working-tree enumeration, reference links and fragile counts.
metadata:
  project: patrol
  theme: docs-and-test-audit
  version: "2.5"
---

# Auditoria de docs e limites de teste

Aplique este tema em todo PR e com atenção especial a PRs de docs, layout, links e paths.

## Regras

- **Docs do repo em todo PR:** confira se a doc do repo está coerente/atualizada com o diff, em `docs/`, com a raiz
  contendo só `README.md`/`AGENTS.md`, links e comandos resolvendo; **doc stale é bloqueio** (o lead valida a cada
  merge).
- **Limites em testes de layout/links/paths:** procure escape do repo (`..`), enumeração do working tree
  (`readdirSync` em vez de arquivos versionados/`git ls-files`), links em estilo referência e contagens fixas
  frágeis; registre como nit ou bloqueio conforme o caso.
- **Verifique o contrato, não só a existência do teste:** o teste deve cobrir o caso negativo real (ex.: link `..`
  que existe fora do repo ainda é recusado; arquivo extra/faltante; symlink/escape) e não depender de contagens
  que quebram por mudança não relacionada.
- **Coerência entre doc e código:** comandos, paths, schemas, status e links citados na doc devem corresponder ao
  entregue; a doc de planejamento também deve refletir o estado/SHA conferido.
- **Evidência de teste:** mudança de comportamento/paths exige teste atualizado; veja `mutation-audit` para prova
  negativa.

## Checklist

- [ ] A doc do repo está em `docs/` (raiz só README/AGENTS), coerente com o diff, com links/comandos resolvendo?
- [ ] Alguma doc ficou stale/contraditória ou ganhou doc novo na raiz? (bloqueio)
- [ ] Testes de layout/links/paths cobrem escape `..`/caminho absoluto e recusam destino fora do repo?
- [ ] Usam arquivos versionados (`git ls-files`) em vez de `readdirSync` do working tree?
- [ ] Evitam contagens fixas frágeis e cobrem links em estilo referência quando aplicável?
- [ ] A doc de planejamento cita estado/SHA coerentes com o head revisado?
