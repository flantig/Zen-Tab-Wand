---
title: "Privacy"
group: "Settings and data"
order: 130
summary: "What is stored, what the AI sees, and what leaves your computer."
---

## Stored on your computer

Rules, Skip Domains, colors and custom icons are stored in your Zen preferences. Exported backups are ordinary files
in your Downloads folder, and they list the sites in your rules, so check one before sharing it.

## Rules only (AI off)

Sorting happens inside the browser and contacts no service.

## Built-in AI

It runs on your computer. Its two models are downloaded from Hugging Face on first use.

## Ollama

The mod sends requests to the **Ollama host** you set, `http://localhost:11434` by default. A request can include tab
titles, site names, short page details and your group names with example matches.

- If you set the Ollama host to another machine, your tab titles and page descriptions are sent there, along with the
  rest of the request.
- If you choose one of Ollama's cloud models, Ollama's service processes the data. See the
  [Ollama FAQ](https://docs.ollama.com/faq), which also explains how to turn cloud features off.

## Page details

The mod may use page details (type, site name, title and description) that your browser already has, from open tabs
and history. It does not contact the websites for this or wake unloaded tabs.

## Links you click

The **Support** button and guide links open web pages only when you click them. The browser console log contains tab
titles and addresses, so remove anything private before you share it.
