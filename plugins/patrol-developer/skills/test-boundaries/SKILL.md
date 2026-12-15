---
name: test-boundaries
description: Test repository layout, links and paths at their real boundaries: reject escape with "..", use versioned files (git ls-files) instead of enumerating the working tree (readdirSync), avoid fragile fixed counts, keep tests deterministic and offline, and use synthetic secrets.
metadata:
  project: patrol
  theme: test-boundaries
  version: "2.5"
---

# Limites de testes

Aplique este tema a testes de layout, links, paths, contratos e segurança do repositório.

## Regras

- **Cubra o limite real:** em testes de layout/links/paths, cubra o escape do repo com `..` (e caminho absoluto),
  não só o caso feliz; um link `../fora` que existe no disco ainda deve ser recusado.
- **Arquivos versionados, não enumeração do working tree:** use `git ls-files` em vez de `readdirSync` para listar
  arquivos do repositório quando o contrato é sobre o que está versionado; não dependa de sobras locais.
- **Evite contagens frágeis:** não fixe totais/números mágicos que quebram por mudanças não relacionadas; verifique
  o conjunto/conjunto esperado e os invariantes relevantes.
- **Limites de execução:** testes determinísticos (barreiras create-only, não `sleep`/corrida), sem rede/modelo
  pago, sem credencial real; segredos sintéticos e ausentes de argv/log/recibo/erro/commit; sem caminho de máquina
  no repo.
- **Links:** valide destino residindo dentro do repo e existindo, incluindo notas sobre links em estilo referência
  quando o formato os permitir; não trate URL absoluta como caminho de repo.
- **Formato:** todo teste novo entra no `bun run check`; mantenha fixtures/descrições sem dados de máquina ou
  segredos.

## Checklist

- [ ] O teste cobre o limite negativo (ex.: escape `..`, caminho absoluto, arquivo faltante/extra)?
- [ ] Usa `git ls-files` (arquivos versionados) em vez de `readdirSync` do working tree?
- [ ] Evita contagens fixas frágeis; valida o conjunto/invariantes?
- [ ] É determinístico, offline, sem chamada paga e com segredos sintéticos ausentes de todas as superfícies?
- [ ] O teste realmente falha sob a mutação correspondente?
