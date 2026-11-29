# 服务接口约定

所有请求与响应均为 JSON。角色经请求头 `x-role` 区分：`engineer`（工程师）、`issuer`（签发人）、`reviewer`（复核员）、`client`（客户）。客户接口另需 `x-client: 客户编号`，且只能看到自己的资料。评估“当前是否可用”的日期默认取当天，可用请求头 `x-as-of` 或查询参数 `?on=` 指定（`YYYY-MM-DD`）。

状态码：200/201 成功；400 参数无效；401 缺少角色或客户编号；403 角色无权；404 不存在（或不可见）；409 与当前状态冲突。

## 工程师

- `POST /api/reference-certs` 登记参考证书：`{ laboratory, serial, from, until, span: [lo, hi], unit? }`，`unit` 固定 kPa。
- `POST /api/calibrations` 登记校准：`{ instrument, at, customer, uses: [{ cert, span }] }`。`uses` 是**该次实际使用**的证书与采用区间，登记后不可改写；`cert` 可引用参考证书或此前的交付证书（也可按校准编号引用其交付证书）。登记区间必须落在被引用证书的覆盖范围内。
- `POST /api/notices` 登记变化通知：
  - 撤回 `{ cert, kind: "withdraw", at, affectedFrom, affectedUntil, span, issuer }`：影响发生期内采用该参考证书的校准。
  - 恢复 `{ cert, kind: "restore", at, supersedes, span, issuer }`：只解除 `supersedes` 指向通知覆盖区间中的相交部分。
  - 通知登记后立即沿实际引用重算所有交付证书，失去依据的范围被停用（只降级，不自动恢复）。

## 签发人

- `GET /api/calibrations/:id/basis?span=lo,hi` 查看该次校准在指定范围内每个基本小段上的登记依据、是否可用及原因。
- `POST /api/issued-certs` 签发交付证书：`{ calibration, spans: [[lo, hi], ...], validFrom, validUntil }`。持有方与仪器取自校准记录（合同约束）。响应包含已签发的分段（含各自依据）与 `unissued` 未签发范围及原因；完全没有依据时拒绝。
- `POST /api/issued-certs/:id/confirm-substitute` 确认替代依据：`{ span, cert }`。仅当该范围处于待确认状态、且 `cert` 登记为该次实际使用并当前有效时生效。
- `POST /api/issued-certs/:id/reinstate` 恢复被停用的范围：`{ span }`。仅当原依据重新有效（例如恢复通知到达）时生效；不自动进行。
- `POST /api/issued-certs/:id/amend` 补发此前未签发的范围：`{ spans }`。按当前依据状态拆分，仍无依据的部分继续记录为未签发。
- `GET /api/issued-certs/:id` 内部视图：分段状态、依据、候选替代与历史。

交付证书分段状态：`active` 可用；`pending-substitute` 原依据失效、存在登记过的替代候选、等待签发人确认，新用途暂停；`suspended` 无任何实际有效的依据，新用途停止。

## 复核员

- `GET /api/reviews?client=&state=` 复核队列：受影响（impacted）、误用（misuse）与待认领（pending-claim）的回报，含分类明细与复核状态。
- `POST /api/reports/:id/review` 处理回报，动作为三者之一：
  - `{ action: "confirm-impact" }` 确认影响，相关历史试验保持需重新核对。
  - `{ action: "issue-credential", spans?, validFrom?, validUntil? }` 就受影响范围签发新凭据（默认取非 clear 的子区间）；新凭据按当前依据状态校验，无依据则拒绝。
  - `{ action: "keep-unresolved" }` 保留未解决。

## 客户

- `POST /api/client/reports` 报告一次实际使用：`{ instrument, cert, happenedOn?, span, purpose, receivedOn? }`。`happenedOn` 缺失时保留待认领，等待补充。客户编号取自接口身份。
- `PATCH /api/client/reports/:id` 待认领回报补充 `happenedOn` 或更正 `cert`，之后重新分类。
- `GET /api/client/certs`、`GET /api/client/certs/:id` 按原编号查当前哪些范围仍可使用（`usable`）、哪些停用（`suspended`）及使用期限；不含内部依据。
- `GET /api/client/reports`、`GET /api/client/reports/:id` 查回报的当前分类、复核状态与 `needsRecheck`（哪些历史试验要重新核对）。

回报分类：`clear` 无影响；`impacted` 使用时具备签发依据、之后受影响；`misuse` 使用时依据已失效、范围未签发、或超出授权与期限；`pending-claim` 引用或作业时间无法关联，保留待认领，不会被当成无影响。
