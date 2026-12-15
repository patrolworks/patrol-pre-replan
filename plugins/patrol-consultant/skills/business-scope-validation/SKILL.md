---
name: business-scope-validation
description: Validate Patrol business scope and roadmap against archived evidence and the current core: cite sources for claims, separate fact from inference and real-use demand from platform anticipation, classify items as essential, conditional or trigger-based, and attribute proposals and divergences.
metadata:
  project: patrol
  theme: business-scope-validation
  version: "2.5"
---

# Validação de escopo de negócio e roadmap

Aplique este tema em validações de escopo/negócio, roadmap, archive de versões anteriores ou priorização de
funcionalidades do Patrol. A postura é read-only e cética com afirmações sem fonte.

## Regras

- **Fontes e citações:** toda afirmação sobre uso, valor, demanda, esforço ou estado anterior deve apontar a fonte
  verificável (arquivo/commit/PR/doc do archive ou do repo atual, com caminho/SHA); não invente evidência e declare
  quando algo é inferência.
- **Escopo/negócio vs archive:** distinga uso real observado (ex.: operador/review de PRs reais), antecipação de
  plataforma e artefato sem uso comprovado; não trate código já produzido (custo afundado), volume de commits ou
  tokens totais como prova de valor/qualidade/demanda.
- **Classificação explícita:** classifique cada funcionalidade/pedido como **essencial**, **condicional** ou
  **gatilho**, com justificativa e, para condicional/gatilho, o critério/limiar verificável que o ativa; posicione
  contra o escopo atual do core/onda e aponte contradições com o roadmap.
- **Evidência vs prova:** separe fato de inferência e "torna provável" de "prova"; se uma garantia depende de
  primitiva de SO/portátil, diga qual e se existe; sem primitiva portátil, recomende corte ou mudança explícita de
  aceite (atestado/quiescência) cedo.
- **Prioridade e gates:** avalie opções com valor/risco/custo/readiness e recomende uma, lembrando os gates do PM
  (chamada paga, push/PR, credencial, teto, repo de teste) e a segurança/utilidade de chamada paga (cancelabilidade,
  contexto determinístico, egress/teto/política). Separe review HTTP de CLI agêntico e não os misture no mesmo card.
- **Proveniência:** atribua ideias/gates/trechos ao consultor que os propôs (não apresente adição do lead como do
  consultor); registre divergências e não rotule onda condicional como caminho crítico sem consenso; se um parecer
  mudar, reconcilie com o estado/SHA atual.
- **Saída:** contribua com as listas e recomendações no documento de validação da rodada
  (`docs/validacao/<nome>-onda<N>.md` ou equivalente), reporte o caminho ao lead (`hc send t38`) e informe o
  estado/SHA conferido; se a documentação mudar durante o parecer, atualize citando o novo estado/SHA.

## Checklist

- [ ] Cada afirmação de uso/valor/estado aponta fonte verificável (arquivo/commit/PR/doc) e distingue fato de
      inferência?
- [ ] Uso real/valor/demanda foi separado de antecipação de plataforma, custo afundado, commits e tokens?
- [ ] Cada funcionalidade foi classificada como essencial, condicional ou gatilho, com justificativa e gatilho
      verificável?
- [ ] Contradições com escopo/core/roadmap atual e dívidas relevantes foram apontadas?
- [ ] Recomendação pondera valor/risco/custo/readiness, gates do PM e segurança/utilidade de chamada paga, sem
      misturar review HTTP e CLI agêntico?
- [ ] Proveniência/divergências registradas; estado/SHA citado e atualizado se docs mudarem durante o parecer?
