# Product screenshots

## Desktop and web

Captured on December 3, 2026 from the shared Desktop and Web console UI at [Studio commit 41cb06b](https://github.com/EKKOLearnAI/ekko-studio/commit/41cb06b9a9bfba2c24aa986eca7c47c865c5f374). The source package version was 0.8.35. Each README uses its own interface language.

| View | English | 中文 |
| --- | --- | --- |
| Create a BOT, choose a character, and draft its first message | [BOT](./bot.png) | [新建 BOT](./bot-zh.png) |
| Select Ekko and draft a new conversation | [New chat](./new-chat.png) | [新建对话](./new-chat-zh.png) |
| Connect three agents' steps to prepare release notes | [Workflow](./workflow.png) | [工作流](./workflow-zh.png) |

To reproduce the desktop views, build the client and server from the same revision and run Studio on loopback with fresh Studio, Hermes, and workspace directories. Open the BOT, New Chat, and Workflow pages in a fresh browser context. The captures used Chrome, the light theme, a 1360 × 820 viewport, and a 1.5× scale. Each PNG is 2040 × 1230.

The two composers contain unsent example messages. The isolated profile had no model provider configured. The workflow is a saved example with Claude drafting an outline, Codex writing the notes, and Claude reviewing them behind an approval gate. All three nodes are idle.

## Mobile app

The mobile screenshots were captured on December 3, 2026, from Ekko Studio App 1.1.1 (build 180, source revision `1015c9a`). HBuilderX served the running mobile H5 preview at `localhost:5173`. The browser used a 393 × 852 CSS-pixel viewport at 2× density. Both READMEs use the same Chinese dark-theme captures, saved as 786 × 1704 WebP images.

| App screen | Repository image |
| --- | --- |
| Choose an Agent for a new conversation | [New chat](./app-new-chat.webp) |
| Choose a BOT character and draft its first message | [New BOT](./app-bot.webp) |
| Browse available plugins and installation options | [Plugin catalog](./app-plugins.webp) |
