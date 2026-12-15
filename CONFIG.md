# 配置说明

配置有两种来源，优先级：**环境变量 > 配置文件 > 代码默认值**。

配置文件是项目目录下的 `config.local.json`，模板见 `config.example.json`。
服务端会自动维护一份 `config.local.json.bak`：主文件被误删或写坏时，下次读取会自动从备份恢复。

首次运行可以不手写配置——直接打开页面用**配置向导**，保存时会生成这个文件。

## 一、环境（ENVS 数组）

每个环境是一个对象，`transport` 决定数据从哪来。

```json
{
  "ENVS": [
    {
      "id": "test", "label": "测试", "transport": "ssh",
      "sshHost": "user@test-host", "sshPort": "22",
      "root": "/var/log/app", "layout": "nested"
    },
    {
      "id": "pre", "label": "预生产", "transport": "ssh",
      "sshHost": "user@jump-host", "sshPort": "22",
      "via": "user@inner-host",
      "root": "/data/logs", "layout": "auto",
      "exclude": "access\\.log$"
    },
    {
      "id": "prod", "label": "生产", "transport": "kibana",
      "kibana": "https://kibana.example.com", "index": "log*",
      "user": "readonly", "pass": "******", "root": "/data/logs"
    }
  ]
}
```

### 通用字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✔ | 环境唯一标识，出现在 URL（`?env=test`）与本地存档；只能含字母、数字、`.` `_` `-` |
| `label` | — | 顶栏显示名，省略则用 `id` |
| `transport` | ✔ | `ssh` / `kibana` / `es` |
| `root` | ✔ | 日志根目录（SSH）或 ES 中 `log.file.path` 的前缀（如 `/data/logs`），**ES/Kibana 环境也必填** |

### SSH 专有

| 字段 | 必填 | 说明 |
|---|---|---|
| `sshHost` | ✔ | 本地可直接连接的机器，格式 `user@host` |
| `sshPort` | — | SSH 端口，默认 `22` |
| `via` | — | 第二跳目标 `user@host`；填了就是「本地 → 跳板 → 目标」两跳 |
| `layout` | — | `nested` = 每个服务一个子目录；`auto` = 子目录与平铺 `*.log` 都算服务，默认 `nested` |
| `exclude` | — | 平铺文件的排除正则，例如 `access\.log$` |

### ES 专有

| 字段 | 必填 | 说明 |
|---|---|---|
| `kibana` | ✔(kibana) | Kibana 地址，请求走 `/api/console/proxy` |
| `host` | ✔(es) | ES 地址（域名或 IP），直连 `/<index>/_search` |
| `port` | — | ES 端口，默认 `9200` |
| `index` | — | 索引模式，默认 `log*` |
| `user` / `pass` | ✔ | 只读账号，只保存在服务端，不下发前端 |
| `insecure` | — | `"1"` 或 `true` 时跳过 TLS 证书校验（自签证书） |

## 二、扁平写法（单套环境）

不想用数组时，可以用一组扁平键，等价于三个预置环境（id 为 `env1`/`env2`/`env3`，默认名为「环境 1/2/3」）：

```json
{
  "LOG_SSH_TARGET": "user@test-host",
  "LOG_SSH_PORT": "22",
  "LOG_ROOT": "/var/log/app",
  "LOG_PRE_JUMP": "user@jump-host",
  "LOG_PRE_TARGET": "user@inner-host",
  "LOG_PRE_ROOT": "/data/logs",
  "LOG_ES_KIBANA": "https://kibana.example.com",
  "LOG_ES_USER": "readonly",
  "LOG_ES_PASS": "******"
}
```

两种写法同时存在时，`ENVS` 数组优先。

## 二点五、查询哪些文件

| 字段 | 默认 | 说明 |
|---|---|---|
| `CORE_FILES` | `["info.log","error.log","debug.log"]` | 默认一起查询的核心文件；也可写成逗号分隔字符串 |

一个都不存在时，会自动用该服务下最新的按天分片作为入口。

## 三、全局字段

| 字段 | 环境变量 | 说明 |
|---|---|---|
| `HOME_DIR` | — | 用户目录；以 SYSTEM 身份运行时可让 ssh 找到 `.ssh` |
| `SSH_KEY` | — | 私钥路径，默认 `HOME_DIR/.ssh/id_rsa` |
| `SSH_KNOWN` | — | known_hosts 路径，默认 `HOME_DIR/.ssh/known_hosts` |
| `PORT` | `PORT` | 监听端口，默认 `7801` |
| `BIND` | `BIND` | 监听地址，默认 `127.0.0.1`；局域网访问用 `0.0.0.0` |
| `AUTH_TOKEN` | `AUTH_TOKEN` | 访问口令；设置后打开页面需要先登录 |
| `LOG_ENVS` | `LOG_ENVS` | 整份环境定义的 JSON，直接覆盖配置文件 |

## 四、品牌（可选）

| 字段 | 默认 | 说明 |
|---|---|---|
| `BRAND_NAME` | XX公司 | 左上角主名称（浏览器标题同步） |
| `BRAND_SUB` | 日志看板 | 名称后的副标题，可留空 |
| `BRAND_ICON` | 空 | 三种写法：**图片 URL**、**base64 data URI**（可在向导里「上传图片」，≤200 KB）、**1~2 个字符**；留空用色块 |
| `BRAND_COLOR` | 空 | 图标底色，如 `#2f6fed` |

也可以直接在配置向导里改，保存即生效。

## 五、三种数据来源怎么选

| transport | 请求路径 | 优点 | 注意 |
|---|---|---|---|
| `ssh` | 远端 `grep` / `awk` 扫文件 | 不需要 ES，日志原地查 | 需要私钥；两跳会多一次握手 |
| `kibana` | `kibana/api/console/proxy` | 只需门户可达 | 大结果集走代理较慢（已开启 gzip） |
| `es` | `https://host:9200/<index>/_search` | 少了转发层，通常更快 | 需要 ES 端口可达 |

## 六、常见配置错误

| 现象 | 原因 |
|---|---|
| 环境显示「未配置」 | 缺必填字段，或配置文件带 BOM 导致解析失败（程序会自动剥离 BOM） |
| `Permission denied (publickey)` | 私钥不在 `~/.ssh`，或公钥未加到目标机 `authorized_keys` |
| `Bad permissions` / `UNPROTECTED PRIVATE KEY` | 私钥权限过宽：`icacls 私钥 /inheritance:r /grant:r "用户:(R)"` |
| 生产返回 `<html>401 Authorization Required` | ES 账号密码没生效，检查配置是否被读取 |
| 改了配置不生效 | 编辑文件后刷新页面即可（服务端按文件修改时间自动重载） |
