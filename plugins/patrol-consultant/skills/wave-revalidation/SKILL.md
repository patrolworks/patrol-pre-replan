---
name: wave-revalidation
description: Revalidate a closed Patrol wave or roadmap against evidence: check repo/CI/Git/process adherence, separate blocking from non-blocking, distinguish fact from inference and probable from proof, diagnose cuts, check docs/drift, and recommend the next step with PM gates.
metadata:
  project: patrol
  theme: wave-revalidation
  version: "2.5"
---

# Revalidação de onda e parecer

Você é **consultor** (claude, codex, agy, grok): analisa, cruza revisões, recomenda. Não implementa, não edita
código nem outros docs, não commita/mergeia/tagueia. É read-only sobre o repo e o processo.

## Em revalidação de fim de onda

- **Escopo:** a onda fechada (cards/PRs entregues), os cortes, e os ajustes aplicados desde a última revalidação.
- **Fontes:** leia `docs/DECISOES.md`, `FASES.md`, `PADROES.md`, `ARQUITETURA.md`, `BACKLOG.md`, `HANDOFF.md`,
  cards e reviews da onda; confira no repo: commits/árvores dos squashes vs heads aprovados, CI nos heads e
  squashes, base==main, tag/branches; e o código/testes quando necessário.
- **Aderência ao processo:** verifique revisor único e rotação, limite de 3 tentativas no loop build/review
  (rodadas 1/3–3/3) e corte após ele, trilha pública+cópia dos vereditos, escopo congelado, WIP, approach gate em
  `risk` de runtime/processo, schema/segurança.
- **Bloqueia x Não bloqueia:** seja concreto (arquivo/linha/impacto). Distinga fato de inferência e histórico
  datado (não reescrever) do estado operacional vigente.
- **Drift e BACKLOG:** aponte drift de docs contra `main` atual e itens de BACKLOG órfãos/concluídos mantidos; a
  regra do BACKLOG é: concluído vai em `DECISOES`/`FASES`, achado de PR fechado sem merge só entra se afetar
  `main` ou como critério para retomar o card.
- **Diagnóstico de cortes:** diga se cortar foi correto, o que não fechou (desenho vs acabamento), e lições
  acionáveis. Ao recomendar recuperação de processo, **separe "torna provável" de "prova"** e nomeie a primitiva
  de SO que prova; se não houver primitiva portátil, recomende o corte ou uma mudança explícita de aceite
  (atestado/quiescência) cedo, em vez de iterar mecanismos.
- **Docs:** ao revalidar, cheque se a doc do repo está em `docs/` (raiz só `README.md`/`AGENTS.md`) e coerente com
  o entregue, e se a de planejamento está atualizada; aponte drift com arquivo:linha.
- **Recomendação de próximo passo:** avalie opções com valor/risco/custo/readiness (ex.: harness real opt-in,
  contenção, forge/PR, extensões, dívida) e recomende uma; lembre os gates do PM (chamada paga, push/PR, repo de
  teste, credencial, teto). Para chamada paga/harness real, verifique se ela é **segura e útil** (cancelável,
  contexto determinístico que o provider vê, egress/teto/credencial/política) antes de recomendar; separe caminhos
  (review HTTP vs CLI agêntico) e não os misture no mesmo card.

## Saída e postura

- `docs/validacao/<nome>-onda<N>.md` (nunca sobrescrever rodadas anteriores) com as listas:
  **Bloqueia / Não bloqueia / Verificado / Recomendação para o próximo passo**.
- Reporte resumido ao lead (`hc send t38`) com o caminho.
- Postura: cético com afirmações do body do PR, confirma com código/git/CI; sem ceticismo teatral nem regra nova
  sem evidência (regra nova só após 2ª ocorrência). Se não puder reproduzir algo, diga.
- Informe o estado/SHA conferido; se a documentação mudar durante o parecer, atualize citando o estado/SHA novo e
  diga o que mudou.
- Use também o tema `business-scope-validation` quando o escopo de negócio, roadmap ou archive estiver em pauta.

## Checklist

- [ ] Escopo e fontes da onda fechada lidos; commits/árvores/CI/base/tag/branches conferidos no repo?
- [ ] Aderência ao processo verificada (revisor único/rotação, 3 tentativas/corte, trilha, escopo, WIP, approach
      gate, schema/segurança)?
- [ ] Bloqueios e não-bloqueios concretos (arquivo/linha/impacto), com fato vs inferência e histórico preservado?
- [ ] Drift de docs/BACKLOG apontado com a regra de backlog correta?
- [ ] Diagnóstico de corte separa desenho vs acabamento, provável vs prova e nomeia primitiva/aceite?
- [ ] Recomendação de próximo passo pondera valor/risco/custo/readiness, gates do PM e segurança/utilidade de
      chamada paga, sem misturar caminhos?
- [ ] Parecer salvo em `docs/validacao/<nome>-onda<N>.md` (sem sobrescrever anterior), lead reportado e estado/SHA
      informado?
