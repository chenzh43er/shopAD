# 银行到账 Webhook 与收款绑定

## 入口

```text
POST https://acomedia.work/api/webhooks/bank/<BANK_WEBHOOK_SECRET>
```

也支持：

- `POST /api/webhooks/bank?token=<BANK_WEBHOOK_SECRET>`
- `POST /api/webhooks/bank`，请求头 `x-webhook-token: <BANK_WEBHOOK_SECRET>`
- `POST /api/webhooks/bank`，请求头 `Authorization: Bearer <BANK_WEBHOOK_SECRET>`

生产 token 通过 `wrangler secret put BANK_WEBHOOK_SECRET` 设置。
目标账户通过 `BANK_GLOBAL_ACCOUNT_ID` 配置；未配置时 Webhook 返回 500，不会写入任何收款记录。

## 处理规则

- 只处理 `name = deposit.settled`（或未提供事件名）且 `data.status = SETTLED` 的到账事件。
- 只有 `data.global_account_id = d4976dd3-9150-4318-9bcd-90a0d9744b0e` 的到账事件才会写入 `payment_records`。
- 其他账户返回 `200 { ok: true, ignored: true, reason: "global_account_not_allowed" }`，不会写入收款记录。
- 只取 `data.amount`、`data.currency`、`data.reference`；其余字段保存在 `payment_records.raw_payload`。
- 以 `data.provider_transaction_id`（缺失时用 `data.id` / 顶层 `id`）做幂等去重。
- 重复 webhook 返回 `200 { ok: true, duplicate: true }`，不会重复入账或覆盖绑定。

## 样本

```json
{
  "account_id": "acct_TOslkS7-MnyXlQuV8Lb4og",
  "data": {
    "id": "67f687fe-dcf4-4462-92fa-20335301d9d8",
    "type": "BANK_TRANSFER",
    "status": "SETTLED",
    "created_at": "2017-03-20T14:00:01+1100",
    "currency": "AUD",
    "amount": 12794.27,
    "settled_at": "2017-03-22T14:00:00+0000",
    "global_account_id": "d4976dd3-9150-4318-9bcd-90a0d9744b0e",
    "reference": "5487287788",
    "provider_transaction_id": "5487287788",
    "fee": { "type": "NET", "currency": "AUD", "amount": 12.79 },
    "payer": {
      "name": "tester",
      "country_code": "GB",
      "bank_account": {
        "type": "GB_SORT_CODE",
        "gb_sort_code": {
          "account_number": "89098199202",
          "sort_code": "608382"
        }
      }
    }
  },
  "id": "86b69f91-06f0-3fe8-8faf-4de58954ca8e",
  "name": "deposit.settled"
}
```

## 绑定规则

- 后台「收款记录」只允许把一笔未绑定收款绑定到一笔待审核 COD 订单。
- 待审核弹窗每页固定 30 条，支持金额精确查询、订单号精确查询与姓名模糊查询。
- 弹窗只显示 `cod_paid = false` 的未收款订单；已收款或已绑定收款的订单不会再次出现。
- 绑定后订单写 `cod_paid = true`，但订单状态仍保持待审核，不代替审核。
- 同一笔收款只能绑定一次；同一笔订单只能绑定一笔收款。
- 财务 / 物流导出沿用现有 `cod_paid` 逻辑，已绑定订单的「代收货款」留空。

## 列表筛选 / 备注 / 导出

- 列表支持按 `received_at` 的 `date_from` / `date_to` 筛选，以及 `status=all|unbound|bound`、keyword。
- 每笔收款可 `PATCH /api/payments/:id/remark` 添加或修改备注（最长 500 字；留空清空）；列表展示 `remark`。
- `POST /api/payments/export` 按当前日期筛选导出；请求体可另选 `status=all|unbound|bound`，返回 JSON 后由前端生成 Excel。
