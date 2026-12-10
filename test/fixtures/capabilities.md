# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)

Compact cost-vs-capability guide for selecting models and delegating subtasks.

- **Price:** 3:1 blended paid API `$/1M` tokens `(3 * input + output) / 4`.
- **Index:** Derived Beta-IRT reporting scale `140 +/- 10` calibrated daily on the rolling 6-month active cohort (`+10` = 1 SD).
- **Tiers:** `S` top ~10% frontier (within 4 pts of scope ceiling), `A` 65-90%, `B` 30-65%, `C` bottom 30%; `*` marks thin/provisional evidence.

## 1. Cost-vs-Capability Ladders by Task

### Overall frontier (`global`)

Pooled capability across all independent benchmark suites.

- **Pareto ladder:** `meta/muse-ember-1.1` ($0.14, A* 145, max) -> `minimax/MiniMax-M4` ($1.38, A 148, default) -> `google/gemini-4-hydrogen` ($3, A 151, high) -> `google/gemini-4-neon` ($6, S 155, high) -> `anthropic/claude-fable-5-2` ($16, S 157, max)
- **Other S-tier:** `anthropic/claude-opus-5-5` ($8, S 153, high), `openai/gpt-6.2-astra` ($16, S 153, max)
- **Open weights:** `zhipuai/glm-5.3-flash` ($0.19, B 141, max, open), `moonshotai/kimi-k3.1-pro` ($4, A 148, max, open)

### Software engineering (`software_eng`)

Implementation, debugging, refactoring, multi-file repo maintenance

- **Pareto ladder:** `meta/muse-ember-1.1` ($0.14, A* 144, max) -> `minimax/MiniMax-M4` ($1.38, A* 148, default) -> `google/gemini-4-hydrogen` ($3, A 151, high) -> `anthropic/claude-sonnet-5-5` ($4, S 153, xhigh) -> `google/gemini-4-neon` ($6, S 155, high) -> `anthropic/claude-fable-5-2` ($16, S 159, max)
- **Other S-tier:** `anthropic/claude-opus-5-5` ($8, S 155, high), `openai/gpt-6.2-astra` ($16, S 154, max), `openai/gpt-6.2-sol` ($4, S 152, max)
- **Open weights:** `zhipuai/glm-5.3-flash` ($0.19, B 140, max, open), `moonshotai/kimi-k3.1-pro` ($4, A 149, max, open)

### Terminal ops (`terminal_ops`)

CLI debugging, build/test loops, sysadmin, DevOps, incident RCA

- **Pareto ladder:** `anthropic/claude-haiku-5-5` ($0.20, B 143, high) -> `openai/gpt-6.1-terra` ($2, A 148, max) -> `anthropic/claude-sonnet-5-5` ($4, S 152, xhigh) -> `anthropic/claude-fable-5-2` ($16, S 152, max)
- **Other S-tier:** `anthropic/claude-opus-5-5` ($8, S 152, high), `openai/gpt-6.2-astra` ($16, S 151, max)

### Architecture (`architecture`)

System design, specs, planning, multi-component tradeoffs

- **Pareto ladder:** `google/gemini-4-hydrogen` ($3, A 151, high) -> `anthropic/claude-opus-5-5` ($8, S 153, high) -> `anthropic/claude-fable-5-2` ($16, S 155, max)
- **Other S-tier:** `openai/gpt-6.2-astra` ($16, S 155, max), `google/gemini-4-neon` ($6, S 153, high)

### Fast bulk and triage (`fast_grunt`)

Cheap, low-latency triage, extraction, classification, and bulk subtasks (<= $0.30/1M with B+ overall floor).

- **Top picks:** `meta/muse-ember-1.1` ($0.14, overall A 145, max), `zhipuai/glm-5.3-flash` ($0.19, overall B 141, max), `minimax/MiniMax-M3.1-Flash` ($0.26, overall B 140, default)

## 3. Active Model Quick Reference

- `anthropic/claude-fable-5-2` | $16 | eff:max | overall:S(157) | sw:S term:S arch:S
- `google/gemini-4-neon` | $6 | eff:high | overall:S(155) | sw:S term:A* arch:S
- `anthropic/claude-opus-5-5` | $8 | eff:high | overall:S(153) | sw:S term:S arch:S
- `openai/gpt-6.2-astra` | $16 | eff:max (rec def=medium,arch=high,term=high) | overall:S(153) | sw:S term:S arch:S
  Medium captures nearly all of high/xhigh quality at much lower token spend; step up to high for architecture and tough shell tasks.
- `google/gemini-4-hydrogen` | $3 | eff:high | overall:A(151) | sw:A term:A* arch:A
- `anthropic/claude-sonnet-5-5` | $4 | eff:xhigh | overall:A(151) | sw:S term:S arch:A
- `openai/gpt-6.2-sol` | $4 | eff:max | overall:A(150) | sw:S term:A* arch:A
- `minimax/MiniMax-M4` | $1.38 | eff:default | overall:A(148) | sw:A* arch:A fg:A
- `moonshotai/kimi-k3.1-pro` | $4 | eff:max (rec def=max,term=max) | open | overall:A(148) | sw:A term:A* arch:A
- `openai/gpt-6.1-terra` | $2 | eff:max | overall:A(148) | sw:A term:A arch:A
- `zhipuai/glm-5.4` | $1.94 | eff:max (rec def=high,sw=max) | overall:A(146) | sw:A term:A* arch:A
- `meta/muse-ember-1.1` | $0.14 | eff:max | overall:A(145) | sw:A* fg:S
- `deepseek/deepseek-v4.1-flash-1017` | $0.26 | eff:max (rec def=high,arch=max) | open | overall:B(143) | sw:B term:B* arch:B
- `xai/grok-4.7` | $3 | eff:xhigh (rec def=medium,hor=high,sw=high) | overall:B(142) | sw:A term:B arch:B
- `zhipuai/glm-5.3-flash` | $0.19 | eff:max | open | overall:B(141) | sw:B term:B* arch:B fg:A
- `minimax/MiniMax-M3.1-Flash` | $0.26 | eff:default | open | overall:B(140) | sw:B arch:B fg:A
- `anthropic/claude-haiku-5-5` | $0.20 | eff:high | overall:B(140) | sw:B term:B arch:C
- `openai/gpt-6-luna` | $0.20 | eff:max | overall:C(138) | sw:B term:C arch:C fg:A
- `xiaomi/mimo-v2.5-pro` | $0.81 | eff:default | open | overall:C(137) | sw:C arch:B*
- `xiaomi/mimo-v2.6-flash` | $0.18 | eff:none | open | overall:C(137) | sw:B term:C* arch:B fg:S

## 4. Coverage Gaps and Full Data

- **Currently uncalibrated axes (awaiting >= 5 active models on independent suites):** `code_review`, `long_context`
