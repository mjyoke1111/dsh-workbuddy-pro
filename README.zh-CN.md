<p align="center">
  <img src="docs/assets/banner.png" alt="DSH WorkBuddy Pro" width="100%">
</p>

<p align="center">
  <img src="docs/assets/logo.svg" alt="DSH WorkBuddy Pro logo" width="64" height="64">
</p>

<p align="center">
  <a href="https://mjyoke1111.github.io/dsh-workbuddy-pro/"><img src="docs/assets/btn-homepage.svg" alt="Live Homepage"></a>
  <a href="#安装"><img src="docs/assets/btn-install.svg" alt="Quick Install"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/releases/latest"><img src="docs/assets/btn-releases.svg" alt="Releases"></a>
  <a href="CHANGELOG.md"><img src="docs/assets/btn-changelog.svg" alt="Changelog"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="https://mjyoke1111.github.io/dsh-workbuddy-pro/">在线主页</a>
</p>

<p align="center">
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/ci.yml"><img src="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/codeql.yml"><img src="https://github.com/mjyoke1111/dsh-workbuddy-pro/actions/workflows/codeql.yml/badge.svg" alt="CodeQL"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/releases/latest"><img src="https://img.shields.io/github/v/release/mjyoke1111/dsh-workbuddy-pro?style=flat-square&color=10b981" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-151b26?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/releases"><img src="https://img.shields.io/github/downloads/mjyoke1111/dsh-workbuddy-pro/total?style=for-the-badge&color=22C55E&label=Total%20Downloads" alt="Total Downloads"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/stargazers"><img src="https://img.shields.io/github/stars/mjyoke1111/dsh-workbuddy-pro?style=for-the-badge&color=FBBF24&label=Stars" alt="GitHub Stars"></a>
  <a href="https://github.com/mjyoke1111/dsh-workbuddy-pro/network/members"><img src="https://img.shields.io/github/forks/mjyoke1111/dsh-workbuddy-pro?style=for-the-badge&color=38BDF8&label=Forks" alt="GitHub Forks"></a>
  <a href="https://buymeacoffee.com/mjyoke1111"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=071222&labelColor=0B192E" alt="Buy Me a Coffee"></a>
</p>

# DSH WorkBuddy Pro

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的智能多账号 WorkBuddy / CodeBuddy 供应商插件，覆盖 Desktop、`dsh web`、无头 CLI 与 DSH-Go 原生移动端面板。

<p align="center">
  <img src="docs/assets/poster.png" alt="DSH WorkBuddy Pro architecture overview" width="100%">
</p>

## 全平台兼容（Desktop / Web / CLI / DSH-Go）

`dsh-workbuddy-pro` 是标准的 DSH 组合包插件。DSH-Go 原生面板严格通过 `ctx.inject(['dshGo'], ...)` 可选挂载，在桌面端、Web 端和纯 CLI 环境中均可独立正常运行：

| 运行环境 | 支持程度 | 提供的能力 |
|---|---|---|
| **DSH Desktop**（macOS / Windows / Linux） | 完整支持 | 智能多账号调度、Web 设置卡片（池概览、策略/锁定切换、账号、模型、积分）、推理档位检测、全部斜杠命令 |
| **`dsh web`**（浏览器 / 服务器） | 完整支持 | 完整 React 设置卡片、智能路由、后台自动轮询登录、全部斜杠命令 |
| **`dsh` CLI / 无头环境** | 完整支持 | 零前端依赖纯净运行：智能路由、分作用域冷却、`/wb-*` 命令、实时 `pool-state.json` |
| **DSH-Go 移动端（`>=1.3.0`）** | 原生增强 | View v2 原生控制台（`WorkBuddy Pro`）、可随时开关的 `WB Pro` 输入栏快捷按钮、原生插件设置页 |

## 核心增强对比

