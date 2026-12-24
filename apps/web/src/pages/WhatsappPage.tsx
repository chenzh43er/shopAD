import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Button,
  Card,
  DatePicker,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import type {
  CreateWhatsappNumberInput,
  UpdateWhatsappNumberInput,
  WhatsappNumber,
  WhatsappMessage,
} from "@shopad/shared";
import dayjs, { type Dayjs } from "dayjs";
import { apiFetch } from "../lib/api";

const { Text, Title } = Typography;

/** Meta 每个自然月前 1000 条免费，之后约 0.2 CNY/条 */
const DEFAULT_FREE_QUOTA = 1000;

type ListRes = {
  data: WhatsappNumber[];
  period: string;
  free_quota?: number;
  all_exhausted?: boolean;
};

type MessagesRes = { data: WhatsappMessage[]; total: number };

type MessageFilters = {
  phone?: string;
  orderNo?: string;
  recipient?: string;
  time?: [Dayjs | null, Dayjs | null] | null;
};
const MESSAGE_PAGE_SIZE = 50;

type FormValues = {
  phone: string;
  label?: string;
  monthly_used?: number;
  note?: string;
};

export function WhatsappPage() {
  const [rows, setRows] = useState<WhatsappNumber[]>([]);
  const [period, setPeriod] = useState<string>("");
  const [freeQuota, setFreeQuota] = useState(DEFAULT_FREE_QUOTA);
  const [allExhausted, setAllExhausted] = useState(false);
  const [messages, setMessages] = useState<WhatsappMessage[]>([]);
  const [messageForm] = Form.useForm<MessageFilters>();
  const [messageQuery, setMessageQuery] = useState({ filters: {} as MessageFilters, page: 1 });
  const [messageTotal, setMessageTotal] = useState(0);
  const [messageLoading, setMessageLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<WhatsappNumber | null>(null);
  const [form] = Form.useForm<FormValues>();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const listRes = await apiFetch<ListRes>("/api/whatsapp");
      setRows(listRes.data ?? []);
      setPeriod(listRes.period ?? "");
      setFreeQuota(listRes.free_quota ?? DEFAULT_FREE_QUOTA);
      setAllExhausted(Boolean(listRes.all_exhausted));
    } catch (e) {
      message.error(e instanceof Error ? e.message : "加载号码池失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const { filters, page } = messageQuery;
    const params = new URLSearchParams({ page: String(page), limit: String(MESSAGE_PAGE_SIZE) });
    const orderNo = filters.orderNo?.trim();
    const recipient = filters.recipient?.trim();
    const [from, to] = filters.time ?? [];
    if (filters.phone) params.set("phone", filters.phone);
    if (orderNo) params.set("order_no", orderNo);
    if (recipient) params.set("recipient_phone", recipient);
    if (from) params.set("date_from", from.startOf("minute").toISOString());
    if (to) params.set("date_to", to.startOf("minute").add(1, "minute").toISOString());
    const controller = new AbortController();
    setMessageLoading(true);
    void apiFetch<MessagesRes>(`/api/whatsapp/messages?${params}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (page > 1 && !result.data?.length) {
          setMessageQuery({ filters, page: 1 });
          return;
        }
        setMessages(result.data ?? []);
        setMessageTotal(result.total);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setMessages([]);
        setMessageTotal(0);
        message.error(e instanceof Error ? e.message : "加载发送记录失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setMessageLoading(false);
      });
    return () => controller.abort();
  }, [messageQuery]);

  const activeNumber = rows.find((r) => r.is_active) ?? null;

  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({ phone: "", label: "", monthly_used: 0, note: "" });
    setOpen(true);
  };

  const openEdit = (row: WhatsappNumber) => {
    setEditing(row);
    form.setFieldsValue({
      phone: row.phone,
      label: row.label ?? "",
      monthly_used: row.monthly_used,
      note: row.note ?? "",
    });
    setOpen(true);
  };

  const submit = async () => {
    const values = await form.validateFields();
    setSaving(true);
    try {
      if (editing) {
        const body: UpdateWhatsappNumberInput = {
          label: values.label?.trim() || null,
          monthly_used: values.monthly_used ?? 0,
          note: values.note?.trim() || null,
        };
        await apiFetch(`/api/whatsapp/${editing.id}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        message.success("已保存");
      } else {
        const body: CreateWhatsappNumberInput = {
          phone: values.phone.trim(),
          label: values.label?.trim() || null,
          monthly_used: values.monthly_used ?? 0,
          note: values.note?.trim() || null,
        };
        await apiFetch("/api/whatsapp", {
          method: "POST",
          body: JSON.stringify(body),
        });
        message.success("已添加号码");
      }
      setOpen(false);
      await load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const activate = async (row: WhatsappNumber) => {
    try {
      await apiFetch(`/api/whatsapp/${row.id}/activate`, { method: "POST" });
      message.success(`已切换到 ${row.phone}，后续模板与建联都用它`);
      await load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : "切换失败");
    }
  };

  const columns: ColumnsType<WhatsappNumber> = [
    {
      title: "WhatsApp 号码",
      dataIndex: "phone",
      width: 220,
      render: (v: string, row) => (
        <Space>
          <span style={{ fontFamily: "ui-monospace, monospace" }}>{v}</span>
          {row.is_active ? <Tag color="green">当前使用</Tag> : null}
        </Space>
      ),
    },
    {
      title: "备注名",
      dataIndex: "label",
      width: 180,
      render: (v: string | null) => v || "—",
    },
    {
      title: `本月已发（${period || "本月"}）`,
      dataIndex: "monthly_used",
      width: 200,
      render: (v: number) => {
        const used = Number(v ?? 0);
        const left = Math.max(freeQuota - used, 0);
        return (
          <Space direction="vertical" size={0}>
            <Text>
              {used} / {freeQuota} 条
            </Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {left > 0 ? `免费额度剩 ${left} 条` : "免费额度已用完，建议切换号码"}
            </Text>
          </Space>
        );
      },
    },
    {
      title: "添加时间",
      dataIndex: "created_at",
      width: 170,
      render: (v: string) => dayjs(v).format("YYYY-MM-DD HH:mm"),
    },
    {
      title: "最近切换",
      dataIndex: "activated_at",
      width: 170,
      render: (v: string | null) =>
        v ? dayjs(v).format("YYYY-MM-DD HH:mm") : "—",
    },
    {
      title: "操作",
      key: "actions",
      width: 240,
      render: (_, row) => (
        <Space>
          {row.is_active ? null : (
            <Popconfirm
              title="切换当前发送号码？"
              description="切换后新生成的模板与建联链接都用该号码，老订单不回溯改号。"
              onConfirm={() => void activate(row)}
            >
              <Button size="small" type="primary" ghost>
                设为当前
              </Button>
            </Popconfirm>
          )}
          <Button size="small" onClick={() => openEdit(row)}>
            编辑
          </Button>
          <Popconfirm
            title="确认删除该号码？"
            disabled={row.is_active}
            onConfirm={async () => {
              try {
                await apiFetch(`/api/whatsapp/${row.id}`, { method: "DELETE" });
                message.success("已删除");
                await load();
              } catch (e) {
                message.error(e instanceof Error ? e.message : "删除失败");
              }
            }}
          >
            <Button size="small" danger disabled={row.is_active}>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const messageColumns: ColumnsType<WhatsappMessage> = [
    {
      title: "发送结果",
      dataIndex: "status",
      width: 115,
      render: (status: WhatsappMessage["status"]) =>
        status === "failed" ? <Tag color="red">失败</Tag> : <Tag color="green">提交成功</Tag>,
    },
    {
      title: "发送时间",
      dataIndex: "created_at",
      width: 165,
      render: (v: string) => dayjs(v).format("YYYY-MM-DD HH:mm:ss"),
    },
    {
      title: "发送号码",
      dataIndex: "phone",
      width: 160,
      render: (v: string) => (
        <span style={{ fontFamily: "ui-monospace, monospace" }}>{v}</span>
      ),
    },
    {
      title: "客户号码",
      dataIndex: "recipient_phone",
      width: 160,
      render: (v: string | null) => v || "—",
    },
    {
      title: "订单号",
      dataIndex: "order_no",
      width: 170,
      render: (v: string | null) => v || "—",
    },
    {
      title: "模板名",
      dataIndex: "template",
      width: 230,
      render: (v: string | null) =>
        v === "order_confirm" ? (
          <Text type="secondary" title="旧版本仅记录了通用标识 order_confirm，实际模板需核对牛信云日志">
            旧记录（模板未记录）
          </Text>
        ) : (
          v || "—"
        ),
    },
    {
      title: "来源",
      dataIndex: "source",
      width: 110,
      render: (v: string | null) =>
        v === "qa_test" ? <Tag>测试发送</Tag> :
          v === "order_submit" ? "订单提交" :
            v === "manual" ? "手动发送" : v || "—",
    },
    {
      title: "当月第几条",
      dataIndex: "monthly_seq",
      width: 110,
      render: (v: number | null) => (v == null ? "—" : String(v)),
    },
    {
      title: "计费",
      dataIndex: "billable",
      width: 110,
      render: (v: boolean, row) => row.status === "failed"
        ? <Tag>不计入</Tag>
        : v ? <Tag color="red">0.2 CNY</Tag> : <Tag color="green">免费</Tag>,
    },
  ];

  return (
    <div>
      <div className="page-header">
        <div className="page-header-title">
          <h1>WhatsApp 管理</h1>
          <span className="list-count">共 {rows.length} 个号码</span>
        </div>
        <Space wrap>
          {activeNumber ? (
            <Text type="secondary">
              当前发送号码：
              <Text strong style={{ fontFamily: "ui-monospace, monospace" }}>
                {activeNumber.phone}
              </Text>
              {activeNumber.label ? `（${activeNumber.label}）` : ""}
            </Text>
          ) : (
            <Text type="danger">尚未选择当前发送号码</Text>
          )}
          <Button type="primary" onClick={openCreate}>
            添加号码
          </Button>
        </Space>
      </div>

      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="号码池说明"
        description={
          <div>
            <div>
              牛信云（NX）后台新开的 62 开头号码，手动添加到此处；备注名与添加时间自动记录。
            </div>
            <div>
              Meta 每个自然月前 {freeQuota} 条消息免费，之后约 0.2 CNY/条；模板每发出一单自动
              +1，每月 1 号计数自动归零，也可手工改成 NX 后台的真实条数。
            </div>
            <div>
              自动切换：当前号本月满 {freeQuota} 条后，下一条自动换到剩余额度最多的号码；
              全部号码都满额后不再切换，继续用当前号按约 0.2 CNY/条计费。
            </div>
            <div>
              同一时刻只有一个号码生效：模板发送、客户建联、下单确认页的 wa.me 链接都取当前号码。
            </div>
          </div>
        }
      />

      <Table<WhatsappNumber>
        rowKey="id"
        loading={loading}
        columns={columns}
        dataSource={rows}
        pagination={false}
      />

      {allExhausted ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 12 }}
          message="全部号码本月免费额度已用完"
          description={`自动切换已停止：继续用当前号（${
            activeNumber?.phone ?? "-"
          }）发送，超出 ${freeQuota} 条的部分约 0.2 CNY/条；下月 1 号计数自动归零后恢复自动切换。`}
        />
      ) : null}

      <Card
        size="small"
        style={{ marginTop: 16 }}
        title="发送记录"
        extra={<Button onClick={() => setMessageQuery((prev) => ({ ...prev }))}>刷新</Button>}
      >
        <Form
          form={messageForm}
          layout="vertical"
          style={{ marginBottom: 12 }}
          onFinish={(filters: MessageFilters) => setMessageQuery({ filters, page: 1 })}
        >
          <Space wrap align="start">
            <Form.Item name="orderNo" label="订单号">
              <Input allowClear maxLength={64} placeholder="输入完整订单号" />
            </Form.Item>
            <Form.Item name="recipient" label="客户号码">
              <Input allowClear maxLength={32} placeholder="输入完整客户号码" />
            </Form.Item>
            <Form.Item name="time" label="发送时间（本地时区）">
              <DatePicker.RangePicker
                showTime={{ format: "HH:mm" }}
                format="YYYY-MM-DD HH:mm"
                placeholder={["开始时间", "结束时间"]}
              />
            </Form.Item>
            <Form.Item name="phone" label="发送号码">
              <Select
                allowClear
                placeholder="全部号码"
                style={{ width: 210 }}
                options={rows.map((row) => ({
                  value: row.phone,
                  label: row.label ? `${row.phone}（${row.label}）` : row.phone,
                }))}
              />
            </Form.Item>
            <Form.Item label=" " colon={false}>
              <Space>
                <Button type="primary" htmlType="submit">查询</Button>
                <Button onClick={() => {
                  messageForm.resetFields();
                  setMessageQuery({ filters: {}, page: 1 });
                }}>重置</Button>
              </Space>
            </Form.Item>
          </Space>
        </Form>
        <Table<WhatsappMessage>
          rowKey="id"
          size="small"
          loading={messageLoading}
          columns={messageColumns}
          dataSource={messages}
          pagination={{
            current: messageQuery.page,
            pageSize: MESSAGE_PAGE_SIZE,
            total: messageTotal,
            showSizeChanger: false,
            showTotal: (total) => `共 ${total} 条`,
            onChange: (page) => setMessageQuery((prev) => ({ ...prev, page })),
          }}
          scroll={{ x: 1340 }}
          locale={{ emptyText: "没有符合条件的发送记录" }}
        />
      </Card>

      <Title level={5} style={{ marginTop: 16 }}>
        切换纪律
      </Title>
      <Text type="secondary">
        上线后先保持老号码不变，等确认全流程（模板发送、下单确认页链接、订单出单）都走通，再由超管手动切换。
      </Text>

      <Modal
        open={open}
        title={editing ? "编辑号码" : "添加号码"}
        confirmLoading={saving}
        onOk={() => void submit()}
        onCancel={() => setOpen(false)}
        destroyOnClose
      >
        <Form form={form} layout="vertical" preserve={false}>
          <Form.Item
            name="phone"
            label="WhatsApp 号码"
            rules={[
              { required: true, message: "请输入号码" },
              {
                pattern: /^62\d{7,14}$/,
                message: "须为 62 开头的印尼号码，纯数字",
              },
            ]}
          >
            <Input
              placeholder="6281977900502"
              disabled={Boolean(editing)}
              maxLength={20}
            />
          </Form.Item>
          <Form.Item name="label" label="备注名">
            <Input placeholder="NusaGlobal / 老号" maxLength={60} />
          </Form.Item>
          <Form.Item
            name="monthly_used"
            label="本月已发条数（自动累计，可校正）"
            tooltip="模板发送成功后前台自动回传 +1，跨月清零；这里可手工改成牛信云后台的真实条数"
          >
            <InputNumber min={0} max={1_000_000} style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item name="note" label="备注">
            <Input.TextArea rows={3} maxLength={200} showCount />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
