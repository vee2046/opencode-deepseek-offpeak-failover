# opencode-deepseek-offpeak-failover

给 [OpenCode](https://opencode.ai) 用的 **DeepSeek 闲时接管插件**，是 [`opencode-minimax-subscription-watchdog`](https://github.com/vee2046/opencode-minimax-subscription-watchdog) 的配套插件。

一句话：**MiniMax 额度用完被暂停时，如果此刻 DeepSeek 正好是闲时（半价），就把被停会话切到 DeepSeek 继续干；额度恢复或闲时结束再切回去。**

## 为什么需要它

MiniMax 订阅额度用完后，watchdog 会把任务停下来等窗口重置——通常要等好几个小时。而 DeepSeek 的闲时价格只有峰时的一半，闲着也是闲着：让 DeepSeek 接手，把活干完，等 MiniMax 恢复再交还。

## 工作方式

### 什么时候接管

以下条件**同时**满足时才会接管：

1. watchdog 报告 MiniMax 已暂停，且原因是 `threshold`（额度到阈值）或 `quota-error`（接口报额度不足）；
2. 当前处于 **DeepSeek 闲时**；
3. 能拿到 DeepSeek 凭据；
4. watchdog 的待续跑会话列表非空。

任一条件不满足就停在 `armed` 状态只观察，不动任何会话。

### 什么时候交还

| 触发 | 动作 |
|---|---|
| MiniMax 额度恢复 | 切回原模型，由 watchdog 续跑 |
| DeepSeek 闲时结束（进入峰时） | 切回原模型，但**不**发「继续」——MiniMax 仍然没额度，任务自然停住 |
| 任务干完 | 不切回，会话留在 DeepSeek 直到上面两种情况之一 |
| 执行 `/deepseek-off` | 立即切回并停止接管，直到 `/deepseek-on` |

按你的选择，切换是**立即执行**的：不会等当前回合跑完（代价是可能打断正在执行的回合，收益是立刻止损）。回切前会校验「当前模型仍是当初切过去的那个」，所以你手动改过模型的会话不会被覆盖。

### 两个插件怎么配合

OpenCode 的插件存储是**按插件命名空间隔离**的，两个插件互相读不到对方的 kv。所以它们通过 `~/.local/share/opencode/` 下的两个 JSON 文件握手（tmp + rename 原子写）：

| 文件 | 谁写 | 内容 |
|---|---|---|
| `quota-watchdog-status.json` | watchdog | 模式、暂停原因、被停会话 ID、续跑队列、心跳 |
| `deepseek-handover.json` | 本插件 | 是否接管、每个会话的原始模型、租约到期时间 |

核心规则是 **唯一驱动者**：一个会话在同一时刻只会被一个插件发「继续」。

- 额度暂停期间，驱动权归本插件（watchdog 看到握手文件里有这个会话就跳过）；
- 交还时本插件先切回模型、再释放握手文件，watchdog 下一轮就会接手续跑；
- 握手文件带 90 秒租约，本插件崩了会自动失效，watchdog 自动恢复原来的续跑逻辑，不会把会话永久卡住。

## DeepSeek 闲时规则

按官方 2026 年版价目表：

- **峰时**：周一至周五，北京时间 **09:00–12:00、14:00–18:00**，且排除中国法定节假日；
- **闲时**：其余全部时间（工作日其余时段、整个周末、整个法定节假日），价格是峰时的一半。

> 法定节假日无法从接口获取，需要你自己填 `holidayDates`。默认留空 = 节假日按普通工作日处理。这样误判的方向是「本该接管却没接管」（少花钱），而不是「峰时误判成闲时」（多花钱）。

## 安装

```bash
git clone <this repo> opencode-deepseek-offpeak-failover
cd opencode-deepseek-offpeak-failover
npm install
npm run build
```

在 `~/.config/opencode/opencode.jsonc` 的 `plugin` 数组里加一条：

```jsonc
{
  "plugin": [
    {
      "package": "/path/to/opencode-deepseek-offpeak-failover",
      "options": {
        "holidayDates": ["2026-10-01", "2026-10-02"]
      }
    }
  ]
}
```

保存后 OpenCode 会热加载。

## 配置项

| 选项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时只显示状态，从不接管 |
| `targetModel` | `"deepseek/deepseek-flash"` | 接管时使用的模型（`provider/modelID`） |
| `integrationID` | `"deepseek"` | 读取凭据的 integration id |
| `pollMs` | `20000` | 轮询间隔（毫秒） |
| `balancePollMs` | `600000` | 余额刷新间隔（毫秒） |
| `balanceWarnCny` | `10` | 余额低于该值只做提醒，**不阻止接管** |
| `resumeText` | 中文提示 | 接管后发给会话的「继续」文本 |
| `watchdogStaleMs` | `300000` | watchdog 状态文件超过该时长未更新则视为不可用 |
| `handoverLeaseMs` | `90000` | 握手租约，每轮刷新 |
| `peakWindows` | `09:00–12:00`、`14:00–18:00` | 峰时段（本地时间） |
| `holidayDates` | `[]` | 法定节假日 `YYYY-MM-DD`，全天按闲时 |
| `dryRun` | `false` | 只记录不真正切换，用于演练 |
| `companion.enabled` | `true` | 是否与 watchdog 配合 |
| `companion.autoInstall` | `false` | 检测不到 watchdog 时是否尝试写配置 |
| `companion.package` | — | watchdog 的本地路径 |
| `companion.pluginID` | `"quota-watchdog"` | watchdog 的插件 id |

### 关于自动安装

`companion.autoInstall` 能做到的是：校验本地插件目录存在 → 往 `opencode.jsonc` 的 `plugin` 数组里补一条（先备份，失败回滚）→ 提示重启后生效。

**插件无法热插进正在运行的进程**，所以「自动安装」不等于「立刻可用」。写配置失败时会保持不启用（fail-closed），并在面板上说明原因。

## 命令

- `/deepseek-status` — 查看当前状态（闲时/峰时、接管会话、余额、watchdog 配合）
- `/deepseek-off` — 关闭接管并立即切回原模型
- `/deepseek-on` — 恢复接管

## 界面

- **输入框上方胶囊**：显示闲时/峰时、DeepSeek 余额，接管中显示 `⇄ 接管中 N`
- **侧栏「DeepSeek 闲时」面板**：计费时段与下次切换、余额与预警、MiniMax 暂停原因、接管会话明细（运行中/空闲、原模型、是否已续跑）

## 注意事项

- 接管期间会长任务会在闲时结束时被立刻切回（按配置的「立即切换」语义），可能打断正在执行的回合。
- DeepSeek 余额只提醒不熔断：余额耗尽时请求会直接失败，插件不会替你阻止接管。
- 本插件只负责「切模型 + 发继续」，不做任务队列；队列仍由 watchdog 管理。
- 如果 watchdog 没运行，本插件退化为「只显示闲时与余额」，不会接管。