基于 [`molly-ovo/dsh-workbuddy-oauth`](https://github.com/molly-ovo/dsh-workbuddy-oauth)（MIT）并通过 GitHub Actions **自动同步上游协议与网关修复**，重点解决多账号池在实际使用中的痛点：

| 特性 | `dsh-workbuddy-oauth`（上游） | **DSH WorkBuddy Pro** |
|---|---|---|
| **多账号调度** | 仅基础轮询，被动容错 | **4 种策略**：`expire-first`（先消耗快过期积分包）、`sequential`、`most-credits`、`round-robin`，并支持手动锁定账号 |
| **积分与过期同步** | 仅在设置页手动点查 | **启动即同步 + 定时 + 轮次后防抖刷新**，解析每个积分包的过期时间（`DeductionEndTime` / `CycleEndTime`），完整支持企业不限量账号 |
| **免费 / 付费隔离** | 积分耗尽（`14018`）会连免费模型一起拉黑；免费限额会连付费模型一起拉黑 | **分作用域冷却**（`account` / `paid` / `model`）；`x0.00` 免费模型（如 `hy4flash-free`）自动优先走 0 积分健康账号 |
| **每日窗口 `resetAt` 与快速失败** | 固定冷却 60 秒 | 精确解析 `resetAt` 重置时间（上限 26 小时），同层级全冷却时快速失败不浪费请求 |
| **账号池可观测性** | 无法查看当前使用账号与冷却原因 | 实时 `pool-state.json` + 增强 Web 设置页与 `/wb-status`：可用/锁定总积分、当前活跃账号、健康标签（`就绪` / `低余额` / `无积分` / `受限 11140` / `冷却中`）、一键解除冷却 |
| **DSH-Go 原生面板** | 仅 Web 卡片 | **DSH-Go View v2 原生控制台** + 可开关的 `WB Pro` 输入栏按钮：池容量双环图、积分条、一键切策略/切号、一键新增账号 |
| **多号登录体验** | 默认固定国内版，需手动点确认 | 默认国际版并遵循配置区域、**后台自动轮询授权**、支持批量生成登录链接（`/wb-login global 2`） |
| **完整多语言（EN + 中文）** | 仅中文命令行与报错 | **全栈中英双语**：Web 设置页、DSH-Go 原生面板、斜杠命令、文档与上游报错自动跟随系统/配置语言（`locale: auto \| en \| zh`） |
| **上游同步** | 需手动升级 | **每 6 小时自动拉取上游**，全量测试与构建通过后自动发布 Release |

> **关于积分的坦诚说明：** WorkBuddy 积分由上游按账号独立结算，任何插件都无法把两个账号的积分合并到单次请求中。WorkBuddy Pro 通过优先消耗快过期积分包、将免费模型自动分流至零积分账号、隔离受限/空余额账号，并在响应字节流输出前干净切换，最大化整体账号池的可用率。

## 安装

前置要求：**Node.js `^22.19.0 || >=24.0.0`**、**DSH `>=0.2.2-rc.1`**、`pnpm`。

```sh
# Web / 桌面端 / DSH-Go 配置文件
dsh plugin --profile web add github:mjyoke1111/dsh-workbuddy-pro

# 或纯 CLI / 无头配置文件
dsh plugin add github:mjyoke1111/dsh-workbuddy-pro
```

仓库内置预构建的 `lib/`，安装即用。

### 从 `dsh-workbuddy-oauth` 零痛迁移

WorkBuddy Pro 直接复用 `$DSH_HOME/workbuddy-oauth/accounts/` 中的已有登录凭据，**无需重新登录**；且使用独立 provider ID（`workbuddy-pro` / `workbuddy-pro-ai`）与路由，支持先并存测试（若 `/wb-*` 已被其他插件占用会自动降级为 `/wbp-*`），确认无误后再卸载旧版：

```sh
dsh plugin --profile web remove dsh-workbuddy-oauth
```

### 升级

```sh
dsh plugin --profile web add github:mjyoke1111/dsh-workbuddy-pro
```

## 插件配置与「WB Pro」快捷按钮开关

以下选项同时支持 **DSH-Go 插件设置页**（*设置 → 插件 → DSH WorkBuddy Pro → 设置*）、**DSH Web / 桌面端** 以及 `cordis.yml`：

| 配置项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `region` | `'global' \| 'cn'` | `'global'` | 未传区域参数时 `/wb-login` 默认使用的区域 |
| `locale` | `'auto' \| 'en' \| 'zh'` | `'auto'` | 宿主命令与 DSH-Go 面板语言（`auto` 自动跟随应用/系统语言，默认英文） |
| `showComposerButton` | `boolean` | `true` | 是否在 DSH-Go 聊天输入框上方显示「WB Pro」快捷按钮 |
| `appVersion` | `string` | `''` | 可选：自定义请求 User-Agent 中的桌面端版本号（留空使用内置默认值） |
| `cliVersion` | `string` | `''` | 可选：自定义请求 User-Agent 中的 CLI 版本号（留空省略） |

### 随时开启 / 关闭 DSH-Go「WB Pro」按钮

你可以通过以下**任意一处**随时开启或隐藏输入框上方的「WB Pro」快捷胶囊；隐藏后，完整的 **WorkBuddy Pro 控制台**仍可在 **全部功能** 和 **对话详情 → 插件** 中随时打开：

1. **DSH-Go 插件设置（同步全部设备）：** *设置 → 插件 → DSH WorkBuddy Pro → 设置 → `showComposerButton`*
2. **WorkBuddy Pro 控制台内（实时生效，无需重启）：** 切换 *在输入框上方显示「WB Pro」按钮* 开关
3. **DSH Web / 桌面端设置页（实时生效，无需重启）：** *设置 → WorkBuddy Pro → 在 DSH-Go 输入框上方显示「WB Pro」快捷按钮*
4. **DSH-Go 单设备界面开关：** *设置 → 插件 → DSH WorkBuddy Pro → 输入框按钮*

## 调度策略说明

通过 `/wb-mode <策略>`、Web 设置页或 DSH-Go 面板随时切换：

- **`expire-first`**（默认）：优先消耗最快过期的活动/赠送积分包（例如 14 天赠送包优先于 6 个月包），同日过期的账号之间自动轮询均衡。
- **`sequential`**：顺序耗尽模式，尽量粘住单个高健康度账号以最大化服务端提示词缓存命中率。
- **`most-credits`**：优先选择剩余积分最多的账号（企业不限量最优先），适合高倍率模型。
- **`round-robin`**：在所有有余额账号间均匀轮询，适合多子代理高并发场景。
- **手动锁定（`/wb-use <uid 前缀>`）**：锁定指定活跃账号；若该号触发冷却仍会自动容灾切换。
- **免费模型自动分流**：调用 `x0.00` 免费模型时优先分配给 0 积分健康账号，保护有余额账号的限流与风控额度。

## 斜杠命令一览

| 命令 | 说明 |
|---|---|
| `/wb-login [cn \| global] [1-5]` | 登录 1–5 个账号；支持批量生成可点击链接并后台自动轮询入池 |
| `/wb-status` | 查看账号池总览：可用/锁定积分、当前活跃账号、策略、各号过期时间与冷却倒计时 |
| `/wb-mode [expire-first \| sequential \| most-credits \| round-robin]` | 查看或切换调度策略 |
| `/wb-use [uid 前缀 \| auto]` | 锁定指定活跃账号，或 `auto` 恢复自动调度 |
| `/wb-unpark [uid 前缀 \| all]` | 立即清除指定账号或全部账号的冷却状态 |
| `/wb-credits` | 实时同步全部账号的积分与积分包有效期 |
| `/wb-account [enable \| disable] [uid 前缀]` | 启用 / 停用账号（保留凭据） |
| `/wb-logout [uid 前缀]` | 登出并彻底清理该账号本地状态 |

## 上游自动同步机制

通过 [`.github/workflows/sync-upstream.yml`](.github/workflows/sync-upstream.yml) 每 6 小时自动检测 [`molly-ovo/dsh-workbuddy-oauth`](https://github.com/molly-ovo/dsh-workbuddy-oauth)：
- 发现新提交时自动合并源码、重新构建 `lib/` 并执行完整 `typecheck + test`。
- 全部通过后自动递增版本号、推送 `main` 并发布 GitHub Release。
- 若存在源码冲突或测试失败，绝不污染 `main`，自动提 Issue 报告冲突详情。

## 安全与隐私

- 本地回环代理仅监听 `127.0.0.1`，严格校验回环 `Host`/`Origin` 与进程级随机控制密钥。
- 凭据按账号单文件存储（`0600` 权限），采用原子写入与跨进程文件锁。
- `pool-state.json` 永不写入访问令牌、刷新令牌或对话内容。
- 基于 UID 的确定性设备指纹（`wb2a` 派生）保证重启前后各账号设备标识独立稳定。

## 鸣谢与协议

采用 **MIT License**（详见 [LICENSE](LICENSE)）。

本项目衍生自开源社区的优秀成果，特此向以下上游项目与作者致谢：

| 项目 | 作者 | 协议 | 贡献与基础 |
|---|---|---|---|
| [`molly-ovo/dsh-workbuddy-oauth`](https://github.com/molly-ovo/dsh-workbuddy-oauth) | molly-ovo | MIT | 本仓库持续跟踪与自动同步的上游 OAuth 插件基础 |
| [`corrinehu/dsh-workbuddy-connect`](https://github.com/corrinehu/dsh-workbuddy-connect) | Corrine Hu | MIT | 核心 `dsh-llm` 适配器、回环代理、上游客户端、设置卡片与推理档位检测架构 |
| [`CARVIN94/dsh-router-codebuddy`](https://github.com/CARVIN94/dsh-router-codebuddy) | CARVIN | MIT | 国内版网关内容特征改写表（`src/channel-rewrite.ts`） |
| `workbuddy2api` *（原仓库已下架）* | Sliverkiss | MIT | 原始 WorkBuddy OAuth 设备码授权、刷新流程与设备指纹派生机制 |
| `workbuddy2api-hub` | ardeyouxipianyi | MIT | 上游 OAuth / 网关兼容性研究 |
| `workbuddy2api-panel` | Sliverkiss, linguo2625469 | MIT | 多账号管理与积分查询接口约定 |
| [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) & DSH-Go | DeepSeek AI / DSH 社区 |  -  | Cordis 宿主运行时、`dsh-llm` 提供商接口与 DSH-Go View v2 原生插件协议 |

## Support

<p align="center">
  If <strong>DSH WorkBuddy Pro</strong> saves you time, consider supporting ongoing development:
</p>
<p align="center">
  <a href="https://buymeacoffee.com/mjyoke1111" target="_blank" rel="noopener noreferrer">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48">
  </a>
</p>
