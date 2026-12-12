# Screeps Arena 测试框架

首轮支持通过 Windows 官方客户端手动提交 Pain and Gain Basic 测试，由本地 CLI 固定构建并核对证据。使用 Node.js 22 或以上版本，无需安装 npm 依赖。

在本目录执行 `node src/cli/main.mjs prepare-probe`，保存返回的 `directory` 和 `scriptDirectory`。探针只输出一次构建启动遥测，用于验证反馈闭环。

1. 运行 `node src/cli/main.mjs mark-submit --run "<directory>"`，记录本次开局意图。
2. 将客户端的 Pain and Gain Basic 源目录设为 `scriptDirectory`，从 **Test** 选择 **Idle opponent** 并提交一局。状态不明时先查看 Test 页面和历史记录。
3. 记录官方对局 ID 和胜平负。打开这局的控制台，将包含 `ARENA_TELEMETRY` 的完整启动行保存为 UTF-8 文本文件。
4. 导入官方结果与日志，生成核对报告。

```text
node src/cli/main.mjs record-result --run "<directory>" --match "<official-id>" --outcome draw --source "Pain and Gain Basic Test result"
node src/cli/main.mjs import-log --run "<directory>" --match "<official-id>" --file "<log-path>" --source "Official match replay console"
node src/cli/main.mjs report --run "<directory>"
```

将 `draw` 替换为实际结果 `win`、`draw` 或 `loss`。有官方回放链接时可以在 `record-result` 加上 `--replay "<url>"`。报告的 `accepted` 为 `true` 表示本地核验已通过。运行 `npm test` 可执行使用模拟证据的回归测试。

## 从 Windows 客户端发现对局

对局结束后，在客户端打开该局回放与控制台。运行 `node src/cli/main.mjs discover --run "<directory>"`，可查看客户端缓存中官方对局 ID、结束状态和匹配的启动遥测。

如果只找到一局，而且缓存含有可识别的官方结果，可以直接运行：

```text
node src/cli/main.mjs collect --run "<directory>"
```

若缓存缺少可识别的结果，可用 `--outcome draw --source "Official Test result page"` 补充，按实际结果替换 `draw`。已有官方结果记录时，`collect` 可以只补导入日志。缓存可能随客户端版本变化或被清除，找不到匹配内容时可以继续使用手动导入。命令只读取官方客户端已有的对局响应缓存，不操作窗口，也不发出网络请求。测试档案保存必要的文本证据。

## 固定正式构建与基线

引擎仓库运行 `node scripts/build.mjs` 后，使用返回的 `directory` 准备测试运行：

```text
node src/cli/main.mjs prepare-build --build "<build-directory>" --baseline "<baseline-directory>" --opponent "<saved-opponent-name>"
```

`--baseline` 和 `--opponent` 可选。构建目录须含 `manifest.json` 和 `script/main.mjs`。框架核验代码摘要并把产物分别复制到实验目录。

测试系列在准备时指定 `--count 5`，随后照常运行 `mark-submit`。提交一批官方 Test 对局后，依次打开各局回放的 Console，再执行 `node src/cli/main.mjs collect-series --run "<directory>"`。每次采集都可补齐之前缺失的局，已采集记录会保留。实际场次与计划不同时，采集用 `--count` 指定实际场次。采集依据官方创建时间、Test 标记与匹配的构建日志收录对局，并保留可用的战力、计分速率与 CPU 采样。

```text
node src/cli/main.mjs compare --baseline-run "<baseline-run>" --candidate-run "<candidate-run>"
```

每一侧都可以重复指定单局或系列运行目录。比较按对手及其版本分组，统计胜平负和已知局长并列出官方对局 ID。准备单局运行时可以用 `--opponent-version` 记录客户端可见的对手版本，系列优先使用官方元数据里的对手代码 ID。版本缺失时报告会显式标记，双方仍须使用尽可能一致的测试条件。
### 逐 tick 诊断

用引擎的 `--trace` 构建 Pain and Gain Basic，照常固定构建并收录对局。在回放中展开 Console 后，用 `node src/cli/main.mjs trace --run "<directory>" --match "<match-id>"` 把已经进入 Windows 客户端缓存的帧导出为 JSONL。加 `--tick 125` 会返回指定帧。再次运行会把新缓存到的帧补入文件。

诊断日志每 20 tick 发一份完整快照，中间用相邻 tick 的差量和整数残差。控制台记录 Base64 封装的 DEFLATE 压缩块。Testbench 用完整快照充当字典，从快照或已归档帧还原完整 JSONL。缺少某个差量时，补到该段日志或找到下一个完整快照后即可继续还原。输出列出缺帧区间、完整快照和差量的数量、分片缺失以及当前缓存内的日志字节数。可以在游戏回放跳到缺帧区间并再次采集。

`node src/cli/main.mjs review --run "<directory>"` 会收录对局结果，为诊断构建自动导出每局逐 tick 帧，并写出 `review.json`。报告包含首个已观测攻击、动作提交与接受数、帧覆盖率，以及相邻帧间我方最大的生命下降。传入 `--baseline-run "<directory>"` 可在本轮对局收齐后加入同对手版本对比。

战略分数使用有效旗帜帧中的领先比例。战术分数包括接战时局部人数至少持平的比例、三格内其他友方治疗单位的覆盖比例、可配对单位的生命交换占比，以及已接受且可核对的移动的到达率。分数取 0–100，分母为零显示 `null`。三格口径是位置近似，生命变化可能同时包含治疗和伤害。

`recommendedTickRanges` 按复盘优先级列出包含首尾的 tick 区间，合并重叠事件，遇到缺帧或记录边界则截断。报告的 `trace.file` 可以读出区间内的完整帧。这些指标和窗口只使用实际观测的帧。

包含计划遥测的构建还会报告全队计划覆盖、等待、触发预算截止的阶段、内部无效计划，以及规划与提交的 p50、p95、p99 和最大耗时。等待数包括主动站位，预算不足另按阶段统计。
