# 日志看板 · log-dashboard-system

一个开箱即用的**多环境日志检索看板**：用浏览器查看分布在多台服务器或 Elasticsearch 里的应用日志，
支持关键词、线程、traceId、时间范围、级别组合查询，结果可导出。

零第三方依赖（只用 Node 内置模块），单进程，前端是纯静态页面，没有构建步骤。

## 它解决什么问题

- 日志散落在多台机器上，登服务器 `tail` / `grep` 效率低
- 同一时间点的请求要跨多个服务对齐，靠人肉拼时间轴
- 排查线上问题时要同时看错误日志和业务日志
- 想按 traceId / 线程一次性拉出全链路，而不是逐个文件翻

## 特性

**多种数据来源，同一套界面**

| 数据来源 | 说明 | 适用 |
|---|---|---|
| SSH | 直接读服务器上的日志文件（支持跳板机两跳） | 日志还在文件里 |
| Kibana 代理 | 通过 Kibana 的 console proxy 查 ES | 只能访问 Kibana 门户 |
| ES 直连 | 直接请求 `https://host:9200/<index>/_search` | 能直连 ES / 内网负载均衡 |

环境数量、名称、类型全部由配置决定，可以混用。

**查询能力**

- 时间范围（精确到秒）、关键词、线程、traceId、级别，条件之间是「与」
- 多服务并发查询，结果按时间合成一条时间轴
- 关键词 / 级别按**日志条目**过滤：多行堆栈、多行 SQL 只要有一行命中，整条连同续行一起返回
- 跨天查询自动定位按天滚动的分片文件（`xxx.YYYY-MM-DD.N.log`）
- 每页 400 条 + 「加载更多」，翻页用时间去重，不会重复也不会漏
- 命中分布图：点柱子按时间段下钻，可逐级返回

**阅读与导出**

- 深浅色主题、可调列宽、列显隐、长消息折叠、关键词高亮
- 详情面板：完整消息 + 堆栈 + 上下文（前后各 25 行 / 25 条）
- 导出 Excel（列宽自适应）或 CSV，支持只导出勾选的行
- 分享链接：把当前条件拼成 URL 复制，别人打开即复现

**部署友好**

- 首次打开页面就能完成配置（表单 + 测试连接），不用改文件
- 配置缺失时自动从 `.bak` 恢复
- 后台常驻 + 崩溃自动重启；支持开机自启（登录后 / 免登录两种）

## 快速开始

```bash
git clone <仓库地址> log-dashboard-system
cd log-dashboard-system
node server.mjs
```

打开 http://127.0.0.1:7801/ ，如果是首次运行，页面会进入**配置向导**：

1. 选择数据来源（SSH / Kibana 代理 / ES 直连）
2. 填连接信息
3. 点「测试连接」确认可达
4. 「保存并开始使用」→ 配置写入 `config.local.json`，页面自动刷新

> 写入接口只接受来自 127.0.0.1 的请求，且已有可用环境后会关闭（要改就编辑配置文件）。

## 文档地图

| 文档 | 内容 |
|---|---|
| [DEPLOY.md](DEPLOY.md) | 部署、迁移、开机自启、局域网访问、故障排查 |
| [CONFIG.md](CONFIG.md) | 配置字段逐项说明、三种数据来源差异 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 架构、请求契约、SSH / ES 两条实现路径、测试 |

## 目录结构

```
log-dashboard-system/
  server.mjs            内置 HTTP 服务：静态资源 + API + SSH/ES 采集
  supervise.mjs         守护进程：server.mjs 退出后自动拉起
  public/               前端（无需构建）
    index.html  app.js  style.css
  tests/                Node 自测脚本（接口冒烟 + DOM 模拟前端）
  tools/                ssh 连接池压测等辅助工具
  config.example.json   配置模板（复制为 config.local.json）
  start-*.cmd / .ps1 / .vbs / start.sh   各平台启动脚本
  DEPLOY.md  CONFIG.md  ARCHITECTURE.md
```

## 运行要求

- Node.js ≥ 18（更低版本可能可用，未验证）
- SSH 环境需要 OpenSSH 客户端 + 目标机可用的私钥
- ES 环境需要能访问 Kibana 或 ES 端口

## 安全提示

- `config.local.json` 含账号密码与私钥路径，**已加入 `.gitignore`**，不要提交、不要外发
- 看板默认只监听 `127.0.0.1`；需要局域网访问时用 `BIND=0.0.0.0` 并自行加防火墙规则
- 对外暴露时请设置 `AUTH_TOKEN`（访问需要口令）
