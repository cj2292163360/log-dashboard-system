# 架构与实现

## 整体结构

```
浏览器 (public/ · 无构建)
   │  HTTP / JSON
   ▼
server.mjs  ── 静态资源 + REST API
   │
   ├─ SSH 路径：目标机 grep/awk 扫日志文件
   └─ ES  路径：Kibana console proxy 或直连 ES
```

单进程、零第三方依赖，只用 Node 内置模块（http / https / child_process / zlib / fs）。

## API

| 接口 | 方法 | 说明 |
|---|---|---|
| /api/config | GET | 环境列表、默认环境、品牌信息 |
| /api/services?env= | GET | 某环境的服务列表 |
| /api/files?env=&service= | GET | 某服务下的日志文件（quick=1 只查核心文件） |
| /api/search | GET | 查询日志：env / service / files / from / to / q / thread / trace / levels / max |
| /api/context | GET | 查某行前后上下文：按 file+line，或按 ts |
| /api/setup | GET/POST | 首次配置：读取状态 / 写入环境定义 |
| /api/setup/test | POST | 用草稿参数试连一个环境 |

/api/search 统一返回 { lines, truncated, after }；SSH 的 line 是文件行号，ES 的 id / ts 是文档标识与时间戳，
前端按有哪个用哪个来兼容两种来源。

## SSH 路径的实现要点

**连接复用（连接池）**

每条环境维持一个常驻 ssh 会话（ssh -T host sh），命令用哨兵标记切分，队列串行执行。
原因：每次新建 SSH 握手成本远超命令本身——两跳环境单次握手约 1.5~3 秒，复用后约 0.2 秒。
池不可用时自动回退到「一次性 spawn + 输出重定向到临时文件」的路径。

**按天定位分片**

查询带时间范围时按天拆分，每天先 ls 出当天的滚动分片（xxx.YYYY-MM-DD.N.log），当天再带上正在写的 xxx.log；
再用 awk 比较行首 HH:mm:ss.SSS 过滤。窗口在当天后半段时反向扫描（tac + 行号还原），遇到比窗口更早的内容立即停止。

**按条目过滤**

关键词 / 级别不是按物理行匹配，而是按「日志条目」：多行堆栈、多行 SQL 中任意一行命中，整条连同全部续行一起返回，
避免出现只有堆栈没有异常头的半截日志。每文件独立配额，配额按条目数计算，截断永远落在条目边界上。

**性能**

- 跨多天查询时，各天的扫描在远端并行，结果按日期顺序拼接（顺序不变）
- 列表与查询结果有短时缓存，重复请求直接命中

## ES 路径的实现要点

**两种传输**

| transport | 请求 | 说明 |
|---|---|---|
| kibana | POST kibana/api/console/proxy?path=<index>/_search | 需要 kbn-xsrf 头 + Basic 认证 |
| es | POST https://host:port/<index>/_search | 直接连 ES，可跳过证书校验 |

两者共用同一套查询体构造与结果解析，只是请求出口不同。

**关键优化**

- 开启 gzip：同一查询未压缩约 4.9 MB，压缩后约 100 KB，耗时相差近一个数量级
- 复用 TLS 连接（keep-alive agent）
- 相同条件短时缓存

**查询构造**

- 时间用 @timestamp range，关键词 / 线程 / traceId 用 match_phrase（等价连续子串）
- 级别用 message 词元过滤；不支持正则（ES 端要扫词条字典，容易超时）
- 翻页用 search_after，比按秒游标更准
- 堆栈续行是独立文档，服务端按时间顺序并回父条目

## 通用性设计

**环境数量与名称**：完全由配置决定（ENVS 数组）。没有配置时用三个内置占位环境 env1/env2/env3，
全部为空，页面会进入首次配置向导。

**查询哪些文件**：由 CORE_FILES 决定（默认 info/error/debug.log），前端从 /api/config 读取；
一个都不存在时退回该服务最新的按天分片。

**仍是固定契约的部分**（若要支持任意日志格式需要改造）：

| 假设 | 位置 | 影响 |
|---|---|---|
| 行首为 HH:mm:ss.SSS | 服务端 awk 程序 | 无法识别条目边界、时间过滤失效 |
| 分片命名 xxx.YYYY-MM-DD.N.log | 按天定位 | 其他滚动命名定位不到 |
| ES 字段 @timestamp / message / log.file.path / event.original | ES provider | 非 ECS 索引需改代码 |

## 前端实现要点

- 单文件 app.js，无框架、无构建；数据全部走 fetch
- 环境切换器由 /api/config 动态渲染，环境数量 / 名称 / 类型不写死
- 查询结果一次性渲染，每页 400 条 + 加载更多
- 长消息默认折叠，堆栈单独展开；导出和详情始终用完整内容
- 查询中不清空旧结果（淡出 + 顶部进度条），新结果到达后一次性替换
- 列宽、列显隐、主题、上次选择的环境与条件都存在 localStorage

## 首次配置向导

- 后端：GET /api/setup 判断是否还有可用环境；POST /api/setup 校验并写入 config.local.json 后原地重载
- 写入限制：仅当没有可用环境时开放，且只接受 127.0.0.1；已有配置后访问 /?setup=1 可强制打开
- 前端：表单按 transport 切换字段，支持测试连接（走真实查询链路）与保存前校验

## 配置文件的生命周期

```
读配置 → 成功 → 顺手刷新 .bak
       → 失败 / 缺失 → 尝试 .bak 恢复 → 重建主文件
                     → 都失败 → 视为未配置，页面进入向导
```

服务端按文件修改时间自动重载，编辑配置后刷新页面即可生效，不需要重启进程。

## 测试

```bash
node tests/smoke.mjs           # 接口冒烟：服务 / 文件 / 查询 / 上下文
node tests/backend-search.mjs  # 后端查询逻辑
node tests/unified-boot.mjs    # DOM 模拟跑前端：自动查询、详情面板
node tests/check-wiring.mjs    # 页面元素 / CSS 类 / API 路由一致性
node tests/check-theme.mjs     # 主题令牌
```

## 扩展方向

- 新增数据来源：在 normalizeEnvs 里加 transport，并在 /api/search 的分发处接一个 provider
- 新增查询维度：前端加输入框 → /api/search 参数 → SSH 的 awk 程序或 ES 查询体各加一段
- 多实例部署：服务本身无状态，可起多个进程由反向代理负载均衡
