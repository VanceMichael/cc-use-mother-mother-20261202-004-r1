# 联运订舱台

联运订舱台为货运代理、承运方和站点审阅人员提供一套本地 HTTP 服务。客户可以按备货时间、到达期限、载重和冷藏条件询舱并预留整条路径。承运方按车次录入装车、到站和签收，调度员可在停运或错过接续时从实际货位重新安排。财务依据履行车次出账并登记收款。箱货、线路和凭据均可使用合成数据。

## 启动

需要 Node.js 22.16 或同一主版本的更高补丁版本，使用 Node 内置 SQLite。开发依赖为锁定版本的 TypeScript 与 Node 类型声明。在依赖已准备的工作区执行以下命令。

```sh
npm run build
npm test
npm run acceptance
```

服务默认监听本机回环地址，启动时读取本地授权文件。授权文件是 JSON 数组，每条记录包含 `id`、`role` 和小写十六进制 `secretDigest`。身份编号、摘要分别唯一。为每个身份生成独立的随机 Bearer 值，将它的 SHA-256 摘要放入文件，原值由客户端单独保管。以下命令可为本地调度身份生成一组临时值。

```sh
node --input-type=module -e 'import {randomBytes,createHash} from "node:crypto"; import {writeFileSync} from "node:fs"; const bearer=randomBytes(32).toString("base64url"); writeFileSync("access.json",JSON.stringify([{id:"desk",role:"dispatcher",secretDigest:createHash("sha256").update(bearer).digest("hex")}]),{mode:0o600,flag:"wx"}); console.log(bearer)'
npm start -- --db freight.sqlite --access access.json --port 8080
```

本地无参数启动且没有默认授权文件时，服务在环回地址使用临时内存账本。此模式用于检查启动和 `GET /health`，生成的临时身份密钥不对外提供，业务接口仍需授权。生产模式须提供授权文件。未指定 `--port` 时可用 `PORT` 设置端口。

应用启动时会创建新账本。重启请使用同一数据库路径。账本以 SQLite WAL 形式写入本地文件，备份应使用 SQLite 备份能力或在服务关闭后复制完整账本。进程启动后打印实际监听地址和端口。业务请求发送 `Authorization: Bearer <值>`。`GET /health` 返回进程与账本可用状态。默认启动命令适合可信本地网络，远程接入可由部署者在入口终止 TLS。

## 办理规则

- 报价窗口最多二十一天。路线允许至多三段，相邻车次至少留出三十分钟接续。同一站点不能重复经过。询舱按到达时间、总额、段数、车次编号排序。搜索会限制候选车次与接续组合，范围过宽时返回可重试的业务冲突。
- 订舱时重查车次版号、订舱截止时间和余量，一次预留整条线路。确认前的预留在十五分钟或最早车次截止时到期。到期时即可重新筛选和出售余量，调度清理会进一步登记状态与轨迹。完成运输的段仍计入该班次历史承运量。余量中的 `chilledSlots` 是尚未承诺的冷藏配额，实际可售冷藏箱数同时受总箱位和载重约束。
- 出发前核对舱单，冷藏货还需温控计划，口岸段另需放行凭据。当前路线的最新凭据决定能否装车，待审、拒绝、已经失效或在计划发车前失效均会拦截。装车记录不能援引晚于现场交接的批准。实际装车需在发车前一小时内，且已确认、已备货并满足与前一段实际到站的接续时间。
- 停运释放受影响订舱的未装车段。已有货物在停运目标车次上时，调度先完成该车次到站交接。上游在途货仍可报到。替换路线以最近一次实到站点为起点，只替换未履行段并递增路线版号。新路线重新办理放行凭据。若承诺不能在原期限内完成，调度可记录经货主同意的新期限。
- 封志、破损与温控异常由当前承运方或调度员登记。异常允许在途段到站，但暂停下一段装车和最终签收。现场审阅人员在货物到站后录入复核结论。每类异常同一时间只保留一笔待复核。异常记录与解除依据可回查。
- 签收后按实际履行车次的订舱报价出账。已替换且从未承运的车次不计费。支持分次收款和按承运方查看结算明细。服务使用整数金额分，段报价为箱数乘每箱费，再加按重量换算并向上取整的每吨费。

## 接口索引

除健康检查外，入口均需授权。写请求使用 `Content-Type: application/json` 和 `Idempotency-Key`。每个身份可重放同路径、同内容的成功请求，结果保持原有响应，响应头 `Idempotency-Replayed` 标记重放。同一键改作其他用途会返回冲突。拒绝的操作没有写入，可以按冲突原因处理后再提交。引用当前记录版号的写入遇到版本变化会返回 `stale_version`。业务时间均为 UTC 毫秒时间戳。

