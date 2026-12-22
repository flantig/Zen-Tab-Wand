---
title: "LLM settings"
group: "Ollama"
order: 100
summary: "Choosing a model, Thinking, tab count and batch size, temperature and context length."
---

This page applies to the Ollama engine. Settings are under **AI Sorting**, **Connection & model**.

## Choosing a model

| Model | Thinking | Download size listed by Ollama |
|---|---|---|
| `qwen2.5:1.5b` (default) | No | [986 MB](https://ollama.com/library/qwen2.5/tags) |
| `qwen3.5:0.8b` | Yes | [1.2 to 1.3 GB](https://ollama.com/library/qwen3.5/tags) |
| `qwen3.5:2b` | Yes | [2.7 to 3.1 GB](https://ollama.com/library/qwen3.5/tags) |
| `qwen3.5:4b` | Yes | [3.3 to 4.0 GB](https://ollama.com/library/qwen3.5/tags) |

Download size is not the memory needed: running a model takes more, and more again with a longer context. Larger
models need more memory and time, so pick one that fits your computer. Of these, only
`qwen3.5:4b` has been tried for Thinking with this mod.

## Thinking-capable models

Brainstorm and the Custom Thinking options need a model that can think. Ollama marks such models in its
[library](https://ollama.com/search?c=thinking). When you select Brainstorm or a Thinking option, the mod asks your
Ollama about the chosen model and shows the result. The default `qwen2.5:1.5b` cannot think. Ordinary sorting keeps
Thinking off.

## Speed and tab count

More tabs take longer, and speed depends on your hardware and model. Tabs are sent in batches, one request at a time.
**Ollama: tabs at a time** is 50 by default; Brainstorm never uses more than 50. A smaller batch makes each request
lighter but means more of them, and each request sees fewer tabs together. A streamed request is stopped after 10
minutes.

**Ollama: group names to reuse** is 60 by default (10 to 500). It sets how many earlier group names each batch is told
about for Brainstorm runs above 250 tabs and for Custom with Shared group names.

**Keep the model loaded** (on by default) loads the model when Zen starts and keeps it for 30 minutes after each
use. It uses memory the whole time. Turn it off to let Ollama unload the model on its usual schedule.

## Temperature

Temperature controls how random the model's answers are. The mod has no temperature setting; Thinking requests use
the temperature your Ollama model is set to.

**Do not set a Thinking model's temperature to 0.** The model can loop until its context is full and never answer.
Qwen lists its recommended sampling values on the
[Qwen3.5-4B model card](https://huggingface.co/Qwen/Qwen3.5-4B). For general Thinking tasks it uses temperature 1.0.

### If your model is set to 0

See its settings with `ollama show --modelfile qwen3.5:4b`. To make a copy with another temperature, save these two
lines in a file named `Modelfile`:

```
FROM qwen3.5:4b
PARAMETER temperature 1
```

Then run `ollama create qwen3.5-wand -f Modelfile` and enter `qwen3.5-wand` as the **Ollama model**. See the
[Modelfile reference](https://docs.ollama.com/modelfile).

## Context length

The context is how much text the model can hold at once, including its thinking. The mod does not set it, so
Ollama's setting applies. Ollama's [default depends on GPU memory](https://docs.ollama.com/context-length):

| GPU memory | Default context |
|---|---|
| Under 24 GiB | 4k |
| 24 to 48 GiB | 32k |
| 48 GiB or more | 256k |

A 4k context is small for long lists of tabs or for Thinking. To raise it, use the slider in the Ollama app, or set
`OLLAMA_CONTEXT_LENGTH` for the Ollama server. A longer context needs more memory.
The Qwen model card advises at least 128K to keep its thinking ability. If
you run short of memory, lower the context or the batch size.
