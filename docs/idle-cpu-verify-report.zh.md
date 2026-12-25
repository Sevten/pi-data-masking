# idle 恒流 CPU 实测验证报告（2026-12-25）

测量脚本与全部原始产物：`/tmp/idle-verify/`（measure.sh / prof5.mjs / analyze2.py / prof/*.cpuprofile / pty_*.txt）。目标仓工作树零改动。

## 方法

- 合成会话（v3 JSONL，工具结果洪泛构造）：sess-big / sess-big2 各 23MB（双胞胎），sess-small 1.1MB。
- A 组：`--agent-dir adirA`（settings 只装 pi-data-masking 0.10.1，屏幕出现 `pi-data-masking: 0 active / 0 configured`，确认扩展已加载）。
- B 组：`--agent-dir adirB`（packages=[]，无扩展；渲染输出字节数 ~9.9KB vs A 组 ~12.9KB，确认组别真实差异）。
- 启动经 `setsid script`（必须真 PTY，否则 pi TUI 直接退出——tmux 后台窗口同样不持 PTY，第一轮 tmux 方案全部失败的原因）。
- 判定：静置 10s `/proc/<pid>/stat` utime+stime 差分。两组命令行完全一致，仅 agent-dir 不同。

## 数字（idle CPU%，10s 差分，多次重复）

| 组 | big (23MB) | small (1.1MB) |
|---|---|---|
| A（含 masking） | 1.80 / 1.30 / 0.70 / 0.60 / 1.60 / 1.30 → 均值 ≈ 1.22 | 2.60 / 0.60 / 0.70 / 1.50 / 0.70 → 均值 ≈ 1.22 |
| B（无扩展） | 0.00 / 0.00 / 0.10 → 均值 ≈ 0.03 | 0.00 |

方差较大（0.6–2.8%），但方向一致：A 组恒非零（0.6–1.8%），B 组恒近零。大会话与小会话 A 组均值相同（≈1.2%），**未见 O(会话大小) 线性**。

## cpuprofile 热点

CPU-bigA（A 组，10s 采样，9146 样本）：99.0% (idle)、0.7% GC、0.2% (program)；inclusive 里仅 config-watcher statSync 等零星 <0.1% 项，无任何 TUI render / masking 函数热点。CPU-bigB：100% idle。前次遗留 profile（09:50 采样）：74.6% idle，其余为启动期一次性加载（jiti import、readdir、session 解析），非 idle 稳态路径。

## 结论

1. **masking 残余贡献：0.6–1.8% 单核（均值 ≈1.2%），且与会话大小无关**——大会话/小会话均值一致，说明是恒定开销（推测为扩展自身的定时器/事件轮询 tick），不是 O(会话) 渲染放大。
2. **idle 恒流 CPU ∝ 会话大小（~0.9%/MB）的主体不在 masking**：无扩展的 B 组在同 23MB 会话上 idle ≈0%，说明会话大小相关的恒流消耗只有在扩展叠加时才被观测放大，或主体属于此前归因的 pi 本体渲染 tick（其与扩展的交互放大需另测）。
3. profile 显示两组 idle 稳态均 99%+ (idle)，无热点函数——恒流消耗分散在极短 tick 中，采样粒度下不可见。

## 建议

- masking 侧可自查恒定 ~1.2% 的 tick 来源（扩展内 setInterval/轮询），有收敛空间但收益上限 ~1 个单核百分点。
- pi 本体侧「20Hz 渲染 tick × O(会话)」归因未在本轮直接复现（B 组为 0%），建议给 pi 上游报 issue 时附上「带扩展 A 组 vs 无扩展 B 组」对照数据与 cpuprofile，请上游用 devtools 连续采样确认渲染 tick 频率。
