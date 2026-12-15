---
name: paid-call-safety
description: Gate paid-model and real-harness calls for safety and usefulness: cooperative cancellation and recovery, deterministic context without machine paths or secrets, egress/provider/credential policy, written call and token caps, preflight at the SHA, explicit PM authorization, and no paid or network calls in CI.
metadata:
  project: patrol
  theme: paid-call-safety
  version: "2.5"
---

# Segurança e utilidade de chamada paga

Aplique este tema antes de abrir um card de chamada paga/harness real, ao recomendar esse passo ou ao revisar um
PR que toca o caminho externo. **Chamada paga/harness real só segura e útil.**

## Gates obrigatórios

- **PM decide:** escopo de fase/onda, merge, tag, chamada paga/teto, push/PR/credencial e repo de teste são do PM;
  não presumir autorização (lote só se escrito). O lead decide só o que foi delegado e registra em `DECISOES.md`.
- **CI nunca chama modelo pago:** CI usa fakes determinísticos/stub local; sem rede pública, credencial ou token no
  CI. Chamada real só opt-in fora do CI.
- **Antes de abrir card de chamada paga, exigir e confirmar com o PM:**
  1. **cancelabilidade cooperativa/recuperação** (ex.: Ctrl-C não trava; `patrol abandon` atestado se aceito;
     timeout/abort e estado terminal coerentes; reabertura não repete a chamada);
  2. **pacote de contexto determinístico** que o provider realmente recebe (base/allowlist/teto; **sem path de
     máquina e sem segredo**; localização coerente);
  3. **egress/provider/credencial:** para onde o tráfego sai (ex.: relay local/allowlist decidida pelo PM), qual
     provider/conta/credencial e quem a guarda;
  4. **teto escrito de chamadas/tokens**;
  5. **política do que pode sair da máquina**.
- Se o PM não disser **"sim"** ao atestado (quando aplicável) e aos gates de egress/provider/credencial/teto/
  política, **não abrir card de código agora** — só acerto de docs/perguntas ao PM.
- **Preflight:** chamada paga exige preflight no SHA que passa o prompt e o exemplo reais pelo parser real; caso
  contrário, zero token. Não há retry automático em timeout/erro/inválido sem decisão do card.
- **Caminhos separados:** não misture no mesmo card review HTTP em processo (provider revê sem editar worktree) e
  CLI agêntico com subprocesso (exige supervisor/contenção por SO); separe os caminhos e avalie segurança/
  utilidade de cada um.
- **Menos é mais:** peça uma chamada real por vez, com demo/prova e orçamento próprio; A/B ou comparação é
  experimento com orçamento separado, nunca gate de fase.

## Checklist

- [ ] O card declara cancelabilidade/recuperação provada (Ctrl-C/kill/abandon/timeout) sem run preso?
- [ ] O pacote de contexto que o provider vê é determinístico, sem path de máquina/segredo, com localização
      coerente e teto de bytes?
- [ ] Egress/provider/credencial, teto escrito de chamadas/tokens e política de saída foram aprovados pelo PM no
      mesmo passo?
- [ ] Preflight verde no SHA com prompt/exemplo reais pelo parser real?
- [ ] CI permanece em fake/stub loopback, sem rede nem chamada paga?
- [ ] Review HTTP e CLI agêntico estão separados; o card não mistura os caminhos?
- [ ] Se algum gate falta, pare e pergunte ao PM em vez de presumir ou improvisar?

## Anti-padrões

- Deixar prazo/urgência esvaziar o gate (ação sem prova, merge sem "pode", chamada paga sem teto).
- Misturar review HTTP e CLI agêntico no mesmo card ou recomendar chamada paga sem contexto determinístico/
  cancelabilidade/egress/teto/credencial.
- Rodar chamada real/modelo pago no CI ou gravar segredo/path de máquina em prompt, batch ou recibo.
