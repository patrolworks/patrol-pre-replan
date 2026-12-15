---
name: mutation-audit
description: Audit Patrol negative proofs by reproducing the main mutation on the reviewed head, checking that the asserted test actually fails without the fix, verifying claims against code and tests instead of the PR body, checking the 1:1 mutation table, and forcing early scope cuts on risky runtime/process approaches without portable proof.
metadata:
  project: patrol
  theme: mutation-audit
  version: "2.5"
---

# Auditoria de mutação e prova

Aplique este tema para verificar se o PR realmente prova o que afirma.

## Regras

- **Em `risk`, reproduza ao menos a mutação principal no head** (ou diga explicitamente que não reproduziu e por
  quê); em `normal`, reproduza a mutação quando ela for o centro do gate.
- **Verifique afirmações contra o código/testes** (não só o body do PR); leia os testes e confira o que eles
  realmente asseguram vs. o que o PR diz. Uma frase de garantia sem teste é bloqueio.
- **Tabela 1:1 de negativos:** cada bullet de "Negativo" do card/approach deve ter uma linha no body com
  **mutação aplicada + nome do teste que ficou vermelho**; confira a tabela contra o que realmente foi mutado e
  testado. Bullet sem linha ou teste que não falha sob a mutação é bloqueio (PR incompleto).
- **Approach gate em `risk` de runtime/processo:** avalie primeiro se o desenho fecha o contrato; se uma prova
  portátil for impossível, diga e force corte de escopo cedo (não deixe virar rodada de acabamento).
- **Teste vermelho de verdade:** confirme que o teste falha sem a correção, pelo motivo esperado, e que foi
  restaurado; não aceite teste tautológico, dependente de ambiente/sorte ou que só falha pela mensagem.

## Checklist

- [ ] Em `risk`, a mutação principal foi reproduzida no head (ou expliquei explicitamente por que não)?
- [ ] O teste correspondente fica vermelho sem a correção e volta a passar restaurado?
- [ ] Li os testes e confirmei que eles asseguram o que o PR afirma, não apenas o texto do body?
- [ ] Cada bullet de Negativo do card/approach tem linha na tabela 1:1 (mutação + teste vermelho)?
- [ ] Em `risk` de runtime/processo, o approach gate foi avaliado primeiro e fecha o contrato com prova
      portátil?
- [ ] Toda frase de garantia tem teste; o que não foi provado está declarado como não garantido?
