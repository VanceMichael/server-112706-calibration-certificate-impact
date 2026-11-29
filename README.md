# 校准证书签发与下游使用核对服务

计量中心使用的参考证书、校准作业、实验室通知与客户引用均为虚构。系统不计算仪器读数，也不操作设备，只管理证书、依据链与使用声明。

运行需要 Node.js 22.23.4，无第三方依赖。

```sh
npm test          # 全部测试（资料入口、领域规则、业务流程、HTTP 接口）
npm run demo      # 用合成资料演示完整业务时间线
npm start         # 载入合成资料并启动服务（默认 8080 端口）
npm run source    # 原有的资料读取入口
```

服务参数：`--port N` 端口，`--seed` 从 `data/laboratory-archive.json` 按业务时间线回放资料，`--store 路径` 持久化状态（存在则改为从文件恢复），`--date YYYY-MM-DD` 固定“今天”便于演示。

## 业务模型

- **参考证书**：内部原件，由工程师登记，客户不可见。
- **校准记录**：工程师登记某台仪器某日期的校准，以及该次**实际使用**的参考证书和各自采用的区间（`uses`）。登记后不可改写。
- **交付证书**：签发人针对一次校准批准可交付的范围与使用期限。系统按当时可用的依据把请求范围拆成“已签发”和“未签发”两部分，未签发的量程明确记录原因。
- **变化通知**：参考实验室撤回全证或特定范围与发生时段；恢复通知只解除其指向通知覆盖区间中的相交部分。
- **客户回报**：客户报告一次实际使用（用途、实际时间、所用范围），系统按当时状态分类并交给复核员处理。

关键规则：

- 同一台仪器不同量程、不同校准日期可由不同参考件支撑；签发人可查看每个范围由哪些登记依据覆盖、各自是否可用及原因（`GET /api/calibrations/:id/basis`）。
- 替代依据必须**登记为该次实际使用**、相应范围当前有效，并经签发人确认；未参加该校准的参考件不能补进旧作业。
- 撤回沿实际引用按区间传播到下游证书，只停用失去依据的范围，不停整家客户或同台仪器的其他量程。
- 依据恢复后，未签发或待复核的范围**不会**自动变成已批准，须签发人显式恢复（`reinstate`）或补发（`amend`）。
- 证书授权只覆盖合同仪器与持有方；客户接口只能看到自己的证书与回报，且看不到内部依据。
- 晚报的离线回报区分“当时有签发依据、后来受影响”（impacted）与“当时已失效却误用”（misuse）；无法关联引用或缺少作业时间的回报保留待认领（pending-claim），不会被当成无影响。

## 接口概览

角色经请求头 `x-role: engineer|issuer|reviewer|client` 区分，客户另需 `x-client: 客户编号`。可用 `x-as-of` 或 `?on=` 指定评估日期。详见 [docs/api.md](docs/api.md)。

- 工程师：`POST /api/reference-certs`、`POST /api/calibrations`、`POST /api/notices`
- 签发人：`POST /api/issued-certs`、`POST /api/issued-certs/:id/confirm-substitute`、`POST /api/issued-certs/:id/reinstate`、`POST /api/issued-certs/:id/amend`
- 复核员：`GET /api/reviews`、`POST /api/reports/:id/review`（confirm-impact / issue-credential / keep-unresolved）
- 客户：`POST /api/client/reports`、`PATCH /api/client/reports/:id`（待认领时补充）、`GET /api/client/certs`、`GET /api/client/reports`

原始资料位于 `data/laboratory-archive.json`，字段语义见[资料约定](docs/sources.md)。
