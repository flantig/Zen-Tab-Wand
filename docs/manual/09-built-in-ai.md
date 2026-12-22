---
title: "Built-in AI"
group: "AI sorting"
order: 80
summary: "Firefox's on-device model: what it can do, its limits and what it downloads."
---

Built-in AI uses Firefox's machine learning engine inside Zen. There is nothing else to install. Choose
**Built-in AI** under **AI Sorting**.

![The notice shown the first time you pick Built-in AI](images/warning-built-in.png "The first time | A one-time notice explains the resource cost.")

![AI Sorting with Built-in AI selected](images/ai-built-in.png)

## What to expect

- It adds tabs to existing groups only when the match is strong, and can create simple new groups named from site
  names or keywords.
- It does not offer Brainstorm, Thinking, the Zen edit dialog or keyword learning. Use
  [Ollama](10-install-ollama.md) for those.

## First use and large sets

- On first use it downloads the `Mozilla/smart-tab-embedding` and `Mozilla/smart-tab-topic` models from Hugging Face.
  It also turns on Zen's `browser.ml.enable` preference.
- Above 75 tabs it works in batches. Change the size under **Performance** (default 30). Smaller is gentler on your
  processor.
- Above 500 tabs it asks you to confirm before running.