| 入口 | 身份 | 请求与结果 |
| --- | --- | --- |
| `POST /runs` | dispatcher | 发布车次。包括 `id, carrier, origin, destination, depart, arrive, cutoff, slots, kg, chilledSlots, perBox, perTonne, gate`。口岸标记为 `border`，其余为 `none`。 |
| `GET /runs`、`GET /runs/:id` | dispatcher、carrier | 查询车次及当前余量。车次列表接受 `station, from, until, limit, after`，承运方只查本方。 |
| `POST /runs/:id/capacity`、`POST /runs/:id/suspend` | dispatcher | 以 `version` 修改三项运力或提交停运 `reason`。`GET /runs/:id/history` 查询变更记录。 |
| `POST /quotes` | customer、dispatcher | 查询 `origin, destination, ready, deadline, boxes, kg, kind`，其中 `kind` 为 `standard` 或 `chilled`。可选 `limit`。询价无写入。 |
| `POST /bookings` | customer | 提交同样的货物条件和按顺序匹配的 `runIds, runVersions`。得到预留编号、截止时间和版号。 |
| `POST /bookings/:id/confirm`、`POST /bookings/:id/cancel` | customer | 以当前 `version` 确认或取消。已有实际交接的订舱不可取消。 |
| `GET /bookings`、`GET /bookings/:id/history` | customer、dispatcher | 分页查看本人或全局订舱及历史。列表接受 `limit, after, status`，历史接受 `limit, after`。 |
| `GET /bookings/:id` | 已授权业务人员 | 查看状态、历次车次及记录。客户只能查本人，承运方只看其负责的货物和车次，审阅和财务分别看到办理所需信息。 |
| `POST /holds/expire` | dispatcher | 清理到期预留，可传处理数量 `limit`。 |
| `GET /connections`、`GET /bookings/:id/recovery` | dispatcher | 分页定位错过接续或中断货物，按实际货位查询可替换线路。前者的 `state` 可为 `missed` 或 `disrupted`。 |
| `POST /bookings/:id/missed`、`POST /bookings/:id/replace`、`POST /bookings/:id/deadline` | dispatcher | 三者均传 `version`。替换另传 `runIds, runVersions`，延期另传 `deadline, reason`。 |
| `POST /bookings/:id/documents` | customer | 提交 `version, kind, reference, validUntil`，种类为 `manifest`、`temperature-plan` 或 `border-clearance`。 |
| `GET /documents/queue`、`POST /bookings/:id/document-reviews` | inspector | 查询当前待审凭据。审阅提交 `kind, revision, verdict, note`，结论为 `accepted` 或 `rejected`。 |
| `GET /runs/:id/board`、`GET /runs/:id/manifest` | dispatcher、carrier | 查询候装货物及阻塞依据，或查看已经装车的实绩和回执。 |
| `POST /bookings/:id/movements` | carrier | 提交 `runId, kind, at, receipt, version`，动作是 `load`、`arrive` 或 `deliver`。承运方以其唯一交接单号记账。 |
| `POST /bookings/:id/incidents` | dispatcher、carrier | 以 `version, runId, kind, evidence, at` 登记异常，种类为 `seal`、`damage` 或 `temperature`。 |
| `GET /incidents/queue`、`POST /bookings/:id/incidents/:incident/clear` | inspector | 查询待复核事实与货位。解除时提交 `version, station, at, resolution`。 |
| `GET /overview`、`GET /billing/unbilled` | 调度或财务 | 调度查询未来一天的车次运力与当前待办。调度和财务可查询已签收待出账运单。 |
| `POST /bookings/:id/invoice`、`POST /bookings/:id/payments` | billing | 空对象请求生成账单。收款写入 `version, reference, amount`。 |
| `GET /bookings/:id/invoice`、`GET /billing/statement` | 对应账务主体 | 客户、调度和财务可查获准账单。承运方、调度和财务可查出账明细。明细支持 `carrier, from, until, limit, after`，汇总覆盖整个筛选区间。 |

分页响应中 `next` 为空表示没有后续页面，否则以该值作为下一次查询的 `after`。状态发生变化后，工作列表随最新账本更新。

## 源码组织

`src/network` 维护车次、余量和路线候选。订舱账本与视图在 `src/booking`。实际交接、凭据与异常在 `src/custody` 中各有记录。停运接续、候装、财务和运营查询在 `src/operations`。HTTP 输入、授权、错误映射和路由位于 `src/http`，持久化与幂等回执在 `src/storage`。服务验收使用回环 HTTP 和临时账本，核对停运后接续、放行、签收和收款。测试另覆盖并发订舱、失效凭据、货况复核、输入错误和实际进程重启。
