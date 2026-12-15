# 部署与迁移

> 配置字段的细节见 [CONFIG.md](CONFIG.md)，这里只讲「怎么把它跑起来」。

## 0. 一页速查

| # | 步骤 | 是否必做 | 说明 |
|---|---|---|---|
| 1 | 安装 Node.js（≥18） | ★ 必做 | 没有它服务起不来 |
| 2 | 安装 OpenSSH 客户端 | ★ 必做（用 SSH 环境时） | Windows 是可选功能，Linux/macOS 自带 |
| 3 | 准备 SSH 私钥（`~/.ssh`） | ★ 必做（用 SSH 环境时） | 或在目标机 `authorized_keys` 加公钥 |
| 4 | 配置环境：**页面向导**（推荐）或手写 `config.local.json` | ★ 必做 | 代码里没有任何真实地址和凭据 |
| 5 | 启动一次并自检 | ★ 必做 | 确认环境 ready |
| 6 | 开机自启 | 可选 | 不做则每次重启手动启动 |
| 7 | 防火墙放行端口 | 可选 | 只有局域网/手机访问才需要 |

**最小可用路径**：1 → 4 → 5。

## 1. 前置条件

| 项 | 说明 |
|---|---|
| Node.js | 建议 ≥ 18；零第三方依赖，不需要 `npm install` |
| OpenSSH 客户端 | SSH 环境必需 |
| SSH 私钥 | 放在 `~/.ssh`，**不在项目里** |
| 网络 | 能访问目标机 SSH 端口；ES 环境需能访问 Kibana / ES |

## 2. 配置环境

### 2.1 页面向导（推荐）

```bash
node server.mjs
```

打开 http://127.0.0.1:7801/ ，没有任何可用环境时会自动进入「首次配置」：

1. 「添加环境」→ 选数据来源（SSH / Kibana 代理 / ES 直连）
2. 填字段 → 「测试连接」验证可达
3. 「保存并开始使用」→ 写入 `config.local.json`，服务端热加载，页面自动刷新

安全约束：写入只接受 **127.0.0.1** 的请求，并且已有可用环境后关闭写入通道。

已配置好之后想再打开向导：访问 `http://127.0.0.1:7801/?setup=1`（本机有效）。

### 2.2 手写配置文件

```bash
cp config.example.json config.local.json
```

按 [CONFIG.md](CONFIG.md) 填写。改完刷新页面即可生效，不需要重启进程。

## 3. 启动

```bash
# 前台：看得到实时输出，Ctrl+C 结束（排查问题用）
node server.mjs

# 后台常驻 + 崩溃自动重启（日常用）
# Windows：
wscript.exe start-hidden.vbs
# Linux / macOS：
./start.sh
```

默认监听 `127.0.0.1:7801`，只允许本机访问。

## 4. 自检

```bash
curl http://127.0.0.1:7801/                    # 期望 200
curl http://127.0.0.1:7801/api/config          # 看每个环境 ready 是否为 true
curl "http://127.0.0.1:7801/api/services?env=<环境id>"   # 能否列出服务
```

启动日志也会逐个打印环境摘要，未配置的环境会标 `⚠ 未配置：缺少 xxx`。

## 5. 开机自启（可选）

### 5.1 登录后自启（推荐）

```powershell
powershell -ExecutionPolicy Bypass -File .\install-startup.ps1          # 安装
powershell -ExecutionPolicy Bypass -File .\install-startup.ps1 -Remove  # 卸载
```

- 触发时机：用户登录时
- 服务以你的身份运行，网络认证（代理、SSO）能正常跟随
- 缺点：重启后需要登录一次

### 5.2 免登录自启（SYSTEM 身份）

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

- 触发时机：开机后约 30 秒，不需要登录
- 私钥会复制到 `C:\Windows\System32\config\systemprofile\.ssh`（仅 SYSTEM 可读）
- 注意：如果所在网络要求「用户身份认证」（例如公司代理），ES 类环境在 SYSTEM 身份下可能 401

### 5.3 两种模式互斥

同时装会起两个实例抢同一端口。切换用：

```powershell
powershell -ExecutionPolicy Bypass -File .\switch-to-login.ps1   # SYSTEM → 登录后自启
powershell -ExecutionPolicy Bypass -File .\setup.ps1             # 登录后自启 → SYSTEM
```

## 6. 局域网 / 手机访问（可选）

```powershell
# Windows：放行端口（管理员）
New-NetFirewallRule -DisplayName "Log Dashboard" -Direction Inbound -Protocol TCP -LocalPort 7801 -Action Allow -Profile Any
```

```bash
# 以「监听所有网卡」启动
BIND=0.0.0.0 node server.mjs
```

- `-Profile Any` 是必须的：只放行「专用/域」时，无线漫游或连上 VPN 后会失效
- 对外暴露建议设置 `AUTH_TOKEN`，否则任何人可看日志

## 7. 常见问题

| 现象 | 排查 |
|---|---|
| 启动报 `EADDRINUSE` | 已有实例在跑：`netstat -ano | findstr :7801`，先结束旧进程 |
| 环境显示「未配置」 | `config.local.json` 缺字段，或文件损坏（程序会尝试从 `.bak` 恢复） |
| 页面打不开（本机） | 服务是否在跑、端口是否被占；`curl http://127.0.0.1:7801/` |
| 局域网打不开 | 防火墙规则、`BIND` 是否为 `0.0.0.0`、是否换了 Wi-Fi（IP 变了） |
| 服务莫名消失 | 用 `start-hidden.vbs`（无控制台）启动，不要挂在会关闭的终端窗口里 |
| SSH 连接失败 | 见 [CONFIG.md](CONFIG.md) 第六节凭据/权限问题 |

## 8. 换机器清单

```text
[ ] 1. 装 Node.js（+ OpenSSH 客户端）
[ ] 2. 配置 SSH 私钥
[ ] 3. 拷贝整个目录
[ ] 4. 打开页面用向导配置（或复制 config.example.json 手填）
[ ] 5. 自检：/api/config 里环境 ready
[ ] 6. （可选）开机自启 + 防火墙
```

> 迁移时只拷代码目录即可；`config.local.json` 属于本机私有配置，建议重新填一遍而不是拷贝。
