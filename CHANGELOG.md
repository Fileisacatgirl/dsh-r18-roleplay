# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.0] - 2026-12-05

首个公开发布版本。

### Added

- **四层架构装配**：`harness:identity`（遮蔽）、`r18:delivery`、`r18:persona`、`r18:memory`、`r18:skills`
  五个带 order 的作用域段落，一次装配、互不覆盖。
- **游标法长期记忆**：`待摘要区 = [summarized_until + 1, 已结算轮 - W]`，长度 ≥ B 才触发。
  窗口内永远是原文，窗口外永远是摘要，无空洞、无重复。
- **两个模型侧工具**：`r18_memory_query`（四段检索：facts > threads > summaries > turns）、
  `r18_memory_commit`（结构化提交摘要 / facts / threads，同 key 覆盖并保留 history）。
- **`[[MEM:关键词]]` 控制信号**：模型写标记后停下，下一轮注入块顶部回填「检索结果（视为已发生）」，标记本身从句子里抹除。
- **`/r18` 命令**：`status` / `layers` / `facts` / `threads` / `summaries` / `persona` / `summarize` / `reset confirm`。
- **装配状态卡**：`conversation.composer.dock` 插槽，仅在模式内渲染，每 3 秒轮询回环只读路由 `GET /dsh-r18/state`。
- **装配诊断**：`$DSH_HOME/r18/diag.json`，用于确认 preset 未被判 `broken`。
- **一个 preset**：「可以干的鱼~❤」。

### Changed

- 技能目录不再写死绝对路径：`customSkillDirs` 改用 Loader 的 `!!js` 表达式，
  在装配时按 `$DSH_HOME`（未设置则回退 `~/.dsh`）求值出 `r18/skills`，
  任意机器/账号可直接使用，且与 DSH 自身的 home 解析语义一致（空白值按未设置处理）。
- `package.json` 转为可发布形态：补全 `author` / `repository` / `homepage` / `bugs` / `keywords` /
  `scripts`，移除 `private`，`files` 纳入 `test` 与 `LICENSE` / `CHANGELOG.md`。
- 文档中移除指向作者本机探针目录的路径引用。
- 移除「可以干的鱼 · 体征」变体 preset：它的体征引擎（`bio_state` / `bio_scene`）由另一个
  以 CC 协议发布的插件提供，不在本仓库内，留在包里只会引导模型调用不存在的工具。
  本包只发布自包含的「可以干的鱼~❤」一条 preset。

### Fixed

- 修复在非作者机器上技能层因绝对路径不存在而静默失效的问题。

### Tests

- `test/smoke.mjs`：44 项离线冒烟全绿（假 ctx 驱动真实模块，不碰 profile）。
- `test/soak.mjs`：60 轮灌水全绿——区段连续无空洞、游标不越界、注入块有上限、基线始终在末尾。
  实测摘要触发点 `1-15@turn25`、`16-30@turn40`、`31-45@turn55`，末轮注入块 711 字。

### Known issues

- 真实 GUI 卡片渲染（间距、主题）未经页面验证。
- 真实模型长对话下的破甲层衰减与摘要质量只有一次性探针，非统计结论。
