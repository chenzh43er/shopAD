import * as XLSX from "xlsx";
import dayjs from "dayjs";
import type { PaymentRecord } from "@shopad/shared";

const HEADERS = [
  "收款时间",
  "金额",
  "币种",
  "Reference",
  "银行交易号",
  "状态",
  "绑定订单号",
  "绑定时间",
  "备注",
] as const;

function displayWidth(value: string | number): number {
  const s = String(value ?? "");
  let w = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    w += code > 0xff ? 2 : 1;
  }
  return w;
}

function colWidth(values: (string | number)[], min = 10, max = 48): number {
  let widest = min;
  for (const v of values) {
    widest = Math.max(widest, displayWidth(v) + 2);
  }
  return Math.min(widest, max);
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "";
  const d = dayjs(value);
  return d.isValid() ? d.format("YYYY-MM-DD HH:mm:ss") : "";
}

/** 生成收款记录 xlsx */
export function buildPaymentsExcel(rows: PaymentRecord[]): Blob {
  const dataRows = rows.map((r) => [
    formatDateTime(r.received_at),
    Number(r.amount),
    r.currency || "",
    r.reference || "",
    r.provider_transaction_id || "",
    r.order_id ? "已绑定" : "待绑定",
    r.bound_order_no || "",
    formatDateTime(r.bound_at),
    r.remark || "",
  ]);

  const sheetRows: (string | number)[][] = [[...HEADERS], ...dataRows];
  const ws = XLSX.utils.aoa_to_sheet(sheetRows);

  ws["!cols"] = Array.from({ length: HEADERS.length }, (_, col) => ({
    wch: colWidth(
      [HEADERS[col], ...dataRows.map((row) => row[col] ?? "")],
      col === 0 || col === 7 ? 18 : 10,
      col === 8 ? 56 : 40,
    ),
  }));
  ws["!rows"] = sheetRows.map((_, i) => ({ hpt: i === 0 ? 22 : 18 }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "收款记录");
  const buffer = XLSX.write(wb, {
    bookType: "xlsx",
    type: "array",
    cellStyles: true,
  });
  return new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

export function paymentsExportFilename(
  status: "all" | "unbound" | "bound",
): string {
  const stamp = dayjs().format("YYYYMMDD_HHmmss");
  const label =
    status === "unbound" ? "待绑定" : status === "bound" ? "已绑定" : "全部";
  return `收款记录_${label}_${stamp}.xlsx`;
}
