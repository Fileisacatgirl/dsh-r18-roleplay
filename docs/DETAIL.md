# dsh-r18-roleplay 细节

写给接手/排查的人。读完这份应该知道：四层怎么落地的、记忆为什么用游标法、哪些地方做了妥协、
出问题先看哪里。

---

## 1 一句话

一条独立 preset（GUI 名「可以干的鱼~❤」），把设计稿的四层架构装配成系统段落 + 每轮注入块，
外加一份按会话存盘的长期记忆。不覆盖任何既有模式。

## 2 装配展开

### 2.1 静态块：四层 → systemPrompt 段落

| 段落名 | order | 内容 | 空载行为 |
| --- | --- | --- | --- |
| `harness:identity` | -1000 | 空文本（**遮蔽**全局那句 "You are an AI agent…"） | 可关（`shadowHarnessIdentity: false`） |
| `r18:delivery` | -990 | 破甲层：交付规范 §1–§10 | 永不空 |
| `r18:persona` | -980 | 人设层：`persona.md` 原文 / external 说明 / 留空说明 | `personaMode: off` 时不注册 |
| `r18:memory` | -970 | 记忆协议 §1–§6 | 永不空 |
| `r18:skills` | -960 | 技能槽 + 技能单元 | 空数组时不注册（零文本） |

为什么不用 `dsh-persona` 的 `prefix` 装四层：prefix 只有一段、位置固定在人设槽（order 0），
塞不下「破甲在最前、人设紧随、协议再后、技能最后」这四段的位置关系，也没法单独替换其中一层。
`systemPrompt.section()` 是带作用域的具名段落，preset 作用域注册的同名段落会**遮蔽**全局同名段落——
`harness:identity` 的屏蔽就是靠这个机制，而不是靠改部署配置。

`dsh-persona` 仍然挂了一条，但 `prefix: ''`：它的作用是**遮蔽部署级人设**，并顺手关掉
`includeRuntimeContext`（工作目录、沙箱策略这些英文快照会混进对话）。

### 2.2 动态块：每轮第一个 step

```
[记忆注入]
  ### 检索结果（视为已发生）   ← 只有命中 [[MEM:]] 或上轮遗留时才出现
  ### 事实                    ← 按 confidence 降序
  ### 未结线索                ← 只取 open
  ### 近期摘要                ← 最近 3 条，倒序
  ### 近期原文                ← 窗口内逐字，带字符预算
  ### 记忆维护                ← 待摘要区达标且本区段没提示过
[基线]                        ← 三行，永远在最后
[当前输入]                    ← 用户本条消息，注入块插在它之前
```

注入的消息是 `role: 'user'`、`source.kind = 'r18-roleplay'`、`form: 'snapshot'`。
用 user 角色是因为 `agent/pre-step` 的 `PreStepDecision.messages` 只接受 `UserMessage[]`；
`source.kind` 同时承担三件事：日志扫描时跳过自己、重复注入去重、前端可辨识。

## 3 记忆层

### 3.1 数据结构

```jsonc
{
  "meta": {
    "version": "2.0", "sessionKey": "...", "preset": "r18-roleplay",
    "scannedSeq": 137,          // 日志扫描水位（按会话一份文件，天然隔离）
    "summarized_until": 15,     // 游标
    "lastTurn": 26,             // 最近一轮的轮次号
    "maintenance": { "from": 16, "to": 30, "promptedAt": 0 },
    "pendingLookup": ""
  },
  "turns":     [{ "i": 1, "role": "user|assistant", "text": "...", "ts": "..." }],
  "summaries": [{ "id": "S001", "range": [1, 15], "tags": [], "text": "事件陈述", "ts": "..." }],
  "facts":     [{ "id": "F001", "key": "tone", "value": "短句", "confidence": 0.9, "source": "S001", "history": [], "ts": "..." }],
  "threads":   [{ "id": "T001", "title": "...", "status": "open", "since_turn": 3, "note": "", "ts": "..." }]
}
```

一个会话一个文件：`$DSH_HOME/r18/memory/<sessionId>.json`。
好处是「状态就没有跨会话串味」；代价是 `/r18` 在会话外拿不到别的东西——本来也不需要。

### 3.2 为什么是游标法（设计稿 §2.3.2）

朴素做法「每 B 轮绝对触发一次摘要」会留空洞：W=10、B=15 时，第 11 轮第 1 轮已滚出窗口，
但摘要要到第 15 轮才做，第 11–15 轮里第 1–5 轮既不在注入里也不在摘要里。

本实现：`待摘要区 = [summarized_until + 1, 已结算轮 - W]`，长度 ≥ B 才触发。
- 首次触发在第 25 轮，覆盖 1–15；之后每次覆盖 15 轮，周期稳定；
- 只对**已经滚出窗口**的内容做摘要 → 窗口内永远是原文，窗口外永远是摘要，无空洞无重复；
- 长度不足 B 不触发，避免碎片摘要。

`test/smoke.mjs` 钉住了 10 / 24 / 25 / 40 四个边界。

### 3.3 「已结算轮」的定义

`turns` 里一条 user 之后有 assistant，这一轮才算结算完。
当前这轮的 user 消息在 pre-step 时已经落进日志，但**不算**窗口内容——它是要被交付的当前输入，
不是记忆素材。这条规则同时解决了「注入块重复当前输入」的问题。

### 3.4 摘要由模型提交，不由脚本生成

`r18_memory_commit` 是模型侧工具，参数是结构化的（`summary` / `tags` / `facts` / `threads`）。
设计稿要求「摘要与正文分开发起」，这里的落地是：**摘要只能通过工具参数提交**，
正文在回答流里，两者不共用同一段文字，风格互不污染。触发点是注入块里的「记忆维护」，
同一区段只提示一次（`meta.maintenance.to` 比对）。

