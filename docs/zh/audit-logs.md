---
title: 审核日志
description: 按用户、团队与平台三个作用域拆分的只追加安全审核日志，支持 CSV/JSON 导出与实时 Webhook。
---

# 审核日志（Transparent Control）

> 本文档由 AI 撰写并经过人工审核。

Prism 会将与安全相关的操作记录到一个只追加的审核日志中，并按三个作用域拆分。每个作用域仅对相应的负责人可见，并各自拥有实时 Webhook。

| 作用域                           | 可查看者                                | 记录内容                                                                                                                                                                                                 |
| -------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Transparent User Control**     | 用户本人，以及站点管理员                | 注册、登录（含失败记录）、登出、2FA/TOTP/通行密钥/GPG/邮箱验证、社交账号绑定、个人资料/设置/令牌/通知、个人应用与域名、OAuth/SAML 授权/令牌/二次验证、影响该账号的团队成员变动，以及管理员对该账号的操作 |
| **Transparent Team Control**     | 团队所有者 / 共同所有者，以及站点管理员 | 团队与子团队生命周期、邀请（含通过邀请注册）、成员/角色/分组变动、团队应用（含 Webhook、作用域定义、访问规则、SAML 与 OAuth 授权）、团队域名，以及管理员对该团队的操作                                   |
| **Transparent Platform Control** | 平台管理员                              | 实例初始化、用户注册（含失败记录）、账号删除、站点配置、OAuth 登录源、站点邀请、公告、法律文档、批量撤销、D1/KV 控制台操作、维护任务、密钥迁移以及实例重置事件                                           |

## 在哪里查看

- **用户** — 侧边栏 → **审计日志**。
- **团队** — 团队页面 → **审计日志**标签页。
- **平台** — 管理面板 → **审计日志**。
- **以管理员身份查看任意用户** — 管理 → 用户 → 管理 → **审计**。

站点管理员可以读取每一个作用域。当管理员对某个团队、用户账号、应用或域名执行操作时，记录会同步写入受影响的用户或团队作用域日志，并标记 `site_admin: true`，使受影响的人能够清楚看到所做的操作。

## 导出

每个作用域都可以导出为 CSV 或 JSON，筛选条件与排序方式与当前表格一致：`GET /api/audit/<scope>/export?format=csv|json`。导出上限为 10,000 条事件，导出行为本身也会记录为 `audit.export` 事件（包含导出格式、条数与生效的筛选条件；管理员导出他人日志时会同步写入平台作用域）。

分页查询使用 `GET /api/audit/<scope>/events?page=<n>`：`limit` 可设置每页行数（1–100，默认 50，响应中返回 `page_size`），`sort=asc` 按时间从早到晚排序。

## 每条事件记录的内容

- **时间** — 事件发生的时间。
- **操作用户** — 执行操作的主体（用户名，或应用认证操作对应的 OAuth `client_id`）。悬停可查看其 ID。
- **操作** — 稳定的操作标识，如 `user.register`、`user.login`、`oauth.token.issue` 或 `team.member.add`。
- **资源** — 受影响的对象，按名称展示。悬停可查看类型与 ID。
- **请求 IP** — 在所有位置（表格、详情弹窗、导出和 Webhook）统一脱敏为 IPv4 前两段（`203.0.*`）或 IPv6 前两组（`2001:db8:*`）。
- **客户端** — 客户端类型；悬停可查看完整 User-Agent。
- **查看详情** — 打开该事件的完整信息，包含事件 ID、验证码校验摘要与字段变更前后对比表（存在时），以及可一键复制的原始 JSON 元数据（其中的 IP 字段已脱敏）。

### 详细元数据

事件会根据操作类型附带结构化上下文信息：

- **验证码校验详情** — 注册（`user.register` / `user.register.failed`）、登录（`user.login` / `user.login.failed`）、重发邮箱验证以及二次验证（`oauth.2fa.authorize` / `oauth.2fa.failed`）都会记录 `captcha` 对象，包含已配置的提供方、实际使用的提供方（禁用时为 `none`）、校验是否通过，以及各提供方的非敏感遥测字段：
  - **Turnstile** — 端点变体（`global` 或 `china`）、主机名、action、挑战时间戳及失败时的错误码。
  - **Cap** — 模式（`embedded` 或 `external`）、工作量证明协议（`sha256`、`hashwx` 或 `rsw`）、难度与数量参数、防自动化标记及外部端点源地址。
  - **GeeTest** — `lot_number`、`gen_time`、放行策略（fail-open）、是否触发放行及原因。
  - **reCAPTCHA / hCaptcha** — 主机名、action、评分（reCAPTCHA）、credit 标记（hCaptcha）、挑战时间戳及错误码。
