import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { Link } from "react-router-dom";
import type {
  Paginated,
  PaymentRecord,
  PendingPaymentOrder,
} from "@shopad/shared";
import { apiFetch } from "../lib/api";
import dayjs from "dayjs";

type PaymentListResponse = Paginated<PaymentRecord>;
type PendingOrdersResponse = Paginated<PendingPaymentOrder>;
type PaymentStatusFilter = "all" | "unbound" | "bound";

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = dayjs(value);
  return d.isValid() ? d.format("YYYY-MM-DD HH:mm") : "—";
}

function formatAmount(amount: number, currency: string): string {
  const value = Number(amount);
  return `${currency || "—"} ${Number.isFinite(value) ? value.toFixed(2) : "0.00"}`;
}

export function PaymentsPage() {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<PaymentRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [status, setStatus] = useState<PaymentStatusFilter>("all");
  const [keyword, setKeyword] = useState("");
  const [keywordDraft, setKeywordDraft] = useState("");

  const [bindPayment, setBindPayment] = useState<PaymentRecord | null>(null);
  const [pendingLoading, setPendingLoading] = useState(false);
  const [pendingOrders, setPendingOrders] = useState<PendingPaymentOrder[]>([]);
  const [pendingTotal, setPendingTotal] = useState(0);
  const [pendingPage, setPendingPage] = useState(1);
  const [pendingQuery, setPendingQuery] = useState({
    amount: "",
    orderNo: "",
    customerName: "",
  });
  const [amountDraft, setAmountDraft] = useState("");
  const [orderNoDraft, setOrderNoDraft] = useState("");
  const [customerNameDraft, setCustomerNameDraft] = useState("");
  const [selectedOrderId, setSelectedOrderId] = useState<string>("");
  const [binding, setBinding] = useState(false);

  const loadPayments = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      });
      if (status !== "all") params.set("status", status);
      if (keyword.trim()) params.set("keyword", keyword.trim());
      const res = await apiFetch<PaymentListResponse>(
        `/api/payments?${params.toString()}`,
      );
      setData(res.data);
      setTotal(res.total);
    } catch (e) {
      message.error(e instanceof Error ? e.message : "加载收款记录失败");
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, status, keyword]);

  useEffect(() => {
    void loadPayments();
  }, [loadPayments]);

  const bindPaymentId = bindPayment?.id ?? "";

  const loadPendingOrders = useCallback(async () => {
    if (!bindPaymentId) return;
    setPendingLoading(true);
    try {
      const params = new URLSearchParams({ page: String(pendingPage) });
      if (pendingQuery.amount) params.set("amount", pendingQuery.amount);
      if (pendingQuery.orderNo) params.set("order_no", pendingQuery.orderNo);
      if (pendingQuery.customerName) {
        params.set("customer_name", pendingQuery.customerName);
      }
      const res = await apiFetch<PendingOrdersResponse>(
        `/api/payments/pending-orders?${params.toString()}`,
      );
      setPendingOrders(res.data);
      setPendingTotal(res.total);
    } catch (e) {
      message.error(e instanceof Error ? e.message : "加载待审核订单失败");
    } finally {
      setPendingLoading(false);
    }
  }, [bindPaymentId, pendingPage, pendingQuery]);

  useEffect(() => {
    if (!bindPaymentId) return;
    void loadPendingOrders();
  }, [bindPaymentId, loadPendingOrders]);

  const openBind = (row: PaymentRecord) => {
    if (row.order_id) {
      message.info(`该收款已绑定订单 ${row.bound_order_no || row.order_id}`);
      return;
    }
    setBindPayment(row);
    setPendingPage(1);
    setPendingQuery({ amount: "", orderNo: "", customerName: "" });
    setAmountDraft("");
    setOrderNoDraft("");
    setCustomerNameDraft("");
    setSelectedOrderId("");
    setPendingOrders([]);
    setPendingTotal(0);
  };

  const closeBind = () => {
    setBindPayment(null);
    setPendingOrders([]);
    setPendingTotal(0);
    setSelectedOrderId("");
  };

  const applyPendingSearch = () => {
    setSelectedOrderId("");
    setPendingPage(1);
    setPendingQuery({
      amount: amountDraft.trim(),
      orderNo: orderNoDraft.trim(),
      customerName: customerNameDraft.trim(),
    });
  };

  const resetPendingSearch = () => {
    setAmountDraft("");
    setOrderNoDraft("");
    setCustomerNameDraft("");
    setSelectedOrderId("");
    setPendingPage(1);
    setPendingQuery({ amount: "", orderNo: "", customerName: "" });
  };

  const handleBind = async () => {
    if (!bindPayment) return;
    if (!selectedOrderId) {
      message.warning("请先选择要绑定的待审核订单");
      return;
    }
    setBinding(true);
    try {
      const res = await apiFetch<{ order_no: string }>(
        `/api/payments/${bindPayment.id}/bind`,
        {
          method: "POST",
          body: JSON.stringify({ order_id: selectedOrderId }),
        },
      );
      message.success(`已绑定订单 ${res.order_no}，并标记付款`);
      closeBind();
      await loadPayments();
    } catch (e) {
      message.error(e instanceof Error ? e.message : "绑定失败");
      void loadPendingOrders();
    } finally {
      setBinding(false);
    }
  };

  const paymentColumns: ColumnsType<PaymentRecord> = [
    {
      title: "收款时间",
      dataIndex: "received_at",
      width: 150,
      render: (value: string) => formatDateTime(value),
    },
    {
      title: "金额",
      key: "amount",
      width: 150,
      render: (_, row) => (
        <Typography.Text strong style={{ fontVariantNumeric: "tabular-nums" }}>
          {formatAmount(row.amount, row.currency)}
        </Typography.Text>
      ),
    },
    {
      title: "Reference",
      dataIndex: "reference",
      width: 170,
      render: (value: string | null) => (
        <span style={{ fontFamily: "ui-monospace, monospace" }}>
          {value || "—"}
        </span>
      ),
    },
    {
      title: "银行交易号",
      dataIndex: "provider_transaction_id",
      width: 180,
      render: (value: string) => (
        <span style={{ fontFamily: "ui-monospace, monospace" }}>{value}</span>
      ),
    },
    {
      title: "状态",
      key: "status",
      width: 100,
      render: (_, row) =>
        row.order_id ? (
          <Tag color="green">已绑定</Tag>
        ) : (
          <Tag color="orange">待绑定</Tag>
        ),
    },
    {
      title: "绑定订单",
      key: "order",
      width: 190,
      render: (_, row) => {
        if (!row.order_id) return "—";
        return (
          <Space size={6}>
            <Link to={`/orders/${row.order_id}`}>
              {row.bound_order_no || row.order_id.slice(0, 8)}
            </Link>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {formatDateTime(row.bound_at)}
            </Typography.Text>
          </Space>
        );
      },
    },
    {
      title: "操作",
      key: "actions",
      width: 110,
      fixed: "right",
      render: (_, row) =>
        row.order_id ? (
          <Typography.Text type="secondary">已处理</Typography.Text>
        ) : (
          <Button type="primary" size="small" onClick={() => openBind(row)}>
            绑定订单
          </Button>
        ),
    },
  ];

  const pendingColumns = useMemo<ColumnsType<PendingPaymentOrder>>(
    () => [
      {
        title: "金额",
        key: "amount",
        width: 150,
        render: (_, row) => (
          <Typography.Text strong style={{ fontVariantNumeric: "tabular-nums" }}>
            {row.currency?.code || ""} {Number(row.amount).toFixed(2)}
          </Typography.Text>
        ),
      },
      {
        title: "订单号",
        dataIndex: "order_no",
        width: 220,
        render: (value: string) => (
          <span style={{ fontFamily: "ui-monospace, monospace" }}>{value}</span>
        ),
      },
      {
        title: "下单姓名",
        dataIndex: "customer_name",
        width: 160,
        render: (value: string) => value || "—",
      },
      {
        title: "手机",
        dataIndex: "customer_phone",
        width: 160,
        render: (value: string | null) => value || "—",
      },
      {
        title: "收款状态",
        key: "payment_state",
        width: 120,
        render: (_, row) =>
          row.payment_bound ? (
            <Tag color="green">已绑收款</Tag>
          ) : row.cod_paid ? (
            <Tag color="blue">已标付款</Tag>
          ) : (
            <Tag>未收款</Tag>
          ),
      },
    ],
    [],
  );

  return (
    <div>
      <div className="page-header">
        <div className="page-header-title">
          <h1>收款记录</h1>
          <span className="list-count">共 {total} 条</span>
        </div>
        <Button onClick={() => void loadPayments()} loading={loading}>
          刷新
        </Button>
      </div>

      <p style={{ color: "#666", marginTop: -8, marginBottom: 12 }}>
        银行到账 webhook 自动写入。绑定后订单标记为已付款，财务 / 物流导出的「代收货款」留空；仅可绑定待审核 COD 订单。
      </p>

      <Space wrap style={{ marginBottom: 14 }}>
        <Select<PaymentStatusFilter>
          value={status}
          style={{ width: 140 }}
          onChange={(value) => {
            setStatus(value);
            setPage(1);
          }}
          options={[
            { value: "all", label: "全部收款" },
            { value: "unbound", label: "待绑定" },
            { value: "bound", label: "已绑定" },
          ]}
        />
        <Input
          value={keywordDraft}
          onChange={(e) => setKeywordDraft(e.target.value)}
          onPressEnter={() => {
            setPage(1);
            setKeyword(keywordDraft.trim());
          }}
          allowClear
          placeholder="Reference / 订单号 / 银行交易号"
          style={{ width: 300 }}
        />
        <Button
          onClick={() => {
            setPage(1);
            setKeyword(keywordDraft.trim());
          }}
        >
          查询
        </Button>
        <Button
          onClick={() => {
            setKeywordDraft("");
            setKeyword("");
            setPage(1);
          }}
        >
          重置
        </Button>
      </Space>

      <Table
        rowKey="id"
        loading={loading}
        columns={paymentColumns}
        dataSource={data}
        scroll={{ x: 1100 }}
        pagination={{
          current: page,
          pageSize,
          total,
          showSizeChanger: true,
          pageSizeOptions: [20, 50, 100],
          showTotal: (count) => `共 ${count} 条`,
          onChange: (nextPage, nextPageSize) => {
            setPage(nextPage);
            setPageSize(nextPageSize);
          },
        }}
      />

      <Modal
        title="绑定待审核订单"
        open={Boolean(bindPayment)}
        width={980}
        destroyOnClose
        onCancel={closeBind}
        onOk={() => void handleBind()}
        okText="绑定并标记付款"
        cancelText="取消"
        confirmLoading={binding}
        okButtonProps={{ disabled: !selectedOrderId }}
      >
        {bindPayment ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 14 }}
            message={`本次收款：${formatAmount(bindPayment.amount, bindPayment.currency)}`}
            description={`Reference：${bindPayment.reference || "—"}　银行交易号：${bindPayment.provider_transaction_id}`}
          />
        ) : null}

        <Space wrap style={{ marginBottom: 12 }}>
          <Input
            value={amountDraft}
            onChange={(e) => setAmountDraft(e.target.value)}
            onPressEnter={applyPendingSearch}
            allowClear
            inputMode="decimal"
            placeholder="金额（精确查询）"
            style={{ width: 160 }}
          />
          <Input
            value={orderNoDraft}
            onChange={(e) => setOrderNoDraft(e.target.value)}
            onPressEnter={applyPendingSearch}
            allowClear
            placeholder="订单号（精确查询）"
            style={{ width: 240 }}
          />
          <Input
            value={customerNameDraft}
            onChange={(e) => setCustomerNameDraft(e.target.value)}
            onPressEnter={applyPendingSearch}
            allowClear
            placeholder="下单姓名（模糊查询）"
            style={{ width: 210 }}
          />
          <Button type="primary" onClick={applyPendingSearch}>
            查询
          </Button>
          <Button onClick={resetPendingSearch}>重置</Button>
        </Space>

        <Table<PendingPaymentOrder>
          rowKey="id"
          size="small"
          loading={pendingLoading}
          columns={pendingColumns}
          dataSource={pendingOrders}
          scroll={{ x: 720 }}
          rowSelection={{
            type: "radio",
            selectedRowKeys: selectedOrderId ? [selectedOrderId] : [],
            onChange: (keys) => setSelectedOrderId(keys[0] ? String(keys[0]) : ""),
            getCheckboxProps: (record) => ({ disabled: record.payment_bound }),
          }}
          onRow={(record) => ({
            onClick: () => {
              if (!record.payment_bound) setSelectedOrderId(record.id);
            },
            style: { cursor: "pointer" },
          })}
          pagination={{
            current: pendingPage,
            pageSize: 30,
            total: pendingTotal,
            showSizeChanger: false,
            showTotal: (count) => `共 ${count} 笔待审核`,
            onChange: (nextPage) => setPendingPage(nextPage),
          }}
        />

        <Typography.Text type="secondary" style={{ display: "block", marginTop: 10 }}>
          仅列出未收款、待审核 COD 订单，每页 30 条；绑定成功后订单标记付款，导出物流「代收货款」留空。
        </Typography.Text>
      </Modal>
    </div>
  );
}

