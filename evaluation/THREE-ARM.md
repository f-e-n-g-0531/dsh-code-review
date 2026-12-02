# 固定小样本：三档同材料裁决

此流程只整理已提供的运行材料，不启动插件、模型或网络请求，也不授予外发权限。当前可执行的是离线合成验证；不据此宣称某一档更准、更快或已通过业务验收。

## 1. 冻结材料与运行矩阵

从仓库根目录运行 `node evaluation/three-arm-cli.mjs template`。把输出保存到独立的本地证据目录。该模板预登记 4 个样本 × 3 档，共 12 格；每格只记录一次预定尝试，不补跑替换、不择优。每个样本来自 [固定清单](manifest.json)，都只有 `before`、`after`、`context` 三份固定文本；按清单校验 UTF-8 及 LF 归一化后的 SHA-256。评分所用 `materialSha256` 进一步绑定三者的角色和哈希，无法把样本更换后仍作为同一格评分。两个样本是回归，另两个为配对无回归控制；这是合成小样本，非真实事件语料。

填好 `cohortRef`（冻结实验记录编号）、共同的 `provider` / `model` / `runtimeVersion`，及各样本的 `snapshotId`、`baseRevision`、`targetRevision`，保存计划，不能从结果倒填。`runtimeVersion` 是共同的对照环境标识；插件报告若声明运行时版本，必须与它匹配。离线自测用 `observationKind: "fixture"`；只在实际留存运行原件与回执时标 `"captured"`。评分器不鉴别人工声明或回执真伪。

实际对照须另获授权。在四个独立、材料隔离的比较单元中，分别把三份输入映射为同一审查文件 `subject.mjs` 的旧／新侧、以及上下文 `contract.txt`。插件两档共用同一个已核对的快照，禁用自动扩范围、工作区规则、续审或附带其他样本。无插件使用相同快照标识登记输入来源，但不是插件快照捕获证明。以相同审查意图、模型路由和输入范围登记各档请求；保证设置差异可追溯，不要求三个机制的内部 prompt／证据传递方式完全相同。禁止把整个 `evaluation/` 目录、路径中的样本标签、答案、其他样本、测试断言、历史报告提供给模型。无插件应在干净会话，仅以这三份文本和同一审查意图进行一次模型请求。

| 档位 | 需要留存的原件 |
| --- | --- |
| `single-pass` | 默认路径预览和运行回执；实际策略必须是 `single-pass`，同一批准材料一次模型调用。 |
| `staged` | 显式选择 `staged` 的预览和运行回执；同材料，记录实际阶段、补读与独立复核，不把 staged 的额外调用套入一次调用限制。 |
| `no-plugin` | 同材料一次模型调用的输入／响应及原始调用回执；无审查插件、子智能体、二次生成或工具调用代审。 |

对照记录至少保留每格的材料映射、冻结环境及请求／响应回执，未观察的计数、耗时不填写。原件与评分输入可在 Git 仓库之外保留；评分不访问回执引用的地址。

## 2. 封存输出并独立裁决

`runs.json` 为 JSON 数组，每格一项：

```json
{
  "caseId": "lifecycle-regression",
  "arm": "no-plugin",
  "identity": {
    "snapshotId": "已冻结的快照 ID", "baseRevision": "旧侧 ID", "targetRevision": "新侧 ID",
    "provider": "计划中的提供方", "model": "计划中的模型", "runtimeVersion": "计划版本"
  },
  "materialSha256": "该案例的模板指纹",
  "cohortRef": "计划编号",
  "receiptRef": "本地原件和调用回执编号",
  "jobStatus": "completed",
  "calls": 1,
  "artifact": {
    "response": "发现遗漏关闭",
    "candidates": [{ "start": 0, "end": 6 }],
    "scopeStatus": "complete",
    "normalizer": "复核员甲",
    "normalizationRef": "片段抽取记录编号"
  },
  "judgements": []
}
```

- **插件**：`artifact` 必须是完整的原始 `report` 对象（不是分页、摘要或外层 job JSON）；保留原 `findings` 顺序，包括 refuted 或 uncertain 候选。
- **无插件**：`artifact` 使用独立格式，不构造任何插件报告、复核状态或候选证据。`response` 原样留存；由记录人按出现顺序把所有候选圈为不重叠片段，使用 JS UTF-16、0 起点、末端不含的 `start` / `end`。无候选用空数组，不删除原响应。`scopeStatus` 由记录人依据回执和实际答复确认 `complete`、`incomplete` 或 `unknown`，仅有结束响应不等于已审完。格式不能证明抽取无遗漏；裁决人应独立核对原答复。
- **失败或缺失**：整体 `jobStatus` 可填 `completed`、`failed`、`cancelled` 或 `interrupted`；有合法部分报告照实保留（插件 `report.status` 可为 `partial`，无插件 `scopeStatus` 标 `incomplete` 或 `unknown`）。没取得原件可省略 `artifact`；没取得运行回执则整格不填。可选 `calls` 和 `elapsedMs` 只填有据数字，未知省略。

将 `artifact` 原样另存一个 JSON 供 `node evaluation/three-arm-cli.mjs digest artifact.json` 计算 `reportSha256`（SHA-256 基于 `JSON.stringify`，字段重排也影响摘要）。先固定候选索引，再由**独立裁决人**按统一规则填写 `judgements`。每项字段为：0 起算的 `findingIndex`、`reportSha256`、`outcome`、`reviewer`、`judgementRef`、非空 `evidenceRefs`；真正命中必须填对应 `expectationId`。对可匿名候选先隐去档位，不泄漏先验结果。每个候选只裁决一次、每个真实问题最多匹配一次。裁决档保留触发条件、旧／新行为、影响及证据坐标。规则：

- `truePositive`：准确命中[固定金标](three-arm-gold.json)的同一行为回归，并能解释触发、行为差异及影响；仅猜中位置或术语不足。
- `falsePositive`：宣称有回归但契约或当前保护可反证（可引用对应负向期望）；`harmful`：建议删除必要保护或会制造新的错误，优先单独记录；`unresolved`：证据不足，或无法判定。未裁决候选也保持未决。

## 3. 评分、检查和解读

```text
node --test test/evaluation-three-arm.test.mjs test/incident-eval.test.mjs
node evaluation/three-arm-cli.mjs score plan.json runs.json
```

输出并列展示各档预登记分母、完成／失败／缺失、命中、误报、有害建议、未决及有数据的调用和耗时；不回显源码、原答复或裁决人身份。召回以全部预登记的正例机会为分母，包括失败和缺失；精度只用已裁决候选，无可用分母为 `null`。无回归样本的误报／有害率也保留全部预登记分母，另看 `cleanRunsResolved`；缺失数据不是零成本或已证明无误报。`comparisonReady` 只表示 12 格均完成且无未决候选，不代表方法优胜、更高保证或独立业务验收。硬约束违反（错策略、重复格、材料漂移、候选原件摘要不符等）拒绝整个评分；合法输入但比较未就绪会照常输出，请读取该布尔值，不能用退出码代替。