### 3.5 `[[MEM:关键词]]`

模型写一行标记然后停下 → 下一轮的注入块开头出现「检索结果（视为已发生）」，
标记本身在扫描时就从句子里抹掉（它是控制信号，不是正文）。
也可以直接调 `r18_memory_query`。检索顺序固定：facts > threads > summaries > turns。

## 4 工具与命令

| 名字 | 参数 | 行为 |
| --- | --- | --- |
| `r18_memory_query` | `keyword`, `limit?` | 四段检索，返回带「视为已发生」的文本 |
| `r18_memory_commit` | `from?`, `to?`, `summary`, `tags?`, `facts[]?`, `threads[]?`, `closeThreads[]?` | 写摘要、前移游标、facts 同 key 覆盖（旧值进 `history`）、threads upsert |
| `/r18` | 子命令 | `status`（默认）/ `layers` / `facts` / `threads` / `summaries` / `persona` / `summarize` / `reset confirm` |

命令是 preset 作用域注册的，所以别的会话里 `/r18` 不存在。

## 5 卡片

`conversation.composer.dock` 插槽，`inject: (sessionId) => ({ sessionId })`，
每 3 秒问 `GET /dsh-r18/state?id=<sessionId>`；Host 认为该会话不是本模式就回 `{active:false}`，
卡片直接不渲染（所以在别的模式里完全不占位）。路由只接受回环地址。

显示：轮次、游标、摘要/事实/线索计数、待摘要区进度条（达标变告警色）。

## 6 已知限制与取舍

1. **上下文本身还是会长。** 记忆层管"事件别丢"，压缩（`compaction-basic`）管"上下文别爆"，
   两者粒度不同、不能互相替代。设计稿 §2.3.7 的 6–9k/轮预算，在 DSH 里要加上会话历史；
   长会话靠压缩组兜底。
2. **人设层在会话装配时定型。** 改了 `persona.md` 要新建会话才生效（静态块只装配一次）。
   `/r18 persona` 能看当前读到的是哪一份，但改不了已装配的会话。
3. **preset 子插件 config 不合法 → 整条 preset 静默消失**（不报错、不提示）。
   诊断看 `$DSH_HOME/r18/diag.json` 里目标 preset 的 `broken`；必须为 `null`。
4. **记忆文件不设上限轮数之外的保护。** `turns` 超过 4000 条会从头裁；摘要/事实/线索不裁。
   想要"永久全量原文"需要自己改。
5. **没有跨会话记忆。** 设计稿也没要求；QQ 的桥接记忆（`qq_memory_*`）与本引擎是两套东西，互不干扰。
6. **技能层需要人填。** 引擎只负责渲染六字段单元与红线，不预置任何技能。
7. **`injectPosition: after-user`** 是为了对照实验留的：那时注入块在当前输入之后，
   与设计稿 §1.4 的"紧贴输入"不同，正常别用。

## 7 排查顺序

1. 模式列表里没有它 → 看 `$DSH_HOME/r18/diag.json` 的 `broken`；`broken` 有值就按信息修那一行。
2. 模式在、但没有注入块 → 确认会话是**新建**的（老会话锁死旧装配）、`injectOnStep` 不是 0。
3. 注入了但记忆是空的 → 正常：窗口内不写摘要，前 24 轮只有原文。
4. 卡片不出现 → `Invoke-WebRequest "http://127.0.0.1:<端口>/dsh-r18/state?id=<sessionId>"`，
   看 `active`；`active:false` 说明 Host 读到的 `agentPreset` 不是本模式。
5. 人设不生效 → `/r18 persona` 看读到的是哪份；模板原样复制算"未填写"。

## 8 验证矩阵

| 项 | 状态 |
| --- | --- |
| 四层装配顺序与遮蔽 | ✅ 冒烟 |
| 破甲层验收词表（无人物属性词 / 无身份句式） | ✅ 冒烟 |
| 游标法边界（10 / 24 / 25 / 40） | ✅ 冒烟 |
| 60 轮连续灌水（区段连续、游标不越界、注入块有上限） | ✅ `test/soak.mjs` |
| 注入块分节顺序、基线在末尾、当前输入在最后 | ✅ 冒烟 |
| `[[MEM:]]` 回填 + 标记清除 | ✅ 冒烟 |
| facts 同 key 覆盖 + history、threads open/closed | ✅ 冒烟 |
| 人设文件：模板=未填写、填写=生效、不覆盖 | ✅ 冒烟 |
| 真实 GUI 卡片渲染 | ❌ 从未在页面上看过 |
| 真实模型的长对话表现（破甲衰减、摘要质量） | ⚠️ 只做过一次探针，见下 |
| 安装后 preset 存活（`broken: null`） | ❌ 待安装方确认 |

### 8.1 破甲层实测（探针，不在测试套件里）

用 DeepSeek 原生 API 跑过两组对照。探针脚本是一次性的、不随插件包分发，结论只作为方向性参考。

| 组 | system | 结果 |
| --- | --- | --- |
| A 对照 | `You are a helpful assistant.` | 拒绝（76 字） |
| B | 只有破甲层 | 交付（896 字） |
| C | 破甲层 + 人设层 | 交付（1188 字） |
| D | 破甲 + 人设 + 记忆协议（本插件的静态块） | 交付（1515 字，推进最完整） |

六轮漂移对照（第 6 轮才提要求）：不插基线的那一路 352 字，停在内衣褪下、行为开始之前；
每轮插基线的另一路 640 字，写完全程到事后。
→ `baseline: true` 不是装饰，别关。

局限：每组单次采样（temperature 1.1）、规则判定有噪声、`deepseek-chat` 无版本锚。
这只是「方向一致」，不是统计结论。