- **变更前后差异** — 个人资料、团队、应用、邀请、公告、OAuth 登录源与站点配置的修改会记录变更字段名以及修改前后的值；敏感字段会脱敏为 `***`（清空时为 `""`）。
- **认证来源** — 请求会记录 `auth_via`（`session`、`pat`、`oauth_jwt`、`oauth_opaque`、`app_self` 或 `registration_access_token`）以及令牌/PAT/客户端标识，便于区分浏览器会话、API 令牌与 OAuth 应用操作。
- **绝不记录敏感信息** — 密码、密码哈希、客户端密钥、明文访问/刷新/个人访问令牌、邀请链接令牌、恢复码以及未脱敏的完整 IP 地址绝不会写入审核日志。

## 筛选与排序

每个审核面板都支持：

- **全文搜索**（`q`）— 按操作、操作用户、资源、脱敏 IP 前缀、User-Agent 与元数据搜索。
- **时间范围**（`from`、`to`）— 预设范围（`24h`、`7d`、`30d`）或自定义时间段。
- **操作筛选**（`action`）— 支持精确匹配或 `*` / `?` 通配符（如 `oauth.*`、`*.failed`），下拉框会自动列出分组前缀。
- **操作用户 / 资源 / 认证方式筛选**（`actor`、`actor_id`、`resource`、`resource_type`、`resource_id`、`auth_via`、`site_admin=1`）— 也可在事件详情弹窗中一键按同条件筛选。
- **结构化 `filters`** — 可选 JSON 数组，每项为 `{ field, operator, values }`。支持字段 `actor`、`resource`、`action`、`resource_type`（运算符：`eq`、`ne`、`contains`、`notContains`、`prefix`、`wildcard`、`in`、`notIn`、`empty`、`notEmpty`）与 `ip`（仅允许脱敏前缀匹配：`prefix`、`empty`、`notEmpty`）。
- **排序与每页行数** — 点击**时间**列标题切换最新优先或最早优先（`sort=asc|desc`），并可选择每页显示 25、50 或 100 条（`limit`）。

点击**清除筛选**可重置全部筛选条件。

## Webhook

每个面板都有一个**Webhook**按钮，点击进入 Webhook 管理页。Webhook 会将该作用域的事件实时推送到外部目标。每个 Webhook 都有一个**事件**字段：以逗号分隔的操作名称列表、前缀通配符（如 `app.*` 或 `team.member.*`），或用 `*` 表示该作用域下的所有事件，并提供支持搜索的事件选择器、**启用**开关，以及**发送测试**按钮（`POST /api/audit/<scope>/webhooks/:id/test`），可立即推送一条 `webhook.test` 事件并更新最近一次投递状态。

### Discord

填入 **Webhook URL**。事件以按类型着色的 embed 卡片形式发送（失败/告警为红色，删除/撤销/管理员操作为琥珀色，创建/验证/测试为绿色），存在时附带属地、认证上下文和摘要详情。

### Telegram

填入 **Bot Token**，可选填 **Chat ID** 和 **Thread ID**。消息以格式化 HTML 发送，存在时附带属地、认证上下文和摘要详情。

### 通用 Webhook

填入 **URL**、**方法**（`GET` 或 `POST`）、**请求头**（JSON 对象）和**请求体**（用于 `POST`）。任意部分都可以包含以下占位符：

| 占位符            | 值                                       |
| ----------------- | ---------------------------------------- |
| `{id}`            | 事件 ID                                  |
| `{scope}`         | 审核作用域（`user`、`team`、`platform`） |
| `{scope_id}`      | 作用域所属 ID（`platform` 时为空）       |
| `{action}`        | 操作标识                                 |
| `{actor_id}`      | 操作用户或应用 ID                        |
| `{actor_name}`    | 操作用户名（应用操作则为 client ID）     |
| `{resource_type}` | 资源类型                                 |
| `{resource_id}`   | 资源 ID                                  |
| `{resource_name}` | 资源名称                                 |
| `{ip}`            | 脱敏后的请求 IP                          |
| `{ip_geo}`        | 原始 Cloudflare 地理位置 JSON（若有）    |
| `{location}`      | 格式化后的 `城市, 地区, 国家` 属地       |
| `{user_agent}`    | 完整请求 User-Agent                      |
| `{timestamp}`     | Unix 时间戳                              |
| `{metadata}`      | JSON 编码的元数据                        |
| `{summary}`       | 一行摘要                                 |

## 从旧 Webhook 系统迁移

旧的实例与用户 Webhook 已被本系统取代。管理员可在**管理 → 维护 → 危险区域 → 迁移旧版 Webhook**中导入它们；每个旧 Webhook 会在对应作用域中变为一个通用 Webhook。该操作可安全地多次运行。
