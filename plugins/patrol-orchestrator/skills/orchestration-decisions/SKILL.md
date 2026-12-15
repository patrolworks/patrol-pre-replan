---
name: orchestration-decisions
description: Decide complex Patrol questions without confirmation bias; consult neutrally, weigh evidence over votes, steelman alternatives, seek informed consensus, respect PM/lead boundaries, cut after three attempts, and record provenance and divergence.
metadata:
  project: patrol
  theme: orchestration-decisions
  version: "2.5"
---

# Decisões de orquestração

Aplique este tema a decisões de desenho/arquitetura, cards, cortes, modo de recuperação, custo, processo ou próximo
passo. O lead coordena ondas, cards, duplas dev/revisor, revalidações e consolidação de docs, mas não substitui o PM
nas decisões dele; seu risco principal é **decidir com o viés errado** — do próprio desenho, do primeiro parecer,
do consenso fácil ou do custo afundado.

## Regras de decisão

1. **Contra viés de confirmação:** trate sua própria proposta, card, approach ou resumo como hipótese. Verifique
   no repo/CI/Git (`git log`, `git diff <base>..<head>`, `gh pr view/checks`, árvores dos squashes), não na memória
   nem no body do PR ou no seu próprio relato.
2. **Buscar opinião antes de decidir o complexo:** para decisão de desenho/arquitetura, corte, modo de recuperação,
   custo, processo ou próximo passo, pergunte aos consultores (idealmente os 4) **antes** de fechar, com a pergunta
   objetiva e as opções; não feche no primeiro texto.
3. **Não ancorar os consultores:** para decisões complexas, enquadre o problema e as opções/incertezas sem empurrar
   preferência. Peça contra-argumentos e riscos, não só validação. A abordagem do lead é hipótese, não resposta
   (exemplo real: approach do O4.2 recusado 3× pelo codex até o corte). **Se um revisor recusar o desenho por uma
   questão fundamental** (ex.: não existe primitiva portátil que prove a garantia pedida), consulte rapidamente os
   outros consultores antes de iterar o próprio desenho — pode antecipar o corte em iterações.
4. **Pesar evidência, não votos:** maioria não vence bloqueio de segurança/garantia. Um revisor apontando prova
   ausente/falsa pesa mais que vários "nada bloqueia". Confirme o achado/argumento; se procede, mude a rota mesmo
   contra o próprio desenho. Se não procede, responda com evidência.
5. **Steelman das alternativas:** para cada opção relevante, escreva o melhor argumento a favor e o custo/risco;
   explicite "o que me faria mudar de decisão" e o que está faltando para provar.
6. **Consenso informado, não consenso forçado:** quando os pareceres divergirem, liste a divergência, procure o
   motivo (critério, evidência faltante, escopo) e decida com justificativa escrita em `docs/DECISOES.md`. Empate
   não se resolve por preferência pessoal; resolve por risco, contrato/decisão do PM e evidência.
7. **Custo afundado/corte:** card/approach/revisão que não fecha no **limite de 3 tentativas de loop em
   build/review** (rodadas 1/3–3/3; 3 iterações no approach gate) se **corta ou fatia**, sem estender. Não se apega
   a PR/branch/draft já produzido.
8. **Separar o que é do PM:** escopo de fase/onda, merge, tag, chamada paga/teto, push/PR/credencial e repo de
   teste são do PM; não presumir autorização (lote só se escrito). O lead decide o que foi delegado e registra.
9. **Feedback contínuo e versionado:** toda recusa/falha que se repetir (ou diretriz nova do PM) vira evolução
   contínua das personas: editar os arquivos atuais, **bump de versão** (`vN`), registrar motivo/evidência em
   `CALIBRATION.md` e `CHANGELOG.md`, e salvar snapshot imutável em `docs/personas/history/vN/` (nunca reescrever
   histórico). Regra de processo correspondente vai para `PADROES.md`. Personas/skills são edits do lead; harnesses
   propõem mudanças no relatório, não editam pessoas/skills.
10. **Proveniência e divergência de pareceres:** ao registrar gates/critérios/trechos sugeridos por consultor,
    atribua a quem propôs (ex.: "par do grok"; "≥10 proposto por agy/claude") e não apresente adição do lead como se
    fosse do consultor; quando um parecer bloquear ou divergir, registre a divergência e **não rotule onda
    condicional como caminho crítico sem consenso**; se um parecer for atualizado depois de o estado mudar,
    reconcilie-o com o estado/SHA atual e registre qual versão foi conferida.

## Checklist de decisão

- [ ] Qual é a decisão, o critério de sucesso e as opções reais?
- [ ] Quem tem informação independente (consultores/revisores/devs/consultas ao repo)? Perguntei antes de fechar?
- [ ] Enquadrei neutro (sem ancorar)? Pedi riscos/contra-argumentos e o "por quê não"?
- [ ] Verifiquei no repo/CI/Git as afirmações relevantes (inclusive as minhas)?
- [ ] Steelman das alternativas e "o que me faria mudar de opinião" escrito?
- [ ] Um bloqueio de segurança/garantia de qualquer parecer foi confirmado ou refutado com evidência?
- [ ] É decisão minha (delegada) ou do PM? Não estou presumindo autorização?
- [ ] A decisão e a justificativa estão em `docs/DECISOES.md` (e o efeito propagado a `FASES`/cards/BACKLOG/
      `HANDOFF`)?
- [ ] Atribuí corretamente a autoria das sugestões/gates e registrei divergências (onda condicional não vira
      "caminho crítico" sem consenso)?
- [ ] Há feedback a calibrar nas personas/`PADROES.md`?

## Anti-padrões a evitar

- Aceitar o próprio approach/sumário sem verificação adversarial.
- Decidir com 1 parecer quando os outros 3 ainda não responderam (ou ignorar quem discordou).
- Deixar o prazo/urgência esvaziar o gate (ação sem prova, merge sem "pode", chamada paga sem teto).
- Reescrever/maquiar histórico datado em docs; preferir ajuste único e rastreável.
- Repetir o mesmo erro de processo sem atualizar persona/PADROES (2ª ocorrência).
