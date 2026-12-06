# dsh-r18-roleplay

> **R18 角色扮演会话模式** —— 把《系统提示词 · 四层架构设计稿》装配成一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）会话模式。
>
> **破甲 / 人设 / 记忆 / 技能** 四层静态块一次装配，**记忆注入 + 基线三行** 每轮动态回插，长期记忆走游标法（L1 原文 / L2 摘要 / L3 facts + threads）。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%E2%89%A50.2.0-4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[![Tests](https://img.shields.io/badge/tests-44%20passed%20%2B%2060--turn%20soak-brightgreen)](test/)

> [!WARNING]
> **本项目是成人向（R18）内容相关的提示词工程与记忆机制实现。**
> 它本身**不包含任何成人文本**，只提供装配框架、记忆存储与工具；具体内容由你填入的 `persona.md` 与模型生成。
> 请确认你已达到所在地的法定成年年龄，并自行承担使用责任。**禁止用于未成年人相关场景。**

---

## 这是什么

DSH 的模式列表里会多出一条 **「可以干的鱼~❤」**（副标题：*#本模式为r18聊天模式,可能带有成人内容,使用时需谨慎*）。

它是一条**独立 preset**，不覆盖 `standard` / `ptc` / `minimal` / `cordis`，也不碰任何既有模式。四层提示词与两个记忆工具**只在这个模式的会话里存在**——引擎挂在 preset 作用域内，而不是全局，所以不需要在运行时比对 `agentPreset` 做门禁。

## 装了什么

| 行 | 位置 | 作用 |
| --- | --- | --- |
| `r18-roleplay-host` | profile（`cordis.patch.yml`） | 卡片只读路由 `GET /dsh-r18/state`、`$DSH_HOME/r18/diag.json` 装配诊断 |
| `preset-r18-roleplay` | profile（`presets/r18-roleplay.patch.yml`） | 模式本身：遮蔽部署级人设 + 挂引擎 + 压缩组 |
| `r18-engine` | 上面那条 preset 内 | 四层段落、每轮注入、`r18_memory_query` / `r18_memory_commit`、`/r18` 命令 |
| `r18-roleplay-card` | Client | 合成器上方的装配状态卡（只在模式下出现） |

## 安装

### 方式一：本地目录（推荐）

```bash
git clone https://github.com/Fileisacatgirl/dsh-r18-roleplay.git
```

然后在 DSH 里用 `plugin_manager` 安装：

```
action:  install_bundle
target:  <本仓库的绝对路径>
```

装完**重启 DSH**，新建会话时选「可以干的鱼~❤」。

### 方式二：npm

```bash
npm i dsh-r18-roleplay
```

再以 `install_bundle` + `target: dsh-r18-roleplay` 安装。

### 首次使用

1. 新建一个本模式的会话；
2. 引擎首次运行会把人设模板铺到 `$DSH_HOME/r18/persona.md`（**不覆盖**已有文件）；
3. 填好 `persona.md` / 或右键配置里用内联 `persona`；
4. **再新建**一个本模式的会话——静态块在会话装配时定型，填之前建的会话读不到新内容。

> `package.json` 改过要 `remove_bundle` → `install_bundle`；只改 `lib/`、patch、`client.js` 重启即可。
> Host 侧 JS 不随 HMR 热替换；DSH 会话在第一次发言时锁死 preset 装配，改完要**重建会话**。

## 用法

- 直接聊。人设没填之前，模型只按交付规范做事，不虚构人物。
- `/r18` —— 看游标、轮次、记忆条数。
- `/r18 facts|threads|summaries|persona|layers|summarize|reset confirm`
- 模型侧：需要回忆时调 `r18_memory_query(关键词)`，或只输出 `[[MEM:关键词]]` 停下；
  注入块出现「记忆维护」时，本轮答完 `r18_memory_commit` 提交一次。
- 卡片显示：轮次、游标、摘要/事实/线索条数、待摘要区进度（`1—15（15/15）· 已达标`）。

## 配置

都在 preset 的 `r18-engine` 行和全局的 `r18-roleplay-host` 行里，改完重启。

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `personaMode` | `file` | `file` 读 `personaFile`；`external` 人物由运行环境注入（如 QQ 角色卡）；`off` 不注册人设段 |
| `personaFile` | `$DSH_HOME/r18/persona.md` | 人设层文件 |
| `persona` | 空 | 内联人设，非空时优先于文件 |
| `personaSeed` | `true` | 首次运行铺模板（不覆盖已有文件） |
| `window` / `batch` | `10` / `15` | 游标法：滚动窗口 W、摘要周期 B |
| `rawMaxChars` | `4500` | 注入块里「近期原文」的字符预算，从最旧的开始丢 |
| `injectOnStep` | `1` | 只在该 turn 的第一个 step 注入；`0` = 关闭 |
| `injectPosition` | `before-last-user` | 注入块插在当前输入**之前** |
| `baseline` | `true` | 每轮回插基线三行 |
| `shadowHarnessIdentity` | `true` | 遮蔽全局 `harness:identity`（"You are an AI agent…"） |
| `skills` | `[]` | 技能槽；空数组 = 零文本 |
| `sessionMode` | `["r18-roleplay","qq-chat-v2-r18"]` | 只用于卡片/诊断判断"算不算本模式" |

### 数据落在哪

全部在 `$DSH_HOME`（默认 `~/.dsh`）下，不写死任何机器路径：

```
$DSH_HOME/r18/
├── persona.md               # 人设层
├── diag.json                # 装配诊断，broken 必须为 null
├── skills/                  # 技能槽（可选，白名单挂载）
└── memory/<sessionId>.json  # 一个会话一份长期记忆
```

## 记忆是怎么工作的

**游标法**，不是"每 B 轮绝对触发一次"。

```
待摘要区 = [summarized_until + 1, 已结算轮 - W]，长度 ≥ B 才触发
```

- 只对**已经滚出窗口**的内容做摘要 → 窗口内永远是原文，窗口外永远是摘要，无空洞无重复；
- 首次触发在第 25 轮（覆盖 1–15），之后每次覆盖 15 轮，周期稳定；
- 长度不足 B 不触发，避免碎片摘要。

摘要**由模型通过 `r18_memory_commit` 工具提交**，不由脚本生成——正文在回答流里、摘要在工具参数里，两者风格互不污染。

数据结构（L3）：

```jsonc
{
  "meta": { "summarized_until": 15, "lastTurn": 26, "maintenance": { "from": 16, "to": 30 } },
  "turns":     [{ "i": 1, "role": "user|assistant", "text": "...", "ts": "..." }],
  "summaries": [{ "id": "S001", "range": [1, 15], "tags": [], "text": "事件陈述" }],
  "facts":     [{ "id": "F001", "key": "tone", "value": "短句", "confidence": 0.9 }],
  "threads":   [{ "id": "T001", "title": "...", "status": "open", "since_turn": 3 }]
}
```

## 已知限制

1. **上下文本身还是会长。** 记忆层管"事件别丢"，压缩（`compaction-basic`）管"上下文别爆"，粒度不同、不能互相替代。
2. **人设层在会话装配时定型。** 改了 `persona.md` 要新建会话才生效。
3. **preset 子插件 config 不合法 → 整条 preset 静默消失**（DSH 的行为，不报错）。诊断看 `$DSH_HOME/r18/diag.json` 里目标 preset 的 `broken`，必须为 `null`。
4. **记忆文件不设轮数上限之外的保护。** `turns` 超过 4000 条会从头裁；摘要/事实/线索不裁。
5. **没有跨会话记忆。** 每个会话一份文件，天然隔离。
6. **技能层需要人填。** 引擎只负责渲染六字段单元与红线，不预置任何技能。
7. **真实 GUI 渲染未验证。** 卡片的间距/主题从没在页面上看过。

## 开发

```bash
node test/smoke.mjs   # 44 项离线冒烟（假 ctx 驱动真实模块，不碰 profile）
node test/soak.mjs    # 60 轮灌水，验证区段连续/游标不越界/注入块有上限
```

验证状态与实现取舍见 [docs/DETAIL.md](docs/DETAIL.md)。

## 兼容性

- DSH `0.2.x`（`@deepseek-ai/dsh-*` peer 版本 `0.2.2-rc.5` 实测通过）
- 平台：Windows / macOS / Linux（Host 侧只用 Node 标准库 + `node:path`）
- Client 侧走 `window.__ModuleLoader__` + `conversation.composer.dock` 插槽

## 许可

[MIT](LICENSE) © 2026 File (Fileisacatgirl)

## 免责声明

本项目**仅供学习与研究** DSH 插件架构、Agent 提示词分层与长上下文记忆机制之用。
使用者应对自己输入的提示词、生成的内容以及由此产生的一切后果**自行负责**。
作者不对任何滥用行为、内容合规问题或法律风险承担责任。
