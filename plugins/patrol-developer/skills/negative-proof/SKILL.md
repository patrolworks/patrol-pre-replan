---
name: negative-proof
description: Prove that each Patrol test actually catches the bug: apply the main mutation, watch the target test go red, restore it, and put a 1:1 mutation-to-red-test table in the PR body so every guarantee phrase is backed by a test or reported as not guaranteed.
metadata:
  project: patrol
  theme: negative-proof
  version: "2.5"
---

# Prova negativa e tabela 1:1

Aplique este tema ao adicionar ou revisar testes de qualquer card Patrol. Um teste que passa sem a correção não é
prova.

## Regras

- **Prova negativa real:** aplique a mutação principal, rode o teste alvo, confirme que fica **vermelho**, restaure
  a mutação e registre o resultado. Em `risk`, o revisor tende a reproduzir a mutação.
- **Tabela 1:1 de negativos (obrigatória no body do PR):** cada bullet de "Negativo" do card/approach deve ter uma
  linha na tabela com **mutação aplicada + nome do teste que ficou vermelho**. Bullet sem linha = PR incompleto
  (2ª ocorrência: PR #10 e PR #12 r1).
- **Toda frase de garantia no PR/doc deve ter teste:** o que não foi provado é "não garantido" e vai para o
  relatório, não para o PR de forma ampla.
- Prefira prova causal e determinística: sem `sleep`/corrida, com barreiras create-only quando a janela importa;
  testes devem falhar pelo motivo certo, sem depender de sorte/ambiente.

## Checklist

- [ ] Apliquei a mutação principal e o teste alvo ficou vermelho pelo motivo esperado?
- [ ] Restaurei a mutação e o teste voltou a passar? (Sem deixar sobra da mutação no commit.)
- [ ] A tabela 1:1 no body cobre cada bullet de Negativo do card/approach com mutação + teste vermelho?
- [ ] Cada frase de garantia tem teste; o que não foi provado está rotulado como não garantido no relatório?
- [ ] O teste falha sem a correção (não é tautológico, frágil ou dependente de ambiente)?
