---
title: "Install Ollama and a model"
group: "Ollama"
order: 90
summary: "Set up Ollama on Linux, Windows or macOS, pull a model and connect the wand."
---

[Ollama](https://ollama.com) runs language models on your own computer. Local models need no account or API key.
These steps follow Ollama's official documentation; check it if anything has changed.

## 1. Install Ollama

### Linux

Run Ollama's install script in a terminal:

```sh
curl -fsSL https://ollama.com/install.sh | sh
```

If you prefer to read a script before running it, open [the script](https://ollama.com/install.sh) first, or use the
manual steps in the [Linux guide](https://docs.ollama.com/linux). Then check that the service is running:

```sh
sudo systemctl status ollama
```

If it is not, start it with `sudo systemctl start ollama`.

### Windows

1. Check the requirements: Windows 10 22H2 or newer. GPU drivers are listed in the
   [Windows guide](https://docs.ollama.com/windows).
2. Download `OllamaSetup.exe` from [ollama.com/download](https://ollama.com/download) and run it. It does not need
   administrator rights.
3. Ollama runs in the background, and the `ollama` command works in PowerShell or Command Prompt.

### macOS

1. You need macOS Sonoma (14) or newer. Apple silicon can use the GPU; Intel Macs run on the CPU only.
2. Download Ollama from [ollama.com/download](https://ollama.com/download), open the `.dmg` and drag Ollama to
   **Applications**.
3. Start it. If it asks to create the `ollama` command line link, allow it.

See the [macOS guide](https://docs.ollama.com/macos).

## 2. Pull a model

The mod's default model is `qwen2.5:1.5b`, a 986 MB download:

```sh
ollama pull qwen2.5:1.5b
```

For Brainstorm or the Thinking options you need a model that can think, such as `qwen3.5:4b`:

```sh
ollama pull qwen3.5:4b
```

Ollama's library lists that download as about 3.3 to 4.0 GB. Check that it arrived with `ollama ls`. See
[LLM settings](11-llm-settings.md) to choose between them.

## 3. Connect the wand

1. In Zen Tab Wand settings, open **AI Sorting** and choose **Ollama**.
2. Read the one-time notice about memory use.

![The notice shown the first time you pick Ollama](images/warning-ollama.png)

3. Open **Connection & model**. The host is `http://localhost:11434`. Change **Ollama model** to the exact name you
   pulled, if it is not the default.
4. Click the wand. The first run takes longer while the model loads.

![Connection and model settings](images/connection-and-model.png)

## Check how it is running

After a run, `ollama ps` shows the loaded model, whether it is on the GPU or CPU, and its context length. To unload it,
run `ollama stop` followed by the model name.

## Ollama on another computer

Put that computer's address in **Ollama host**. Ollama only listens to its own computer unless you set `OLLAMA_HOST`
there; see the [Ollama FAQ](https://docs.ollama.com/faq). Your tab titles and addresses then travel over your network,
and Ollama itself adds no password, so only do this on a network you trust.
