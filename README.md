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
| 执行 `/deepseek-off` 或关闭接管开关 | **立即中断**正在跑的会话，切回原模型并停止接管，直到 `/deepseek-on` 或重新打开开关 |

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
| `enabled` | `true` | 静态总开关；`false` 时只显示状态，从不接管 |
| `handoverEnabled` | `true` | 动态接管开关的初始值；运行时可从胶囊/面板/命令切换 |
| `allowPeak` | `false` | 峰时接管开关：`false` 时只在 DeepSeek 闲时接管；设为 `true` 后非闲时（峰时原价）也会自动接管。运行时可在面板/胶囊切换，状态同样存在 `switch` 键 |
| `targetModel` | `"deepseek/deepseek-flash"` | 接管时使用的模型（`provider/modelID`） |
| `integrationID` | `"deepseek"` | 读取凭据的 integration id |
| `pollMs` | `20000` | 轮询间隔（毫秒） |
| `balancePollMs` | `600000` | 余额刷新间隔（毫秒） |
| `balanceWarnCny` | `10` | 余额低于该值只做提醒，**不阻止接管** |
| `usagePollMs` | `120000` | 当日用量刷新间隔（毫秒） |
| `usdToCny` | `7.2` | 美元兑人民币汇率，仅用于把 OpenCode 记录的美元成本换算成元展示 |
| `usageDbFile` | `<数据目录>/opencode.db` | OpenCode 数据库路径；当日用量从这里读取，一般不需要改 |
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

## 接管开关

默认**开启**。开关可以在三个地方操作，效果完全一样：

- 输入框上方胶囊里的「接管：开 / 关」那一行，点一下切换；
- 侧栏面板顶部的「接管开关」按钮；
- 命令 `/deepseek-off` / `/deepseek-on`。

关闭后插件**完全不干预会话**：不切换模型、不发「继续」、不打断任务。如果关闭时正处在接管中，会先把正在跑的会话**中断**、切回原 MiniMax 模型、释放握手文件，然后交还给 watchdog——由于 MiniMax 此时仍然没额度，会话就回到「等待额度重置」的状态。

开关状态存在插件存储里（`switch` 键），因此重启、热加载、以及任意一个插件实例执行命令都能生效，不会因为主实例覆写而丢失。默认值见 `handoverEnabled`（缺省为开）。

### 峰时接管

默认关闭：只有在 DeepSeek **闲时（半价）** 才会自动接管。开启后，即使处于峰时（原价）也会接管，适合「宁可贵一点也别停活」的场景。

- 在侧栏面板的「峰时接管」按钮或胶囊里的「峰时接管」行切换；
- 记住的是 `switch` 键里的 `allowPeak` 字段，跨实例/热加载/重启生效；
- 开启时接管原因会显示「DeepSeek 峰时接管中（已开启峰时接管）」。

## 命令

- `/deepseek-status` — 查看当前状态（接管开关、闲时/峰时、接管会话、余额、watchdog 配合）
- `/deepseek-off` — 关闭接管：立即中断并切回原模型，之后不再干预会话
- `/deepseek-on` — 重新开启接管

## 界面

- **输入框上方胶囊**：显示闲时/峰时、DeepSeek 余额，行内还有「今日用量」；接管中显示 `⇄ 接管中 N`；关闭接管后显示 `🌙 接管已关`
- **侧栏「DeepSeek 闲时」面板**：接管开关、计费时段与下次切换、余额与预警、**今日 DeepSeek 用量**、MiniMax 暂停原因、接管会话明细（运行中/空闲、原模型、是否已续跑）

## 注意事项

- 接管期间长任务会在闲时结束、MiniMax 恢复、或你关闭接管开关时被立刻切回（按配置的「立即切换」语义），可能打断正在执行的回合。
- 关闭接管 = 立即中断在跑的接管会话 + 切回原模型，不是「静默暂停」。想让任务继续跑就别关。
- DeepSeek 余额只提醒不熔断：余额耗尽时请求会直接失败，插件不会替你阻止接管。
- **今日用量是 OpenCode 自己记的账**：DeepSeek 只提供余额接口，没有按模型/按天的用量接口。插件读取 OpenCode 每条 assistant 消息上记录的成本并求和，因此它统计的是「本机 OpenCode 用 DeepSeek 花了多少」，不含你在别处（网页版、其它工具）的消耗；换算成人民币只是按 `usdToCny` 估算。
- 本插件只负责「切模型 + 发继续」，不做任务队列；队列仍由 watchdog 管理。
- 如果 watchdog 没运行，本插件退化为「只显示闲时与余额」，不会接管。
